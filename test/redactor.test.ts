import assert from "node:assert/strict";
import test from "node:test";
import {
  inferJsonSchema,
  redactHeaders,
  redactInputValue,
  redactJsonValue,
  redactNetworkEvent,
  redactStringSecrets,
  redactUrl,
} from "../src/capture/redactor.js";

test("redacts sensitive headers, query params, bodies, and token patterns deterministically", () => {
  const jwt =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEiLCJyb2xlIjoiYWRtaW4ifQ.sig_secret_value_12345";
  const cookie = "session=abc123verysecret";
  const apiKey = "nvapi-1234567890abcdefghij";

  const event1 = redactNetworkEvent({
    requestId: "req-1",
    timestampIso: "2026-12-22T00:00:00.000Z",
    elapsedMs: 120,
    resourceType: "fetch",
    method: "post",
    url: `https://example.com/api/items?token=query_secret_1&page=2`,
    status: 201,
    durationMs: 42,
    requestHeaders: {
      Authorization: `Bearer ${jwt}`,
      Cookie: cookie,
      "X-Api-Key": apiKey,
      "Content-Type": "application/json",
    },
    responseHeaders: {
      "Set-Cookie": "sid=resp_secret; HttpOnly",
    },
    requestBodyText: JSON.stringify({
      title: "Fix header",
      nested: {
        password: "my-password-123",
        api_token: apiKey,
      },
    }),
    responseBodyText: JSON.stringify({
      id: "ISS-9",
      access_token: jwt,
    }),
  });

  const serialized = JSON.stringify(event1);
  assert.equal(serialized.includes(jwt), false);
  assert.equal(serialized.includes(cookie), false);
  assert.equal(serialized.includes(apiKey), false);
  assert.equal(serialized.includes("query_secret_1"), false);
  assert.equal(serialized.includes("my-password-123"), false);
  assert.equal(serialized.includes("resp_secret"), false);
  assert.equal(event1.url.includes("page=2"), true);
  assert.ok(event1.redactedFieldCount >= 7);
  assert.match(event1.requestHeaders["authorization"] ?? "", /^\[REDACTED:[a-f0-9]{8}\]$/);
  assert.equal((event1.requestBodyRedacted as { title: string }).title, "Fix header");

  // Deterministic correlation hash for identical URL secret values
  const u1 = redactUrl("https://example.com/cb?access_token=same_value", { count: 0 });
  const u2 = redactUrl("https://example.com/cb?access_token=same_value", { count: 0 });
  assert.equal(u1, u2);
});

test("masks password input fields and infers compact JSON schema", () => {
  const pw = redactInputValue("hunter2!", "password", "user_pw");
  assert.equal(pw.redacted, true);
  assert.equal(pw.value.includes("hunter2"), false);
  assert.match(pw.value, /^\[REDACTED:[a-f0-9]{8}\]$/);

  const normal = redactInputValue("Build SkillForge", "text", "issue_title");
  assert.equal(normal.redacted, false);
  assert.equal(normal.value, "Build SkillForge");

  const schema = inferJsonSchema({
    id: "ISS-1",
    count: 3,
    secret: "[REDACTED:12345678]",
    tags: ["a", "b"],
  });
  assert.deepEqual(schema, {
    id: "string",
    count: "number",
    secret: "redacted_string",
    tags: ["string"],
  });
});

test("redacts expanded headers, query params, URL userinfo, and URL hash fragments", () => {
  const ctx = { count: 0 };
  const headers = redactHeaders(
    {
      "X-Access-Token": "tok-access-1",
      "X-Refresh-Token": "tok-refresh-1",
      "X-Id-Token": "tok-id-1",
      "X-Session-Id": "sess-1",
      "X-Session-Token": "sess-tok-1",
      "X-Amz-Security-Token": "amz-sec-1",
      "X-Goog-Api-Key": "goog-key-1",
      "Stripe-Signature": "t=1,v1=sig123",
      "X-Hub-Signature-256": "sha256=abc123",
      ApiKey: "plain-api-key",
      "Sec-WebSocket-Protocol": "graphql-ws, secret-proto",
      "WWW-Authenticate": "Bearer realm=\"example\"",
      "X-Benign": "hello",
      __proto__: "bad",
      constructor: "bad",
      prototype: "bad",
    },
    ctx
  );

  for (const k of [
    "x-access-token",
    "x-refresh-token",
    "x-id-token",
    "x-session-id",
    "x-session-token",
    "x-amz-security-token",
    "x-goog-api-key",
    "stripe-signature",
    "x-hub-signature-256",
    "apikey",
    "sec-websocket-protocol",
    "www-authenticate",
  ]) {
    assert.match(headers[k] ?? "", /^\[REDACTED:[a-f0-9]{8}\]$/, `expected ${k} redacted`);
  }
  assert.equal(headers["x-benign"], "hello");
  assert.equal(Object.hasOwn(headers, "__proto__"), false);
  assert.equal(Object.hasOwn(headers, "constructor"), false);
  assert.equal(Object.hasOwn(headers, "prototype"), false);

  const redactedUrl = redactUrl(
    "https://admin:topsecret@example.com/callback?client_secret=cs1&oauth_token=ot1&csrf_token=ct1&jwt=j1&code=c1&x-amz-signature=xs1&x-amz-credential=xc1&x-amz-security-token=xt1&page=3#access_token=frag_tok&state=ok",
    { count: 0 }
  );
  for (const leak of ["admin", "topsecret", "cs1", "ot1", "ct1", "j1", "c1", "xs1", "xc1", "xt1", "frag_tok"]) {
    assert.equal(redactedUrl.includes(leak), false, `URL leaked ${leak}: ${redactedUrl}`);
  }
  assert.equal(redactedUrl.includes("page=3"), true);
  assert.equal(redactedUrl.includes("state=ok"), true);

  const spaHashUrl = redactUrl(
    "https://example.com/#/oauth?code=spa_code_99&view=home",
    { count: 0 }
  );
  assert.equal(spaHashUrl.includes("spa_code_99"), false);
  assert.equal(spaHashUrl.includes("view=home"), true);
});

test("redacts auth schemes, cloud API key prefixes, and PEM private key blocks", () => {
  const samples = [
    "Token abcdefghij1234",
    "Digest abcdefghij1234",
    "ApiKey abcdefghij1234",
    "SSWS abcdefghij1234",
    "OAuth abcdefghij1234",
    "AKIAIOSFODNN7EXAMPLE",
    "ASIA1234567890ABCDEF",
    "AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe",
    "hf_abcdefghijklmnopqrstuvwxyz1234",
    "npm_abcdefghijklmnopqrstuvwxyz1234",
    "SG.abcdefghijklmnopqrstuv.1234567890abcdef",
    "ATATT3xFfGF0abcdefghijklmnopqrstuvwxyz",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----",
    "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqh1234567890\n-----END PRIVATE KEY-----",
  ];
  for (const sample of samples) {
    const ctx = { count: 0 };
    const cleaned = redactStringSecrets(`prefix ${sample} suffix`, ctx);
    assert.ok(ctx.count >= 1, `expected redaction for ${sample.slice(0, 16)}`);
    const secretPayload = sample.includes("PRIVATE KEY") ? "MIIE" : sample.split(/\s+/).pop()!;
    assert.equal(cleaned.includes(secretPayload), false, `leaked payload for ${sample.slice(0, 16)}`);
  }
});

test("redacts sensitive JSON keys, KV-pair arrays, skips prototype keys, and keeps benign fields", () => {
  const raw = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"bank_account":"12345678","iban":"DE89370400440532013000","card_number":"4111111111111111","pan":"41112222","pin":"9988","otp":"123456","totp":"654321","mfa":"246810","access_key":"ak-123","webhook":"https://hooks.example/secret","credential":"cred-1","auth_code":"ac-1","session":"sess-9","sid":"sid-9","title":"Fix bug","priority":"high","reason":"urgent","amount":42,"query":"Pike Place Market","email":"a@b.example","company":"Acme","panel":"main","shipping":"express","sidebar":"open","pairs":[{"name":"password","value":"pw-secret"},{"key":"api_key","value":"key-secret"},{"name":"pin","value":1234},{"name":"title","value":"Keep me"}]}'
  );
  const ctx = { count: 0 };
  const redacted = redactJsonValue(raw, ctx) as Record<string, unknown>;

  assert.equal(Object.hasOwn(redacted, "__proto__"), false);
  assert.equal(Object.hasOwn(redacted, "constructor"), false);
  assert.equal(Object.hasOwn(redacted, "prototype"), false);

  for (const k of [
    "bank_account",
    "iban",
    "card_number",
    "pan",
    "pin",
    "otp",
    "totp",
    "mfa",
    "access_key",
    "webhook",
    "credential",
    "auth_code",
    "session",
    "sid",
  ]) {
    assert.match(String(redacted[k]), /^\[REDACTED:[a-f0-9]{8}\]$/, `expected ${k} redacted`);
  }

  // Benign fields and words containing pin/pan/sid substrings remain unredacted
  assert.equal(redacted.title, "Fix bug");
  assert.equal(redacted.priority, "high");
  assert.equal(redacted.reason, "urgent");
  assert.equal(redacted.amount, 42);
  assert.equal(redacted.query, "Pike Place Market");
  assert.equal(redacted.email, "a@b.example");
  assert.equal(redacted.company, "Acme");
  assert.equal(redacted.panel, "main");
  assert.equal(redacted.shipping, "express");
  assert.equal(redacted.sidebar, "open");

  const pairs = redacted.pairs as Array<{ name?: string; key?: string; value: unknown }>;
  assert.match(String(pairs[0].value), /^\[REDACTED:[a-f0-9]{8}\]$/);
  assert.match(String(pairs[1].value), /^\[REDACTED:[a-f0-9]{8}\]$/);
  assert.match(String(pairs[2].value), /^\[REDACTED:[a-f0-9]{8}\]$/);
  assert.equal(pairs[3].value, "Keep me");
});

test("redacts multipart/form-data bodies and redacts plain text secrets before truncating", () => {
  const boundary = "----SkillForgeBoundary123";
  const multipart = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="password"',
    "",
    "super-secret-multipart-pw",
    `--${boundary}`,
    'Content-Disposition: form-data; name="title"',
    "",
    "Quarterly report",
    `--${boundary}`,
    'Content-Disposition: form-data; name="note"',
    "",
    "contains nvapi-1234567890abcdefghij inside",
    `--${boundary}--`,
  ].join("\r\n");

  const mpEvent = redactNetworkEvent({
    requestId: "req-mp",
    timestampIso: "2026-12-22T00:00:00.000Z",
    elapsedMs: 10,
    resourceType: "fetch",
    method: "POST",
    url: "https://example.com/upload",
    requestHeaders: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
    responseHeaders: {},
    requestBodyText: multipart,
  });

  const mpBody = String(mpEvent.requestBodyRedacted);
  assert.equal(mpBody.includes("super-secret-multipart-pw"), false);
  assert.equal(mpBody.includes("nvapi-1234567890abcdefghij"), false);
  assert.equal(mpBody.includes("Quarterly report"), true);
  assert.equal(mpEvent.requestBodySchema, "multipart");

  // Secret straddling character 500 must be fully redacted BEFORE clipping
  const secret = "sk-STRADDLE1234567890ABCDEFGHIJ";
  const longText = `${"x".repeat(485)} ${secret} ${"y".repeat(100)}`;
  const longEvent = redactNetworkEvent({
    requestId: "req-long",
    timestampIso: "2026-12-22T00:00:00.000Z",
    elapsedMs: 11,
    resourceType: "fetch",
    method: "POST",
    url: "https://example.com/text",
    requestHeaders: {},
    responseHeaders: {},
    requestBodyText: longText,
  });

  const truncated = String(longEvent.requestBodyRedacted);
  assert.equal(truncated.includes("sk-STRADDLE"), false);
  assert.equal(truncated.includes("...[truncated]"), true);
  assert.equal(truncated.includes("[REDACTED"), true);
  assert.ok(longEvent.redactedFieldCount >= 1);
});
