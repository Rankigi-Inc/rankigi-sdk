# @rankigi/sdk

[![npm version](https://img.shields.io/npm/v/@rankigi/sdk.svg)](https://www.npmjs.com/package/@rankigi/sdk)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

The official SDK for emitting KYA-compliant execution proof events to the RANKIGI proof layer. Non-blocking, zero-dependency, and built on Node.js built-ins only.

## Install

```bash
npm install @rankigi/sdk
```

## Quick start

```typescript
import { Rankigi } from "@rankigi/sdk";

const rankigi = new Rankigi({
  apiKey: process.env.RANKIGI_API_KEY!,
  agentId: process.env.RANKIGI_AGENT_ID!,
});

// Wrap a tool call. Input and output are SHA-256 hashed before transmission.
await rankigi.trackToolCall("web_search", { query: "Q4 revenue" }, results);
```

## Privacy

Tool call inputs and outputs are SHA-256 hashed before transmission. Error messages and agent output previews are transmitted as plaintext metadata. Do not pass sensitive data directly to `trackError` or `trackAgentOutput`. Use `trackToolCall` for sensitive payloads.

## API

```typescript
// Hashes input and output. Recommended for sensitive payloads.
await rankigi.trackToolCall("web_search", input, output);

// Hashed output plus a 256-character plaintext preview. Avoid sensitive content.
await rankigi.trackAgentOutput("The Q4 revenue was $12M.");

// Plaintext error message plus hashed (message + stack). Avoid sensitive content.
await rankigi.trackError(new Error("API timeout"));

// Caller-controlled metadata. You are responsible for ensuring it is safe.
await rankigi.trackCustomEvent("policy_check", { rule: "pii_filter", passed: true });

// Tool call plus encrypted intent reasoning (requires intentKey).
await rankigi.trackWithIntent(
  "web_search",
  { query: "Q4 revenue" },
  results,
  "User asked about quarterly financials",
);
```

## Configuration

```typescript
const rankigi = new Rankigi({
  apiKey:     "rk_live_...",         // Required. From your RANKIGI dashboard.
  agentId:    "your-agent-uuid",     // Required. From your RANKIGI dashboard.
  baseUrl:    "https://rankigi.com", // Optional. Override for self-hosted deployments.
  onError:    (err) => log(err),     // Optional. Called on unrecoverable failures.
  signingKey: "base64-pkcs8...",     // Optional. Ed25519 private key for event signing.
  passportId: "passport-uuid",       // Optional. Passport ID accompanying the signature.
  intentKey:  "hex-string",          // Optional. AES-256 key for intent chain encryption.
});
```

## Reliability

The SDK never throws to the caller. Failed sends are buffered locally and retried in the background with exponential backoff: 1s, 2s, 4s, 8s, 16s. After five failed attempts an event is dropped and the `onError` callback is invoked. The buffer is capped at 100 events; if it overflows, the oldest event is dropped and a warning is logged.

## LangChain integration

```typescript
import { RankigiCallbackHandler } from "@rankigi/sdk/langchain";

const handler = new RankigiCallbackHandler({
  apiKey: process.env.RANKIGI_API_KEY!,
  agentId: process.env.RANKIGI_AGENT_ID!,
});

const executor = new AgentExecutor({
  agent,
  tools,
  callbacks: [handler],
});
```

## Links

- KYA Standard: [rankigi.com/standard](https://rankigi.com/standard)
- Verify a chain: [rankigi.com/verify](https://rankigi.com/verify)
- Report vulnerabilities: security@rankigi.com

## License

MIT
