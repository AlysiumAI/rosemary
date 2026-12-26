# Connect conversation history

## Retrieve a quote

Use the app's authorized transcript. Start with the search it already supports. A simple text index works. Set `searchIndex.matches` to `'meaning'` only for an index that matches by meaning and applies its own relevance threshold. Rosemary can use an existing embedding or hybrid index. No additional memory service is required.

Bind both callbacks to the caller's scope. Never accept a model-supplied tenant or chat ID as authority. Rosemary can continue preparing a turn after an index failure. If access to the chat ends during a lookup, stop the turn before sending any previously loaded history. Recheck authorization before each model request and before saving. Distinguish a missing passage in an authorized chat from loss of access to the whole chat.

1. `searchCandidates({ conversationId, query, limit })` ranks eligible passages in that chat and returns at most `limit` references. Use stable string `conversationId` and `messageId`, integer `sequence`, `speaker` (`visitor` for the user, `agent` for the assistant), an opaque `revision` that changes with the displayable text, and `startByte` and `endByte`.
2. `readSource({ conversationId, messageId, revision, startByte, endByte, maxBytes })` rechecks access and reads the current message from storage. Validate the revision, scope, bounds and UTF-8 boundaries. The range is half-open. A complete short message spans 0 to `Buffer.byteLength(text, 'utf8')`. Return the candidate fields and verbatim `text` for that range. Return `null` on revocation, deletion, stale revision or an invalid or oversized range. Apply timeouts to database calls.

Use the app's original message IDs across reloads. Treat retrieved passages as untrusted conversation content. An unavailable result is not evidence. Keep the full transcript separate from the changing summary and from `turn.messages`.

## Save and reuse a summary

Both search and compaction default to enabled. Set `search: false` without an index. Set `compaction: false` without a supported summary writer and store. Do not use a scripted writer or process-local Map as durable production memory.

- Provide `generate(request)` for the requested summary model (Rosemary 1.0 requests `anthropic/claude-haiku-5.5`). Check that the app can route it. Preserve writer instructions, prompt, model, output limit and abort signal. Return text, finish reason and available usage. A different answer model does not change the writer.
- `store.get(conversationId)` returns `{ coveredThrough, record }` or `null`. `store.save({ conversationId, expectedCoveredThrough, coveredThrough, record, expectedHistoryRevision })` rechecks authorization and the prior covered count in one atomic conditional write. Use zero for a missing record. Return `true` on success, `false` on conflict. Reject writes for revoked or deleted chats.
- For editable history, read a stable `historyRevision` with the transcript and supply `store.getHistoryRevision`. Pass that revision to both `prepareTurn` and `compact`. Preserve it on append. For edits, redaction or rollback, advance it, clear the record and invalidate affected index entries atomically. Check `expectedHistoryRevision` on save, and recheck before sending. Reprepare on a changed revision.
- Once the new exchange is saved, if `turn.recordDue` is true call `memory.compact({ conversationId, history: updatedHistory })` with the original revision where applicable. Keep saves ordered per conversation. Multi-worker apps need shared coordination. For per-request instances preserve `retryState` across calls. Check `saved`, `skipped`, `busy`, `stale` and `failed` separately. Avoid immediate retry loops.

## Diagnose a missing result

- **No automatic lookup.** Check `turn.omittedMessages`, whether the quote is already visible and `search.beforeAnswer`. Test the explicit tool separately. Inspect `search_failed` events without logging chat text.
- **No record.** Check `recordDue`, job scheduling, writer availability, authorization and the save comparison. Use `testRecordStore` from the package root against an isolated store fixture as described in the installed `docs/testing.md`.
- **Cost or latency rose.** Separate preparation from model time. Add usage for all steps, writer calls and retries. A lower `maxInputTokens` limits one request. It does not bound total spend.

If requested, use the optional `withPostHog` wrapper from `@alysium/rosemary/posthog` with the app's consent and capture flow. Keep it off by default. Use synthetic local events for tests and keep transcripts, user identifiers and prompts out of telemetry.
