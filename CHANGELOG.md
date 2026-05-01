# Changelog

## 1.0.0 - April 2026

Initial public release.

- Core `track*` methods: `trackToolCall`, `trackAgentOutput`, `trackError`, `trackCustomEvent`, `trackWithIntent`
- Ed25519 passport event signing
- Canonical JSON serialization (RFC 8785-style)
- AES-256-GCM intent chain encryption
- Local buffer with exponential backoff retry (1s, 2s, 4s, 8s, 16s)
- LangChain callback handler at `@rankigi/sdk/langchain`
- Zero runtime dependencies (Node.js built-ins only)
