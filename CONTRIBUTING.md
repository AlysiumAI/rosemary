# Contributing to Rosemary

Use Node.js 22 or 24, or a 20.x release starting with 20.19. From the repository root, install development dependencies and run the checks.

```sh
npm ci
npm run typecheck
npm test
node examples/quickstart.mjs
```

The tests use fictional chats and require no API keys. Add a test for the behavior you change and update the [relevant guide](docs/README.md). If you change an export, check the [versioning policy](VERSIONING.md).

## Test an installation

After committing your changes locally, run `node scripts/check-clean-install.mjs`. It packs the committed revision with a temporary version, installs it in a new app offline, runs the examples and checks the TypeScript declarations.

To exercise the [AI SDK guide](docs/ai-sdk.md), pass one or more directories that already have `ai` installed to `node scripts/check-ai-sdk.mjs`. For example, with two neighboring apps, run `node scripts/check-ai-sdk.mjs ../app-with-ai-6 ../app-with-ai-7`. This check packs the working tree and uses local models.

## Report a problem

[Open an issue](https://github.com/AlysiumAI/rosemary/issues) with a minimal example, your Node.js and Rosemary versions, the result you expected and what you saw. Use invented messages and remove credentials. For security reports, follow the [private reporting instructions](SECURITY.md).
