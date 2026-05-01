# Contributing

This SDK implements the KYA standard. See [rankigi.com/standard](https://rankigi.com/standard) for the specification.

PRs welcome for bug fixes and improvements to the core `track*` methods and the buffer/retry logic.

## Development

```bash
npm install
npm run build
npm test
```

## Scope

Pull requests should focus on:

- Correctness of canonical JSON, hashing, and Ed25519 signing
- The buffer + retry path
- Type safety and TypeScript ergonomics
- Bug fixes in the LangChain callback handler

Out of scope: changes to the public API surface without prior discussion in an issue.
