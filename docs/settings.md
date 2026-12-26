# Settings

Pass one options object to `createChatMemory()`. Compaction and search are on by default. Rosemary uses your model’s context window to choose how much history fits. You can leave all message and token limits unset.

| To send | Required options | Example |
| --- | --- | --- |
| Recent messages | `model`, `compaction: false`, `search: false` | [Getting started](getting-started.md) |
| A summary and recent messages | `model`, `store`, `generate`, `search: false` | [Compaction](compaction.md#what-your-chat-needs) |
| Recent messages and search results | `model`, `searchIndex`, `compaction: false` | [Search](search.md#connect-an-index) |
| A summary, recent messages and search results | `model`, `store`, `generate`, `searchIndex` | [Full AI SDK example](ai-sdk.md#quickstart) |

The following example opts into two limits for a chat without summaries or search. It keeps up to six earlier messages within an 8,000-token input budget.

```js
import { createChatMemory } from '@alysium/rosemary';

const memory = createChatMemory({
  model: 'anthropic/claude-haiku-5.5',
  compaction: false,
  search: false,
  maxMessages: 6,
  maxInputTokens: 8_000,
  maxOutputTokens: 1_024,
});
```

Setup is synchronous and makes no network calls. Unknown options and invalid types or ranges throw a `TypeError`. A missing store, generator or index throws an `Error` listing the missing parts and how to disable each feature. Setup skips validation of `economics`, `searchIndex.matches` and model-specific limits.

## Required parts

### `model`

**Required.** Use a nonempty [model ID](model-facts.md) such as `'anthropic/claude-haiku-5.5'`. An unknown ID passes setup. On lookup, `prepareTurn()` refuses the turn and `compact()` fails with `model_unavailable`, triggering [backoff](#retrystate).

### `store`

**Required for compaction.** Implement an asynchronous [record store](compaction.md#the-record-store).

- `get(conversationId)` returns `{ coveredThrough, record }` or `null`.
- `save(record)` checks access and compares the stored count with `expectedCoveredThrough` in the same write. Return `true` on success and `false` on conflict.
- Add `getHistoryRevision(conversationId)` if earlier messages can change. Check `expectedHistoryRevision` when saving [editable histories](compaction.md#history-revisions).

Verify your implementation with [`testRecordStore()`](testing.md#check-your-record-store).

### `generate`

**Required for compaction.** Rosemary requests summaries from `anthropic/claude-haiku-5.5` regardless of your chat model. With AI SDK 7, use `generate: (request) => generateText(request)`. See [AI SDK 6](ai-sdk.md#use-ai-sdk-6) or [direct providers](ai-sdk.md#use-a-direct-provider) for other clients.

### `searchIndex`

**Required for search.** Scope both [index methods](search.md#connect-an-index) to the authorized conversation.

- `searchCandidates(request)` returns ranked passage references for `request.query`.
- `readSource(request)` rereads the exact passage or returns `null` if unavailable.

Set `matches` to `'meaning'` for semantic search. The default is `'words'`.

## Limits

Rosemary estimates input size by default. See [strict input planning](#economics) for a limit enforced with your own counter.

### `maxInputTokens`

**Positive integer.** The default is the model’s full context window less any reply reserve. Set a lower value to cap input, for example to stay [below a price increase](token-counting.md#staying-under-a-price-step). Higher values have no effect.

### `maxOutputTokens`

**Optional positive integer.** Omit `maxOutputTokens` to reserve no space for the reply. An explicit `0` is invalid.

For a model with a shared 128,000-token window, setting `maxOutputTokens: 8_192` leaves up to 119,808 tokens for input. A lower `maxInputTokens` reduces that budget further. Search and other request content use part of the remaining space. If the reserve leaves [no room for input](limits.md#a-hard-limit-with-no-room), Rosemary refuses the turn.

Rosemary uses this value to plan the input. Set the same value on your model call to limit the actual reply. The model’s [published output limit](model-facts.md#where-facts-come-from) still applies.

With the same model, search disabled and no explicit token limits, `turn.maxInputTokens` is 128,000. A strict `countInput` callback receives `maxOutputTokens: 0` when the option is omitted.

### `maxMessages`

**Nonnegative integer. No default cap.** Limit earlier messages while keeping whole exchanges. A limit of 3 may keep just 2 messages if the next older exchange contains 2 more.

The new message and any exchange it continues, such as a pending tool call, fall outside this cap. With compaction enabled, the same limit determines which recent exchanges [stay in full](how-it-works.md#the-verbatim-tail) alongside the record.

## Compaction

### `compaction`

**Defaults to `true`.** Pass an object with any of the four options below. For example, `compaction: { atPercent: 70, verbatimUserTokens: 2_000 }` starts summaries earlier and limits the original text sent with each record.

When `turn.recordDue` is `true`, [run compaction after the reply](compaction.md#run-compact-after-the-reply). Setting `compaction: false` keeps `recordDue` false, omits `compactionWindow` and makes `compact()` return `{ status: 'skipped', reason: 'compaction_off' }`.

### `compaction.atPercent`

**Integer from 1 to 100. Defaults to 80.** Trigger compaction at a percentage of the input space available for messages. With 8,000 tokens available and search disabled, 80% means 6,400 tokens. At 100%, older messages may drop out before the first record is ready.

### `compaction.atTokens`

**Positive integer. Unset by default.** Use a fixed threshold when you want to summarize earlier across models. Rosemary starts with the lower of this value and the percentage threshold. It can [raise the threshold](compaction.md#when-a-record-is-due) if the record and recent exchanges already fill it. Use [`maxInputTokens`](#maxinputtokens) to limit input size.

### `compaction.recordCharacters`

**Integer from 1 to 25,600. Defaults to 12,000.** Set the target length of the saved record. Larger records leave less space for new messages and can take [longer to write](limits.md#calls-and-run-time). Reduce the target if you see `record_unused` with `checkpoint_over_budget`.

### `compaction.verbatimUserTokens`

**Nonnegative integer. Defaults to 12,000.** Limit the estimated tokens spent on [original user messages](compaction.md#original-user-messages) from the summarized history. Quotes use spare space and can add cost on each model call, including tool follow-ups. Set `0` to omit them. Turns that invoke `countTokens` also omit them.

## Search

### `search`

**Defaults to `true`.** Pass an object with either or both options below. Set `search: false` to disable automatic lookup and the `search_conversation` tool and free the space reserved for search.

### `search.resultBytes`

**Integer of at least 144. Defaults to 8,192 UTF-8 bytes.** The automatic search can use up to half this budget, including its introductory note. The tool gets the rest. Increasing the [search budget](search.md#the-search-room) leaves less space for history under the default token estimate.

### `search.beforeAnswer`

**Defaults to `true`.** When a turn omits older messages, Rosemary searches for passages matching the user's new message and inserts matches before it. Set `search: { beforeAnswer: false }` to let the model decide when to search and give the tool the entire budget.

## Hooks

### `onEvent`

**Optional.** Receive [failure events](events-and-metrics.md#failure-events) with `onEvent: (event) => console.warn(event.type)`. Rosemary ignores exceptions and rejected promises from this handler.

### `countTokens`

**Optional.** Supply a [provider tokenizer](token-counting.md#counting-with-counttokens). The function receives `{ modelId, text }` and returns a positive integer or a promise for one. Rosemary falls back to its estimate if the count fails or takes longer than one second.

### `summaryCalls`

**Optional.** By default Rosemary allows every summary call without reporting usage to your app. To [manage charges](compaction.md#charging-for-summary-calls), provide both hooks.

- `approve(call)` runs before each attempt, including retries. Return `true` to approve, `{ tag }` to approve with an AI Gateway tag, or `false` to decline.
- `report(call, used)` runs once per approved attempt, including timeouts and errors.

### `lock`

**Defaults to a process-wide lock.** The lease follows the [job time budget](limits.md#calls-and-run-time), three minutes by default. Supply a shared lock across processes. Allow enough time for slow store or billing operations, which can outlast the default lease.

- `reserve(conversationId)` returns a lease ID or `null` if the chat is busy.
- `release(leaseId)` frees the chat.

### `retryState`

**Defaults to in-memory storage per instance.** Persist [retry counts](compaction.md#backoff-and-retrystate) when each request creates a new memory.

- `get(key)` returns the saved entry or `null`. Failed or invalid reads fall back to the local count.
- `set(key, entry)` stores the entry unchanged. A successful record save passes `null` to clear it. Rosemary ignores failed writes.

The key is `{ conversationId, historyRevision }`, with `null` for a missing revision. The entry is `{ failures, longestHistory, turns }`. In a durable workflow, run each method as a separate step.

## Advanced

### `models`

By default each memory creates a [model resolver](model-facts.md) on first use and refreshes the Gateway catalog in the background. Supply your own resolver to share it across instances, add models or [disable refresh](model-facts.md#turn-off-the-refresh) with `createModelFacts({ refreshMs: false })`.

### `economics`

**Off by default.** Enable [strict input planning](token-counting.md#strict-input-planning) with `route`, `countInput(candidate)`, and either `maxInputTokens`, `baseTierOnly: true` or both.

- `route` provides the model ID, route ID, route version, context window, pricing version and price step.
- `countInput` measures each candidate request locally.
- `maxInputTokens` sets a total input ceiling. `baseTierOnly` keeps the input below the first higher-priced token.

Supply a verified context window through [`models`](#models). The default Gateway catalog alone produces `route_unavailable`. Invalid policies pass setup but [refuse turns](api-reference.md#refused) and cause `compact()` to fail with `invalid_request`. A failed count affects only that turn. Inspect `turn.inputPlan` on ready turns for limits, counts and omissions.
