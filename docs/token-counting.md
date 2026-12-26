# Token counting

Rosemary estimates token usage from UTF-8 byte length. To choose how precisely to count, consider what happens if a request exceeds your budget.

| Goal | Configuration |
| --- | --- |
| Fit recent messages without calling a tokenizer | Use the [default estimate](#the-token-estimate). |
| Recheck long chats with your provider's tokenizer | Supply [`countTokens`](#counting-with-counttokens). |
| Enforce a per-request ceiling or stay within a price tier | Use [strict input planning](#strict-input-planning) and verify the [final request](#checking-the-final-request). |

## The token estimate

The token estimate is the same for every model. It's `defaultTokenEstimator` in `@alysium/rosemary/core`, version `utf8-bytes-div2-v1`.

Each text counts its UTF-8 bytes over 2, rounded up, plus 4 for the role and separators around it. It measures:

- The input every turn sends whole: the instructions, the new message and any exchange it continues, as one JSON text.
- Each history message, as JSON.
- With compaction on, the record message as it goes out, Rosemary's note included.

Without a count, every limit is measured in estimated tokens. The estimate errs high on purpose, because real tokenizers usually average more than 2 bytes per token. The cost is that old messages are dropped before the chat model's window is full.

Tokenizers differ by provider and model, so the margin is wide. An estimate of 3 bytes per token would run low even on Haiku 5.5's natural text, which the unrecorded calibration below puts at 2.3 to 2.6 bytes per token.

With [search](search.md) on, Rosemary sets aside 4,845 estimated tokens of the [hard limit](how-it-works.md#the-hard-limit) by default. They cover:

- The search tool's definition, 1,046 bytes.
- The [search room](search.md#the-search-room), `search.resultBytes`: 8,192 bytes by default.
- Four `room_used` replies, 436 bytes.

### How far it errs

| Text | Real count from | Bytes per real token | Estimate ÷ real count | Evidence |
| --- | --- | --- | --- | --- |
| Natural text | Haiku 5.5 | 2.3 to 2.6 | 1.14 to 1.28 | Reported as measured on December 1, 2026. The text, method, build and sample size weren't recorded, and the data isn't in the source repository. |
| 27 prompts from a synthetic SDK experiment | Qwen2.5-1.5B-Instruct, run locally in llama.cpp | 3.9 to 4.8 | 1.97 to 2.43 | Measured on an earlier build. Prompt sizes were recorded in steps of 4 bytes. |
| 64,000 characters of one repeated letter | Haiku 5.5 | 1.0 | About 0.5 | One undated count. The method and build weren't recorded, and the data isn't in the source repository. |

By that unrecorded calibration, a turn filled to `maxInputTokens: 100000` with natural text holds about 78,000 to 88,000 real Haiku 5.5 tokens. That's an estimate, not a measurement.

### Where it misses

The estimate can run low on:

- Dense text, such as long runs of digits, hex, base64 or one repeated character. Some tokenizers split it every byte or two.
- An image or file sent by URL, which counts only as its URL.
- Your own tool definitions and the instructions a provider adds for tools. The only tool definition it measures is the search tool's, so lower `maxInputTokens` to leave room for yours.

An image sent inline counts as its base64 text, 4 characters for every 3 bytes, however your provider counts images.

If your users paste dense text, plug in [`countTokens`](#counting-with-counttokens), which counts the turns near a limit. It doesn't help with URLs, inline images or tool definitions, since its text has the same gaps. A strict turn's [`countInput`](#counting-with-countinput) gets the messages themselves, so it can count attachments and your own tools too.

## Counting with `countTokens`

The estimate's margin leaves part of the chat model's real window unused. With `countTokens`, you count with the provider's tokenizer, so a turn near the limit can use more of the window.

It takes `{ modelId, text }` and returns a number of tokens, or a promise of one. `modelId` is the memory's `model`.

A turn plans with the estimate first. `text` is what that plan would send in full, as JSON:

- When the plan sends no record: the instructions as a system message, all of the history, then the message.
- When it sends the record: the instructions, the record message without original user messages, every exchange the record doesn't fully cover, then the message.

Both include messages `maxMessages` leaves out. Binary data appears as the estimate reads it: a run of `A`s as long as its base64 text.

### Recipes

Each recipe counts with one provider's tokenizer, so pick the one for your chat model. In each, `store`, `generate` and `searchIndex` are your record store, model call and search index, as in the [AI SDK example](ai-sdk.md#quickstart).

The Claude and Gemini recipes send `text` as one message, and gpt-tokenizer counts it as plain text. Either way, the count includes the JSON's quotes and brackets, which the real request doesn't send. Rosemary hasn't measured the difference.

The provider details below were checked on December 25, 2026.

#### OpenAI models

[gpt-tokenizer](https://www.npmjs.com/package/gpt-tokenizer) counts in your own process, with no network call. Use it only for the OpenAI models its docs list.

```js
import { countTokens } from 'gpt-tokenizer';

const memory = createChatMemory({ model: 'openai/gpt-5', store, generate, searchIndex, countTokens: ({ text }) => countTokens(text) });
```

#### Claude models

The recipe calls Anthropic's [token counting](https://platform.claude.com/docs/en/build-with-claude/token-counting), a network call that needs your API key. It's free, within a per-minute rate limit set by your usage tier. Anthropic calls its count an estimate, which can differ slightly from what a message uses. Count with the model the chat uses.

```js
import Anthropic from '@anthropic-ai/sdk';

const anthropic = new Anthropic();
const memory = createChatMemory({ model: 'anthropic/claude-haiku-5.5', store, generate, searchIndex, countTokens: async ({ text }) =>
  (await anthropic.messages.countTokens({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: text }] })).input_tokens });
```

#### Gemini models

The recipe calls Google's `countTokens` through `@google/genai`, a network call that needs your API key. On Vertex AI, Google's [docs](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/multimodal/get-token-count) say the call has no charge, up to 3,000 requests a minute. Google's [Gemini API docs](https://aistudio.google.com/docs/tokens) give no price or limit for it.

```js
import { GoogleGenAI } from '@google/genai';

const google = new GoogleGenAI({});
const memory = createChatMemory({ model: 'google/gemini-4-hydrogen', store, generate, searchIndex, countTokens: async ({ text }) =>
  (await google.models.countTokens({ model: 'gemini-4-hydrogen', contents: text })).totalTokens });
```

Rosemary's tests run each recipe as written against a stub client. They check how each recipe calls its client and uses the answer, not the provider's counts, prices or limits.

### When a turn counts

A turn calls `countTokens` at most once, and only when the estimate's plan:

- Makes a record due.
- Drops messages to fit the hard limit.
- Refuses the message as too large.

Messages that `maxMessages` leaves out, or that the record covers, don't lead to a count. With compaction off, a record is never due, so only the last two do.

A short chat is never counted, even when dense text makes it larger than the estimate says. Nor is a chat too long to fit even if the estimate ran 2.42 times high. That's the largest overestimate Rosemary's code allows for. It comes from the Qwen prompts above, whose archived data recompute to 2.43. With compaction on, a network counter slows the turns from when a record is due until it's written. It also slows any turn whose message the estimate alone would refuse.

A turn that calls `countTokens` sends no [original user messages](compaction.md#original-user-messages), even when the count fails.

### What the count decides

The count says whether the whole conversation fits under the hard limit. With search on, the room for search comes off first, at 1 token per byte: 9,674 tokens by default. A count has none of the estimate's slack.

To plan on the count's scale, Rosemary multiplies each estimate by the ratio of the count to the whole conversation's estimate.

| Count | The turn |
| --- | --- |
| Fits | Plans on the count's scale and sends everything `maxMessages` allows. A record is due once the count reaches the threshold. |
| Doesn't fit, and is at or below the estimate | Keeps the estimate's plan. |
| Doesn't fit, and is above the estimate | Plans again on the count's scale. It drops more of the oldest messages, and the record if it no longer fits, with a `record_unused` event. If that plan would refuse, the estimate's plan stands. |
| Failed | Keeps the estimate's plan. |

A plan on the count's scale keeps the 9,674 tokens for search, and sends the record only if the count measured it. A turn that keeps the estimate's plan keeps the estimate's 4,845.

With compaction on, a count that doesn't fit makes a record due. A count never causes a refusal: a message the estimate alone would refuse is sent only when the count fits.

### When a count fails

The turn goes on with the estimate, and `onEvent` gets a [`count_failed` event](events-and-metrics.md#failure-events) whose `reason` says why. The turn's `tokenCount` carries the same `reason`.

A synchronous counter can't be interrupted. The turn waits for it, then uses the estimate if it took over a second.

### What the turn reports

| Field | Holds |
| --- | --- |
| `tokenCount` | `{ status: 'estimated' }`, `{ status: 'counted', tokens, fits }` or `{ status: 'failed', reason }`. It's `estimated` whenever the turn didn't call `countTokens`: no count was needed, the chat was too long to fit even at 2.42 times, the memory has no `countTokens`, or the turn is strict. Outside strict turns, `tokens` is the only measured value. |
| `estimatedInputTokens` | The token estimate of the instructions and the messages the turn sends, except the search message, whose bytes come out of the search room. The search tool's definition isn't in it either. On a turn planned on the count's scale, it's the estimate scaled to the count: the count itself when the turn sends the whole conversation. On a strict turn, it's `inputPlan.estimatedInputTokens`, which includes both. |
| `compactionWindow.estimatedConversationTokens` | The conversation size checked against the threshold. On the count's scale, it's the count. If the turn leaves out a record the count measured, it's the whole history on that scale. On a strict turn, it's your `countInput` total for the conversation before trimming. |

A strict turn's measured values are in [`inputPlan`](#how-a-strict-turn-fits).

## Staying under a price step

A model's [price step](model-facts.md#the-price-step) is the input size where its listed input rate first rises. In the copy of the [AI Gateway's model list](model-facts.md) that Rosemary ships, fetched December 16, 2026, Haiku 5.5's step is at 100,001 input tokens. By default the hard limit is the chat model’s full window. An explicit `maxOutputTokens` reserves space for the reply. Neither setting enforces a price step.

A ready turn reports its hard limit as `maxInputTokens` and the step as `priceStep`. With the shipped list, Haiku 5.5's is `{ state: 'threshold', threshold: 100001 }`, and a refreshed list can change it.

Rosemary never trims history to stay under the step. To keep turns under it, set `maxInputTokens` below the step, less `appToolTokens`: the size of your own tool definitions, which Rosemary never counts.

```js
const memory = createChatMemory({ model: 'anthropic/claude-haiku-5.5', store, generate, searchIndex, maxInputTokens: 100_000 - appToolTokens });
```

Dense text can still cross the step: the estimate runs low on it, and `countTokens` doesn't count every turn (see [When a turn counts](#when-a-turn-counts)). With `countTokens`, also keep a margin for the instructions a provider adds for tools, which `text` leaves out.

A lower `compaction.atTokens` makes a record due sooner, but it doesn't hold the step. A turn can still cross it while the record is being written. To hold the step with your own count, use [strict input planning](#strict-input-planning) with `baseTierOnly`.

## Strict input planning

Pass `economics` to `createChatMemory`, or to one `prepareTurn`, when every request must stay under a limit. A strict turn tries candidate inputs and counts each with your own counter, `countInput`. A failed count refuses the turn, where a failed `countTokens` falls back to the estimate.

A strict turn needs the chat model's window from your own [model facts](model-facts.md#how-far-to-trust-a-window), in `models` or a `source`, with `ceilingState` left at `'verified'`. A window from the AI Gateway's model list, shipped or refreshed, isn't verified, so the turn is refused as `route_unavailable`.

`compact()` checks the same `economics`, the memory's or its own. When that `economics` would refuse a turn before any count, `compact()` fails as `invalid_request`.

```js
import { createChatMemory, createModelFacts } from '@alysium/rosemary';

const model = 'fixture/chat';
const route = {
  modelId: model, routeId: 'regional', version: 'chat-v3', contextWindowTokens: 200_000,
  priceVersion: 'rates-v1', priceStep: { state: 'threshold', threshold: 100_001 },
};
const models = createModelFacts({ gateway: false, models: { [model]: { contextWindowTokens: route.contextWindowTokens, priceStep: route.priceStep } } });

// Every turn: at most 80,000 tokens, all in the base price tier.
const strict = createChatMemory({ model, models, store, generate, searchIndex,
  economics: { route, countInput, maxInputTokens: 80_000, baseTierOnly: true } });

// Or one strict turn on a standard memory.
const memory = createChatMemory({ model, models, store, generate, searchIndex });
const turn = await memory.prepareTurn({ conversationId, instructions, history, message,
  economics: { route, countInput, baseTierOnly: true } });
```

The model and route are synthetic. `route` is your snapshot of the route that serves the chat model, with its window and price step. The other names are as in the [AI SDK example](ai-sdk.md#quickstart), and `countInput` is [your counter](#counting-with-countinput).

`economics` sets `maxInputTokens`, `baseTierOnly: true` or both. The turn's hard limit, `inputPlan.maxInputTokens`, is the lowest of:

- `modelInputTokens`: the smaller of the model and route windows (`contextWindowTokens`), less any explicit `maxOutputTokens`.
- `callerInputTokens`: the lowest `maxInputTokens` set on the memory, in its `economics` or in the turn's.
- `baseTierInputTokens`: with `baseTierOnly`, the last token before the price step, 100,000 here.

A per-turn `economics` brings its own route and counter. Its route replaces the memory's, window and price step included. It can't raise the memory's `maxInputTokens` or the one in the memory's `economics`, or turn `baseTierOnly` off.

A per-turn route with a later step, or with `none_published`, moves or removes the base-tier cap, so give each route its real price step. The route's `modelId` must be the memory's `model`, so use a new memory for a different model. Refresh the route when the model, route or pricing changes.

For a known flat price, give `priceStep: { state: 'none_published' }`. An unknown step can't establish a base tier, so `baseTierOnly` needs a known step.

### Counting with `countInput`

`countInput({ route, instructions, messages, searchTool, maxOutputTokens })` counts one candidate. Its `maxOutputTokens` is the space reserved for a reply. If you omit [the reply reserve](settings.md#maxoutputtokens), the callback receives `0`. Set the actual output limit on your model call separately. The planner calls it again for each changed candidate, so keep it local, repeatable and free of side effects.

Count everything the provider will see: framing, attachments, your own tools, `searchTool` and anything else your app adds. With search on, `searchTool` is the search tool's definition as JSON.

It returns `{ kind, uncachedTokens, cacheReadTokens, cacheWriteTokens }`, or a promise of one. `kind` is `'exact'`, or `'upper_bound'` for a conservative bound. The three parts don't overlap and sum to the input total.

Give known zeros as `0`, and throw when you can't count. A strict turn never calls `countTokens`.

### How a strict turn fits

The instructions and the current exchange always go whole. Rosemary first tries the record with every exchange it doesn't cover, within `maxMessages`. It adds as many of the newest original user messages as fit.

If the record can't fit even without them, the turn sends the newest whole exchanges that fit instead. It does the same when the record covers every message before the current exchange and none of its original user messages fit. The newest exchanges then carry the latest wording. Either way, `onEvent` gets a [`record_unused` event](events-and-metrics.md#failure-events) with `checkpoint_over_budget`.

When the turn leaves history out, the [search before the answer](search.md#the-search-before-the-answer) runs as usual. A search message that would pass the hard limit is left out, and the tool keeps its whole search room.

With compaction on, the same counter decides when a [record is due](compaction.md#when-a-record-is-due). It counts the conversation before trimming, with the instructions, framing and the search tool's definition. Deciding this makes no provider request.

When the turn sends the record, that count holds the record without its original user messages. It also holds every newer exchange, even those `maxMessages` leaves out. Otherwise it holds the whole history. Original user messages and search messages stay out of it either way.

Under a 10,000-token hard limit, the default threshold is 8,000. A 10,001-token conversation can then be due even when the turn sends little.

Rosemary reuses the counts it made while fitting the turn. It may count the untrimmed conversation once more. Once that reaches the threshold, it may count the verbatim tail too.

Pass the same per-turn `economics` to `compact()`, so it keeps the same verbatim tail.

The turn's `inputPlan` reports what it chose:

| Field | Holds |
| --- | --- |
| `estimatedInputTokens` | The token estimate of what the turn sends, the search tool's definition and the search message included |
| `verifiedInputTokens`, `count` | Your counter's total for that candidate, and its answer |
| `omitted` | `historyMessages`: how many history messages the turn doesn't send word for word, including those the record covers. `checkpoint`, `originalWording` and `retrievedEvidence`: whether the record, original user messages or a search message was left out. |

### When a strict turn refuses

A strict turn is refused when its policy, route or price step can't be used, or when `countInput` is missing or fails. It's also refused when the instructions, the current exchange and the search tool's definition alone pass the hard limit. [Refused](api-reference.md#refused) lists each reason.

## Checking the final request

> [!WARNING]
> A ready turn isn't approval to send. It sizes the input you passed, not the request your app finally sends.

Recheck each request against the current route facts before you send it. That includes retries, fallbacks, summary calls and steps that add tool results.

A strict plan counts the search tool's definition but reserves no tokens for its results. They arrive later, within the search room, so plan again when they do.

Use `dispatchMemoryRequest` from `@alysium/rosemary/core` to check the final POST against the plan. [Checking the final POST](low-level-apis.md#checking-the-final-post) shows how.

Approve summary calls separately, through [`summaryCalls`](compaction.md#charging-for-summary-calls). Your app still decides what to spend and which actions to allow.
