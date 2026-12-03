import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ReferralAttributionError, isUuid } from "../referral/referralAttribution.js";

const sourceIdPattern = /^[a-z][a-z0-9-]{1,31}$/;
const noncePattern = /^[A-Za-z0-9_-]{43}$/;
const signaturePattern = /^[a-f0-9]{64}$/i;

export class GrowthSourceAuthenticationError extends Error {
  constructor() {
    super("Source authentication failed");
    this.name = "GrowthSourceAuthenticationError";
    this.code = "SOURCE_AUTHENTICATION_FAILED";
  }
}

export function signGrowthEventRequest(key, { method, path, sourceId, timestamp, nonce, body }) {
  const digest = createHash("sha256").update(body).digest("hex");
  const canonical = [method, path, sourceId, timestamp, nonce, digest].join("\n");
  return createHmac("sha256", key).update(canonical).digest("hex");
}

export function authenticateGrowthEventRequest({ headers, method, path, body, sources, now = Date.now() }) {
  const sourceId = headers["x-smartcore-source-id"];
  const timestamp = headers["x-smartcore-timestamp"];
  const nonce = headers["x-smartcore-nonce"];
  const signature = headers["x-smartcore-signature"];
  if (typeof sourceId !== "string" || !sourceIdPattern.test(sourceId)
    || typeof timestamp !== "string" || !/^\d{13}$/.test(timestamp)
    || Math.abs(now - Number(timestamp)) > 30_000
    || typeof nonce !== "string" || !noncePattern.test(nonce)
    || typeof signature !== "string" || !signaturePattern.test(signature)) {
    throw new GrowthSourceAuthenticationError();
  }
  const source = sources.get(sourceId);
  if (!source || !Buffer.isBuffer(source.key) || source.key.length !== 32) {
    throw new GrowthSourceAuthenticationError();
  }
  const expected = Buffer.from(signGrowthEventRequest(source.key, {
    method, path, sourceId, timestamp, nonce, body,
  }), "hex");
  const supplied = Buffer.from(signature, "hex");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new GrowthSourceAuthenticationError();
  }

  let event;
  try {
    event = JSON.parse(body.toString("utf8"));
  } catch {
    throw new ReferralAttributionError("Event payload is invalid", "INVALID_EVENT");
  }
  if (!event || typeof event !== "object" || Array.isArray(event)
    || event.sourceSystem !== source.sourceSystem
    || !isUuid(event.targetPlatformId)
    || event.targetPlatformId.toLowerCase() !== source.platformId.toLowerCase()) {
    throw new GrowthSourceAuthenticationError();
  }
  const businessId = event.eventType === "BUSINESS_REGISTERED" ? event.subjectId : event.targetBusinessId;
  if (source.sourceSystem === "BUSINESS" && !isUuid(businessId)) {
    throw new GrowthSourceAuthenticationError();
  }
  return Object.freeze({
    sourceSystem: source.sourceSystem,
    platformId: source.platformId.toLowerCase(),
    ...(source.sourceSystem === "BUSINESS" ? { businessId: businessId.toLowerCase() } : {}),
  });
}
