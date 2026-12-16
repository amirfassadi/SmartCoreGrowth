import { createServer } from "node:http";
import pg from "pg";
import { ReferralAttributionService } from "../application/referralAttributionService.js";
import { PostgresReferralAttributionRepository } from "../storage/postgresReferralAttributionRepository.js";
import { createGrowthEventHandler } from "./growthEventHandler.js";
import { createPlatformReferralHandler } from "./platformReferralHandler.js";

const environment = process.env.GROWTH_ENVIRONMENT;
if (!["Development", "Testing"].includes(environment)) {
  throw new Error("The Growth event receiver is private Development/Testing infrastructure");
}

const host = process.env.GROWTH_HTTP_HOST ?? "127.0.0.1";
if (host !== "127.0.0.1") throw new Error("The Growth event receiver may bind only to IPv4 loopback");

function decodeKey(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new Error("A base64url 32-byte Growth source key is required");
  }
  const key = Buffer.from(value, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== value) {
    throw new Error("Malformed Growth source key");
  }
  return key;
}

const database = process.env.GROWTH_DATABASE_URL;
const platformId = process.env.GROWTH_PLATFORM_ID;
if (!database || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(platformId ?? "")) {
  throw new Error("Growth database and platform scope are required");
}
const identityKey = decodeKey(process.env.GROWTH_IDENTITY_SOURCE_KEY);
const businessKey = decodeKey(process.env.GROWTH_BUSINESS_SOURCE_KEY);
const platformReferralsEnabled = process.env.GROWTH_PLATFORM_REFERRALS_ENABLED === "true";
const identityBffKey = platformReferralsEnabled
  ? decodeKey(process.env.GROWTH_IDENTITY_BFF_SOURCE_KEY)
  : null;
if (identityKey.equals(businessKey)
  || identityBffKey && (identityKey.equals(identityBffKey) || businessKey.equals(identityBffKey))) {
  throw new Error("Growth source keys must be distinct");
}

const port = Number(process.env.GROWTH_HTTP_PORT ?? "5188");
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid Growth HTTP port");

const pool = new pg.Pool({ connectionString: database });
const service = new ReferralAttributionService({
  repository: new PostgresReferralAttributionRepository(pool),
  authenticateSource: async (principal) => principal,
});
const sources = new Map([
  ["identity", { sourceSystem: "IDENTITY", platformId: platformId.toLowerCase(), key: identityKey }],
  ["business", { sourceSystem: "BUSINESS", platformId: platformId.toLowerCase(), key: businessKey }],
  ...(identityBffKey ? [
    ["identity-bff", { sourceSystem: "GROWTH_REFERRAL", platformId: platformId.toLowerCase(), key: identityBffKey }],
  ] : []),
]);
const handle = createGrowthEventHandler({
  sources,
  recordEvent: (event, principal) => service.record(event, principal),
});
const handlePlatformReferral = createPlatformReferralHandler({ sources, referrals: service });

async function readBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 65536) {
      request.resume();
      const error = new Error("REQUEST_TOO_LARGE");
      error.code = "REQUEST_TOO_LARGE";
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

await pool.query("SELECT 1");
const server = createServer((request, response) => {
  void (async () => {
    if (request.socket.remoteAddress !== "127.0.0.1") {
      response.writeHead(403, { "Cache-Control": "no-store" }).end();
      return;
    }
    if (request.url?.startsWith("/internal/v1/platform-referrals/") && !platformReferralsEnabled) {
      response.writeHead(404, { "Cache-Control": "no-store" }).end();
      return;
    }
    let body;
    try {
      body = await readBody(request);
    } catch (error) {
      if (error.code === "REQUEST_TOO_LARGE") {
        response.writeHead(413, { "Cache-Control": "no-store" }).end();
        return;
      }
      throw error;
    }
    if (request.url?.startsWith("/internal/v1/platform-referrals/")) {
      await handlePlatformReferral(request, response, body);
    } else {
      await handle(request, response, body);
    }
  })().catch((error) => {
    const category = typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)
      ? `PostgreSQL ${error.code}`
      : error?.name ?? "Error";
    console.error(`Growth event receiver unavailable (${category})`);
    if (!response.headersSent) response.writeHead(503, { "Cache-Control": "no-store" }).end();
    else response.destroy();
  });
});
server.requestTimeout = 10000;
server.headersTimeout = 5000;
server.maxHeadersCount = 24;
server.listen(port, host);

const stop = async () => {
  server.close();
  await pool.end();
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
