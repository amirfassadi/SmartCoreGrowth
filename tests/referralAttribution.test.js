import test from "node:test";
import assert from "node:assert/strict";
import {
  authorizeReferralEvent,
  normalizeReferralEvent,
  referralEventDigest,
  ReferralAttributionError,
} from "../src/referral/referralAttribution.js";
import { ReferralAttributionService } from "../src/application/referralAttributionService.js";

const platformId = "10000000-0000-4000-8000-000000000001";
const businessId = "20000000-0000-4000-8000-000000000001";
const personId = "30000000-0000-4000-8000-000000000001";
const senderId = "40000000-0000-4000-8000-000000000001";

function event(overrides = {}) {
  return normalizeReferralEvent({
    schemaVersion: 1,
    sourceSystem: "GROWTH_REFERRAL",
    sourceEventId: "referral-event-1",
    eventType: "INVITATION_CREATED",
    contextType: "PLATFORM_PERSON_ACQUISITION",
    subjectType: "PERSON",
    subjectId: null,
    targetPlatformId: platformId,
    targetBusinessId: null,
    sourceInvitationId: "growth-invitation-1",
    sourceInvitationSystem: "GROWTH_REFERRAL",
    referrer: { type: "PERSON", id: personId },
    senderActorId: senderId,
    sponsorBusinessId: null,
    occurredAt: null,
    expiresAt: "2027-01-02T03:04:05Z",
    evidence: { source: "GROWTH_REFERRAL_INVITATION", reference: "invite:growth-invitation-1" },
    ...overrides,
  });
}

test("keeps the three attribution contexts and unknown occurrence dates explicit", () => {
  const platformInvite = event();
  const businessInvite = event({
    sourceSystem: "BUSINESS",
    sourceEventId: "business-event-1",
    contextType: "BUSINESS_PERSON_INTRODUCTION",
    targetBusinessId: businessId,
    sourceInvitationId: "business-invitation-1",
    sourceInvitationSystem: "BUSINESS",
    evidence: { source: "BUSINESS_INVITATION_AUDIT", reference: "invite:business-invitation-1" },
  });
  const businessAcquisition = event({
    sourceSystem: "GROWTH_STEWARD",
    sourceEventId: "business-acquisition-1",
    eventType: "DIRECT_ACQUISITION_RECORDED",
    contextType: "PLATFORM_BUSINESS_ACQUISITION",
    subjectType: "BUSINESS",
    subjectId: businessId,
    sourceInvitationId: null,
    sourceInvitationSystem: null,
    referrer: null,
    senderActorId: null,
    acquisitionMode: "DIRECT",
    expiresAt: null,
    evidence: { source: "GROWTH_DIRECT_ACQUISITION", reference: "review:direct-1" },
  });

  assert.equal(platformInvite.contextType, "PLATFORM_PERSON_ACQUISITION");
  assert.equal(businessInvite.contextType, "BUSINESS_PERSON_INTRODUCTION");
  assert.equal(businessAcquisition.contextType, "PLATFORM_BUSINESS_ACQUISITION");
  assert.equal(platformInvite.occurredAt, null);
});

test("rejects malformed times, missing accepted subjects, and unsupported source claims", () => {
  assert.throws(() => event({ occurredAt: "2027-02-31T12:00:00Z" }), ReferralAttributionError);
  assert.throws(() => event({
    eventType: "INVITATION_ACCEPTED",
    sourceSystem: "IDENTITY",
    sourceEventId: "accepted-event-1",
    sourceInvitationSystem: "GROWTH_REFERRAL",
    subjectId: null,
    occurredAt: "2026-12-03T12:00:00Z",
    expiresAt: null,
    referrer: null,
    senderActorId: null,
    evidence: { source: "IDENTITY_REGISTRATION_EVENT", reference: "identity-event:1" },
  }), /requires a stable subjectId/);

  const valid = event();
  assert.throws(() => authorizeReferralEvent(valid, {
    sourceSystem: "GROWTH_REFERRAL",
    platformId: "50000000-0000-4000-8000-000000000001",
  }), (error) => error.code === "SCOPE_FORBIDDEN");
  assert.throws(() => event({
    evidence: { source: "IDENTITY_REGISTRATION_EVENT", reference: "identity:forged" },
  }), /Evidence source does not match/);
  assert.throws(() => event({
    eventType: "INVITATION_ACCEPTED",
    sourceSystem: "IDENTITY",
    sourceEventId: "accepted-event-2",
    sourceInvitationSystem: "GROWTH_REFERRAL",
    subjectId: personId,
    occurredAt: "2026-12-03T12:00:00Z",
    expiresAt: null,
    referrer: null,
    senderActorId: null,
    relationshipStatus: "Active",
    evidence: { source: "IDENTITY_REGISTRATION_EVENT", reference: "identity:accepted" },
  }), /Only Business may report/);
});

test("compares offset timestamps without discarding microseconds", () => {
  const valid = event({
    occurredAt: "2026-12-03T12:00:00.000100+02:00",
    expiresAt: "2026-12-03T10:00:00.000200Z",
  });
  assert.equal(valid.expiresAt, "2026-12-03T10:00:00.000200Z");
  assert.throws(() => event({
    occurredAt: "2026-12-03T10:00:00.000200Z",
    expiresAt: "2026-12-03T12:00:00.000100+02:00",
  }), /expiry must follow/);
});

test("v2 Business invitation evidence requires and retains purpose", () => {
  const businessInvite = event({
    schemaVersion: 2,
    sourceSystem: "BUSINESS",
    sourceEventId: "business-purpose-event",
    contextType: "BUSINESS_PERSON_INTRODUCTION",
    targetBusinessId: businessId,
    sourceInvitationId: "business-purpose-invitation",
    sourceInvitationSystem: "BUSINESS",
    invitationPurpose: "CUSTOMER",
    occurredAt: "2026-12-03T12:00:00Z",
    evidence: { source: "BUSINESS_INVITATION_AUDIT", reference: "invite:business-purpose" },
  });
  assert.equal(businessInvite.invitationPurpose, "CUSTOMER");
  assert.throws(() => event({
    schemaVersion: 2,
    sourceSystem: "BUSINESS",
    sourceEventId: "business-purpose-missing",
    contextType: "BUSINESS_PERSON_INTRODUCTION",
    targetBusinessId: businessId,
    sourceInvitationId: "business-purpose-missing",
    sourceInvitationSystem: "BUSINESS",
    occurredAt: "2026-12-03T12:00:00Z",
    evidence: { source: "BUSINESS_INVITATION_AUDIT", reference: "invite:business-purpose-missing" },
  }), /must state invitationPurpose explicitly/);
});

test("authorizes sources only within their authenticated platform and business scopes", () => {
  const businessEvent = event({
    sourceSystem: "BUSINESS",
    sourceEventId: "business-event-2",
    contextType: "BUSINESS_PERSON_INTRODUCTION",
    targetBusinessId: businessId,
    sourceInvitationId: "business-invitation-2",
    sourceInvitationSystem: "BUSINESS",
    evidence: { source: "BUSINESS_INVITATION_AUDIT", reference: "invite:business-invitation-2" },
  });
  const principal = { sourceSystem: "BUSINESS", platformId, businessId };
  assert.equal(authorizeReferralEvent(businessEvent, principal), businessEvent);
  assert.throws(() => authorizeReferralEvent(businessEvent, {
    ...principal,
    businessId: "20000000-0000-4000-8000-000000000002",
  }), (error) => error.code === "SCOPE_FORBIDDEN");
});

test("event digests are stable and sensitive to evidence changes", () => {
  const first = event();
  const replay = event();
  const changedEvidence = event({
    evidence: { source: "GROWTH_REFERRAL_INVITATION", reference: "invite:other" },
  });
  assert.deepEqual(referralEventDigest(first), referralEventDigest(replay));
  assert.notDeepEqual(referralEventDigest(first), referralEventDigest(changedEvidence));
});

test("history queries require authenticated ownership scopes", async () => {
  const calls = [];
  const service = new ReferralAttributionService({
    repository: {
      record: async () => ({}),
      getBusinessHistory: async (...args) => { calls.push(args); return { attribution: null }; },
      getPlatformHistory: async (...args) => { calls.push(args); return { attribution: null }; },
    },
    authenticateSource: async (credentials) => credentials,
  });
  const businessPrincipal = { sourceSystem: "BUSINESS", platformId, businessId };
  await service.getBusinessHistory(businessId, personId, businessPrincipal);
  assert.equal(calls.length, 1);
  await assert.rejects(
    service.getBusinessHistory("20000000-0000-4000-8000-000000000002", personId, businessPrincipal),
    (error) => error.code === "SCOPE_FORBIDDEN",
  );
  await assert.rejects(
    service.getPlatformHistory(platformId, "PERSON", personId, {
      sourceSystem: "GROWTH_STEWARD", actorId: senderId,
      platformId: "10000000-0000-4000-8000-000000000002",
      permissions: ["growth:attribution:read"],
    }),
    (error) => error.code === "SCOPE_FORBIDDEN",
  );
});
