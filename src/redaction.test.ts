import assert from "node:assert/strict";
import test from "node:test";
import {
  REDACTED,
  redactJsonValue,
  redactKnownValues,
  redactTranscript,
  redactUrl,
} from "./redaction.js";

test("overlapping sensitive values redact longest values without suffix leaks", () => {
  // Given
  const shorter = "shared-prefix";
  const longer = "shared-prefix-high-entropy-suffix";

  // When
  const redacted = redactKnownValues(`credential=${longer}`, [shorter, longer]);

  // Then
  assert.equal(redacted.includes(longer), false);
  assert.equal(redacted.includes("high-entropy-suffix"), false);
  assert.match(redacted, /\[REDACTED\]/);
});

test("URL redaction covers fragments and encoded path credentials", () => {
  // Given
  const secret = "magic/link token";
  const encodedPath = encodeURIComponent(secret);

  // When
  const fragmentUrl = redactUrl(
    "https://submission.example.test/callback#access_token=fragment-secret&state=useful",
  );
  const encodedPathUrl = redactKnownValues(
    `https://submission.example.test/invite/${encodedPath}`,
    [secret],
  );
  const unlabeledSecretPath = redactUrl(
    "https://submission.example.test/magic/unguessed-path-secret",
  );

  // Then
  assert.equal(fragmentUrl.includes("fragment-secret"), false);
  assert.match(fragmentUrl, /state=useful/);
  assert.equal(encodedPathUrl.includes(encodedPath), false);
  assert.equal(encodedPathUrl.includes(secret), false);
  assert.equal(unlabeledSecretPath.includes("unguessed-path-secret"), false);
});

test("encoded variants are globally ordered before overlapping replacement", () => {
  // Given
  const encodedValue = "a /";
  const encodedPrefix = "a%20%";
  const encoded = encodeURIComponent(encodedValue);

  // When
  const redacted = redactKnownValues(`credential=${encoded}`, [
    encodedValue,
    encodedPrefix,
  ]);

  // Then
  assert.equal(redacted.includes(encoded), false);
  assert.equal(redacted.includes("2F"), false);
  assert.match(redacted, /\[REDACTED\]/);
});

test("recursive redaction handles sensitive keys, arrays, and token patterns", () => {
  // Given
  const jwt =
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzcGVha2VyIn0.signature-material";
  const apiKey = "sk-proj-synthetic-api-key-material-1234567890";
  const payload = {
    safe: "keep this observation",
    nested: [
      {
        authorization: `Bearer live-bearer-token-material`,
        profile: {
          api_key: "live-api-key-material",
          note: `request failed with ${jwt} and ${apiKey}`,
        },
      },
    ],
  };

  // When
  const redacted = redactJsonValue(payload, []);

  // Then
  assert.deepEqual(redacted, {
    safe: "keep this observation",
    nested: [
      {
        authorization: REDACTED,
        profile: {
          api_key: REDACTED,
          note: `request failed with ${REDACTED} and ${REDACTED}`,
        },
      },
    ],
  });
});

test("known-secret redaction covers form, case, and repeated encodings", () => {
  // Given
  const secret = "a b/c";
  const forms = [
    "a+b%2Fc",
    "a+b%2fc",
    "a%20b%2Fc",
    "a%2520b%252Fc",
    "a%2Bb%252Fc",
  ];

  // When
  const redacted = redactKnownValues(forms.join(" | "), [secret]);

  // Then
  for (const form of forms) assert.equal(redacted.includes(form), false);
  assert.equal(redacted.includes("b%252F"), false);
  assert.match(redacted, /\[REDACTED\]/);
});

test("fill transcript redaction recursively sanitizes the final structure", () => {
  // Given
  const secret = "nested fill marker a b/c";
  const encoded = encodeURIComponent(secret);
  const bearer = "Bearer synthetic-bearer-material-123456";
  const detail = JSON.stringify({
    ref: "e7",
    text: "safe top-level value",
    nested: {
      password: secret,
      structured: JSON.stringify({ token: secret }),
    },
    values: [secret, encoded, { authorization: bearer }],
  });

  // When
  const [entry] = redactTranscript(
    [{ turn: 1, kind: "tool_call", tool: "fill", detail }],
    [secret],
  );

  // Then
  assert.equal(entry.detail.includes(secret), false);
  assert.equal(entry.detail.includes(encoded), false);
  assert.equal(entry.detail.includes("synthetic-bearer-material"), false);
  assert.match(entry.detail, /\[REDACTED\]/);
  const sanitized = JSON.parse(entry.detail);
  assert.equal(sanitized.ref, "e7");
  assert.equal(sanitized.text, REDACTED);
  assert.equal(sanitized.nested.password, REDACTED);
  assert.equal(sanitized.values[0], REDACTED);
  assert.equal(sanitized.values[1], REDACTED);
  assert.equal(sanitized.values[2].authorization, REDACTED);
});
