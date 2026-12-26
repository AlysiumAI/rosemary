# Compaction

Compaction summarizes older messages so the model can use them alongside recent exchanges. Your app keeps the full transcript. After a reply, call `memory.compact()` when `turn.recordDue` is `true`. Later turns can use the saved summary, called a **record**.

## Try it without an API key

After [installing Rosemary](getting-started.md), run the [compaction example](../examples/compaction.mjs) from your app directory.

```sh
node node_modules/@alysium/rosemary/examples/compaction.mjs
```

The example uses a [fictional chat about a moonlit walk](../examples/moonwalk.json) and a scripted summary. It runs offline. Look for `status: 'saved'` and `coveredThrough: 4`. The next turn contains four messages in order.

1. A record covering messages 1 through 4, including the plan to meet at the north gate at 8 pm on Friday.
2. “Please remind everyone to bring a flashlight.”
3. “I'll put a reminder at the bottom of the flyer.”
4. “When and where are we meeting for the walk?”

By default, Rosemary has no fixed message count. The example sets `maxMessages: 2` and calls `compact()` directly to show how a record and the last exchange fit together in a six-message chat.

## What your chat needs

Compaction is on by default. Supply a `store` to keep one record per conversation and a `generate` function to call the [summary model](#the-summary-model). Your provider may charge for these calls.

The following example uses [AI SDK 7](ai-sdk.md#quickstart) with AI Gateway and one append-only chat. It disables search so you can try compaction without an index. To add [search](search.md), replace `search: false` with your `searchIndex`.

```js
import { createChatMemory } from '@alysium/rosemary';
import { generateText } from 'ai';

const conversationId = 'fictional-moonlight-walk';
const chats = new Map([[conversationId, { saved: null }]]);

const store = {
  async get(id) {
    return chats.get(id)?.saved ?? null;
  },
  async save({ conversationId, expectedCoveredThrough, coveredThrough, record }) {
    const chat = chats.get(conversationId);
    if (!chat || (chat.saved?.coveredThrough ?? 0) !== expectedCoveredThrough) {
      return false;
    }
    chat.saved = { coveredThrough, record };
    return true;
  },
};

const memory = createChatMemory({
  model: 'anthropic/claude-haiku-5.5',
  store,
  generate: (request) => generateText(request),
  search: false,
});
```

The `Map` lasts until the process exits. Use a [persistent store](#the-record-store) in production. If users can edit or regenerate messages, add [history revisions](#history-revisions).

## Run `compact()` after the reply

1. Call `prepareTurn()` with the full authorized history and the new message.
2. On a ready turn, send `turn.messages`, `turn.tools` and your instructions to the chat model.
3. Append the user message and all messages from the completed reply to the original history. Save the exchange once, even if the client retries. Saving `turn.messages` here would lose older exchanges and copy generated notes into the transcript.
4. If `turn.recordDue` is `true`, run this code in a background job with the updated history, starting at message 1.

```js
const result = await memory.compact({ conversationId, history });
if (result.status === 'failed') console.warn(result.reason);
```

The next turn can start immediately. It reads the latest saved record. See how to schedule the job in a [Vercel streaming route](ai-sdk.md#stream-from-a-vercel-route) or [workflow](ai-sdk.md#run-in-a-workflow).

## What `compact()` returns

The promise resolves with a status, even on failure.

| Status | What to do |
| --- | --- |
| `saved` | Check `coveredThrough` for the number of messages covered. On a later ready turn, `turn.record?.coveredThrough` shows how many the record in that request covers. |
| `busy` | Let the running job finish. |
| `stale` | Discard the outdated job. If this repeats, check the [history and saved record](limits.md#records-a-turn-cant-use). |
| `skipped` | Check `reason`. The job may have nothing to summarize or be [backing off](#backoff-and-retrystate). |
| `failed` | Inspect `reason` or handle the `compaction_failed` [event](events-and-metrics.md#failure-events). |

Each job saves up to two batches of exchanges, called **folds**, and makes at most three summary calls including retries. If the second summary call fails after a save, the job returns `saved` with the progress so far. See the [result fields](api-reference.md#memorycompact) and [runtime limits](limits.md#calls-and-run-time).

## Record boundaries

By default, a record can end after any complete exchange outside the [recent messages kept in full](how-it-works.md#the-verbatim-tail). An exchange starts with a user message and includes the replies, tool calls and results that follow until the next user message.

If your app saves several exchanges together, pass `recordEnds` to `compact()` to restrict where a record can end. Each number counts messages from the start of `history`. In the six-message example, this call keeps the first two exchanges together.

```js
const result = await memory.compact({ conversationId, history, recordEnds: [4] });
```

Use positive safe integers. An invalid value returns `failed` with `invalid_request`. Rosemary ignores positions inside an exchange or beyond the eligible history. If no allowed endpoint advances the record, including when you pass `[]`, the job returns `skipped` with `nothing_to_fold`.

Rosemary can give a long exchange or group a larger fold of its own. If the group still exceeds the [input limit](limits.md#the-largest-message-one-fold-takes), the job stops before it. Allow more boundaries if the exchanges can be saved separately.

## The record store

Use the conversation ID to look up the current record. Keep `record` as an unchanged string and `coveredThrough` as a count starting at 1.

- `get(conversationId)` returns `{ coveredThrough, record }` or `null` if there is no record.
- `save()` writes only if the stored count still equals `expectedCoveredThrough`. Use 0 for a missing record. Return `true` on success and `false` on conflict. A conflict produces `stale`.

Check access, compare the count and write the record in one database transaction. Once access ends, return `null` or throw on reads and reject writes, including queued jobs. For chats with history disabled, use a temporary conversation ID, disable compaction and search, and store nothing.

Rosemary checks the record against the exact history it covers. Reordering fields, refreshing signed URLs or truncating earlier messages can [invalidate a record](limits.md#records-a-turn-cant-use). Verify your store with [`testRecordStore()`](testing.md#check-your-record-store).

### History revisions

Use a revision when users can edit, delete, redact or regenerate earlier messages.

1. Implement `store.getHistoryRevision(conversationId)`. Return a nonempty string while access is valid and `null` after it ends.
2. Read the revision with the authorized history. Pass that same `historyRevision` to `prepareTurn()` and `compact()`, even for a queued job.
3. Keep the revision when appending. For other changes, including rollback, assign a new revision and clear the record atomically. Invalidate affected search entries.
4. In `save()`, check access, `expectedHistoryRevision` and `expectedCoveredThrough` in the same write. Return `false` if any check fails.
5. Recheck the revision before sending a prepared turn. If it changed, reload the history and prepare a new turn.

A superseded revision produces `invalid_turn` from `prepareTurn()` and `stale` from `compact()`. Supplying only one of `historyRevision` and `getHistoryRevision` produces `invalid_turn` and `invalid_request`, respectively.

### One job per chat

The default lock works within one process. Provide a [shared lock](settings.md#lock) when multiple processes can compact the same chat. Its lease must cover the entire job, including slow database and billing calls.

### Backoff and `retryState`

After repeated failures, Rosemary waits for more due turns between attempts. A `stale` result also counts if the job called the summary model. A successful save resets the [retry schedule](limits.md#when-a-fold-fails). If you create a new memory per request, persist [`retryState`](settings.md#retrystate) across requests. For example, use a shared key-value store whose `get` returns `null` for missing entries.

```js
const retryState = {
  get: (key) => db.get(JSON.stringify(key)),
  set: (key, entry) => entry === null
    ? db.delete(JSON.stringify(key))
    : db.set(JSON.stringify(key), entry),
};
```

Pass `retryState` to `createChatMemory()` alongside `store`.

## When a record is due

By default, a record is due when the conversation fills 80% of the space available for messages. For example, with search off and `maxInputTokens: 100000` on Haiku 5.5, the threshold is 80,000 tokens. You can set an earlier trigger with [`compaction.atTokens`](settings.md#compactionattokens).

The calculation includes instructions, the new message, the record and all later messages, including those omitted by `maxMessages`. Without a record, it includes the entire history.

Rosemary keeps the newest whole exchanges up to `maxMessages` or, by default, a third of the initial threshold. If those exchanges, the record, instructions and new message already reach the threshold, Rosemary can raise it to the next configured limit. Inspect [`turn.compactionWindow`](api-reference.md#memoryprepareturn) for the threshold, available space and any adjustment. The threshold controls when to summarize. The [input limit](how-it-works.md#the-hard-limit) controls what fits in the request.

## The summary model

Rosemary uses `anthropic/claude-haiku-5.5` for every summary, regardless of the chat model. This ID can change in a [minor release](../VERSIONING.md). Check your provider mapping before upgrading.

For AI SDK 7, pass the request through to `generateText()`. With [AI SDK 6](ai-sdk.md#use-ai-sdk-6), map `instructions` to `system`. With a [direct Anthropic provider](ai-sdk.md#use-a-direct-provider), map the model ID and set low effort in the Anthropic provider options.

If you supply your own client, forward `model`, `instructions`, the JSON `prompt`, `maxOutputTokens`, `reasoning: 'low'`, `abortSignal`, `maxRetries: 0` and any `providerOptions`. Return the JSON as `text` with `finishReason: 'stop'`. Include `usage`, `response.modelId` and any Gateway metadata for reporting. See [tokens per summary call](limits.md#tokens-per-summary-call).

### Charging for summary calls

By default Rosemary approves every call. To enforce a budget, pass [`summaryCalls`](settings.md#summarycalls) to `createChatMemory()`. This example uses your app's credit reservation and billing queue.

```js
const summaryCalls = {
  async approve(call) {
    const held = await credits.hold(call.callId, call.maxInputTokens, call.maxOutputTokens);
    return held ? { tag: call.callId } : false;
  },
  async report(call, used) {
    await charges.enqueue({ callId: call.callId, ...used });
  },
};
```

`approve` runs before each attempt. Return `true` to allow it, `{ tag }` to attach a nonempty AI Gateway tag, or `false` to refuse. Keep private data out of tags. Check each call's [input reservation](limits.md#tokens-per-summary-call), especially for long exchanges, and allow for provider overhead.

`report` runs once per approved attempt, including timeouts. `used` contains `inputTokens`, `outputTokens`, `modelId`, `providerId` and `generationId`. A missing value is `null`. An approved call that never went out reports zero tokens. If reporting fails, Rosemary discards that call's reply.

## The record message

When a record fits, `turn.messages[0]` is a `user` message containing guidance, optional user quotes and the record JSON marked `frame: 'user_data'`. Check `turn.record` to tell whether Rosemary included it. Enforce permissions in your app before taking any action.

### What the record leaves out

Only user and assistant text goes to the summary model. Tool calls, tool results, files, images and reasoning stay out. Use [search](search.md) for exact source text. Rosemary masks common credentials, card numbers and signed URLs, but can miss secrets. Pass only messages the model may receive.

### Original user messages

Rosemary can include whole user messages from the covered history in `userHistory`. For example, the user may have specified “two separate rooms” while the summary says “hotel for two.”

Rosemary starts with the newest eligible message and stops at the first that exceeds the available space or contains a recognized secret. These quotes use up to [12,000 estimated tokens](settings.md#compactionverbatimusertokens) by default. They count toward input size and leave the compaction trigger unchanged. Set `compaction.verbatimUserTokens` to `0` to omit them. Turns that call [`countTokens`](token-counting.md#when-a-turn-counts) also omit them.

### Record size

[`compaction.recordCharacters`](settings.md#compactionrecordcharacters) targets 12,000 characters by default, up to 25,600. The soft cap is 125% of the target. Beyond the [byte ceiling](limits.md#the-records-byte-ceiling), Rosemary removes oversized entries first, then the oldest entries, preserving standing instructions until last.

## How Rosemary checks a record

Rosemary checks each quote against the cited message and speaker, byte for byte. A valid quote can still support a mistaken interpretation. Check important claims against the original transcript.

### Drop reasons

Inspect `result.dropped` or the [`record_entries_dropped` event](events-and-metrics.md#failure-events).

| Reason | What failed |
| --- | --- |
| `invalid_citation` | A quote or speaker didn't match, or a standing instruction cited the assistant. |
| `unverified_text` | An [identifier](limits.md#words-the-identifier-check-skips), link or markup failed verification, or the claim contained a recognized secret. |
| `invalid_chronology` | A correction or withdrawal cited the changes out of order. |
| `tainted_instruction` | An instruction cited text the host marked as [pasted](limits.md#text-a-user-pastes). |
| `invalid_record` | Rosemary couldn't parse the entry. |

### Keeping earlier entries

Rosemary restores omitted standing instructions and applicable corrections while space remains. If a write retains fewer than half the previous entry count after superseded entries are excluded, Rosemary retries once when time and calls permit. If the retry falls short or can't run, Rosemary merges the checked entries and removes duplicate citations.

### Corrections

A correction or withdrawal links an earlier claim (`prior`) to a later one (`latest`) by citation. Overlapping citations identify the replaced entry. An assistant message can't override a user's standing instruction or decision.

Rosemary also checks for [some numeric changes](limits.md#missed-corrections) since the last save. Those changes affect only the record sent with that turn. Verify consequential decisions against the latest user messages.
