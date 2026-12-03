import {
  authorizeReferralEvent,
  isUuid,
  normalizeReferralEvent,
  ReferralAttributionError,
} from "../referral/referralAttribution.js";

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
