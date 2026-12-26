# Versioning

Starting with 1.0.0, semantic versioning covers the root of `@alysium/rosemary`: `createChatMemory` with the `prepareTurn` and `compact` methods it returns, `createModelFacts` and `testRecordStore`, wherever they are imported from. This includes their options, results, error codes and types. It also covers the saved record format. Within a major version, an app can upgrade and continue reading summaries it already stored.

- **Major** releases are required for incompatible changes to that API or the saved summary format.
- **Minor** releases can add compatible features. Changing the model the SDK uses to write summaries ships in a minor release. Its changelog names the new model ID. An app that maps the summary model to a direct provider, as [Use a direct provider](docs/ai-sdk.md#use-a-direct-provider) shows, adds that ID before upgrading.
- **Patch** releases contain compatible fixes.

Apart from the three root functions, the seven package subpaths (`/anthropic`, `/core`, `/posthog`, `/records`, `/recall`, `/models` and `/testing`) can introduce incompatible API changes in a minor release. If you import from one, check the changelog before upgrading to a new minor version.
