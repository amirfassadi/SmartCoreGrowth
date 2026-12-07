import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createPlatformReferralHandler } from "../src/http/platformReferralHandler.js";
import { signGrowthEventRequest } from "../src/http/growthEventAuthentication.js";

test("private platform referral routes authenticate issuance, resolution, acceptance and revocation", async (t) => {
  const platformId = randomUUID();
  const referrerId = randomUUID();
  const personId = randomUUID();
  const bffKey = randomBytes(32);
  const identityKey = randomBytes(32);
  const sources = new Map([
    ["identity-bff", { sourceSystem: "GROWTH_REFERRAL", platformId, key: bffKey }],
    ["identity", { sourceSystem: "IDENTITY", platformId, key: identityKey }],
  ]);
  const calls = [];
  const referrals = {
    async issuePlatformReferral(input, principal) {
      calls.push(["issue", input, principal.sourceSystem]);
      return { status: "issued", invitationId: `growth-${randomUUID()}`, token: randomBytes(32).toString("base64url"), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    },
    async resolvePlatformReferral(input, principal) {
      calls.push(["resolve", input, principal.sourceSystem]);
      return { valid: input.token === "a".repeat(43) };
    },
    async revokePlatformReferral(input, principal) {
      calls.push(["revoke", input, principal.sourceSystem]);
      return { duplicate: false };
    },
    async acceptPlatformReferral(input, principal) {
      calls.push(["accept", input, principal.sourceSystem]);
      return { duplicate: false };
    },
  };
  const handle = createPlatformReferralHandler({ sources, referrals });
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => void handle(request, response, Buffer.concat(chunks)));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function send(path, payload, sourceId, key = sourceId === "identity" ? identityKey : bffKey) {
    const body = Buffer.from(JSON.stringify(payload));
    const timestamp = String(Date.now());
    const nonce = randomBytes(32).toString("base64url");
    const signature = signGrowthEventRequest(key, {
      method: "POST", path, sourceId, timestamp, nonce, body,
    });
    return fetch(new URL(path, origin), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-smartcore-source-id": sourceId,
        "x-smartcore-timestamp": timestamp,
        "x-smartcore-nonce": nonce,
        "x-smartcore-signature": signature,
      },
      body,
    });
  }

  const issued = await send("/internal/v1/platform-referrals/issue", {
    sourceSystem: "GROWTH_REFERRAL",
    targetPlatformId: platformId,
    referrerPersonId: referrerId,
    lifetimeSeconds: 86400,
  }, "identity-bff");
  assert.equal(issued.status, 201);
  const issuedBody = await issued.json();
  assert.equal(issuedBody.status, "issued");
  assert.match(issuedBody.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(JSON.stringify(issuedBody).includes(referrerId), false);

  const resolved = await send("/internal/v1/platform-referrals/resolve", {
    sourceSystem: "GROWTH_REFERRAL",
    targetPlatformId: platformId,
    token: "a".repeat(43),
  }, "identity-bff");
  assert.deepEqual(await resolved.json(), { valid: true });

  const acceptedEventId = randomUUID();
  const accepted = await send("/internal/v1/platform-referrals/accept", {
    sourceSystem: "IDENTITY",
    targetPlatformId: platformId,
    sourceEventId: acceptedEventId,
    personId,
    acceptedAt: new Date().toISOString(),
    token: issuedBody.token,
  }, "identity");
  assert.equal(accepted.status, 202);

  const revoked = await send("/internal/v1/platform-referrals/revoke", {
    sourceSystem: "GROWTH_REFERRAL",
    targetPlatformId: platformId,
    invitationId: issuedBody.invitationId,
    actorPersonId: referrerId,
  }, "identity-bff");
  assert.equal(revoked.status, 202);

  const wrongSource = await send("/internal/v1/platform-referrals/accept", {
    sourceSystem: "IDENTITY",
    targetPlatformId: randomUUID(),
    sourceEventId: randomUUID(),
    personId,
    acceptedAt: new Date().toISOString(),
    token: issuedBody.token,
  }, "identity");
  assert.equal(wrongSource.status, 401);
  assert.deepEqual(calls.map(([name]) => name), ["issue", "resolve", "accept", "revoke"]);
  assert.equal(calls[2][1].personId, personId);
  assert.equal(calls[2][2], "IDENTITY");
});
