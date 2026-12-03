import { GrowthSourceAuthenticationError, authenticateGrowthEventRequest } from "./growthEventAuthentication.js";
import { ReferralAttributionError } from "../referral/referralAttribution.js";

const path = "/internal/v1/referral-events";

export function createGrowthEventHandler({ recordEvent, sources, now = Date.now }) {
  if (typeof recordEvent !== "function" || !(sources instanceof Map)) {
    throw new TypeError("Growth event receiver dependencies are required");
  }

  return async function handleGrowthEvent(request, response, body) {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (request.method !== "POST" || request.url !== path) {
      response.setHeader("Allow", "POST");
      response.writeHead(404).end();
      return;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
      response.writeHead(415).end();
      return;
    }

    try {
      const principal = authenticateGrowthEventRequest({
        headers: request.headers,
        method: request.method,
        path,
        body,
        sources,
        now: now(),
      });
      const event = JSON.parse(body.toString("utf8"));
      const result = await recordEvent(event, principal);
      response.writeHead(result.duplicate ? 200 : 202, {
        "Content-Type": "application/json",
      }).end(JSON.stringify({ status: result.duplicate ? "duplicate" : "recorded" }));
    } catch (error) {
      if (!(error instanceof GrowthSourceAuthenticationError)
        && !(error instanceof ReferralAttributionError)) {
        throw error;
      }
      let status = 400;
      let code = "INVALID_EVENT";
      if (error instanceof GrowthSourceAuthenticationError) {
        status = 401;
        code = "SOURCE_AUTHENTICATION_FAILED";
      } else if (error instanceof ReferralAttributionError) {
        if (error.code === "INVITATION_NOT_FOUND") {
          status = 503;
          code = "SOURCE_EVENT_NOT_READY";
        } else if (["EVENT_ID_CONFLICT", "REFERRAL_CONFLICT", "INVITATION_SCOPE_MISMATCH"].includes(error.code)) {
          status = 409;
          code = "EVENT_CONFLICT";
        } else if (["SOURCE_NOT_AUTHORIZED", "SCOPE_FORBIDDEN"].includes(error.code)) {
          status = 403;
          code = "SOURCE_NOT_AUTHORIZED";
        }
      }
      response.writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify({ error: { code } }));
    }
  };
}

export { path as GROWTH_EVENT_PATH };
