import { GrowthSourceAuthenticationError, authenticateGrowthEventRequest } from "./growthEventAuthentication.js";
import { ReferralAttributionError, isUuid } from "../referral/referralAttribution.js";

const routes = Object.freeze({
  "/internal/v1/platform-referrals/issue": "issue",
  "/internal/v1/platform-referrals/resolve": "resolve",
  "/internal/v1/platform-referrals/revoke": "revoke",
  "/internal/v1/platform-referrals/accept": "accept",
});

export function createPlatformReferralHandler({ sources, referrals, now = Date.now }) {
  if (!(sources instanceof Map) || typeof referrals?.issuePlatformReferral !== "function"
    || typeof referrals?.resolvePlatformReferral !== "function"
    || typeof referrals?.revokePlatformReferral !== "function"
    || typeof referrals?.acceptPlatformReferral !== "function") {
    throw new TypeError("Platform referral handler dependencies are required");
  }

  return async function handlePlatformReferral(request, response, body) {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    const operation = request.method === "POST" ? routes[request.url] : null;
    if (!operation) {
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
        path: request.url,
        body,
        sources,
        now: now(),
      });
      const command = JSON.parse(body.toString("utf8"));
      if (command.targetPlatformId !== principal.platformId
        || command.sourceSystem !== principal.sourceSystem) {
        throw new GrowthSourceAuthenticationError();
      }

      if (operation === "issue") {
        requireSource(principal, "GROWTH_REFERRAL");
        requireFields(command, ["sourceSystem", "targetPlatformId", "referrerPersonId", "lifetimeSeconds"]);
        if (!isUuid(command.referrerPersonId)
          || !Number.isInteger(command.lifetimeSeconds)) {
          throw new ReferralAttributionError("Platform referral issuance is invalid");
        }
        const result = await referrals.issuePlatformReferral({
          referrerPersonId: command.referrerPersonId,
          lifetimeSeconds: command.lifetimeSeconds,
        }, principal);
        response.writeHead(201, { "Content-Type": "application/json" })
          .end(JSON.stringify(result));
        return;
      }

      if (operation === "resolve") {
        requireSource(principal, "GROWTH_REFERRAL");
        requireFields(command, ["sourceSystem", "targetPlatformId", "token"]);
        const result = await referrals.resolvePlatformReferral({ token: command.token }, principal);
        response.writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(result));
        return;
      }

      if (operation === "revoke") {
        requireSource(principal, "GROWTH_REFERRAL");
        requireFields(command, ["sourceSystem", "targetPlatformId", "invitationId", "actorPersonId"]);
        const result = await referrals.revokePlatformReferral({
          invitationId: command.invitationId,
          actorPersonId: command.actorPersonId,
        }, principal);
        response.writeHead(result.duplicate ? 200 : 202, { "Content-Type": "application/json" })
          .end(JSON.stringify({ status: "revoked" }));
        return;
      }

      requireSource(principal, "IDENTITY");
      requireFields(command, [
        "sourceSystem", "targetPlatformId", "sourceEventId", "personId", "acceptedAt", "token",
      ]);
      if (!isUuid(command.personId) || !isUuid(command.sourceEventId)
        || typeof command.acceptedAt !== "string") {
        throw new ReferralAttributionError("Platform referral acceptance is invalid");
      }
      const result = await referrals.acceptPlatformReferral({
        token: command.token,
        personId: command.personId,
        sourceEventId: command.sourceEventId,
        acceptedAt: command.acceptedAt,
      }, principal);
      response.writeHead(result.duplicate ? 200 : 202, { "Content-Type": "application/json" })
        .end(JSON.stringify({ status: result.duplicate ? "duplicate" : "accepted" }));
    } catch (error) {
      if (!(error instanceof GrowthSourceAuthenticationError)
        && !(error instanceof ReferralAttributionError)
        && !(error instanceof SyntaxError)) throw error;
      let status = 400;
      let code = "INVALID_REFERRAL";
      if (error instanceof GrowthSourceAuthenticationError) {
        status = 401;
        code = "SOURCE_AUTHENTICATION_FAILED";
      } else if (error instanceof ReferralAttributionError
        && error.code === "REFERRAL_NOT_ACCEPTABLE") {
        status = 409;
        code = "REFERRAL_NOT_ACCEPTABLE";
      } else if (error instanceof ReferralAttributionError
        && error.code === "REFERRAL_NOT_FOUND") {
        status = 404;
        code = "REFERRAL_NOT_FOUND";
      }
      response.writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify({ error: { code } }));
    }
  };
}

function requireSource(principal, sourceSystem) {
  if (principal.sourceSystem !== sourceSystem) throw new GrowthSourceAuthenticationError();
}

function requireFields(value, allowed) {
  const keys = Object.keys(value);
  if (keys.length !== allowed.length || keys.some((key) => !allowed.includes(key))) {
    throw new ReferralAttributionError("Platform referral request shape is invalid");
  }
}
