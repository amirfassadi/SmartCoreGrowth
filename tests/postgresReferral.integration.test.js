import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { PostgresReferralAttributionRepository } from "../src/storage/postgresReferralAttributionRepository.js";
import { normalizeReferralEvent } from "../src/referral/referralAttribution.js";
import { ReferralAttributionService } from "../src/application/referralAttributionService.js";

const connectionString = process.env.GROWTH_TEST_DATABASE_URL;

function uuid() {
  return randomUUID();
}

function event(values) {
  return normalizeReferralEvent({
    schemaVersion: 1,
    sourceEventId: `${values.sourceSystem.toLowerCase()}-${uuid()}`,
    sourceInvitationId: null,
    sourceInvitationSystem: null,
    referrer: null,
    senderActorId: null,
    sponsorBusinessId: null,
    acquisitionMode: null,
    relationshipStatus: null,
    occurredAt: null,
    expiresAt: null,
    evidence: { source: "GROWTH_REFERRAL_INVITATION", reference: `test:${uuid()}` },
    ...values,
  });
}

function invitation({
  platformId, businessId = null, referrerId, sourceSystem, invitationId, createdAt, expiresAt,
  sponsorBusinessId = null, invitationPurpose = null,
}) {
  const contextType = businessId ? "BUSINESS_PERSON_INTRODUCTION" : "PLATFORM_PERSON_ACQUISITION";
  return event({
    schemaVersion: businessId ? 2 : 1,
    sourceSystem,
    eventType: "INVITATION_CREATED",
    contextType,
    subjectType: "PERSON",
    subjectId: null,
    targetPlatformId: platformId,
    targetBusinessId: businessId,
    sourceInvitationId: invitationId,
    sourceInvitationSystem: sourceSystem,
    invitationPurpose: businessId ? invitationPurpose ?? "CUSTOMER" : null,
    referrer: { type: "PERSON", id: referrerId },
    senderActorId: uuid(),
    sponsorBusinessId,
    occurredAt: createdAt,
    expiresAt,
    evidence: {
      source: sourceSystem === "BUSINESS" ? "BUSINESS_INVITATION_AUDIT" : "GROWTH_REFERRAL_INVITATION",
      reference: `invitation:${invitationId}`,
    },
  });
}

function acceptance({
  platformId, businessId = null, subjectId, sourceSystem, invitationId, occurredAt,
  relationshipStatus, invitationPurpose = null,
}) {
  const contextType = businessId ? "BUSINESS_PERSON_INTRODUCTION" : "PLATFORM_PERSON_ACQUISITION";
  return event({
    schemaVersion: businessId ? 2 : 1,
    sourceSystem,
    eventType: "INVITATION_ACCEPTED",
    contextType,
    subjectType: "PERSON",
    subjectId,
    targetPlatformId: platformId,
    targetBusinessId: businessId,
    sourceInvitationId: invitationId,
    sourceInvitationSystem: sourceSystem === "IDENTITY" ? "GROWTH_REFERRAL" : sourceSystem,
    invitationPurpose: businessId ? invitationPurpose ?? "CUSTOMER" : null,
    occurredAt,
    relationshipStatus,
    evidence: {
      source: sourceSystem === "IDENTITY" ? "IDENTITY_REGISTRATION_EVENT"
        : businessId ? "BUSINESS_INVITATION_AUDIT" : "GROWTH_REFERRAL_INVITATION",
      reference: `acceptance:${uuid()}`,
    },
  });
}

test("PostgreSQL attribution persistence, deduplication, races, lifecycle and tenant isolation", {
  skip: !connectionString,
}, async () => {
  const pool = new pg.Pool({ connectionString, max: 8 });
  try {
    const database = await pool.query("SELECT current_database() AS name");
    assert.equal(database.rows[0].name, "smartcore_growth_test",
      "integration tests must use the dedicated smartcore_growth_test database");
    const repository = new PostgresReferralAttributionRepository(pool);
    const service = new ReferralAttributionService({
      repository,
      authenticateSource: async (principal) => principal,
    });
    const platformId = uuid();
    const businessA = uuid();
    const businessB = uuid();
    const referrerId = uuid();
    const personId = uuid();
    const createdAt = new Date(Date.now() - 60_000).toISOString();
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const now = new Date().toISOString();

    const growthPrincipal = { sourceSystem: "GROWTH_REFERRAL", platformId };
    const identityPrincipal = { sourceSystem: "IDENTITY", platformId };
    const businessPrincipal = (id) => ({ sourceSystem: "BUSINESS", platformId, businessId: id });
    const referralPlatformId = uuid();
    const referralIssuer = { sourceSystem: "GROWTH_REFERRAL", platformId: referralPlatformId };
    const referralIdentity = { sourceSystem: "IDENTITY", platformId: referralPlatformId };
    const referralReferrerId = uuid();
    const referralPersonId = uuid();
    const issuedReferral = await service.issuePlatformReferral(
      { referrerPersonId: referralReferrerId, lifetimeSeconds: 3600 }, referralIssuer,
    );
    const resolvedReferral = await service.resolvePlatformReferral(
      { token: issuedReferral.token }, referralIssuer,
    );
    assert.equal(resolvedReferral.valid, true);
    assert.equal(Number.isFinite(Date.parse(resolvedReferral.expiresAt)), true);
    const referralAcceptedAt = new Date().toISOString();
    const referralAcceptance = await service.acceptPlatformReferral({
      token: issuedReferral.token,
      personId: referralPersonId,
      sourceEventId: uuid(),
      acceptedAt: referralAcceptedAt,
    }, referralIdentity);
    assert.equal(referralAcceptance.attribution.resolution, "PRIMARY");
    const repeatedReferralAcceptance = await service.acceptPlatformReferral({
      token: issuedReferral.token,
      personId: referralPersonId,
      sourceEventId: uuid(),
      acceptedAt: new Date().toISOString(),
    }, referralIdentity);
    assert.equal(repeatedReferralAcceptance.attribution.resolution, "DUPLICATE");
    await assert.rejects(service.acceptPlatformReferral({
      token: issuedReferral.token,
      personId: uuid(),
      sourceEventId: uuid(),
      acceptedAt: new Date().toISOString(),
    }, referralIdentity), (error) => error.code === "REFERRAL_NOT_ACCEPTABLE");
    assert.equal((await service.resolvePlatformReferral(
      { token: issuedReferral.token }, referralIssuer,
    )).valid, false);
    const platformInviteId = `growth-${uuid()}`;
    const platformInvite = invitation({
      platformId, referrerId, sourceSystem: "GROWTH_REFERRAL",
      invitationId: platformInviteId, createdAt, expiresAt,
    });
    await repository.record(platformInvite, growthPrincipal);
    const firstAcceptance = acceptance({
      platformId, subjectId: personId, sourceSystem: "IDENTITY",
      invitationId: platformInviteId, occurredAt: now,
    });
    const firstResult = await repository.record(firstAcceptance, identityPrincipal);
    assert.equal(firstResult.attribution.resolution, "PRIMARY");
    assert.equal((await repository.record(firstAcceptance, identityPrincipal)).duplicate, true);
    const registration = event({
      sourceSystem: "IDENTITY",
      eventType: "PERSON_REGISTERED",
      contextType: "PLATFORM_PERSON_ACQUISITION",
      subjectType: "PERSON",
      subjectId: personId,
      targetPlatformId: platformId,
      occurredAt: new Date(Date.now() - 10_000).toISOString(),
      evidence: { source: "IDENTITY_REGISTRATION_EVENT", reference: `registration:${uuid()}` },
    });
    await repository.record(registration, identityPrincipal);

    const competingInvitationId = `growth-competing-${uuid()}`;
    await repository.record(invitation({
      platformId, referrerId, sourceSystem: "GROWTH_REFERRAL",
      invitationId: competingInvitationId, createdAt, expiresAt,
    }), growthPrincipal);
    const competingAcceptance = acceptance({
      platformId, subjectId: personId, sourceSystem: "IDENTITY",
      invitationId: competingInvitationId, occurredAt: now,
    });
    assert.equal((await repository.record(competingAcceptance, identityPrincipal))
      .attribution.resolution, "COMPETING");

    const sequentialPersonId = uuid();
    const primaryReferrerId = uuid();
    const competingReferrerId = uuid();
    const primaryInvitationId = `growth-sequential-primary-${uuid()}`;
    const sequentialCompetingInvitationId = `growth-sequential-competing-${uuid()}`;
    for (const [invitationId, invitationReferrerId] of [
      [primaryInvitationId, primaryReferrerId],
      [sequentialCompetingInvitationId, competingReferrerId],
    ]) {
      await repository.record(invitation({
        platformId, referrerId: invitationReferrerId, sourceSystem: "GROWTH_REFERRAL",
        invitationId, createdAt, expiresAt,
      }), growthPrincipal);
    }
    const primaryAcceptance = acceptance({
      platformId, subjectId: sequentialPersonId, sourceSystem: "IDENTITY",
      invitationId: primaryInvitationId, occurredAt: now,
    });
    assert.equal((await repository.record(primaryAcceptance, identityPrincipal))
      .attribution.resolution, "PRIMARY");
    const competingSequentialAcceptance = acceptance({
      platformId, subjectId: sequentialPersonId, sourceSystem: "IDENTITY",
      invitationId: sequentialCompetingInvitationId, occurredAt: now,
    });
    assert.equal((await repository.record(competingSequentialAcceptance, identityPrincipal))
      .attribution.resolution, "COMPETING");
    const sequentialEvidenceClient = await pool.connect();
    let sequentialEvidence;
    try {
      await sequentialEvidenceClient.query("BEGIN READ ONLY");
      await sequentialEvidenceClient.query("SELECT set_config('growth.platform_id', $1, true)", [platformId]);
      await sequentialEvidenceClient.query("SELECT set_config('growth.business_id', $1, true)", [""]);
      sequentialEvidence = await sequentialEvidenceClient.query(
      `SELECT invitation.referrer_id AS invitation_referrer_id,
              invitation_event.resolution AS invitation_resolution,
              evidence.resolution AS evidence_resolution,
              revision.referrer_id AS current_referrer_id
       FROM growth.referral_invitation_events invitation_event
       JOIN growth.referral_attribution_evidence evidence
         ON evidence.source_system = invitation_event.source_system
        AND evidence.source_event_id = invitation_event.source_event_id
       JOIN growth.referral_attributions attribution
         ON attribution.id = evidence.attribution_id
       JOIN growth.referral_invitations invitation
         ON invitation.id = invitation_event.invitation_id
       JOIN growth.referral_attribution_revisions revision
         ON revision.attribution_id = attribution.id
        AND revision.revision = attribution.current_revision
       WHERE invitation_event.subject_id = $1
         AND invitation_event.event_type = 'INVITATION_ACCEPTED'
       ORDER BY invitation.referrer_id`,
        [sequentialPersonId],
      );
      await sequentialEvidenceClient.query("COMMIT");
    } catch (error) {
      await sequentialEvidenceClient.query("ROLLBACK");
      throw error;
    } finally {
      sequentialEvidenceClient.release();
    }
    const expectedSequentialEvidence = [
      {
        invitation_referrer_id: competingReferrerId,
        invitation_resolution: "CONFLICT",
        evidence_resolution: "COMPETING",
        current_referrer_id: primaryReferrerId,
      },
      {
        invitation_referrer_id: primaryReferrerId,
        invitation_resolution: "PRIMARY",
        evidence_resolution: "PRIMARY",
        current_referrer_id: primaryReferrerId,
      },
    ].sort((left, right) => left.invitation_referrer_id.localeCompare(right.invitation_referrer_id));
    assert.deepEqual(sequentialEvidence.rows, expectedSequentialEvidence);

    await assert.rejects(
      repository.record({ ...firstAcceptance, evidenceReference: "tampered-reference" }, identityPrincipal),
      (error) => error.code === "EVENT_ID_CONFLICT",
    );
    const replayWithAnotherSubject = acceptance({
      platformId, subjectId: uuid(), sourceSystem: "IDENTITY",
      invitationId: platformInviteId, occurredAt: now,
    });
    assert.equal((await repository.record(replayWithAnotherSubject, identityPrincipal)).attribution, null);

    const concurrentInvitationId = `growth-race-${uuid()}`;
    await repository.record(invitation({
      platformId, referrerId, sourceSystem: "GROWTH_REFERRAL",
      invitationId: concurrentInvitationId, createdAt, expiresAt,
    }), growthPrincipal);
    const concurrentAcceptances = [uuid(), uuid()].map((subjectId) => acceptance({
      platformId, subjectId, sourceSystem: "IDENTITY",
      invitationId: concurrentInvitationId, occurredAt: now,
    }));
    const concurrentResults = await Promise.all(concurrentAcceptances.map(
      (item) => repository.record(item, identityPrincipal),
    ));
    assert.equal(concurrentResults.filter((item) => item.attribution?.resolution === "PRIMARY").length, 1);
    assert.equal(concurrentResults.filter((item) => item.attribution === null).length, 1);

    const revokedInvitationId = `growth-revoked-${uuid()}`;
    await repository.record(invitation({
      platformId, referrerId, sourceSystem: "GROWTH_REFERRAL",
      invitationId: revokedInvitationId, createdAt, expiresAt,
    }), growthPrincipal);
    await repository.record(event({
      sourceSystem: "GROWTH_REFERRAL",
      eventType: "INVITATION_REVOKED",
      contextType: "PLATFORM_PERSON_ACQUISITION",
      subjectType: "PERSON",
      subjectId: null,
      targetPlatformId: platformId,
      sourceInvitationId: revokedInvitationId,
      sourceInvitationSystem: "GROWTH_REFERRAL",
      occurredAt: now,
      evidence: { source: "GROWTH_REFERRAL_INVITATION", reference: `revoke:${uuid()}` },
    }), growthPrincipal);
    const revokedAcceptance = acceptance({
      platformId, subjectId: uuid(), sourceSystem: "IDENTITY",
      invitationId: revokedInvitationId,
      occurredAt: new Date(Date.now() + 1_000).toISOString(),
    });
    assert.equal((await repository.record(revokedAcceptance, identityPrincipal)).attribution, null);

    const expiredInvitationId = `growth-expired-${uuid()}`;
    const expiredAt = new Date(new Date(now).getTime() - 1_000).toISOString();
    await repository.record(invitation({
      platformId, referrerId, sourceSystem: "GROWTH_REFERRAL",
      invitationId: expiredInvitationId,
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      expiresAt: expiredAt,
    }), growthPrincipal);
    await repository.record(event({
      sourceSystem: "GROWTH_REFERRAL",
      eventType: "INVITATION_EXPIRED",
      contextType: "PLATFORM_PERSON_ACQUISITION",
      subjectType: "PERSON",
      subjectId: null,
      targetPlatformId: platformId,
      sourceInvitationId: expiredInvitationId,
      sourceInvitationSystem: "GROWTH_REFERRAL",
      occurredAt: now,
      evidence: { source: "GROWTH_REFERRAL_INVITATION", reference: `expiry:${uuid()}` },
    }), growthPrincipal);
    const expiredAcceptance = acceptance({
      platformId, subjectId: uuid(), sourceSystem: "IDENTITY",
      invitationId: expiredInvitationId,
      occurredAt: new Date(Date.now() + 1_000).toISOString(),
    });
    assert.equal((await repository.record(expiredAcceptance, identityPrincipal)).attribution, null);

    const businessPerson = uuid();
    const businessInvitations = [
      { businessId: businessA, status: "PendingApproval" },
      { businessId: businessB, status: "Active" },
    ];
    for (const item of businessInvitations) {
      const invitationId = `business-${item.businessId}-${uuid()}`;
      await repository.record(invitation({
        platformId, businessId: item.businessId, referrerId,
        sourceSystem: "BUSINESS", invitationId, createdAt, expiresAt,
        sponsorBusinessId: item.businessId,
        invitationPurpose: item.status === "Active" ? "STAFF" : "CUSTOMER",
      }), businessPrincipal(item.businessId));
      const accepted = acceptance({
        platformId, businessId: item.businessId, subjectId: businessPerson,
        sourceSystem: "BUSINESS", invitationId, occurredAt: now,
        relationshipStatus: item.status,
        invitationPurpose: item.status === "Active" ? "STAFF" : "CUSTOMER",
      });
      assert.equal((await repository.record(accepted, businessPrincipal(item.businessId)))
        .attribution.resolution, "PRIMARY");
      if (item.businessId === businessA) {
        await repository.record(event({
          sourceSystem: "BUSINESS",
          eventType: "INTRODUCER_APPROVED",
          contextType: "BUSINESS_PERSON_INTRODUCTION",
          subjectType: "PERSON",
          subjectId: businessPerson,
          targetPlatformId: platformId,
          targetBusinessId: businessA,
          relationshipStatus: "Active",
          occurredAt: new Date(Date.now() + 2_000).toISOString(),
          evidence: { source: "BUSINESS_INTRODUCER_APPROVAL", reference: `approval:${uuid()}` },
        }), businessPrincipal(businessA));
      }
    }

    const historyA = await service.getBusinessHistory(
      businessA, businessPerson, businessPrincipal(businessA),
    );
    const historyB = await service.getBusinessHistory(
      businessB, businessPerson, businessPrincipal(businessB),
    );
    await assert.rejects(
      service.getBusinessHistory(businessB, businessPerson, businessPrincipal(businessA)),
      (error) => error.code === "SCOPE_FORBIDDEN",
    );
    assert.equal(historyA.invitations.length, 1);
    assert.equal(historyB.invitations.length, 1);
    assert.notEqual(historyA.invitations[0].sourceInvitationId, historyB.invitations[0].sourceInvitationId);
    assert.equal(historyA.attribution.revisions[0].relationship_status, "PendingApproval");
    assert.equal(historyB.attribution.revisions[0].relationship_status, "Active");
    assert.equal(historyA.invitations[0].sponsorBusinessId, businessA);
    assert.equal(historyA.attribution.evidence.some(
      (item) => item.fact_type === "INTRODUCER_APPROVED" && item.relationship_status === "Active",
    ), true);

    const scopedClient = await pool.connect();
    try {
      await scopedClient.query("BEGIN READ ONLY");
      await scopedClient.query("SELECT set_config('growth.platform_id', $1, true)", [platformId]);
      await scopedClient.query("SELECT set_config('growth.business_id', $1, true)", [businessA]);
      const visibleInvitations = await scopedClient.query(
        "SELECT source_invitation_id FROM growth.referral_invitations",
      );
      assert.equal(visibleInvitations.rowCount, 1);
      assert.equal(visibleInvitations.rows[0].source_invitation_id, historyA.invitations[0].sourceInvitationId);
      await scopedClient.query("COMMIT");
    } catch (error) {
      await scopedClient.query("ROLLBACK");
      throw error;
    } finally {
      scopedClient.release();
    }

    const stewardId = uuid();
    const directPersonId = uuid();
    const stewardRead = {
      sourceSystem: "GROWTH_STEWARD",
      platformId,
      actorId: stewardId,
      permissions: ["growth:attribution:read"],
    };
    const platformPersonHistory = await service.getPlatformHistory(
      platformId, "PERSON", personId, stewardRead,
    );
    assert.equal(platformPersonHistory.invitations.length, 2);
    assert.equal(platformPersonHistory.attribution.revisions.length, 1);
    assert.equal(platformPersonHistory.attribution.evidence.some(
      (item) => item.fact_type === "PERSON_REGISTERED",
    ), true);

    const outOfOrderInvitationId = `business-order-${uuid()}`;
    const outOfOrderPerson = uuid();
    const outOfOrderAcceptance = acceptance({
      platformId,
      businessId: businessA,
      subjectId: outOfOrderPerson,
      sourceSystem: "BUSINESS",
      invitationId: outOfOrderInvitationId,
      occurredAt: now,
      relationshipStatus: "PendingApproval",
      invitationPurpose: "CUSTOMER",
    });
    await assert.rejects(repository.record(outOfOrderAcceptance, businessPrincipal(businessA)),
      (error) => error.code === "INVITATION_NOT_FOUND");
    await repository.record(invitation({
      platformId,
      businessId: businessA,
      referrerId,
      sourceSystem: "BUSINESS",
      invitationId: outOfOrderInvitationId,
      createdAt,
      expiresAt,
      sponsorBusinessId: businessA,
      invitationPurpose: "CUSTOMER",
    }), businessPrincipal(businessA));
    assert.equal((await repository.record(outOfOrderAcceptance, businessPrincipal(businessA)))
      .attribution.resolution, "PRIMARY");

    const stewardWrite = {
      ...stewardRead,
      permissions: ["growth:attribution:write"],
    };
    const direct = event({
      sourceSystem: "GROWTH_STEWARD",
      eventType: "DIRECT_ACQUISITION_RECORDED",
      contextType: "PLATFORM_PERSON_ACQUISITION",
      subjectType: "PERSON",
      subjectId: directPersonId,
      targetPlatformId: platformId,
      acquisitionMode: "DIRECT",
      evidence: { source: "GROWTH_DIRECT_ACQUISITION", reference: `direct:${uuid()}` },
    });
    const directResult = await repository.record(direct, stewardWrite);
    const correction = event({
      sourceSystem: "GROWTH_STEWARD",
      eventType: "ATTRIBUTION_CORRECTED",
      contextType: "PLATFORM_PERSON_ACQUISITION",
      subjectType: "PERSON",
      subjectId: directPersonId,
      targetPlatformId: platformId,
      acquisitionMode: "UNKNOWN_LEGACY",
      correction: {
        attributionId: directResult.attribution.attributionId,
        actorId: stewardId,
        reason: "Source evidence was incomplete",
      },
      evidence: { source: "GROWTH_ATTRIBUTION_CORRECTION", reference: `correction:${uuid()}` },
    });
    await repository.record(correction, stewardWrite);
    const platformHistory = await service.getPlatformHistory(
      platformId, "PERSON", directPersonId,
      stewardRead,
    );
    assert.equal(platformHistory.attribution.revisions.length, 2);
    assert.equal(platformHistory.attribution.revisions[0].acquisition_mode, "DIRECT");
    assert.equal(platformHistory.attribution.revisions[1].acquisition_mode, "UNKNOWN_LEGACY");
    assert.equal(platformHistory.attribution.revisions[1].correction_reason, "Source evidence was incomplete");
  } finally {
    await pool.end();
  }
});
