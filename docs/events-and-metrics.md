# Events and metrics

Inspect `turn.record` to see which summary the model received. Use `turn.omittedMessages` to count how many earlier messages Rosemary left out.

Subscribe to [failure events](#failure-events) to catch problems such as an unavailable search index even when the turn succeeds. You can also [send metrics to PostHog](#send-metrics-to-posthog).

## What results report

| Field | On | Meaning |
| --- | --- | --- |
| `record` | A ready turn | The saved record the turn sends, as `{ coveredThrough, estimatedTokens }`, or `null` when it sends none. `coveredThrough` is how many messages the record covers. `estimatedTokens` is the token estimate of the record message as sent. |
| `omittedMessages` | A ready turn | How many history messages, counted from the first, the turn doesn't send word for word. These are the messages the record covers and those left out to fit the hard limit or `maxMessages`. |
| `usage` | `saved`, `failed` and some `skipped` results of `compact()` | The summary calls the job sent to `generate` and the tokens they reported ([`memory.compact()`](api-reference.md#memorycompact)). |

A `stale` result carries no `usage`. For billing, use [`summaryCalls.report`](compaction.md#charging-for-summary-calls), which receives each approved attempt, including calls from stale jobs. A `stale` job that called `generate` counts toward [retry backoff](limits.md#when-a-fold-fails). The [API reference](api-reference.md) lists every result field.

## Failure events

Pass `onEvent` to `createChatMemory()` to receive failure events. You can log just the type and reason to keep conversation IDs out of your logs.

```js
const memory = createChatMemory({
  ...options,
  onEvent: (event) => console.warn('rosemary', event.type, 'reason' in event ? event.reason : event.reasons),
});
```

Each event is a `MemoryEvent`, such as `{ type: 'search_failed', reason: 'index_failed', conversationId: 'chat-42' }`. Events carry no query, passage, record, prompt, message or error text. Rosemary doesn't wait for a promise `onEvent` returns, and ignores a throw or rejection from it.

| `type` | Other fields | Sent when |
| --- | --- | --- |
| `search_failed` | `reason`, `conversationId` | A call to your search index threw or rejected, in the search tool or the search before the answer. A failed search sends no passages, and a failed read leaves out only that match. See [Search](search.md). |
| `count_failed` | `reason`, `conversationId` | `countTokens` failed, so the turn used the token estimate. See [Token counting](token-counting.md#when-a-count-fails). |
| `record_unused` | `reason`, `conversationId` | A turn left the saved record out and sent the newest messages that fit. Rosemary sends no event while the store has no record for the chat. See [Limits](limits.md#records-a-turn-cant-use). |
| `compaction_failed` | `reason`, `conversationId`, `maxInputTokens` | `compact()` returned `failed`. Only `fold_over_budget` includes `maxInputTokens`, the [estimated limit for a whole exchange or group](limits.md#the-largest-message-one-fold-takes). `conversationId` is `''` when the request had none. |
| `record_entries_dropped` | `conversationId`, `count`, `reasons` | `compact()` saved a record but left out `count` entries that failed Rosemary's checks. `reasons` counts them by reason, such as `{ invalid_citation: 1 }`. Rosemary sends one event per such record, even when a later fold fails. See [Compaction](compaction.md#how-rosemary-checks-a-record). |

Use `reason` to identify the cause of a `search_failed`, `count_failed` or `record_unused` event.

| `reason` | Event | Meaning |
| --- | --- | --- |
| `index_failed` | `search_failed` | Your index's `searchCandidates` threw or rejected. |
| `read_failed` | `search_failed` | Your index's `readSource` threw or rejected. |
| `threw` | `count_failed` | `countTokens` threw or rejected. |
| `invalid_count` | `count_failed` | `countTokens` answered anything but a positive whole number, such as 0. |
| `timeout` | `count_failed` | `countTokens` didn't answer within 1 second. |
| `checkpoint_stale` | `record_unused` | The record can't be read or verified against this history. |
| `checkpoint_unavailable` | `record_unused` | The store's `get` threw, rejected or answered something unreadable. |
| `checkpoint_over_budget` | `record_unused` | The record and the messages since it no longer fit. |

## Send metrics to PostHog

`withPostHog(memory, options)`, from `@alysium/rosemary/posthog`, wraps a memory for opt-in metrics. Each `prepareTurn`, `compact` and `search_conversation` call then passes one `rosemary_operation` event to your `capture` callback.

Wrap the memory once at setup. Use the wrapped memory to call `prepareTurn`, pass its tools to the model and schedule `compact`.

```js
import { createChatMemory } from '@alysium/rosemary';
import { withPostHog } from '@alysium/rosemary/posthog';

const base = createChatMemory(options);
const memory = withPostHog(base, {
  enabled: hasConsent(),
  capture(event, properties) {
    if (hasConsent()) return client.capture({ distinctId: opaqueHostId, event, properties });
  },
});
```

Here `client` is your [PostHog Node client](https://posthog.com/docs/libraries/node), and `hasConsent()` is your consent check. Set `distinctId` to an approved, opaque ID scoped to this app, and keep identity out of the event properties. Your app owns client setup, consent, sampling, delivery and flushing.

> [!WARNING]
> A memory serves every chat you pass it. Never bind a shared memory's `capture` to one customer's ID.

`enabled` defaults to `true` and is read once, when you wrap, so check consent again inside `capture`. Unless `capture` is a function and `enabled` is `true`, `withPostHog` returns `base` unchanged. A truthy value such as `1` or `'yes'` leaves metrics off too, so pass a boolean.

The root API sends no metrics. The adapter hands each operation event to `capture` and leaves delivery to your app. Failure events from `onEvent` stay separate.

The adapter runs on every Node.js version Rosemary supports. Check the Node.js requirement of the [PostHog client](https://posthog.com/docs/libraries/node) you install. It may require a newer runtime.

### Use an outbox

Register `rosemary_operation` and its [properties](#the-rosemary_operation-event) in your event registry, and pass a `capture` that enqueues to your outbox. Handle identity, retention and retries in your app. Check consent again before you send queued events.

```ts
import { withPostHog, type PostHogOptions } from '@alysium/rosemary/posthog';

const metrics: PostHogOptions = {
  enabled: hasConsent(),
  capture(event, properties) {
    if (hasConsent()) return outbox.enqueue({ event, properties });
  },
};
const memory = withPostHog(base, metrics);
```

### Delivery and shutdown

Delivery is best effort. After each operation settles, the adapter calls `capture` once, in a `setImmediate` callback that doesn't keep the process alive. Rosemary never waits for `capture`, retries it or surfaces its errors.

- Keep `capture` a quick enqueue, since synchronous client work still blocks the event loop.
- Short-lived workers can lose events, so let pending `capture` calls run before you flush at shutdown. For a synchronous `capture`, one `await setImmediate()` (from `node:timers/promises`) is enough.
- To turn metrics off, use `base` again. Calls already made through the wrapper still call `capture`, so stop delivery there too.

## The `rosemary_operation` event

| Operation | Each event covers | `status` |
| --- | --- | --- |
| `prepareTurn` | One call | `ready` or `refused` |
| `compact` | One job attempt, however many folds it saves | `saved`, `skipped`, `busy`, `stale` or `failed` |
| `search_conversation` | One requested tool execution, including any wait for earlier ones | `verified`, `unavailable`, `failed` or `room_used` |

A job that saved a fold reports `saved` even when a later summary fails. If a later fold finds outdated history or a conflicting write, the job reports `stale` with no `usage`. The first save still stands.

`room_used` means the search room can't hold another reply, so the tool answered without calling your index. The search before the answer is part of `prepareTurn` and sends no `search_conversation` event.

Properties are allowlisted scalars, typed `RosemaryProperties`. They copy no text, errors, source or conversation IDs, identity, model names or credentials. A property the adapter can't measure is left out, never sent as `null` or 0.

| Property | Sent on | Value |
| --- | --- | --- |
| `schema_version` | Every event | `1` |
| `sdk_version` | Every event | Installed Rosemary version |
| `operation` | Every event | `prepareTurn`, `compact` or `search_conversation` |
| `status` | Every event | The result's `status`, or `error` for a throw, a rejection or a status the adapter doesn't know |
| `elapsed_ms` | Every event | Milliseconds from the call until it settles, on a monotonic clock. Includes time spent in your code, such as your store, index, counter and `generate`. Excludes `capture`. |
| `reason` | Refusals, skips and failures | The result's `reason`, when the adapter recognizes it |
| `history_size` | `prepareTurn` | The length of `history` grouped into `0`, `1-10`, `11-100`, `101-1000` or `1001+` |
| `record_due` | Ready turns | The turn's `recordDue` |
| `record_reused` | Ready turns | Whether the turn sent the saved record. The adapter infers it from your `history` objects, so keep `history` unchanged until `prepareTurn` settles. |
| `automatic_evidence` | Ready turns with the search tool | Whether the turn included passages from automatic lookup. `false` includes turns that didn't search. |
| `estimated_input_tokens` | Ready turns | The turn's `estimatedInputTokens` |
| `token_count` | Ready turns | `tokenCount.status` reports `estimated`, `counted` or `failed` for `countTokens`. A turn with strict input planning reports `estimated`, and `plan_input_tokens` holds your `countInput` count. |
| `counted_conversation_tokens` | Ready turns with a successful count | `tokenCount.tokens`, your count of the text `countTokens` got. That text is the whole conversation, but when the estimate's plan sends the record, the record message stands in for the exchanges it fully covers. See [Token counting](token-counting.md#counting-with-counttokens). |
| `plan_input_tokens` | Turns with [strict input planning](token-counting.md#strict-input-planning) | The planned input, as your `countInput` counted it |
| `plan_count_kind` | With `plan_input_tokens` | `exact` or `upper_bound`, as your `countInput` labeled the count |
| `writer_calls` | `compact` results with `usage` | `usage.calls`, the summary calls the job sent to `generate` |
| `writer_input_tokens`, `writer_output_tokens` | `compact`, when `writer_calls` is above 0 | `usage.inputTokens` and `usage.outputTokens`, each only when every call reported it. A reported 0 is sent as 0. |

## Read the metrics

A turn's `estimated_input_tokens`, `counted_conversation_tokens` and `plan_input_tokens` overlap, so don't add them up. These events can't give cost per completed task on their own. That also needs your actual charges for every attempt, verified completions and whether users had to repeat themselves.

### Preparation time

In [PostHog Trends](https://posthog.com/docs/product-analytics/trends/overview), select `rosemary_operation` and filter to `schema_version` = 1 and `operation` = `prepareTurn`. Plot the weekly [95th percentile](https://posthog.com/docs/product-analytics/trends/aggregations) of `elapsed_ms` by `sdk_version`. Show call volume and the `refused` and `error` shares beside it.

Compare preparation times within the same `history_size` bucket. Track the model, settings and sampling in your app so you can hold them constant. The measurement ends before the model generates its reply.

### Event coverage

Events can be lost ([Delivery and shutdown](#delivery-and-shutdown)), so check what share of `prepareTurn` calls reached PostHog. Count the calls in your app, failed ones and repeats included, for the same consenting users and period. Divide the `prepareTurn` events PostHog received by that count.

Each call passes at most one event to `capture`, so duplicates can only come from your own delivery retries. Remove them before they reach PostHog. Events carry no ID that links them to calls, so counts alone can't prove completeness.

### Records and jobs

Track the `record_due` and `record_reused` shares among ready turns that report each field. Link due turns to their `compact` jobs through your own job scheduler.

Divide `saved` and `failed` jobs, separately, by all `compact` attempts. Show the `stale` share too, since a `stale` job may have saved a fold. Beside the token totals, show how many jobs reported tokens.

### Search

Divide turns with `automatic_evidence: true` by ready turns that report the field. The events don't count how often the search before the answer ran. Divide `verified` tool results by all tool executions, and show `room_used` results separately. Neither rate measures answer accuracy or user satisfaction.
