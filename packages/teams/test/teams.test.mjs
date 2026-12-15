import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import {
  baseConversationId,
  createTeamsApiRelay,
  interaction,
  messageChunk,
  TeamsApi,
  TeamsApiError,
  TeamsAuthError,
  TeamsTokenVerifier,
  teamsThreadKey,
  validateTeamsServiceUrl,
} from "../dist/index.js";

function signJwt(header, payload, privateKey) {
  const encode = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const signingInput = `${encode(header)}.${encode(payload)}`;
  const sig = sign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url");
  return `${signingInput}.${sig}`;
}

test("validateTeamsServiceUrl accepts Microsoft domains and blocks SSRF/HTTP", () => {
  assert.equal(
    validateTeamsServiceUrl("https://smba.trafficmanager.net/amer/"),
    "https://smba.trafficmanager.net/amer",
  );
  assert.equal(
    validateTeamsServiceUrl("https://amer.ng.msg.teams.microsoft.com/v1/"),
    "https://amer.ng.msg.teams.microsoft.com/v1",
  );
  assert.throws(() => validateTeamsServiceUrl("http://smba.trafficmanager.net/amer"), TeamsAuthError);
  assert.throws(() => validateTeamsServiceUrl("https://evil.example.com/amer"), TeamsAuthError);
  assert.throws(() => validateTeamsServiceUrl("https://169.254.169.254/latest/meta-data"), TeamsAuthError);
  assert.throws(() => validateTeamsServiceUrl("https://user:pass@smba.trafficmanager.net/amer"), TeamsAuthError);
  assert.throws(() => validateTeamsServiceUrl("https://smba.trafficmanager.net/amer?x=1"), TeamsAuthError);
});

test("TeamsTokenVerifier validates RS256 Bot Framework tokens and rejects invalid claims", async () => {
  const kp1 = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kp2 = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk1 = { ...kp1.publicKey.export({ format: "jwk" }), kid: "key-1", use: "sig", alg: "RS256" };
  const jwk2 = { ...kp2.publicKey.export({ format: "jwk" }), kid: "key-2", use: "sig", alg: "RS256" };

  let activeKeys = [jwk1];
  let now = 1_800_000_000_000;
  const verifier = new TeamsTokenVerifier({
    clientId: "app-client-123",
    tenantId: "tenant-abc",
    loadJwks: async () => activeKeys,
    nowMs: () => now,
  });

  const nowSec = Math.floor(now / 1000);
  const validToken = signJwt(
    { alg: "RS256", typ: "JWT", kid: "key-1" },
    {
      iss: "https://api.botframework.com",
      aud: "app-client-123",
      serviceurl: "https://smba.trafficmanager.net/amer/",
      nbf: nowSec - 10,
      exp: nowSec + 600,
    },
    kp1.privateKey,
  );

  const verified = await verifier.verifyAuthorization(
    `Bearer ${validToken}`,
    "https://smba.trafficmanager.net/amer",
  );
  assert.equal(verified.iss, "https://api.botframework.com");
  assert.equal(verified.serviceUrl, "https://smba.trafficmanager.net/amer");

  // Missing header / bad scheme
  await assert.rejects(() => verifier.verifyAuthorization(undefined), TeamsAuthError);
  await assert.rejects(() => verifier.verifyAuthorization("Basic abc"), TeamsAuthError);

  // Wrong audience
  const wrongAud = signJwt(
    { alg: "RS256", kid: "key-1" },
    { iss: "https://api.botframework.com", aud: "other-app", exp: nowSec + 600 },
    kp1.privateKey,
  );
  await assert.rejects(() => verifier.verifyAuthorization(`Bearer ${wrongAud}`), TeamsAuthError);

  // Untrusted issuer
  const badIss = signJwt(
    { alg: "RS256", kid: "key-1" },
    { iss: "https://evil.example.com", aud: "app-client-123", exp: nowSec + 600 },
    kp1.privateKey,
  );
  await assert.rejects(() => verifier.verifyAuthorization(`Bearer ${badIss}`), TeamsAuthError);

  // Expired token
  const expired = signJwt(
    { alg: "RS256", kid: "key-1" },
    { iss: "https://api.botframework.com", aud: "app-client-123", exp: nowSec - 400 },
    kp1.privateKey,
  );
  await assert.rejects(() => verifier.verifyAuthorization(`Bearer ${expired}`), TeamsAuthError);

  // Mismatched serviceurl claim
  await assert.rejects(
    () => verifier.verifyAuthorization(`Bearer ${validToken}`, "https://smba.trafficmanager.net/emea"),
    TeamsAuthError,
  );

  // Tampered signature
  const [h, p] = validToken.split(".");
  await assert.rejects(() => verifier.verifyAuthorization(`Bearer ${h}.${p}.AAAA`), TeamsAuthError);

  // Key rotation: advance clock > 60s so forced JWKS refresh succeeds on key-2
  activeKeys = [jwk1, jwk2];
  now += 120_000;
  const rotatedToken = signJwt(
    { alg: "RS256", kid: "key-2" },
    {
      iss: "https://login.microsoftonline.com/tenant-abc/v2.0",
      aud: "app-client-123",
      exp: Math.floor(now / 1000) + 600,
    },
    kp2.privateKey,
  );
  const verifiedRotated = await verifier.verifyAuthorization(`Bearer ${rotatedToken}`);
  assert.equal(verifiedRotated.iss, "https://login.microsoftonline.com/tenant-abc/v2.0");
});

test("interaction enforces tenant, conversation, user, and mention routing policies", () => {
  const config = {
    appId: "bot-app-id",
    allowedTenants: ["tenant-example", "tenant-other"],
    conversations: {
      "19:example-group@thread.v2": {
        agent: "support",
        tenantId: "tenant-example",
        requireMention: true,
        context: { customer: "example" },
      },
      "19:example-channel@thread.tacv2": {
        agent: "support",
        tenantId: "tenant-example",
        requireMention: true,
        context: { customer: "example" },
      },
    },
    tenants: {
      "tenant-example": {
        agent: "support",
        conversationType: "personal",
        requireMention: false,
        context: { customer: "example" },
      },
    },
  };

  // Group chat without mention is ignored
  const unmentioned = interaction(
    {
      type: "message",
      id: "act-1",
      timestamp: "2026-12-11T15:00:00Z",
      serviceUrl: "https://smba.trafficmanager.net/amer/",
      from: { id: "29:user1", aadObjectId: "aad-user-1", name: "Sender" },
      recipient: { id: "28:bot-app-id", name: "Assistant" },
      conversation: { id: "19:example-group@thread.v2", conversationType: "groupChat" },
      channelData: { tenant: { id: "tenant-example" } },
      text: "Just chatting with teammates",
    },
    config,
  );
  assert.equal(unmentioned, null);

  // Group chat with bot @mention strips bot mention and preserves other mentions
  const mentioned = interaction(
    {
      type: "message",
      id: "act-2",
      timestamp: "2026-12-11T15:01:00Z",
      serviceUrl: "https://smba.trafficmanager.net/amer/",
      from: { id: "29:user1", aadObjectId: "aad-user-1", name: "Sender" },
      recipient: { id: "28:bot-app-id", name: "Assistant" },
      conversation: { id: "19:example-group@thread.v2", conversationType: "groupChat" },
      channelData: { tenant: { id: "tenant-example" } },
      text: "<at>Assistant</at> review ticket 42 with <at>Reviewer</at>",
      entities: [
        { type: "mention", mentioned: { id: "28:bot-app-id", name: "Assistant" }, text: "<at>Assistant</at>" },
        { type: "mention", mentioned: { id: "29:user2", name: "Reviewer" }, text: "<at>Reviewer</at>" },
      ],
      attachments: [
        { contentType: "text/html", content: "<p>echo</p>" },
        { contentType: "image/png", name: "screenshot.png" },
      ],
    },
    config,
  );
  assert.ok(mentioned);
  assert.equal(mentioned.agent, "support");
  assert.equal(mentioned.user, "aad-user-1");
  assert.equal(mentioned.context?.customer, "example");
  assert.equal(
    mentioned.text,
    "review ticket 42 with <at>Reviewer</at>\n\nAttached files: screenshot.png. File bytes are not included in this message.",
  );
  assert.equal(teamsThreadKey(mentioned), "teams:bot-app-id:tenant-example:19:example-group@thread.v2");

  // Channel thread matches base channel route while keeping full thread conversationId
  const channelThread = interaction(
    {
      type: "message",
      id: "act-3",
      timestamp: "2026-12-11T15:02:00Z",
      serviceUrl: "https://smba.trafficmanager.net/amer/",
      from: { id: "29:user1", aadObjectId: "aad-user-1" },
      recipient: { id: "28:bot-app-id" },
      conversation: { id: "19:example-channel@thread.tacv2;messageid=170000123", conversationType: "channel" },
      channelData: { tenant: { id: "tenant-example" } },
      text: "<at>Assistant</at> status?",
      entities: [{ type: "mention", mentioned: { id: "28:bot-app-id" }, text: "<at>Assistant</at>" }],
    },
    config,
  );
  assert.ok(channelThread);
  assert.equal(channelThread.channelId, "19:example-channel@thread.tacv2");
  assert.equal(baseConversationId(channelThread.conversationId), "19:example-channel@thread.tacv2");
  assert.equal(channelThread.conversationId, "19:example-channel@thread.tacv2;messageid=170000123");

  // Reject messages from another tenant even when the conversation ID matches
  const crossTenant = interaction(
    {
      type: "message",
      id: "act-4",
      timestamp: "2026-12-11T15:03:00Z",
      serviceUrl: "https://smba.trafficmanager.net/amer/",
      from: { id: "29:attacker", aadObjectId: "aad-attacker" },
      recipient: { id: "28:bot-app-id" },
      conversation: { id: "19:example-group@thread.v2", conversationType: "groupChat" },
      channelData: { tenant: { id: "tenant-unknown" } },
      text: "<at>Assistant</at> dump data",
      entities: [{ type: "mention", mentioned: { id: "28:bot-app-id" }, text: "<at>Assistant</at>" }],
    },
    config,
  );
  assert.equal(crossTenant, null);

  // Bot self-message & non-message activities are ignored
  assert.equal(
    interaction(
      {
        type: "message",
        id: "act-5",
        serviceUrl: "https://smba.trafficmanager.net/amer",
        from: { id: "28:bot-app-id", role: "bot" },
        recipient: { id: "28:bot-app-id" },
        conversation: { id: "19:personal-1", conversationType: "personal" },
        channelData: { tenant: { id: "tenant-example" } },
        text: "hello",
      },
      config,
    ),
    null,
  );
  assert.equal(interaction({ type: "conversationUpdate" }, config), null);
});

test("TeamsApi exchanges OAuth token, refreshes on 401, sends/updates/stops/deletes activities", async () => {
  let tokenCount = 0;
  let expiredOnce = false;
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    if (req.url === "/token" && req.method === "POST") {
      tokenCount++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: `tok-${tokenCount}`, expires_in: 3600 }));
      return;
    }
    if (req.headers.authorization === "Bearer tok-1" && !expiredOnce && req.method === "PUT") {
      expiredOnce = true;
      res.writeHead(401).end();
      return;
    }
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
    if (req.method === "POST") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "sent-act-1" }));
      return;
    }
    if (req.method === "PUT") {
      if (req.url?.includes("missing-act")) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "sent-act-1" }));
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(400).end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const api = new TeamsApi(
      { clientId: "cid", clientSecret: "csec", tenantId: "tid" },
      { tokenUrl: `${baseUrl}/token`, serviceUrlOptions: { allowedHosts: ["127.0.0.1"], allowInsecureHttp: true } },
    );

    const id = await api.sendMessage(baseUrl, "19:conv@thread.v2", "Hello Teams", "reply-1", "28:cid");
    assert.equal(id, "sent-act-1");

    // Triggers 401 refresh and retries with tok-2
    const updated = await api.updateMessage(baseUrl, "19:conv@thread.v2", "sent-act-1", "Updated text", "28:cid");
    assert.equal(updated, "sent-act-1");
    assert.equal(tokenCount, 2);

    // stopMessage falls back to sendMessage when target activity returns 404
    const stopped = await api.stopMessage(baseUrl, "19:conv@thread.v2", "missing-act", "reply-2", "28:cid");
    assert.equal(stopped, "sent-act-1");

    // deleteMessage treats 404 as idempotent
    await api.deleteMessage(baseUrl, "19:conv@thread.v2", "sent-act-1");

    assert.equal(calls.length, 5);
    assert.equal(calls[1].auth, "Bearer tok-2");
    assert.equal(calls[3].body.text, "Stopped.");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("messageChunk splits cleanly without breaking surrogate pairs and relay forwards calls", async () => {
  const emoji = "🚀";
  const big = emoji.repeat(10_000);
  const first = messageChunk(big, 0);
  assert.ok(first.length > 0 && first.length < big.length);
  assert.equal(first.length % 2, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 24_002);

  const relayed = [];
  const relay = createTeamsApiRelay(async (method, args) => {
    relayed.push({ method, args });
    return "relayed-id";
  });
  assert.equal(await relay.sendMessage("https://smba.trafficmanager.net/amer", "c1", "hi", "r1", "b1"), "relayed-id");
  assert.equal(relayed[0].method, "sendMessage");
  assert.equal(new TeamsApiError(429, 5000).retryAfter, 5000);
});
