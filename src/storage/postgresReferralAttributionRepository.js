import { createHash, randomUUID } from "node:crypto";
import {
  normalizeReferralEvent,
  ReferralAttributionError,
  referralEventDigest,
} from "../referral/referralAttribution.js";

const INVITATION_EVENTS = new Set([
  "INVITATION_CREATED", "INVITATION_ACCEPTED", "INVITATION_REVOKED", "INVITATION_EXPIRED",
]);
const ATTRIBUTION_EVENTS = new Set([
  "INVITATION_ACCEPTED", "DIRECT_ACQUISITION_RECORDED", "LEGACY_ATTRIBUTION_IMPORTED",
]);
const SUPPORTING_EVENTS = new Set([
  "PERSON_REGISTERED", "BUSINESS_REGISTERED", "BUSINESS_RELATIONSHIP_ESTABLISHED", "INTRODUCER_APPROVED",
]);

export class PostgresReferralAttributionRepository {
  constructor(pool) {
    if (typeof pool?.connect !== "function") {
      throw new ReferralAttributionError("PostgreSQL pool is required", "INVALID_REPOSITORY");
    }
    this.pool = pool;
  }

  async record(event, principal, capability = {}) {
    const client = await this.pool.connect();
    let releaseError;
    try {
      await client.query("BEGIN");
      await this.#setScope(client, event.targetPlatformId, event.targetBusinessId, event.sourceSystem);
      if (ATTRIBUTION_EVENTS.has(event.eventType)) {
        await this.#lockAttributionScope(client, event);
      }
      let tokenInvitation = null;
      if (capability.tokenDigest) {
        if (event.sourceSystem !== "IDENTITY" || event.eventType !== "INVITATION_ACCEPTED"
          || !Buffer.isBuffer(capability.tokenDigest) || capability.tokenDigest.length !== 32) {
          throw new ReferralAttributionError("Platform referral capability is invalid", "REFERRAL_NOT_ACCEPTABLE");
        }
        tokenInvitation = await client.query(
          `SELECT i.source_invitation_id
           FROM growth.platform_referral_capabilities c
           JOIN growth.referral_invitations i ON i.id = c.invitation_id
           WHERE c.target_platform_id = $1 AND c.token_digest = $2
             AND i.context_type = 'PLATFORM_PERSON_ACQUISITION'
             AND i.target_business_id IS NULL
           FOR UPDATE OF c`,
          [event.targetPlatformId, capability.tokenDigest],
        );
        if (tokenInvitation.rowCount !== 1) {
          throw new ReferralAttributionError("Platform referral is not acceptable", "REFERRAL_NOT_ACCEPTABLE");
        }
        event = Object.freeze({
          ...event,
          sourceInvitationId: tokenInvitation.rows[0].source_invitation_id,
        });
      }

      const sourceEventId = await this.#recordSourceEvent(
        client,
        event,
        capability.tokenDigest ?? null,
      );
      if (!sourceEventId) {
        await client.query("COMMIT");
        return { duplicate: true, attribution: null };
      }

      let invitation = null;
      let invitationResolution = "OBSERVED";
      if (event.eventType === "INVITATION_CREATED") {
        invitation = await this.#createInvitation(client, event, sourceEventId);
        if (capability.issueTokenDigest) {
          if (event.contextType !== "PLATFORM_PERSON_ACQUISITION"
            || event.sourceSystem !== "GROWTH_REFERRAL"
            || !Buffer.isBuffer(capability.issueTokenDigest)
            || capability.issueTokenDigest.length !== 32) {
            throw new ReferralAttributionError("Platform referral issuance is invalid");
          }
          await client.query(
            `INSERT INTO growth.platform_referral_capabilities
               (invitation_id, target_platform_id, token_digest)
             VALUES ($1,$2,$3)`,
            [invitation.id, event.targetPlatformId, capability.issueTokenDigest],
          );
        }
      } else if (INVITATION_EVENTS.has(event.eventType)) {
        invitation = await this.#getInvitation(client, event, true);
        if (event.eventType === "INVITATION_ACCEPTED") {
          if (capability.tokenDigest) {
            await this.#consumePlatformReferral(
              client, invitation, capability.tokenDigest, event.subjectId, event.occurredAt,
            );
          }
          invitationResolution = await this.#resolveAcceptance(client, invitation, event);
          if (invitationResolution === "PRIMARY") {
            const existing = await this.#existingAttribution(client, event);
            if (existing && existing.invitation_id !== invitation.id) {
              invitationResolution = "CONFLICT";
            }
          }
        } else if (event.eventType === "INVITATION_EXPIRED"
          && !invitation.invalidation_after_expiry) {
          throw new ReferralAttributionError("Expiry evidence predates the invitation expiry", "INVALID_INVITATION_EVENT");
        } else if (event.eventType === "INVITATION_REVOKED" || event.eventType === "INVITATION_EXPIRED") {
          if (capability.revokeActorId) {
            await this.#revokePlatformReferral(client, invitation, capability.revokeActorId, event.occurredAt);
          }
          invitationResolution = await this.#resolveInvalidation(client, invitation, event);
        }
        await client.query(
          `INSERT INTO growth.referral_invitation_events
             (id, source_system, source_event_id, invitation_id, event_type, subject_id, occurred_at,
              resolution, evidence_source, evidence_reference)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [randomUUID(), event.sourceSystem, event.sourceEventId, invitation.id, event.eventType,
            event.subjectId, event.occurredAt, invitationResolution, event.evidenceSource, event.evidenceReference],
        );
      }

      let attribution = null;
      if (ATTRIBUTION_EVENTS.has(event.eventType)
        && (event.eventType !== "INVITATION_ACCEPTED"
          || invitationResolution === "PRIMARY" || invitationResolution === "CONFLICT"
            && await this.#existingAttribution(client, event))) {
        const values = this.#attributionValues(event, invitation);
        attribution = await this.#establishAttribution(client, event, sourceEventId, values, principal);
      } else if (event.eventType === "INVITATION_ACCEPTED" && invitationResolution === "DUPLICATE") {
        attribution = await this.#attachSupportingEvidence(client, event, sourceEventId);
        attribution = { ...attribution, resolution: "DUPLICATE" };
      } else if (event.eventType === "ATTRIBUTION_CORRECTED") {
        attribution = await this.#correctAttribution(client, event, sourceEventId, principal);
      } else if (SUPPORTING_EVENTS.has(event.eventType)) {
        attribution = await this.#attachSupportingEvidence(client, event, sourceEventId);
      }

      if (invitation && event.eventType === "INVITATION_CREATED") {
        await client.query(
          `INSERT INTO growth.referral_invitation_events
             (id, source_system, source_event_id, invitation_id, event_type, subject_id, occurred_at,
              resolution, evidence_source, evidence_reference)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [randomUUID(), event.sourceSystem, event.sourceEventId, invitation.id, event.eventType,
            event.subjectId, event.occurredAt, invitationResolution, event.evidenceSource, event.evidenceReference],
        );
      }
      await client.query("COMMIT");
      return { duplicate: false, attribution, invitationId: invitation?.id ?? null };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        releaseError = rollbackError;
        throw new AggregateError([error, rollbackError], "Referral transaction failed and rollback also failed");
      }
      if (error.code === "23505") {
        throw new ReferralAttributionError("Conflicting referral evidence already exists", "REFERRAL_CONFLICT");
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }

  async resolvePlatformReferralCapability(tokenDigest, platformId) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await this.#setScope(client, platformId, null, "GROWTH_REFERRAL");
      const result = await client.query(
        `SELECT i.expires_at
         FROM growth.platform_referral_capabilities c
         JOIN growth.referral_invitations i ON i.id = c.invitation_id
         WHERE c.target_platform_id = $1 AND c.token_digest = $2
           AND c.revoked_at IS NULL AND c.accepted_at IS NULL
           AND i.expires_at > clock_timestamp()
           AND i.context_type = 'PLATFORM_PERSON_ACQUISITION'
           AND i.target_business_id IS NULL`,
        [platformId.toLowerCase(), tokenDigest],
      );
      await client.query("COMMIT");
      return result.rowCount === 1
        ? { valid: true, expiresAt: result.rows[0].expires_at }
        : null;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Referral resolve and rollback both failed");
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async acceptPlatformReferral(event, principal, { tokenDigest }) {
    return this.record(event, principal, { tokenDigest });
  }

  async getBusinessHistory(businessId, personId, platformId) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await this.#setScope(client, platformId, businessId, null);
      const result = await client.query(
        `SELECT a.id AS "attributionId", a.context_type AS "contextType",
                a.subject_type AS "subjectType", a.subject_id AS "subjectId",
                a.target_platform_id AS "targetPlatformId", a.target_business_id AS "targetBusinessId",
                a.current_revision AS "currentRevision",
                COALESCE((
                  SELECT jsonb_agg(to_jsonb(r) ORDER BY r.revision)
                  FROM growth.referral_attribution_revisions r
                  WHERE r.attribution_id = a.id
                ), '[]'::jsonb) AS revisions,
                COALESCE((
                  SELECT jsonb_agg(to_jsonb(e) ORDER BY e.recorded_at, e.id)
                  FROM growth.referral_attribution_evidence e
                  WHERE e.attribution_id = a.id
                ), '[]'::jsonb) AS evidence
         FROM growth.referral_attributions a
         WHERE a.context_type = 'BUSINESS_PERSON_INTRODUCTION'
           AND a.target_business_id = $1 AND a.subject_id = $2 AND a.target_platform_id = $3`,
        [businessId.toLowerCase(), personId.toLowerCase(), platformId.toLowerCase()],
      );
      const invitations = await client.query(
        `SELECT i.id AS "invitationId", i.source_system AS "sourceSystem",
                i.source_invitation_id AS "sourceInvitationId", i.referrer_type AS "referrerType",
                i.referrer_id AS "referrerId", i.sender_actor_id AS "senderActorId",
                i.sponsor_business_id AS "sponsorBusinessId", i.invitation_purpose AS "invitationPurpose",
                i.expires_at AS "expiresAt",
                COALESCE(jsonb_agg(to_jsonb(e) ORDER BY e.recorded_at, e.id)
                  FILTER (WHERE e.id IS NOT NULL), '[]'::jsonb) AS events
         FROM growth.referral_invitations i
         LEFT JOIN growth.referral_invitation_events e ON e.invitation_id = i.id
         WHERE i.target_business_id = $1
           AND i.target_platform_id = $3
           AND (i.subject_id = $2 OR EXISTS (
             SELECT 1 FROM growth.referral_source_events se
             WHERE se.source_system = e.source_system AND se.source_event_id = e.source_event_id
               AND se.subject_id = $2 AND se.target_platform_id = $3
               AND se.event_type = 'INVITATION_ACCEPTED'
           ))
         GROUP BY i.id ORDER BY i.created_at, i.id`,
        [businessId.toLowerCase(), personId.toLowerCase(), platformId.toLowerCase()],
      );
      await client.query("COMMIT");
      return { attribution: result.rows[0] ?? null, invitations: invitations.rows };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Business history read and rollback both failed");
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async getPlatformHistory(platformId, subjectType, subjectId) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await this.#setScope(client, platformId, null, null);
      const result = await client.query(
        `SELECT a.id AS "attributionId", a.context_type AS "contextType",
                a.subject_type AS "subjectType", a.subject_id AS "subjectId",
                a.target_platform_id AS "targetPlatformId", a.current_revision AS "currentRevision",
                COALESCE((
                  SELECT jsonb_agg(to_jsonb(r) ORDER BY r.revision)
                  FROM growth.referral_attribution_revisions r
                  WHERE r.attribution_id = a.id
                ), '[]'::jsonb) AS revisions,
                COALESCE((
                  SELECT jsonb_agg(to_jsonb(e) ORDER BY e.recorded_at, e.id)
                  FROM growth.referral_attribution_evidence e
                  WHERE e.attribution_id = a.id
                ), '[]'::jsonb) AS evidence
         FROM growth.referral_attributions a
         WHERE a.context_type = $1 AND a.subject_type = $2
           AND a.target_platform_id = $3 AND a.subject_id = $4`,
        [subjectType === "PERSON" ? "PLATFORM_PERSON_ACQUISITION" : "PLATFORM_BUSINESS_ACQUISITION",
          subjectType, platformId.toLowerCase(), subjectId.toLowerCase()],
      );
      const invitations = await client.query(
        `SELECT i.id AS "invitationId", i.source_system AS "sourceSystem",
                i.source_invitation_id AS "sourceInvitationId", i.referrer_type AS "referrerType",
                i.referrer_id AS "referrerId", i.sender_actor_id AS "senderActorId",
                i.sponsor_business_id AS "sponsorBusinessId", i.invitation_purpose AS "invitationPurpose",
                i.expires_at AS "expiresAt",
                COALESCE(jsonb_agg(to_jsonb(e) ORDER BY e.recorded_at, e.id)
                  FILTER (WHERE e.id IS NOT NULL), '[]'::jsonb) AS events
         FROM growth.referral_invitations i
         LEFT JOIN growth.referral_invitation_events e ON e.invitation_id = i.id
         WHERE i.target_platform_id = $1 AND i.subject_type = $2
           AND (i.subject_id = $3 OR EXISTS (
             SELECT 1 FROM growth.referral_source_events se
             WHERE se.source_system = e.source_system AND se.source_event_id = e.source_event_id
               AND se.subject_id = $3 AND se.event_type = 'INVITATION_ACCEPTED'
           ))
         GROUP BY i.id ORDER BY i.created_at, i.id`,
        [platformId.toLowerCase(), subjectType, subjectId.toLowerCase()],
      );
      await client.query("COMMIT");
      return { attribution: result.rows[0] ?? null, invitations: invitations.rows };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Platform history read and rollback both failed");
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async #recordSourceEvent(client, event, supplementalDigest = null) {
    const digest = supplementalDigest
      ? createHash("sha256").update(referralEventDigest(event)).update(supplementalDigest).digest()
      : referralEventDigest(event);
    const result = await client.query(
      `INSERT INTO growth.referral_source_events
         (source_system, source_event_id, schema_version, event_type, context_type,
          subject_type, subject_id, target_platform_id, target_business_id, source_invitation_id,
          source_invitation_system, invitation_purpose, invitation_expires_at, referrer_type, referrer_id, sender_actor_id,
          sponsor_business_id, acquisition_mode,
          relationship_status, occurred_at, evidence_source, evidence_reference,
          correction_attribution_id, correction_actor_id, correction_reason, payload_digest)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
       ON CONFLICT (source_system, source_event_id) DO NOTHING
       RETURNING source_event_id`,
      [event.sourceSystem, event.sourceEventId, event.schemaVersion, event.eventType, event.contextType,
        event.subjectType, event.subjectId, event.targetPlatformId, event.targetBusinessId,
        event.sourceInvitationId, event.sourceInvitationSystem, event.invitationPurpose, event.expiresAt,
        event.referrer?.type ?? null, event.referrer?.id ?? null,
        event.senderActorId, event.sponsorBusinessId, event.acquisitionMode,
        event.relationshipStatus, event.occurredAt, event.evidenceSource, event.evidenceReference,
        event.correction?.attributionId ?? null, event.correction?.actorId ?? null,
        event.correction?.reason?.trim() ?? null,
        digest],
    );
    if (result.rowCount === 1) return result.rows[0].source_event_id;
    const existing = await client.query(
      `SELECT payload_digest FROM growth.referral_source_events
       WHERE source_system = $1 AND source_event_id = $2`,
      [event.sourceSystem, event.sourceEventId],
    );
    if (existing.rowCount !== 1 || !existing.rows[0].payload_digest.equals(digest)) {
      throw new ReferralAttributionError("Event ID was replayed with different evidence", "EVENT_ID_CONFLICT");
    }
    return null;
  }

  async #consumePlatformReferral(client, invitation, tokenDigest, personId, acceptedAt) {
    if (invitation.context_type !== "PLATFORM_PERSON_ACQUISITION"
      || invitation.target_business_id !== null
      || !invitation.acceptance_before_expiry) {
      throw new ReferralAttributionError("Platform referral is not acceptable", "REFERRAL_NOT_ACCEPTABLE");
    }

    const capability = await client.query(
      `SELECT revoked_at, accepted_person_id, accepted_at
       FROM growth.platform_referral_capabilities
       WHERE invitation_id = $1 AND target_platform_id = $2 AND token_digest = $3
       FOR UPDATE`,
      [invitation.id, invitation.target_platform_id, tokenDigest],
    );
    if (capability.rowCount !== 1) {
      throw new ReferralAttributionError("Platform referral is not acceptable", "REFERRAL_NOT_ACCEPTABLE");
    }
    const row = capability.rows[0];
    if (row.revoked_at !== null && row.revoked_at <= new Date(acceptedAt)
      || row.accepted_person_id !== null && row.accepted_person_id !== personId) {
      throw new ReferralAttributionError("Platform referral is not acceptable", "REFERRAL_NOT_ACCEPTABLE");
    }
    if (row.accepted_person_id === null) {
      await client.query(
        `UPDATE growth.platform_referral_capabilities
         SET accepted_person_id = $2, accepted_at = $3
         WHERE invitation_id = $1`,
        [invitation.id, personId, acceptedAt],
      );
    }
  }

  async #lockAttributionScope(client, event) {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
      [
        `${event.contextType}:${event.subjectType}:${event.targetPlatformId}`,
        `${event.subjectId}:${event.targetBusinessId ?? ""}`,
      ],
    );
  }

  async #existingAttribution(client, event) {
    const result = await client.query(
      `SELECT revision.invitation_id
       FROM growth.referral_attributions attribution
       JOIN growth.referral_attribution_revisions revision
         ON revision.attribution_id = attribution.id
        AND revision.revision = attribution.current_revision
       WHERE attribution.context_type = $1 AND attribution.subject_type = $2
         AND attribution.subject_id = $3 AND attribution.target_platform_id = $4
         AND attribution.target_business_id IS NOT DISTINCT FROM $5
       FOR UPDATE OF attribution`,
      [event.contextType, event.subjectType, event.subjectId,
        event.targetPlatformId, event.targetBusinessId],
    );
    return result.rows[0] ?? null;
  }

  async #revokePlatformReferral(client, invitation, actorPersonId, revokedAt) {
    if (invitation.context_type !== "PLATFORM_PERSON_ACQUISITION"
      || invitation.target_business_id !== null
      || invitation.referrer_type !== "PERSON"
      || invitation.referrer_id !== actorPersonId) {
      throw new ReferralAttributionError("Platform referral is not revocable", "REFERRAL_NOT_FOUND");
    }
    const result = await client.query(
      `UPDATE growth.platform_referral_capabilities
       SET revoked_at = COALESCE(revoked_at, $2)
       WHERE invitation_id = $1 AND accepted_at IS NULL
       RETURNING invitation_id`,
      [invitation.id, revokedAt],
    );
    if (result.rowCount !== 1) {
      throw new ReferralAttributionError("Platform referral is not revocable", "REFERRAL_NOT_FOUND");
    }
  }

  async #createInvitation(client, event, sourceEventId) {
    const result = await client.query(
      `INSERT INTO growth.referral_invitations
         (id, source_system, source_invitation_id, context_type, subject_type, subject_id,
          target_platform_id, target_business_id, referrer_type, referrer_id, sender_actor_id,
          sponsor_business_id, invitation_purpose, expires_at, created_source_system, created_source_event_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING id`,
      [randomUUID(), event.sourceSystem, event.sourceInvitationId, event.contextType, event.subjectType,
        event.subjectId, event.targetPlatformId, event.targetBusinessId, event.referrer.type,
        event.referrer.id, event.senderActorId, event.sponsorBusinessId,
        event.invitationPurpose, event.expiresAt, event.sourceSystem, event.sourceEventId],
    );
    return { id: result.rows[0].id };
  }

  async #getInvitation(client, event, lock) {
    if (lock) {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
        [event.sourceInvitationSystem, event.sourceInvitationId],
      );
    }
    const result = await client.query(
      `SELECT i.id, i.context_type, i.subject_type, i.subject_id, i.target_platform_id, i.target_business_id,
              i.expires_at,
              i.invitation_purpose,
              CASE WHEN $3::timestamptz IS NULL OR created.occurred_at IS NULL THEN true
                   ELSE $3::timestamptz >= created.occurred_at END AS follows_creation,
              CASE WHEN $3::timestamptz IS NULL THEN true
                   ELSE $3::timestamptz < i.expires_at END AS acceptance_before_expiry,
              CASE WHEN $3::timestamptz IS NULL THEN true
                   ELSE $3::timestamptz >= i.expires_at END AS invalidation_after_expiry,
              i.referrer_type, i.referrer_id, i.sender_actor_id, i.sponsor_business_id
       FROM growth.referral_invitations i
       JOIN growth.referral_source_events created
         ON created.source_system = i.created_source_system
        AND created.source_event_id = i.created_source_event_id
       WHERE i.source_system = $1 AND i.source_invitation_id = $2`,
      [event.sourceInvitationSystem, event.sourceInvitationId, event.occurredAt],
    );
    if (result.rowCount !== 1) {
      throw new ReferralAttributionError("Invitation source evidence is missing", "INVITATION_NOT_FOUND");
    }
    const row = result.rows[0];
    if (row.context_type !== event.contextType || row.subject_type !== event.subjectType
      || row.target_platform_id !== event.targetPlatformId || row.target_business_id !== event.targetBusinessId
      || row.invitation_purpose !== event.invitationPurpose
      || row.subject_id && event.subjectId && row.subject_id !== event.subjectId
      || !row.follows_creation) {
      throw new ReferralAttributionError("Invitation event does not match its original scope", "INVITATION_SCOPE_MISMATCH");
    }
    return row;
  }

  async #resolveAcceptance(client, invitation, event) {
    if (!invitation.acceptance_before_expiry) return "CONFLICT";
    const invalidated = await client.query(
      `SELECT 1 FROM growth.referral_invitation_events
       WHERE invitation_id = $1 AND event_type IN ('INVITATION_REVOKED','INVITATION_EXPIRED')
         AND (occurred_at IS NULL OR occurred_at <= $2)
       LIMIT 1`,
      [invitation.id, event.occurredAt],
    );
    if (invalidated.rowCount) return "CONFLICT";
    const accepted = await client.query(
      `SELECT subject_id FROM growth.referral_invitation_events
       WHERE invitation_id = $1 AND event_type = 'INVITATION_ACCEPTED' AND resolution = 'PRIMARY'`,
      [invitation.id],
    );
    if (accepted.rowCount === 0) return "PRIMARY";
    return accepted.rows[0].subject_id === event.subjectId ? "DUPLICATE" : "CONFLICT";
  }

  async #resolveInvalidation(client, invitation, event) {
    const accepted = await client.query(
      `SELECT 1 FROM growth.referral_invitation_events
       WHERE invitation_id = $1 AND event_type = 'INVITATION_ACCEPTED'
         AND resolution = 'PRIMARY' AND occurred_at >= $2
       LIMIT 1`,
      [invitation.id, event.occurredAt],
    );
    return accepted.rowCount ? "CONFLICT" : "OBSERVED";
  }

  #attributionValues(event, invitation) {
    if (event.eventType === "INVITATION_ACCEPTED") {
      return {
        contextType: event.contextType, subjectType: event.subjectType, subjectId: event.subjectId,
        targetPlatformId: event.targetPlatformId, targetBusinessId: event.targetBusinessId,
        acquisitionMode: "REFERRED", referrerType: invitation.referrer_type, referrerId: invitation.referrer_id,
        senderActorId: invitation.sender_actor_id, sponsorBusinessId: invitation.sponsor_business_id,
        invitationId: invitation.id, evidenceSourceEventId: null,
      };
    }
    return {
      contextType: event.contextType, subjectType: event.subjectType, subjectId: event.subjectId,
      targetPlatformId: event.targetPlatformId, targetBusinessId: event.targetBusinessId,
      acquisitionMode: event.acquisitionMode, referrerType: event.referrer?.type ?? null,
      referrerId: event.referrer?.id ?? null, senderActorId: event.senderActorId,
      sponsorBusinessId: event.sponsorBusinessId, invitationId: null,
      evidenceSourceEventId: null,
    };
  }

  async #establishAttribution(client, event, sourceEventId, values, principal) {
    values.evidenceSourceEventId = sourceEventId;
    const inserted = await client.query(
      `INSERT INTO growth.referral_attributions
         (id, context_type, subject_type, subject_id, target_platform_id, target_business_id, current_revision)
       VALUES ($1,$2,$3,$4,$5,$6,1)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [randomUUID(), values.contextType, values.subjectType, values.subjectId,
        values.targetPlatformId, values.targetBusinessId],
    );
    let attributionId;
    let resolution;
    if (inserted.rowCount === 1) {
      attributionId = inserted.rows[0].id;
      await client.query(
        `INSERT INTO growth.referral_attribution_revisions
             (attribution_id, revision, acquisition_mode, relationship_status, referrer_type, referrer_id,
            sender_actor_id, sponsor_business_id, invitation_id, evidence_source_system,
            evidence_source_event_id, recorded_by)
           VALUES ($1,1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [attributionId, values.acquisitionMode, event.relationshipStatus,
            values.referrerType, values.referrerId,
          values.senderActorId, values.sponsorBusinessId, values.invitationId,
            event.sourceSystem, values.evidenceSourceEventId, principal.actorId ?? null],
      );
      resolution = "PRIMARY";
      await this.#attachPriorEvidence(client, event, attributionId);
    } else {
      const existing = await client.query(
        `SELECT a.id, r.invitation_id
         FROM growth.referral_attributions a
         JOIN growth.referral_attribution_revisions r
           ON r.attribution_id = a.id AND r.revision = a.current_revision
         WHERE a.context_type = $1 AND a.subject_type = $2 AND a.subject_id = $3
           AND a.target_platform_id = $4
           AND a.target_business_id IS NOT DISTINCT FROM $5
         FOR UPDATE OF a`,
        [values.contextType, values.subjectType, values.subjectId,
          values.targetPlatformId, values.targetBusinessId],
      );
      if (existing.rowCount !== 1) throw new ReferralAttributionError("Attribution scope conflict", "REFERRAL_CONFLICT");
      attributionId = existing.rows[0].id;
      resolution = values.invitationId && existing.rows[0].invitation_id === values.invitationId
        ? "SUPPORTING" : "COMPETING";
    }
    await this.#attachEvidence(client, attributionId, event, resolution);
    return { attributionId, resolution, acquisitionMode: resolution === "PRIMARY" ? values.acquisitionMode : null };
  }

  async #attachPriorEvidence(client, acceptedEvent, attributionId) {
    const supportingTypes = [...SUPPORTING_EVENTS];
    const prior = await client.query(
      `SELECT source_system, source_event_id, event_type, relationship_status, occurred_at,
              evidence_source, evidence_reference
       FROM growth.referral_source_events
       WHERE source_event_id <> (
         SELECT evidence_source_event_id FROM growth.referral_attribution_revisions
         WHERE attribution_id = $1 AND revision = 1
       )
         AND context_type = $2 AND subject_type = $3 AND subject_id = $4
         AND target_platform_id = $5 AND target_business_id IS NOT DISTINCT FROM $6
         AND event_type = ANY($7::text[])`,
      [attributionId, acceptedEvent.contextType, acceptedEvent.subjectType, acceptedEvent.subjectId,
        acceptedEvent.targetPlatformId, acceptedEvent.targetBusinessId, supportingTypes],
    );
    for (const row of prior.rows) {
      await client.query(
        `INSERT INTO growth.referral_attribution_evidence
           (id, attribution_id, source_system, source_event_id, fact_type, resolution,
            relationship_status, occurred_at, evidence_source, evidence_reference)
         VALUES ($1,$2,$3,$4,$5,'SUPPORTING',$6,$7,$8,$9)
         ON CONFLICT (attribution_id, source_system, source_event_id) DO NOTHING`,
        [randomUUID(), attributionId, row.source_system, row.source_event_id, row.event_type,
          row.relationship_status, row.occurred_at, row.evidence_source, row.evidence_reference],
      );
    }
  }

  async #attachEvidence(client, attributionId, event, resolution) {
    await client.query(
      `INSERT INTO growth.referral_attribution_evidence
         (id, attribution_id, source_system, source_event_id, fact_type, resolution,
          relationship_status, occurred_at, evidence_source, evidence_reference)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (attribution_id, source_system, source_event_id) DO NOTHING`,
      [randomUUID(), attributionId, event.sourceSystem, event.sourceEventId, event.eventType,
        resolution, event.relationshipStatus, event.occurredAt, event.evidenceSource, event.evidenceReference],
    );
  }

  async #attachSupportingEvidence(client, event, sourceEventId) {
    const result = await client.query(
      `SELECT id FROM growth.referral_attributions
       WHERE context_type = $1 AND subject_type = $2 AND subject_id = $3
         AND target_platform_id = $4 AND target_business_id IS NOT DISTINCT FROM $5
       FOR UPDATE`,
      [event.contextType, event.subjectType, event.subjectId,
        event.targetPlatformId, event.targetBusinessId],
    );
    if (result.rowCount !== 1) return null;
    await this.#attachEvidence(client, result.rows[0].id, event, "SUPPORTING");
    return { attributionId: result.rows[0].id, resolution: "SUPPORTING" };
  }

  async #correctAttribution(client, event, sourceEventId, principal) {
    const found = await client.query(
      `SELECT a.id, a.context_type, a.subject_type, a.subject_id, a.target_platform_id,
              a.target_business_id, a.current_revision, r.relationship_status
       FROM growth.referral_attributions a
       JOIN growth.referral_attribution_revisions r
         ON r.attribution_id = a.id AND r.revision = a.current_revision
       WHERE a.id = $1 FOR UPDATE OF a`,
      [event.correction.attributionId],
    );
    if (found.rowCount !== 1) throw new ReferralAttributionError("Attribution to correct was not found", "ATTRIBUTION_NOT_FOUND");
    const row = found.rows[0];
    if (row.context_type !== event.contextType || row.subject_type !== event.subjectType
      || row.subject_id !== event.subjectId || row.target_platform_id !== event.targetPlatformId
      || row.target_business_id !== event.targetBusinessId) {
      throw new ReferralAttributionError("Correction cannot change the attribution scope", "SCOPE_FORBIDDEN");
    }
    let invitationId = null;
    let senderActorId = event.senderActorId;
    let sponsorBusinessId = event.sponsorBusinessId;
    if (event.acquisitionMode === "REFERRED") {
      if (!event.sourceInvitationId) throw new ReferralAttributionError("A referred correction must cite its invitation");
      const invitation = await this.#getInvitation(client, event, true);
      if (invitation.referrer_type !== event.referrer.type || invitation.referrer_id !== event.referrer.id) {
        throw new ReferralAttributionError("Corrected referrer does not match source invitation", "EVIDENCE_MISMATCH");
      }
      if ((event.senderActorId && event.senderActorId !== invitation.sender_actor_id)
        || (event.sponsorBusinessId && event.sponsorBusinessId !== invitation.sponsor_business_id)) {
        throw new ReferralAttributionError("Corrected sender or sponsor does not match source invitation", "EVIDENCE_MISMATCH");
      }
      const accepted = await client.query(
        `SELECT 1 FROM growth.referral_invitation_events
         WHERE invitation_id = $1 AND event_type = 'INVITATION_ACCEPTED'
           AND resolution = 'PRIMARY' AND subject_id = $2
         LIMIT 1`,
        [invitation.id, event.subjectId],
      );
      if (accepted.rowCount !== 1) {
        throw new ReferralAttributionError("Referred correction requires verified acceptance by its subject", "EVIDENCE_MISMATCH");
      }
      invitationId = invitation.id;
      senderActorId = invitation.sender_actor_id;
      sponsorBusinessId = invitation.sponsor_business_id;
    } else if (event.sourceInvitationId || event.referrer) {
      throw new ReferralAttributionError("Non-referred correction cannot claim invitation evidence");
    }
    const revision = Number(row.current_revision) + 1;
    await client.query(
      `INSERT INTO growth.referral_attribution_revisions
         (attribution_id, revision, acquisition_mode, relationship_status, referrer_type, referrer_id,
          sender_actor_id, sponsor_business_id, invitation_id, evidence_source_system,
          evidence_source_event_id, recorded_by, corrected_by, correction_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [row.id, revision, event.acquisitionMode, row.relationship_status,
       event.referrer?.type ?? null,
        event.referrer?.id ?? null, senderActorId, sponsorBusinessId,
       invitationId, event.sourceSystem, sourceEventId, principal.actorId,
       principal.actorId, event.correction.reason.trim()],
    );
    await client.query(
      "UPDATE growth.referral_attributions SET current_revision = $2 WHERE id = $1",
      [row.id, revision],
    );
    await this.#attachEvidence(client, row.id, event, "CORRECTION");
    return { attributionId: row.id, resolution: "CORRECTED", revision };
  }

  async #setScope(client, platformId, businessId, sourceSystem) {
    await client.query("SELECT set_config('growth.platform_id', $1, true)",
      [platformId?.toLowerCase() ?? ""]);
    await client.query("SELECT set_config('growth.business_id', $1, true)",
      [businessId?.toLowerCase() ?? ""]);
    await client.query("SELECT set_config('growth.source_system', $1, true)", [sourceSystem ?? ""]);
  }
}
