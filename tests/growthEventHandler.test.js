import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { ReferralAttributionService } from "../src/application/referralAttributionService.js";
import { ReferralAttributionError } from "../src/referral/referralAttribution.js";
import { createGrowthEventHandler, GROWTH_EVENT_PATH } from "../src/http/growthEventHandler.js";
import { signGrowthEventRequest } from "../src/http/growthEventAuthentication.js";

const uuid = () => randomUUID();

test("Growth HTTP ingress authenticates source identity and keeps event retries idempotent", async (t) => {
  const platformId = uuid();
  const businessId = uuid();
  const identityKey = randomBytes(32);
  const businessKey = randomBytes(32);
  const sources = new Map([
    ["identity", { sourceSystem: "IDENTITY", platformId, key: identityKey }],
    ["business", { sourceSystem: "BUSINESS", platformId, key: businessKey }],
  ]);
  const accepted = new Set();
  const createdInvitations = new Set();
  const repository = {
    async record(event, principal) {
      assert.equal(principal.sourceSystem, event.sourceSystem);
      assert.equal(principal.platformId, platformId);
      assert.equal(principal.businessId, businessId);
      if (event.eventType === "INVITATION_ACCEPTED"
        && !createdInvitations.has(event.sourceInvitationId)) {
        throw new ReferralAttributionError("Invitation source evidence is missing", "INVITATION_NOT_FOUND");
      }
      const key = `${event.sourceSystem}:${event.sourceEventId}`;
      const duplicate = accepted.has(key);
      accepted.add(key);
      if (event.eventType === "INVITATION_CREATED") createdInvitations.add(event.sourceInvitationId);
      return { duplicate, attribution: null };
    },
    async getBusinessHistory() {},
    async getPlatformHistory() {},
  };
  const service = new ReferralAttributionService({
    repository,
    authenticateSource: async (principal) => principal,
  });
  const handle = createGrowthEventHandler({
    sources,
    recordEvent: (event, principal) => service.record(event, principal),
  });
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => void handle(request, response, Buffer.concat(chunks)));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const event = {
    schemaVersion: 2,
    sourceSystem: "BUSINESS",
    sourceEventId: uuid(),
    eventType: "INVITATION_CREATED",
    contextType: "BUSINESS_PERSON_INTRODUCTION",
    subjectType: "PERSON",
    subjectId: null,
    targetPlatformId: platformId,
    targetBusinessId: businessId,
    sourceInvitationId: uuid(),
    sourceInvitationSystem: "BUSINESS",
    invitationPurpose: "CUSTOMER",
    referrer: { type: "PERSON", id: uuid() },
    senderActorId: uuid(),
    sponsorBusinessId: businessId,
    acquisitionMode: null,
    relationshipStatus: null,
    occurredAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    evidence: { source: "BUSINESS_INVITATION_AUDIT", reference: "invitation:unit-test" },
    correction: null,
  };
  const rawBody = Buffer.from(JSON.stringify(event));
  async function send({ body = rawBody, signedBody = body, sourceId = "business", key = businessKey } = {}) {
    const timestamp = String(Date.now());
    const nonce = randomBytes(32).toString("base64url");
    const signature = signGrowthEventRequest(key, {
      method: "POST",
      path: GROWTH_EVENT_PATH,
      sourceId,
      timestamp,
      nonce,
      body: signedBody,
    });
    return fetch(new URL(GROWTH_EVENT_PATH, origin), {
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

  assert.equal((await send()).status, 202);
  assert.equal((await send()).status, 200);
  assert.equal((await send({
    body: Buffer.from(`${rawBody.toString()} `),
    signedBody: rawBody,
  })).status, 401);

  const impersonated = Buffer.from(JSON.stringify({ ...event, sourceSystem: "IDENTITY" }));
  const wrongOwnerSignature = await send({ body: impersonated });
  assert.equal(wrongOwnerSignature.status, 401);

  const foreignPlatform = Buffer.from(JSON.stringify({ ...event, sourceEventId: uuid(), targetPlatformId: uuid() }));
  assert.equal((await send({ body: foreignPlatform })).status, 401);

  const outOfOrderInvitationId = uuid();
  const outOfOrderAcceptance = {
    ...event,
    sourceEventId: uuid(),
    eventType: "INVITATION_ACCEPTED",
    subjectId: uuid(),
    sourceInvitationId: outOfOrderInvitationId,
    referrer: null,
    senderActorId: null,
    sponsorBusinessId: null,
    relationshipStatus: "PendingApproval",
    occurredAt: new Date().toISOString(),
    expiresAt: null,
    evidence: { source: "BUSINESS_INVITATION_AUDIT", reference: `invitation:${outOfOrderInvitationId}:Consumed` },
  };
  assert.equal((await send({ body: Buffer.from(JSON.stringify(outOfOrderAcceptance)) })).status, 503);
  const lateCreation = {
    ...event,
    sourceEventId: uuid(),
    sourceInvitationId: outOfOrderInvitationId,
    occurredAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    evidence: { source: "BUSINESS_INVITATION_AUDIT", reference: `invitation:${outOfOrderInvitationId}:Created` },
  };
  assert.equal((await send({ body: Buffer.from(JSON.stringify(lateCreation)) })).status, 202);
  assert.equal((await send({ body: Buffer.from(JSON.stringify(outOfOrderAcceptance)) })).status, 202);
  assert.equal(accepted.size, 3);
});
