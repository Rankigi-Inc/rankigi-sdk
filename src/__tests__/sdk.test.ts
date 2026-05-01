/**
 * Unit tests for @rankigi/sdk.
 *
 * Run via:  npm test
 *
 * Uses Node's built-in test runner (node:test) and assert (node:assert).
 * No external test framework dependency.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createHash } from "node:crypto";

import { Rankigi, canonicalJson, sha256 } from "../index.js";

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

type FetchImpl = typeof fetch;

function installFetchMock(impl: FetchImpl): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  return () => {
    globalThis.fetch = original;
  };
}

function jsonResponse(status = 200, payload: unknown = { ok: true }): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function captureFetch(
  responder: (call: number) => Response | Promise<Response>,
): { fetchImpl: FetchImpl; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  let n = 0;
  const fetchImpl: FetchImpl = async (input, init) => {
    n += 1;
    const url = typeof input === "string" ? input : (input as Request).url;
    let parsed: Record<string, unknown> = {};
    if (init?.body) {
      try {
        parsed = JSON.parse(String(init.body));
      } catch {
        parsed = {};
      }
    }
    calls.push({ url, body: parsed });
    return responder(n);
  };
  return { fetchImpl, calls };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1000,
  intervalMs = 5,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `waitFor timed out after ${timeoutMs}ms: predicate never became true`,
  );
}

// 1. trackToolCall hashes input and output correctly

test("trackToolCall hashes input and output over canonical JSON", async () => {
  const { fetchImpl, calls } = captureFetch(() => jsonResponse());
  const restore = installFetchMock(fetchImpl);
  try {
    const rankigi = new Rankigi({
      apiKey: "test-key",
      agentId: "agent-1",
      baseUrl: "https://example.test",
    });

    const input = { query: "Q4 revenue", limit: 10 };
    const output = { rows: [1, 2, 3] };

    await rankigi.trackToolCall("web_search", input, output);

    assert.equal(calls.length, 1);
    const body = calls[0].body as {
      payload: { input_hash: string; output_hash: string };
    };
    const expectedInputHash = createHash("sha256")
      .update(canonicalJson(input), "utf8")
      .digest("hex");
    const expectedOutputHash = createHash("sha256")
      .update(canonicalJson(output), "utf8")
      .digest("hex");

    assert.equal(body.payload.input_hash, expectedInputHash);
    assert.equal(body.payload.output_hash, expectedOutputHash);
    assert.equal(body.payload.input_hash, sha256(input));
    assert.equal(body.payload.output_hash, sha256(output));
  } finally {
    restore();
  }
});

// 2. Buffer and retry: fail twice, succeed on third

test("buffer + retry delivers event on third attempt without throwing", async () => {
  const { fetchImpl, calls } = captureFetch((n) => {
    if (n < 3) return jsonResponse(503, { error: "service unavailable" });
    return jsonResponse(200);
  });
  const restore = installFetchMock(fetchImpl);
  const errors: Error[] = [];
  try {
    const rankigi = new Rankigi({
      apiKey: "test-key",
      agentId: "agent-1",
      baseUrl: "https://example.test",
      onError: (err) => errors.push(err),
      _retryDelaysMs: [10, 10, 10, 10, 10],
    });

    // Should not throw, even though the first two attempts return 503.
    await rankigi.trackToolCall("web_search", { q: "x" }, { r: 1 });

    await waitFor(() => calls.length >= 3, 1000);
    await waitFor(() => rankigi._bufferLength === 0, 500);

    assert.equal(calls.length, 3, "expected exactly three send attempts");
    assert.equal(errors.length, 0, "no errors should be emitted on success");
  } finally {
    restore();
  }
});

// 3. Buffer overflow: 101 events, oldest dropped, length stays at 100

test("buffer overflow drops oldest event and caps length at 100", async () => {
  const { fetchImpl, calls } = captureFetch(() =>
    jsonResponse(503, { error: "always fail" }),
  );
  const restore = installFetchMock(fetchImpl);

  // Silence console.warn output for the overflow path.
  const originalWarn = console.warn;
  let warnCount = 0;
  console.warn = () => {
    warnCount += 1;
  };

  try {
    const rankigi = new Rankigi({
      apiKey: "test-key",
      agentId: "agent-1",
      baseUrl: "https://example.test",
      // Very long delays so retries do not fire during this test and dequeue.
      _retryDelaysMs: [60_000, 60_000, 60_000, 60_000, 60_000],
    });

    for (let i = 0; i < 101; i += 1) {
      await rankigi.trackCustomEvent("noop", { i });
    }

    assert.equal(
      rankigi._bufferLength,
      100,
      "buffer length should be capped at 100",
    );
    assert.ok(warnCount >= 1, "expected at least one overflow warning");
    assert.equal(
      calls.length,
      101,
      "every event should have attempted at least one send",
    );
  } finally {
    console.warn = originalWarn;
    restore();
  }
});

// 4. Canonical JSON determinism

test("canonical JSON produces same hash regardless of key order", () => {
  const a = { b: 1, a: 2 };
  const b = { a: 2, b: 1 };

  assert.equal(canonicalJson(a), canonicalJson(b));
  assert.equal(sha256(a), sha256(b));

  // Same hash twice for the same object.
  assert.equal(sha256({ x: 1 }), sha256({ x: 1 }));

  // Nested ordering is also normalized.
  const nestedA = { z: { y: 1, x: 2 }, a: [3, 2, 1] };
  const nestedB = { a: [3, 2, 1], z: { x: 2, y: 1 } };
  assert.equal(sha256(nestedA), sha256(nestedB));
});

// 5. Ed25519 signing presence/absence

test("event signature is present iff signingKey + passportId are configured", async () => {
  const { fetchImpl, calls } = captureFetch(() => jsonResponse());
  const restore = installFetchMock(fetchImpl);
  try {
    // 5a) No signing config: signature absent.
    const unsigned = new Rankigi({
      apiKey: "test-key",
      agentId: "agent-1",
      baseUrl: "https://example.test",
    });
    await unsigned.trackCustomEvent("evt", { a: 1 });
    assert.equal(calls.length, 1);
    const unsignedBody = calls[0].body as Record<string, unknown>;
    assert.equal(unsignedBody.signature, undefined);
    assert.equal(unsignedBody.passport_id, undefined);

    // 5b) With signing config: signature and passport_id present.
    const { privateKey } = generateKeyPairSync("ed25519");
    const pkcs8B64 = privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64");

    const signed = new Rankigi({
      apiKey: "test-key",
      agentId: "agent-1",
      baseUrl: "https://example.test",
      signingKey: pkcs8B64,
      passportId: "passport-uuid",
    });
    await signed.trackCustomEvent("evt", { a: 1 });
    assert.equal(calls.length, 2);
    const signedBody = calls[1].body as Record<string, unknown>;
    assert.equal(typeof signedBody.signature, "string");
    assert.ok(
      (signedBody.signature as string).length > 0,
      "signature should be a non-empty base64 string",
    );
    assert.equal(signedBody.passport_id, "passport-uuid");
  } finally {
    restore();
  }
});
