# API reference

Use the package root to prepare model input, summarize earlier messages and check your storage implementation.

| API | Use it to |
| --- | --- |
| [`createChatMemory()`](#createchatmemory) | Configure the model, [storage, search and limits](settings.md). |
| [`memory.prepareTurn()`](#memoryprepareturn) | Build the next request or inspect a [refusal](#refused). |
| [`memory.compact()`](#memorycompact) | Update the saved summary after the reply. |
| [`createModelFacts()`](#createmodelfacts) | Look up a model's context window or supply your own values. |
| [`testRecordStore()`](#testrecordstore) | Test conditional writes, locks and revocation. |

For runnable examples, see [Getting started](getting-started.md) and [Use Rosemary with the AI SDK](ai-sdk.md).

## Import

```js
import { createChatMemory, createModelFacts, testRecordStore } from '@alysium/rosemary';
```

The root also exports the types these functions use, such as `PrepareTurnRequest`, `PreparedTurn`, `CompactRequest` and `CompactResult`.

Semantic versioning covers the three functions wherever you import them from. That includes their options, results, error codes and types, and the saved record format. Everything else is in [subpaths](low-level-apis.md), which can change incompatibly in a minor release ([VERSIONING.md](../VERSIONING.md)).

## `createChatMemory()`

Sets up memory for a chat model and returns its `prepareTurn()` and `compact()` methods. Create one for each chat model and set of settings: one memory serves every chat.

### Parameters

`createChatMemory(options)` takes one object. [Settings](settings.md) explains each option.

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| [`model`](settings.md#model) | `string` | Required | The chat model's ID, as the [model facts](model-facts.md) know it. |
| [`store`](settings.md#store) | `MemoryRecordStore` | Required while compaction is on | Your record store: `get`, a conditional `save` and, for editable histories, `getHistoryRevision`. |
| [`generate`](settings.md#generate) | `MemoryGenerate` | Required while compaction is on | Your model call, through which the summary model writes each record. |
| [`searchIndex`](settings.md#searchindex) | `ConversationSearchPorts` | Required while search is on | Your search index: `searchCandidates`, `readSource` and an optional `matches`. |
| [`compaction`](settings.md#compaction) | `boolean \| CompactionOptions` | `true` | Turns compaction on or off, or holds the four settings below. |
| [`compaction.atPercent`](settings.md#compactionatpercent) | `number` | 80 | The percentage of the room the hard limit leaves for messages, `compactionWindow.hardLimitTokens`, at which a record is due. |
| [`compaction.atTokens`](settings.md#compactionattokens) | `number` | None | A token count at which a record is due, if the conversation reaches it before `atPercent`. |
| [`compaction.recordCharacters`](settings.md#compactionrecordcharacters) | `number` | 12,000 | The target record size, from 1 to 25,600 characters. |
| [`compaction.verbatimUserTokens`](settings.md#compactionverbatimusertokens) | `number` | 12,000 | The most estimated tokens a turn adds for original user messages. |
| [`search`](settings.md#search) | `boolean \| MemorySearchSettings` | `true` | Turns search on or off, or holds the two settings below. |
| [`search.resultBytes`](settings.md#searchresultbytes) | `number` | 8,192 | The search room, in UTF-8 bytes. At least 144. |
| [`search.beforeAnswer`](settings.md#searchbeforeanswer) | `boolean` | `true` | Whether to run the [search before the answer](search.md#the-search-before-the-answer) when `message` is the user's and the turn leaves older messages out. |
| [`maxInputTokens`](settings.md#maxinputtokens) | `number` | Full window less any reply reserve | Lowers the hard limit. |
| [`maxOutputTokens`](settings.md#maxoutputtokens) | `number` | No reserve | Optional positive whole number of tokens to leave available for the answer. |
| [`maxMessages`](settings.md#maxmessages) | `number` | None | The most history messages a turn sends, in whole exchanges, besides the exchange a non-user `message` continues. With compaction on, it also sets the verbatim tail. |
| [`onEvent`](settings.md#onevent) | `(event: MemoryEvent) => unknown` | None | Called with each failure Rosemary works around. |
| [`countTokens`](settings.md#counttokens) | `({ modelId, text }) => number \| Promise<number>` | None | Your provider's token count, called at most once a turn. |
| [`summaryCalls`](settings.md#summarycalls) | `MemorySummaryCalls` | None | `approve` and `report` hooks for each summary call. |
| [`lock`](settings.md#lock) | `MemoryLock` | A lock that holds within one process | Keeps one `compact()` per chat at a time. |
| [`retryState`](settings.md#retrystate) | `MemoryRetryState` | This memory's own count | Your storage for `compact()`'s backoff, for an app that makes a new memory per request. |
| [`models`](settings.md#models) | `ModelFactsResolver` | A resolver the memory makes | The [`createModelFacts()`](#createmodelfacts) resolver to look the model up in. |
| [`economics`](settings.md#economics) | `MemoryInputPolicy` | Off | Turns on strict input planning. |

### Returns

A `Memory`: `{ prepareTurn, compact }`.

Setup is synchronous and makes no network call. It throws a `TypeError` that names an unknown option or a value it can't use. A missing `store`, `generate` or `searchIndex` throws an `Error` that names each one and the setting that turns its feature off. A missing `model` throws a `TypeError`.

Setup doesn't check `economics`. A policy Rosemary can't use refuses each turn, and each `compact()` fails with `invalid_request`.

## `memory.prepareTurn()`

Chooses what one model call sends: the chat's record, the newest history that fits, and the search tool. Call it before each model call.

### Parameters

`memory.prepareTurn(turn)` takes one object.

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `conversationId` | `string` | Required | The chat's ID. |
| `history` | `readonly Message[]` | Required | The conversation so far, oldest first: `user`, `assistant` and `tool` messages. |
| `message` | `Message` | Required | The new message, always sent last. When it isn't the user's, such as a tool result, its whole exchange goes with it. |
| `instructions` | `string` | None | The system prompt. It counts toward the turn's size, but Rosemary doesn't add it to `messages`. Pass it to the model call as `instructions` on AI SDK 7, or `system` on AI SDK 6 ([Use AI SDK 6](ai-sdk.md#use-ai-sdk-6)). |
| `historyRevision` | `string` | None | The [history revision](compaction.md#history-revisions), read with `history`. Required when `store` has `getHistoryRevision`. Leave it out otherwise. |
| `economics` | `MemoryInputPolicy` | The `economics` setting | This turn's strict input policy. Its route and counter replace the setting's, and the memory's limits still apply. |

`Message` is your own message type, such as the AI SDK's `ModelMessage`. Rosemary reads each message's `role` and returns the same objects. Put the system prompt in `instructions`, because a `system` message is refused.

### Returns

A promise of a `PreparedTurn`: `ready` or `refused`. It never rejects.

#### Ready

| Name | Type | Description |
| --- | --- | --- |
| `status` | `'ready'` | The turn can be sent. |
| `messages` | `(Message \| MemoryRecordMessage \| MemorySearchMessage)[]` | What to send, in order: the record message, the newest history that fits, the search message, then `message`. The record and search messages are Rosemary's own `user` messages, and either can be absent. The rest are your own objects. |
| `tools` | `MemoryTools` | `{ search_conversation }` while search is on, otherwise `{}`. Pass them beside the messages, with your own tools. [Search](search.md#the-search-tool) describes the tool. |
| `record` | `MemorySentRecord \| null` | The saved record the turn sends: `{ coveredThrough, estimatedTokens }`, how many messages it covers and the record message's token estimate as sent. `null` with compaction off, before the first record, or when the turn leaves the record out. |
| `omittedMessages` | `number` | How many of the oldest history messages the turn doesn't send word for word. Each is either covered by the record or left out, to fit or by `maxMessages`. The history the turn sends is `history.slice(omittedMessages)`. It can be below `record.coveredThrough`, because an exchange the record covers in part is sent whole. |
| `recordDue` | `boolean` | `true` once the conversation reaches `compactionWindow.thresholdTokens`: run `compact()` after the reply. Always `false` with compaction off. |
| `compactionWindow` | `CompactionWindowReport` | Where a record is due and what set it. Present only with compaction on. |
| `estimatedInputTokens` | `number` | The token estimate of `messages` and the instructions, without the search message, which comes out of the search room. On a turn planned on your `countTokens` count, it's scaled to that count. On a strict turn it's `inputPlan.estimatedInputTokens`, which includes the search tool's definition and the search message. [Token counting](token-counting.md) explains both. |
| `tokenCount` | `MemoryTokenCount` | How the turn was measured. |
| `maxInputTokens` | `number` | The hard limit for the whole model call. With search on, it includes [what search sets aside](token-counting.md#the-token-estimate). On a strict turn it's `inputPlan.maxInputTokens`, which sets nothing aside for search results. Provider overhead and later steps need room of their own. |
| `priceStep` | `ModelPriceStep` | Where the model's higher input price starts: `{ state: 'threshold', threshold }`, `{ state: 'none_published' }` or `{ state: 'unknown' }`. It comes from the model facts, or from `economics.route` on a strict turn. |
| `inputPlan` | `MemoryInputPlan` | Present only with strict input planning: its limits, your count and what it left out. [Token counting](token-counting.md#strict-input-planning) lists its fields. |

`tokenCount` is one of these:

| Value | Meaning |
| --- | --- |
| `{ status: 'estimated' }` | The token estimate alone decided the turn, as no count was needed or the memory has no `countTokens`. A strict turn reports this too, but your `countInput` measured and decided it. Its measured total is `inputPlan.verifiedInputTokens`. |
| `{ status: 'counted', tokens, fits }` | Your `countTokens` counted the whole conversation as `tokens`, the turn's only measured value. `fits` says whether that's within the hard limit less [what search sets aside](token-counting.md#what-the-count-decides) on the count's scale. |
| `{ status: 'failed', reason }` | `countTokens` threw (`threw`), answered something other than a positive whole number (`invalid_count`), or took over 1 second (`timeout`). The estimate decided. |

`compactionWindow` holds:

| Name | Type | Description |
| --- | --- | --- |
| `target` | `number \| null` | `compaction.atTokens`, or `null` when it's unset. |
| `percentOfLimit` | `number` | `compaction.atPercent`, 80 by default. |
| `hardLimitTokens` | `number` | The room the hard limit leaves for messages, which the threshold is a share of. With search on, it's the hard limit less [what search sets aside](token-counting.md#the-token-estimate), which is more on a turn [planned on your count](token-counting.md#what-the-count-decides). On a strict turn it's `inputPlan.maxInputTokens`, with nothing set aside. |
| `hardLimitSetBy` | `'model_limit' \| 'host_budget'` | `'model_limit'` when the chat model's window set the hard limit, `'host_budget'` when your own limit did, such as `maxInputTokens`. |
| `thresholdTokens` | `number` | Where a record is due: the lowest of the target, `percentOfLimit` of `hardLimitTokens` and `hardLimitTokens`. `raisedFrom` says when Rosemary skipped a lower one. |
| `setBy` | `'target' \| 'percent' \| 'hard_limit'` | Which of those set `thresholdTokens`. |
| `raisedFrom` | `'target' \| 'percent' \| null` | The lower threshold Rosemary skipped because the record and the verbatim tail already reach it, or `null`. |
| `estimatedConversationTokens` | `number \| null` | The size of the record and every message since it, or of the whole history, with the instructions and `message`. It includes messages `maxMessages` leaves out. It's a token estimate, on your count's scale when the turn is planned on your count. On a strict turn it's your `countInput` total for the same messages, a measured value that includes the search definition. `null` when it can't be estimated. |
| `due` | `boolean \| null` | Whether `estimatedConversationTokens` has reached `thresholdTokens`. `null` when `estimatedConversationTokens` is `null`, which leaves `recordDue` `false`. |

#### Refused

| Name | Type | Description |
| --- | --- | --- |
| `status` | `'refused'` | The turn can't be sent as planned. |
| `reason` | `string` | One of the reasons below. |
| `inputPlan` | `MemoryInputPlan` | On a strict turn refused with `required_input_overflow`, or with `input_count_unavailable` after `countInput` failed: the plan of the request that failed. A policy without a `countInput` function is refused without it. |

| Reason | When |
| --- | --- |
| `model_unavailable` | The model facts give no window for `model`, or the lookup failed. |
| `invalid_turn` | The request can't be read, or the history changed during the turn. Unreadable means an empty `conversationId`, a non-string `instructions`, a `system` or unknown role, or content JSON can't hold. A `historyRevision` that is missing, unexpected or no longer current also refuses the turn. |
| `required_input_overflow` | The instructions, `message` and the exchange it continues don't fit on their own. With search on, they must fit in the hard limit less what search sets aside. On a strict turn, your count of them with the search definition passes `inputPlan.maxInputTokens`. |
| `budget_unavailable` | The limits leave no room for input. For example, `maxOutputTokens` and [what search sets aside](token-counting.md#the-token-estimate) take more than the window, or `maxInputTokens` is below what search sets aside. |
| `invalid_input_policy` | An `economics` policy is malformed. It needs a positive whole `maxInputTokens`, `baseTierOnly: true`, or both. |
| `route_unavailable` | The route is missing, names another model, or lacks a usable ID, version or window. The model facts' window must also be [`verified`](model-facts.md#how-far-to-trust-a-window), and a window from the AI Gateway's model list never is. |
| `price_unavailable` | The route lacks a `priceVersion` or a usable `priceStep`, or its step is `unknown` with `baseTierOnly`. |
| `input_count_unavailable` | `countInput` is missing, or didn't return a usable count within 1 second. |
| `invalid_source_history` | A history message serializes to no text, as when its `toJSON` returns `undefined`. |
| `invalid_recent_message_limit`, `invalid_compaction_window` | [`planMemoryTurn`](low-level-apis.md#turn-planning)'s refusals for a bad `maxMessages` or compaction setting. Setup runs the same checks first, so `prepareTurn()` isn't expected to return these. |

## `memory.compact()`

Writes the chat's next record on top of its last one and saves it to your store. It folds in messages from before the verbatim tail. Run it in the background after the reply when the turn said `recordDue`. `prepareTurn()` never waits for it.

### Parameters

`memory.compact(request)` takes one object.

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `conversationId` | `string` | Required | The chat's ID. |
| `history` | `readonly MemoryMessage[]` | Required | The whole conversation from its first message, now with the reply. A record's `coveredThrough` counts these messages from 1. |
| `historyRevision` | `string` | None | The [history revision](compaction.md#history-revisions) read with this `history`. Required when `store` has `getHistoryRevision`. Don't refresh it for a queued job. |
| `economics` | `MemoryInputPolicy` | The `economics` setting | The policy the turns used, so `compact()` keeps the same verbatim tail they keep. |
| `recordEnds` | `readonly number[]` | Every complete exchange | Allowed message counts at which a record can end. Only [whole exchanges](compaction.md#record-boundaries) qualify. |

### Returns

A promise of a `CompactResult`. It never rejects.

| Status | Meaning |
| --- | --- |
| `saved` | A record was saved. A failure in a later fold still returns `saved`, with the coverage saved so far. |
| `stale` | The job's view of the chat is out of date. If the job called the summary model, this outcome counts toward [backoff](compaction.md#backoff-and-retrystate). Another save got there first, the history revision changed, or `history` changed or doesn't match the saved record. A saved record Rosemary can't read also gives `stale`, until a fold covers more messages than it ([Records a turn can't use](limits.md#records-a-turn-cant-use)). |
| `busy` | Another job holds the chat's lock. |
| `skipped` | The job wrote no record, for a `reason` below. |
| `failed` | The job saved nothing, for a `reason` below. Each failure also goes to `onEvent` as `compaction_failed`. |

Depending on its status, the result also has:

| Name | Type | On | Description |
| --- | --- | --- | --- |
| `coveredThrough` | `number` | `saved` | How many of the chat's messages, counted from the first, the record now covers. |
| `usage` | `MemoryCompactionUsage` | `saved`, `failed`, and `skipped` with `record_would_be_empty` | `{ calls, inputTokens, outputTokens }`: the summary calls the job made and the tokens they reported, summed. A count that any call didn't report is `null`. A job that ends before any call reports `{ calls: 0, inputTokens: 0, outputTokens: 0 }`. |
| `dropped` | `MemoryDroppedEntries` | `saved`, `stale` | Present when a record the job saved left out entries that failed Rosemary's checks. It's `{ count, reasons }`: how many it dropped, and how many for each reason, such as `{ count: 2, reasons: { unverified_text: 1, invalid_citation: 1 } }`. Reasons can be `invalid_citation`, `unverified_text`, `invalid_chronology`, `tainted_instruction` or `invalid_record`. [Compaction](compaction.md#how-rosemary-checks-a-record) explains the checks. |
| `reason` | `string` | `skipped`, `failed` | One of the reasons below. |
| `maxInputTokens` | `number` | `failed` with `fold_over_budget` | The most input one fold reads, in estimated tokens. It includes the previous record and the summary model's instructions. |

| Skipped reason | When |
| --- | --- |
| `compaction_off` | Compaction is off. |
| `nothing_to_fold` | The record already covers every message before the verbatim tail, or `recordEnds` allows no later boundary. |
| `backing_off` | The chat is waiting out its [backoff](compaction.md#backoff-and-retrystate) after an unsuccessful attempt. `compact()` returns at once, with no summary call and no event. |
| `record_would_be_empty` | Saving would erase the previous record, so the record and its coverage stay as they were. This counts as an unsuccessful attempt. |

| Failed reason | When |
| --- | --- |
| `invalid_request` | The request can't be read: it isn't an object, `conversationId` is empty, `history` isn't an array, or a message has a `system` or unknown role or content JSON can't hold. An invalid `recordEnds` value (anything other than an array of positive safe integers) or a missing or unexpected `historyRevision` also fails, as does an `economics` policy Rosemary can't use. No policy is usable without a [`verified`](model-facts.md#how-far-to-trust-a-window) window, which the AI Gateway's model list never gives. |
| `model_unavailable` | The model facts give no window for `model`, or the lookup failed. |
| `lock_failed` | The lock's `reserve` threw, rejected, or answered neither a lease ID nor `null`. |
| `store_failed` | The store's `get` or `save` threw, rejected, or answered something unreadable. |
| `fold_over_budget` | A whole exchange or a group of exchanges between permitted record boundaries is [too big for a fold](limits.md#the-largest-message-one-fold-takes). |
| `admission_refused` | `summaryCalls.approve` refused the call or threw. |
| `settlement_unavailable` | `summaryCalls.report` threw or rejected, so Rosemary discarded the call's reply, and no earlier write whose report succeeded was left to save. |
| `timeout` | A summary call ran past the job's [time budget](limits.md#calls-and-run-time). |
| `provider_error` | `generate` threw or rejected, or its reply finished for a reason other than `'stop'` or `'length'`. |
| `length_limit` | The reply was cut off at its `maxOutputTokens`, with `finishReason: 'length'`. |
| `invalid_record` | The reply isn't a record, or every entry in it failed Rosemary's checks. |

The `MemoryCompactionFailure` type also names reasons that only `writeContinuityRecord` in [`/records`](low-level-apis.md#records) returns, such as `attempt_limit` and `condense_exhausted`. `compact()` doesn't return them.

## `createModelFacts()`

Creates a resolver that looks up each model's window, output limit and price step. Pass it as `models` to share one resolver across memories or to [add a model](model-facts.md#add-a-model).

[Model facts](model-facts.md) explains the sources, their order and the background refresh. `@alysium/rosemary/models` exports the entry and result types, such as `ModelFactsEntry` and `ModelFactsResult`.

### Parameters

`createModelFacts(options)` takes one optional object.

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `models` | `Record<string, ModelFactsEntry>` | None | Facts to add or override, keyed by model ID. They win over every source. |
| `source` | `ModelFactsSource` | None | Your own async lookup. It gets the requested model IDs and answers facts for those it knows. Its facts rank below `models` and above the AI Gateway's model list. |
| `gateway` | `boolean` | `true` | Whether to use the AI Gateway's model list after your facts. The package ships a copy fetched December 16, 2026 ([Model facts](model-facts.md)). `false` leaves only your facts and never fetches. |
| `refreshMs` | `number \| false` | 24 hours | How long, in milliseconds, a copy of the list serves before a lookup refreshes it in the background. `false` stops automatic refreshes. |
| `fetch` | `ModelFactsFetch` | The global `fetch` | The function that fetches the list. |

A `ModelFactsEntry` holds one model's facts. Leave a fact out to take it from the next source.

| Name | Type | Description |
| --- | --- | --- |
| `contextWindowTokens` | `number` | The model's whole window in tokens, input and output together. |
| `maxOutputTokens` | `number` | The most tokens the model writes in one answer. |
| `priceStep` | `ModelPriceStep` | Where a higher input price starts: `{ state: 'threshold', threshold }`, `{ state: 'none_published' }` or `{ state: 'unknown' }`. |
| `calibrationFamily` | `string` | Your estimator's text-factor family for this model. |
| `ceilingState` | `'verified' \| 'catalog_only' \| 'seeded' \| 'stale' \| 'inactive'` | [How far to trust](model-facts.md#how-far-to-trust-a-window) `contextWindowTokens`. Give it only with `contextWindowTokens`. Default: `'verified'`. |

`createModelFacts()` throws a `TypeError` for an unknown option, an option value it can't use or a fact it can't use. A `source` that throws, or answers a fact Rosemary can't use, makes that lookup reject. A memory then answers `model_unavailable`.

### Returns

A `ModelFactsResolver`. Create one and reuse it.

Each new resolver starts from the copy of the list that ships in the package. By default, its first lookup starts a background refresh once that copy is a day old. The shipped copy is already older than that, so a resolver made per request fetches the list on every request.

| Name | Type | Description |
| --- | --- | --- |
| `resolve(modelIds)` | `(modelIds: string \| readonly string[]) => Promise<ModelFactsResult>` | Looks up a model, or a primary model and its fallbacks. It never waits on a refresh. |
| `refresh()` | `() => Promise<{ fetchedAt, stale } \| null>` | Refreshes the list now. It never rejects, and answers `null` when `gateway` is `false`. |

`resolve()` answers a `ModelFactsResult`:

| Name | Type | Description |
| --- | --- | --- |
| `status` | `'ready' \| 'missing'` | `'missing'` when a requested model has no known window. |
| `models` | `readonly ModelFacts[]` | One `ModelFacts` per requested model, in order: the `ModelFactsEntry` fields, plus `modelId` and `sources`. `sources` says where each fact came from: `'app'`, `'source'`, `'gateway'` or `null`. |
| `tightest` | `{ ceiling, maxOutputTokens, priceStep }` | The smallest window and output limit, and the lowest price step, across the models. |
| `missing` | `readonly string[]` | The requested models no source gives a window for. |
| `gateway` | `{ fetchedAt, stale } \| null` | The copy of the list these facts used, or `null` when `gateway` is `false`. |

## `testRecordStore()`

Checks that your record store keeps the rules compaction relies on. Run it in your test suite: [Testing](testing.md#check-your-record-store) shows how.

### Parameters

`testRecordStore(createStore)` takes one function.

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `createStore` | `() => MemoryStoreUnderTest \| Promise<MemoryStoreUnderTest>` | Required | Called once per rule. Each call must return a new chat with nothing saved. |

A `MemoryStoreUnderTest` holds:

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `conversationId` | `string` | Required | A chat the store authorizes, with nothing saved yet. |
| `store` | `MemoryRecordStore` | Required | The `store` you pass to `createChatMemory()`. |
| `revoke` | `() => void \| Promise<void>` | Required | Ends access to the chat the way your app does: delete it or revoke its access. |
| `lock` | `MemoryLock` | The default lock | The `lock` you pass to `createChatMemory()`, if you pass one. |
| `revise` | `() => void \| Promise<void>` | None | Edits the chat, rotating its history revision and invalidating its record. Required when `store` has `getHistoryRevision`. |

A pipeline built on the [`/core`](low-level-apis.md#core) planners can return a `RecordStoreUnderTest` instead: `{ conversationId, checkpoints, scheduler, revoke }`.

### Returns

A promise that resolves when the store keeps every rule:

1. A save succeeds only if nothing else was saved since its job started. Otherwise it's refused as stale.
2. Only one compaction runs per chat at a time.
3. Nothing loads or saves once the chat is deleted or its access is revoked.

Each saved record must also load back unchanged (the round trip). At the first failure, the promise rejects with an `Error` that names it, such as `Record store failed rule 3: …`.
