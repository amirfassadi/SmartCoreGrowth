import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  authorizeReferralEvent,
  isUuid,
  normalizeReferralEvent,
  ReferralAttributionError,
} from "../referral/referralAttribution.js";

function validToken(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === 32 && bytes.toString("base64url") === value;
}

export class ReferralAttributionService {
  constructor({ repository, authenticateSource }) {
    if (typeof repository?.record !== "function"
      || typeof repository?.getBusinessHistory !== "function"
      || typeof repository?.getPlatformHistory !== "function"
      || typeof authenticateSource !== "function") {
      throw new ReferralAttributionError("Referral repository contract is incomplete");
    }
    this.repository = repository;
    this.authenticateSource = authenticateSource;
  }

  async record(input, credentials) {
    const principal = await this.authenticateSource(credentials);
    const event = authorizeReferralEvent(normalizeReferralEvent(input), principal);
    return this.repository.record(event, principal);
  }

  async issuePlatformReferral({ referrerPersonId, lifetimeSeconds = 30 * 24 * 60 * 60 }, credentials) {
    const principal = await this.authenticateSource(credentials);
    if (!principal || principal.sourceSystem !== "GROWTH_REFERRAL"
      || !isUuid(principal.platformId) || !isUuid(referrerPersonId)
      || !Number.isInteger(lifetimeSeconds) || lifetimeSeconds < 60 || lifetimeSeconds > 90 * 24 * 60 * 60) {
      throw new ReferralAttributionError("Platform referral issuance is invalid", "SCOPE_FORBIDDEN");
    }

    const sourceInvitationId = `growth-${randomUUID()}`;
    const sourceEventId = randomUUID();
    const occurredAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + lifetimeSeconds * 1000).toISOString();
    const token = randomBytes(32).toString("base64url");
    const event = authorizeReferralEvent(normalizeReferralEvent({
      schemaVersion: 2,
      sourceSystem: "GROWTH_REFERRAL",
      sourceEventId,
      eventType: "INVITATION_CREATED",
      contextType: "PLATFORM_PERSON_ACQUISITION",
      subjectType: "PERSON",
      subjectId: null,
      targetPlatformId: principal.platformId,
      targetBusinessId: null,
      sourceInvitationId,
      sourceInvitationSystem: "GROWTH_REFERRAL",
      invitationPurpose: null,
      referrer: { type: "PERSON", id: referrerPersonId },
      senderActorId: referrerPersonId,
      sponsorBusinessId: null,
      acquisitionMode: null,
      relationshipStatus: null,
      occurredAt,
      expiresAt,
      evidence: {
        source: "GROWTH_REFERRAL_INVITATION",
        reference: `platform-invitation:${sourceInvitationId}`,
      },
    }), principal);

    await this.repository.record(event, principal, {
      issueTokenDigest: createHash("sha256").update(token, "utf8").digest(),
    });
    return { status: "issued", invitationId: sourceInvitationId, token, expiresAt };
  }

  async resolvePlatformReferral({ token }, credentials) {
    const principal = await this.authenticateSource(credentials);
    if (!principal || principal.sourceSystem !== "GROWTH_REFERRAL"
      || !isUuid(principal.platformId) || !validToken(token)) {
      return { valid: false };
    }
    const result = await this.repository.resolvePlatformReferralCapability(
      createHash("sha256").update(token, "utf8").digest(),
      principal.platformId,
    );
    return result ?? { valid: false };
  }

  async acceptPlatformReferral({ token, personId, sourceEventId, acceptedAt }, credentials) {
    const principal = await this.authenticateSource(credentials);
    if (!principal || principal.sourceSystem !== "IDENTITY"
      || !isUuid(principal.platformId) || !isUuid(personId)
      || typeof sourceEventId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sourceEventId)
      || !validToken(token)) {
      throw new ReferralAttributionError("Platform referral acceptance is invalid", "SCOPE_FORBIDDEN");
    }

    const event = authorizeReferralEvent(normalizeReferralEvent({
      schemaVersion: 2,
      sourceSystem: "IDENTITY",
      sourceEventId,
      eventType: "INVITATION_ACCEPTED",
      contextType: "PLATFORM_PERSON_ACQUISITION",
      subjectType: "PERSON",
      subjectId: personId,
      targetPlatformId: principal.platformId,
      targetBusinessId: null,
      sourceInvitationId: "pending-token-resolution",
      sourceInvitationSystem: "GROWTH_REFERRAL",
      invitationPurpose: null,
      referrer: null,
      senderActorId: null,
      sponsorBusinessId: null,
      acquisitionMode: null,
      relationshipStatus: null,
      occurredAt: acceptedAt,
      expiresAt: null,
      evidence: {
        source: "IDENTITY_REGISTRATION_EVENT",
        reference: `platform-referral-acceptance:${sourceEventId}`,
      },
    }), principal);

    return this.repository.acceptPlatformReferral(event, principal, {
      tokenDigest: createHash("sha256").update(token, "utf8").digest(),
    });
  }

  async revokePlatformReferral({ invitationId, actorPersonId }, credentials) {
    const principal = await this.authenticateSource(credentials);
    if (!principal || principal.sourceSystem !== "GROWTH_REFERRAL"
      || !isUuid(principal.platformId) || !isUuid(actorPersonId)
      || typeof invitationId !== "string" || !/^growth-[0-9a-f-]{36}$/i.test(invitationId)) {
      throw new ReferralAttributionError("Platform referral revocation is invalid", "SCOPE_FORBIDDEN");
    }
    const sourceEventId = randomUUID();
    const event = authorizeReferralEvent(normalizeReferralEvent({
      schemaVersion: 2,
      sourceSystem: "GROWTH_REFERRAL",
      sourceEventId,
      eventType: "INVITATION_REVOKED",
      contextType: "PLATFORM_PERSON_ACQUISITION",
      subjectType: "PERSON",
      subjectId: null,
      targetPlatformId: principal.platformId,
      targetBusinessId: null,
      sourceInvitationId: invitationId,
      sourceInvitationSystem: "GROWTH_REFERRAL",
      invitationPurpose: null,
      referrer: null,
      senderActorId: null,
      sponsorBusinessId: null,
      acquisitionMode: null,
      relationshipStatus: null,
      occurredAt: new Date().toISOString(),
      expiresAt: null,
      evidence: {
        source: "GROWTH_REFERRAL_INVITATION",
        reference: `platform-invitation-revoke:${sourceEventId}`,
      },
    }), principal);
    return this.repository.record(event, principal, { revokeActorId: actorPersonId });
  }

  async getBusinessHistory(businessId, personId, credentials) {
    const principal = await this.authenticateSource(credentials);
    if (!principal || principal.sourceSystem !== "BUSINESS"
      || !isUuid(principal.platformId) || !isUuid(principal.businessId)
      || !isUuid(businessId) || !isUuid(personId)
      || principal.businessId.toLowerCase() !== businessId.toLowerCase()) {
      throw new ReferralAttributionError("Business history is outside the authorized scope", "SCOPE_FORBIDDEN");
    }

    return this.repository.getBusinessHistory(businessId, personId, principal.platformId);
  }

  async getPlatformHistory(platformId, subjectType, subjectId, credentials) {
    const principal = await this.authenticateSource(credentials);
    if (!principal || principal.sourceSystem !== "GROWTH_STEWARD"
      || !isUuid(principal.actorId)
      || !isUuid(principal.platformId) || !isUuid(platformId)
      || principal.platformId.toLowerCase() !== platformId.toLowerCase()
      || principal.permissions?.includes("growth:attribution:read") !== true
      || !isUuid(subjectId) || !["PERSON", "BUSINESS"].includes(subjectType)) {
      throw new ReferralAttributionError("Platform attribution read permission is required", "SCOPE_FORBIDDEN");
    }
    return this.repository.getPlatformHistory(platformId, subjectType, subjectId);
  }
}
