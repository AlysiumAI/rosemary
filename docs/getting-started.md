# Getting started

Using Codex or Claude Code? [Install Rosemary with a coding agent](install-with-ai.md) to connect your existing chat and run an offline check.

A traveler asks for a hotel booking code from earlier in the chat. You’ll see how Rosemary retrieves the code when the original message is missing from the model’s input, then inspect the same chat when every message fits. Steps 2 and 3 run offline. In step 4, you’ll call a model through your own client or the Vercel AI SDK.

[Use your existing client](#use-your-own-client) or [build a complete chat with the Vercel AI SDK](../README.md#build-a-chat-with-the-vercel-ai-sdk).

## Requirements

Use npm and Node.js 22, 24 or 20.x starting at 20.19. Rosemary has no runtime dependencies. You can use your own chat client or follow the optional Vercel AI SDK example.

## 1. Install Rosemary

Run this command in your app directory. If you’re starting in an empty folder, run `npm init -y` first.

```sh
npm install @alysium/rosemary
```

## 2. Look up a booking code

Run the [included example](../examples/quickstart.mjs) from your app directory.

```sh
node node_modules/@alysium/rosemary/examples/quickstart.mjs
```

If you’re working in the Rosemary repository, you can run `node examples/quickstart.mjs` directly. Both commands print the same three lines.

```text
Record (messages 1-4): Meet me at the station at noon.
Recent exchange: What should I pack? Bring a raincoat.
Search (message 2): Your booking code is R-17.
```

The example lowers the compaction threshold to 200 estimated tokens so a short chat can demonstrate what normally happens in a long conversation.

1. The traveler asks what to pack. Rosemary signals that a summary is due. The app saves the reply and calls `memory.compact()`.
2. A scripted model summarizes the first four messages. The saved summary, called a **record**, includes the meeting time. The packing question and reply stay in full.
3. The traveler asks for the booking code. The booking confirmation is missing from the record and recent messages. Rosemary searches the transcript and verifies the quote against message 2.

The summary kept the meeting time and left out the booking code. Search recovered the code from the original reply. [See the complete input for this turn](how-it-works.md#turns).

## 3. Prepare a turn

A **turn** is the input for the next model call. Your app passes the conversation so far in `history` and the new message separately. Rosemary selects the messages that fit, then adds the new question once at the end.

Create `turn.mjs` in your app directory. This example disables compaction and search so you can inspect the request without a store or index. It uses the [bundled model list](model-facts.md#turn-off-the-refresh) to stay offline.

If input and output share a context window, choose a reply budget and pass it to both `createChatMemory()` and your model client. The examples use 8,192 tokens. Choose a value within your model’s output limit.

```js
import { createChatMemory, createModelFacts } from '@alysium/rosemary';

const maxOutputTokens = 8_192; // This app’s reply budget.
const model = 'anthropic/claude-haiku-5.5';
const memory = createChatMemory({
  model,
  maxOutputTokens,
  models: createModelFacts({ refreshMs: false }),
  compaction: false,
  search: false,
});

const conversationId = 'lisbon';
const history = [
  {
    role: 'user',
    content: 'I need a hotel near the station. My train arrives late on Friday, so please find one with a 24-hour front desk and a short walk from the platform.',
  },
  { role: 'assistant', content: 'Your booking code is R-17.' },
  { role: 'user', content: 'Meet me at the station at noon.' },
  { role: 'assistant', content: 'See you there.' },
  { role: 'user', content: 'What should I pack?' },
  { role: 'assistant', content: 'Bring a raincoat.' },
];
const message = { role: 'user', content: 'What was my booking code?' };

const turn = await memory.prepareTurn({ conversationId, history, message });
if (turn.status !== 'ready') throw new Error(turn.reason);

for (const item of turn.messages) console.log(item.content);
```

Run the script.

```sh
node turn.mjs
```

```text
I need a hotel near the station. My train arrives late on Friday, so please find one with a 24-hour front desk and a short walk from the platform.
Your booking code is R-17.
Meet me at the station at noon.
See you there.
What should I pack?
Bring a raincoat.
What was my booking code?
```

**All six earlier messages fit.** The model can read the booking code directly in the second message. Rosemary sets `turn.omittedMessages` to `0`. By default, the token budget determines what fits. Set [`maxMessages`](settings.md#maxmessages) only if you also want a fixed limit on history.

### Supply your own model limits

The model ID tells Rosemary how much input fits. Your app chooses where to send the request. By default, Rosemary can refresh the bundled model list from Vercel AI Gateway. The `refreshMs: false` option above stops automatic refreshes.

To skip the Gateway catalog entirely, keep `maxOutputTokens` and replace the `model` and `memory` declarations in `turn.mjs` with the following. This example assumes a private model with a 128,000-token context window. Use your model’s actual ID and window size.

```js
const model = 'local/chat';
const memory = createChatMemory({
  model,
  maxOutputTokens,
  models: createModelFacts({
    gateway: false,
    models: { [model]: { contextWindowTokens: 128_000 } },
  }),
  compaction: false,
  search: false,
});
```

Run `node turn.mjs` again. For this chat, you should see the same seven messages. With `gateway: false`, a model missing from your own list or lookup function produces `model_unavailable`.

## 4. Generate and save a reply

### Use your own client

For the text-only chat in step 3, replace the final `for` loop with a call to your existing chat function. Here, `sendChat` is your app’s function. It accepts the model ID, reply budget and messages, waits for a complete reply and returns its text.

```js
const text = await sendChat({ model, maxOutputTokens, messages: turn.messages });
if (!text.trim()) throw new Error('The model returned no text.');

const updatedHistory = [...history, message, { role: 'assistant', content: text }];
console.log(text);
```

Save `updatedHistory` under `conversationId`. If your client supports tools, also save the tool calls and results in order. The [search tool](search.md#the-search-tool) needs a client that can run the lookup and pass its results back to the model.

### Use the Vercel AI SDK instead

This example uses the Gateway model ID from step 3. If you switched to `local/chat`, restore the original declarations first. [Install the AI SDK and configure a Gateway key](ai-sdk.md#requirements). Calls to the model can incur charges. Replace the final `for` loop in `turn.mjs` with this code.

```js
import { generateText } from 'ai';

const result = await generateText({ model, maxOutputTokens, messages: turn.messages });
if (result.finishReason !== 'stop' || !result.text.trim()) {
  throw new Error('The model did not finish its reply.');
}

console.log(result.text);
const replyMessages = result.responseMessages ?? result.response.messages;
const updatedHistory = [...history, message, ...replyMessages];
```

```sh
node --env-file=.env turn.mjs
```

Look for `R-17` in the reply. AI SDK 7 returns the response in `result.responseMessages`. The fallback reads `result.response.messages` on AI SDK 6.

The script keeps `updatedHistory` in memory. In your app, save it under `conversationId` and load it as `history` for the next turn. If the traveler asks “Where are we meeting?”, the model can now see both the meeting details and the latest exchange.

**Always save the original conversation.** The prepared `turn.messages` may omit earlier messages or contain temporary summaries and search results.

## 5. Connect your database

Compaction and search are enabled by default. Your existing database can store the transcript, its summary and the text index for search. Start with the [complete working example](ai-sdk.md#quickstart) or supply the following functions in your app.

| Option | What your app does |
| --- | --- |
| [`store`](compaction.md#the-record-store) | Load the current record with `get`. In `save`, check `expectedCoveredThrough` and write the new record in a single database operation. |
| [`generate`](compaction.md#the-summary-model) | Call `anthropic/claude-haiku-5.5` for summaries through your client. Your chat reply can use a different model. |
| [`searchIndex`](search.md#connect-an-index) | Rank [keyword, semantic or hybrid matches](search.md#keyword-or-meaning-index) with `searchCandidates` and fetch the current source with `readSource`. Restrict both queries to the authorized conversation. |

Replace the example’s `createChatMemory()` call once those functions are ready. If you supplied your own model limits, keep the `models` option too.

```js
const memory = createChatMemory({ model, maxOutputTokens, store, generate, searchIndex });
```

For each request, load the original user, assistant and tool messages in chronological order. Pass any system prompt as `instructions` to `prepareTurn()` and to your model client. AI SDK 6 calls this field `system` on the model request.

- **Before a reply**, check `turn.status`. On `refused`, inspect [`turn.reason`](api-reference.md#refused) before retrying. On `ready`, send `turn.messages` and `turn.tools` to the model. [Allow another step after a search](ai-sdk.md#answering-after-search) so the model can answer.
- **After a reply**, save the new message and the full response, including tool calls and results. If `turn.recordDue` is true, run compaction with the updated history.

```js
if (turn.recordDue) {
  await memory.compact({ conversationId, history: updatedHistory });
}
```

A script should wait for the job before exiting. In a server app, [schedule it after the response](ai-sdk.md#stream-from-a-vercel-route). The next turn can use the latest saved record while the job runs.

If you only need one feature, use [compaction without search](compaction.md#what-your-chat-needs) or [search without compaction](search.md#connect-an-index). For editable messages, follow the [history revision guide](compaction.md#history-revisions).
