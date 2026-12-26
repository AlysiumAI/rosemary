# Changelog

## 1.0.0

The first public release of [Rosemary](README.md) for Node.js.

- Use `createChatMemory()` to prepare the next model request. Rosemary keeps the newest complete exchanges that fit, with no default message count or reply reserve. [Set a reply budget](docs/settings.md#maxoutputtokens) if input and output share a window.
- Call `compact()` after saving a reply to summarize older exchanges. Store the record in your database, control [where a record can end](docs/compaction.md#record-boundaries) and reuse it on later turns.
- Connect a [keyword, embedding or hybrid index](docs/search.md#keyword-or-meaning-index). Rosemary verifies quotes against original messages during automatic lookup and when the model calls `search_conversation`.
- Use `createModelFacts()` to supply model limits and `testRecordStore()` to check your storage adapter.
- Get started with the [offline example](docs/getting-started.md) or [install with a coding agent](docs/install-with-ai.md).

See the [versioning policy](VERSIONING.md) for compatibility across releases.
