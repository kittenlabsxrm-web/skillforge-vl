import assert from "node:assert/strict";
import test from "node:test";
import {
  inferJsonSchema,
  redactInputValue,
  redactNetworkEvent,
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
