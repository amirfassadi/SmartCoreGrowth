import { createHash } from "node:crypto";

export const REFERRAL_CONTEXTS = Object.freeze([
  "PLATFORM_PERSON_ACQUISITION",
  "BUSINESS_PERSON_INTRODUCTION",
  "PLATFORM_BUSINESS_ACQUISITION",
]);

export const REFERRAL_EVENT_TYPES = Object.freeze([
  "INVITATION_CREATED",
  "INVITATION_ACCEPTED",
  "INVITATION_REVOKED",
  "INVITATION_EXPIRED",
  "PERSON_REGISTERED",
  "BUSINESS_REGISTERED",
  "BUSINESS_RELATIONSHIP_ESTABLISHED",
  "INTRODUCER_APPROVED",
  "DIRECT_ACQUISITION_RECORDED",
  "LEGACY_ATTRIBUTION_IMPORTED",
  "ATTRIBUTION_CORRECTED",
]);

export class ReferralAttributionError extends Error {
  constructor(message, code = "INVALID_REFERRAL_EVENT") {
    super(message);
    this.name = "ReferralAttributionError";
    this.code = code;
  }
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const referencePattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const evidenceSources = new Set([
  "IDENTITY_REGISTRATION_EVENT",
  "BUSINESS_INVITATION_AUDIT",
  "BUSINESS_RELATIONSHIP_RECORD",
  "BUSINESS_INTRODUCER_APPROVAL",
  "BUSINESS_PROVISIONING_AUDIT",
  "GROWTH_REFERRAL_INVITATION",
  "GROWTH_DIRECT_ACQUISITION",
  "GROWTH_ATTRIBUTION_CORRECTION",
  "LEGACY_IOT_PERSON",
  "LEGACY_IMPORT_MANIFEST",
]);
const INVITATION_EVENT_TYPES = new Set([
  "INVITATION_CREATED", "INVITATION_ACCEPTED", "INVITATION_REVOKED", "INVITATION_EXPIRED",
]);
const sourcePermissions = Object.freeze({
  IDENTITY: new Set(["PERSON_REGISTERED", "INVITATION_ACCEPTED"]),
  BUSINESS: new Set([
    "INVITATION_CREATED", "INVITATION_ACCEPTED", "INVITATION_REVOKED", "INVITATION_EXPIRED",
    "BUSINESS_REGISTERED", "BUSINESS_RELATIONSHIP_ESTABLISHED", "INTRODUCER_APPROVED",
  ]),
  GROWTH_REFERRAL: new Set(["INVITATION_CREATED", "INVITATION_REVOKED", "INVITATION_EXPIRED"]),
  GROWTH_STEWARD: new Set(["DIRECT_ACQUISITION_RECORDED", "ATTRIBUTION_CORRECTED"]),
  LEGACY_IMPORTER: new Set(["LEGACY_ATTRIBUTION_IMPORTED"]),
});
const evidenceSourcesByEvent = Object.freeze({
  IDENTITY: Object.freeze({
    PERSON_REGISTERED: new Set(["IDENTITY_REGISTRATION_EVENT"]),
    INVITATION_ACCEPTED: new Set(["IDENTITY_REGISTRATION_EVENT"]),
  }),
  BUSINESS: Object.freeze({
    INVITATION_CREATED: new Set(["BUSINESS_INVITATION_AUDIT"]),
    INVITATION_ACCEPTED: new Set(["BUSINESS_INVITATION_AUDIT"]),
    INVITATION_REVOKED: new Set(["BUSINESS_INVITATION_AUDIT"]),
    INVITATION_EXPIRED: new Set(["BUSINESS_INVITATION_AUDIT"]),
    BUSINESS_REGISTERED: new Set(["BUSINESS_PROVISIONING_AUDIT"]),
    BUSINESS_RELATIONSHIP_ESTABLISHED: new Set(["BUSINESS_RELATIONSHIP_RECORD"]),
    INTRODUCER_APPROVED: new Set(["BUSINESS_INTRODUCER_APPROVAL"]),
  }),
  GROWTH_REFERRAL: Object.freeze({
    INVITATION_CREATED: new Set(["GROWTH_REFERRAL_INVITATION"]),
    INVITATION_REVOKED: new Set(["GROWTH_REFERRAL_INVITATION"]),
    INVITATION_EXPIRED: new Set(["GROWTH_REFERRAL_INVITATION"]),
  }),
  GROWTH_STEWARD: Object.freeze({
    DIRECT_ACQUISITION_RECORDED: new Set(["GROWTH_DIRECT_ACQUISITION"]),
    ATTRIBUTION_CORRECTED: new Set(["GROWTH_ATTRIBUTION_CORRECTION"]),
  }),
  LEGACY_IMPORTER: Object.freeze({
    LEGACY_ATTRIBUTION_IMPORTED: new Set(["LEGACY_IOT_PERSON", "LEGACY_IMPORT_MANIFEST"]),
  }),
});

export function isUuid(value) {
  return typeof value === "string" && uuidPattern.test(value);
}

function optionalUuid(value, field) {
  if (value === undefined || value === null) return null;
  if (!isUuid(value)) throw new ReferralAttributionError(`${field} must be a UUID`);
  return value.toLowerCase();
}

function requiredUuid(value, field) {
  const result = optionalUuid(value, field);
  if (!result) throw new ReferralAttributionError(`${field} is required`);
  return result;
}

function principalHasBusiness(principal, businessId) {
  return Array.isArray(principal.businessIds)
    && principal.businessIds.some((id) => isUuid(id) && id.toLowerCase() === businessId);
}

function normalizeOccurredAt(value) {
  if (value === undefined || value === null) return null;
  const match = typeof value === "string"
    ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value)
    : null;
  if (!match) {
    throw new ReferralAttributionError("occurredAt must be an explicit ISO-8601 timestamp or null");
  }
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , , offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const offsetHour = Number(offsetHourText ?? 0);
  const offsetMinute = Number(offsetMinuteText ?? 0);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > monthDays[month - 1]
    || hour > 23 || minute > 59 || second > 59
    || offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) {
    throw new ReferralAttributionError("occurredAt is invalid");
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new ReferralAttributionError("occurredAt is invalid");
  return value;
}

function timestampEpochMicros(value) {
  const [, yearText, monthText, dayText, hourText, minuteText, secondText,
    fractionText, zone, sign, offsetHourText, offsetMinuteText] =
      /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  const date = new Date(0);
  date.setUTCFullYear(Number(yearText), Number(monthText) - 1, Number(dayText));
  date.setUTCHours(Number(hourText), Number(minuteText), Number(secondText), 0);
  const offsetMinutes = zone === "Z" ? 0
    : (Number(offsetHourText) * 60 + Number(offsetMinuteText)) * (sign === "+" ? 1 : -1);
  const fraction = BigInt((fractionText ?? "").padEnd(6, "0") || "0");
  return BigInt(date.getTime()) * 1000n + fraction - BigInt(offsetMinutes) * 60_000_000n;
}

function normalizeReferrer(value) {
  if (value === undefined || value === null) return null;
  if (!value || !["PERSON", "BUSINESS"].includes(value.type)) {
    throw new ReferralAttributionError("referrer type must be PERSON or BUSINESS");
  }
  return Object.freeze({ type: value.type, id: requiredUuid(value.id, "referrer.id") });
}

function targetSubjectType(contextType) {
  return contextType === "PLATFORM_BUSINESS_ACQUISITION" ? "BUSINESS" : "PERSON";
}

function validateContext(event) {
  if (!REFERRAL_CONTEXTS.includes(event.contextType)) {
    throw new ReferralAttributionError("Unsupported referral context");
  }
  const expectedSubjectType = targetSubjectType(event.contextType);
  if (event.subjectType !== expectedSubjectType) {
    throw new ReferralAttributionError("Subject type does not match referral context");
  }
  if (event.contextType === "BUSINESS_PERSON_INTRODUCTION") {
    if (!event.targetBusinessId) throw new ReferralAttributionError("Business introduction requires targetBusinessId");
  } else if (event.targetBusinessId) {
    throw new ReferralAttributionError("Platform acquisition cannot target a Business");
  }
}

export function normalizeReferralEvent(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ReferralAttributionError("Referral event is required");
  }
  const event = {
    schemaVersion: input.schemaVersion,
    sourceSystem: input.sourceSystem,
    sourceEventId: input.sourceEventId,
    eventType: input.eventType,
    contextType: input.contextType,
    subjectType: input.subjectType,
    subjectId: optionalUuid(input.subjectId, "subjectId"),
    targetPlatformId: requiredUuid(input.targetPlatformId, "targetPlatformId"),
    targetBusinessId: optionalUuid(input.targetBusinessId, "targetBusinessId"),
    sourceInvitationId: input.sourceInvitationId ?? null,
    sourceInvitationSystem: input.sourceInvitationSystem
      ?? (input.eventType === "INVITATION_CREATED" ? input.sourceSystem : null),
    invitationPurpose: input.invitationPurpose ?? null,
    referrer: normalizeReferrer(input.referrer),
    senderActorId: optionalUuid(input.senderActorId, "senderActorId"),
    sponsorBusinessId: optionalUuid(input.sponsorBusinessId, "sponsorBusinessId"),
    acquisitionMode: input.acquisitionMode ?? null,
    relationshipStatus: input.relationshipStatus ?? null,
    occurredAt: normalizeOccurredAt(input.occurredAt),
    expiresAt: normalizeOccurredAt(input.expiresAt),
    evidenceSource: input.evidence?.source,
    evidenceReference: input.evidence?.reference,
    correction: input.correction ? {
      attributionId: optionalUuid(input.correction.attributionId, "correction.attributionId"),
      actorId: optionalUuid(input.correction.actorId, "correction.actorId"),
      reason: typeof input.correction.reason === "string" ? input.correction.reason.trim() : input.correction.reason,
    } : null,
  };
  if (![1, 2].includes(event.schemaVersion) || !Object.hasOwn(sourcePermissions, event.sourceSystem)
    || typeof event.sourceEventId !== "string" || !referencePattern.test(event.sourceEventId)
    || !REFERRAL_EVENT_TYPES.includes(event.eventType)) {
    throw new ReferralAttributionError("Referral event version, source or identity is invalid");
  }
  if (event.schemaVersion === 2 && !Object.hasOwn(input, "invitationPurpose")) {
    throw new ReferralAttributionError("Version 2 events must state invitationPurpose explicitly");
  }
  if (event.invitationPurpose !== null
    && !["CUSTOMER", "STAFF"].includes(event.invitationPurpose)) {
    throw new ReferralAttributionError("Invitation purpose is invalid");
  }
  if (!INVITATION_EVENT_TYPES.has(event.eventType) && event.invitationPurpose !== null) {
    throw new ReferralAttributionError("Only invitation lifecycle events may carry an invitation purpose");
  }
  validateContext(event);
  if (event.subjectId === null && !INVITATION_EVENT_TYPES.has(event.eventType)) {
    throw new ReferralAttributionError("A stable subjectId is required for this event");
  }
  if (event.eventType === "INVITATION_ACCEPTED" && event.subjectId === null) {
    throw new ReferralAttributionError("Invitation acceptance requires a stable subjectId");
  }
  if (event.sourceInvitationId !== null
    && (typeof event.sourceInvitationId !== "string" || !referencePattern.test(event.sourceInvitationId))) {
    throw new ReferralAttributionError("sourceInvitationId is invalid");
  }
  if (event.sourceInvitationSystem !== null
    && !Object.hasOwn(sourcePermissions, event.sourceInvitationSystem)) {
    throw new ReferralAttributionError("sourceInvitationSystem is invalid");
  }
  if (!evidenceSources.has(event.evidenceSource)
    || typeof event.evidenceReference !== "string" || !referencePattern.test(event.evidenceReference)) {
    throw new ReferralAttributionError("Independent source evidence is required");
  }
  if (event.relationshipStatus !== null
    && !["PendingApproval", "Active", "Rejected", "Suspended"].includes(event.relationshipStatus)) {
    throw new ReferralAttributionError("Relationship status is invalid");
  }
  if (event.relationshipStatus !== null
    && (event.sourceSystem !== "BUSINESS"
      || event.contextType !== "BUSINESS_PERSON_INTRODUCTION"
      || !["INVITATION_ACCEPTED", "BUSINESS_RELATIONSHIP_ESTABLISHED", "INTRODUCER_APPROVED"]
        .includes(event.eventType))) {
    throw new ReferralAttributionError("Only Business may report a business relationship status");
  }
  if (!evidenceSourcesByEvent[event.sourceSystem]?.[event.eventType]?.has(event.evidenceSource)) {
    throw new ReferralAttributionError("Evidence source does not match the authenticated event owner");
  }
  if (event.eventType === "INVITATION_CREATED") {
    if (!event.sourceInvitationId || !event.referrer || !event.senderActorId || !event.expiresAt) {
      throw new ReferralAttributionError("Invitation source, referrer, sender and expiry are required");
    }
    if (event.occurredAt
      && timestampEpochMicros(event.expiresAt) <= timestampEpochMicros(event.occurredAt)) {
      throw new ReferralAttributionError("Invitation expiry must follow its creation time");
    }
    if (event.sourceInvitationSystem && event.sourceInvitationSystem !== event.sourceSystem) {
      throw new ReferralAttributionError("Invitation source system must match its creator");
    }
    if (event.contextType === "BUSINESS_PERSON_INTRODUCTION" && event.sourceSystem !== "BUSINESS") {
      throw new ReferralAttributionError("Business introduction invitations must originate from Business");
    }
    if (event.contextType !== "BUSINESS_PERSON_INTRODUCTION" && event.sourceSystem !== "GROWTH_REFERRAL") {
      throw new ReferralAttributionError("Platform acquisition invitations must originate from Growth");
    }
  }
  if (INVITATION_EVENT_TYPES.has(event.eventType)) {
    if (event.schemaVersion === 2
      && ((event.contextType === "BUSINESS_PERSON_INTRODUCTION") !== (event.invitationPurpose !== null))) {
      throw new ReferralAttributionError("Version 2 invitation purpose must match the Business invitation context");
    }
    if (event.contextType !== "BUSINESS_PERSON_INTRODUCTION" && event.invitationPurpose !== null) {
      throw new ReferralAttributionError("Platform invitations cannot have a Business purpose");
    }
    if (event.eventType === "INVITATION_EXPIRED" && !event.occurredAt) {
      throw new ReferralAttributionError("Invitation expiry evidence requires its source occurrence time");
    }
    const expectedSource = event.sourceSystem;
    if (!event.sourceInvitationId || event.sourceInvitationSystem !== expectedSource
      && !(event.eventType === "INVITATION_ACCEPTED" && event.sourceSystem === "IDENTITY"
        && event.sourceInvitationSystem === "GROWTH_REFERRAL")) {
      throw new ReferralAttributionError("Invitation lifecycle evidence must identify its source invitation system");
    }
    if (event.eventType === "INVITATION_ACCEPTED" && (event.referrer || event.senderActorId
      || event.sponsorBusinessId || event.expiresAt)) {
      throw new ReferralAttributionError("Acceptance must derive referral parties from the stored invitation");
    }
    if (event.eventType !== "INVITATION_CREATED" && !event.occurredAt) {
      throw new ReferralAttributionError("Invitation lifecycle evidence requires its source occurrence time");
    }
    if (event.sourceSystem === "IDENTITY" && event.contextType !== "PLATFORM_PERSON_ACQUISITION") {
      throw new ReferralAttributionError("Identity acceptance evidence is limited to platform Person acquisition");
    }
    if (event.sourceSystem === "GROWTH_REFERRAL" && event.contextType === "BUSINESS_PERSON_INTRODUCTION") {
      throw new ReferralAttributionError("Growth cannot report Business membership invitation events");
    }
    if (event.sourceSystem === "BUSINESS" && event.contextType !== "BUSINESS_PERSON_INTRODUCTION") {
      throw new ReferralAttributionError("Business invitation events require a Business introduction context");
    }
  }
  if (event.eventType === "DIRECT_ACQUISITION_RECORDED") {
    if (event.sourceSystem !== "GROWTH_STEWARD" || event.acquisitionMode !== "DIRECT"
      || event.referrer || event.sourceInvitationId || event.senderActorId || event.sponsorBusinessId) {
      throw new ReferralAttributionError("Direct attribution requires the Growth steward boundary");
    }
  } else if (event.eventType === "LEGACY_ATTRIBUTION_IMPORTED") {
    if (event.sourceSystem !== "LEGACY_IMPORTER" || event.acquisitionMode !== "UNKNOWN_LEGACY") {
      throw new ReferralAttributionError("Legacy attribution must remain explicitly unknown");
    }
  } else if (event.eventType === "ATTRIBUTION_CORRECTED") {
    if (event.sourceSystem !== "GROWTH_STEWARD" || !event.correction
      || !isUuid(event.correction.attributionId) || !isUuid(event.correction.actorId)
      || typeof event.correction.reason !== "string" || !event.correction.reason.trim()
      || event.correction.reason.length > 500) {
      throw new ReferralAttributionError("An authorized, reasoned attribution correction is required");
    }
    if (!["DIRECT", "REFERRED", "UNKNOWN_LEGACY"].includes(event.acquisitionMode)) {
      throw new ReferralAttributionError("Corrected acquisition mode is invalid");
    }
    if (event.acquisitionMode === "REFERRED" && !event.referrer) {
      throw new ReferralAttributionError("A referred correction requires a referrer");
    }
    if (event.acquisitionMode === "REFERRED"
      && (!event.sourceInvitationId || !event.sourceInvitationSystem)) {
      throw new ReferralAttributionError("A referred correction must identify its source invitation");
    }
    if (event.acquisitionMode === "DIRECT"
      && (event.referrer || event.sourceInvitationId || event.senderActorId || event.sponsorBusinessId)) {
      throw new ReferralAttributionError("A direct correction cannot claim invitation evidence");
    }
  }
  if (event.eventType === "INTRODUCER_APPROVED"
    && (event.sourceSystem !== "BUSINESS" || event.contextType !== "BUSINESS_PERSON_INTRODUCTION")) {
    throw new ReferralAttributionError("Only Business may report a business introducer approval");
  }
  return Object.freeze(event);
}

export function authorizeReferralEvent(event, principal) {
  if (!principal || principal.sourceSystem !== event.sourceSystem
    || !sourcePermissions[event.sourceSystem]?.has(event.eventType)) {
    throw new ReferralAttributionError("Source is not authorized for this referral event", "SOURCE_NOT_AUTHORIZED");
  }
  if (!isUuid(principal.platformId) || event.targetPlatformId !== principal.platformId.toLowerCase()) {
    throw new ReferralAttributionError("Referral event is outside the authenticated platform scope", "SCOPE_FORBIDDEN");
  }
  if (event.sourceSystem === "BUSINESS"
    && (!isUuid(principal.businessId)
      || (event.eventType === "BUSINESS_REGISTERED"
        ? event.subjectId !== principal.businessId.toLowerCase()
        : event.targetBusinessId !== principal.businessId.toLowerCase()))) {
    throw new ReferralAttributionError("Business source is outside its authorized scope", "SCOPE_FORBIDDEN");
  }
  if (event.sourceSystem === "IDENTITY"
    && ((event.eventType === "PERSON_REGISTERED" || event.eventType === "INVITATION_ACCEPTED")
      && (event.contextType !== "PLATFORM_PERSON_ACQUISITION" || event.targetBusinessId !== null))) {
    throw new ReferralAttributionError("Identity source may report only platform Person evidence", "SCOPE_FORBIDDEN");
  }
  if (event.sourceSystem === "GROWTH_REFERRAL"
    && event.contextType === "BUSINESS_PERSON_INTRODUCTION") {
    throw new ReferralAttributionError("Growth referral source cannot cross into Business invitation scope", "SCOPE_FORBIDDEN");
  }
  if (event.sourceSystem === "GROWTH_STEWARD"
    && (!isUuid(principal.actorId) || principal.permissions?.includes("growth:attribution:write") !== true)) {
    throw new ReferralAttributionError("Growth stewardship permission is required", "SCOPE_FORBIDDEN");
  }
  if (event.targetBusinessId && event.sourceSystem !== "BUSINESS"
    && !principalHasBusiness(principal, event.targetBusinessId)) {
    throw new ReferralAttributionError("Business attribution is outside the authenticated scope", "SCOPE_FORBIDDEN");
  }
  if (event.eventType === "ATTRIBUTION_CORRECTED"
    && event.correction.actorId.toLowerCase() !== principal.actorId.toLowerCase()) {
    throw new ReferralAttributionError("Correction actor must match the authenticated steward", "SCOPE_FORBIDDEN");
  }
  if (event.sourceSystem === "LEGACY_IMPORTER"
    && (!isUuid(principal.actorId) || principal.permissions?.includes("growth:legacy:import") !== true
      || event.acquisitionMode !== "UNKNOWN_LEGACY")) {
    throw new ReferralAttributionError("Legacy import permission is required", "SCOPE_FORBIDDEN");
  }
  return event;
}

export function referralEventDigest(event) {
  const payload = JSON.stringify({
    schemaVersion: event.schemaVersion,
    sourceSystem: event.sourceSystem,
    sourceEventId: event.sourceEventId,
    eventType: event.eventType,
    contextType: event.contextType,
    subjectType: event.subjectType,
    subjectId: event.subjectId,
    targetPlatformId: event.targetPlatformId,
    targetBusinessId: event.targetBusinessId,
    sourceInvitationId: event.sourceInvitationId,
    sourceInvitationSystem: event.sourceInvitationSystem,
    invitationPurpose: event.invitationPurpose,
    referrer: event.referrer,
    senderActorId: event.senderActorId,
    sponsorBusinessId: event.sponsorBusinessId,
    acquisitionMode: event.acquisitionMode,
    relationshipStatus: event.relationshipStatus,
    occurredAt: event.occurredAt,
    expiresAt: event.expiresAt,
    evidenceSource: event.evidenceSource,
    evidenceReference: event.evidenceReference,
    correction: event.correction,
  });
  return createHash("sha256").update(payload).digest();
}

