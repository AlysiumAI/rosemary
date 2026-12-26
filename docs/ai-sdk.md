# Use Rosemary with the Vercel AI SDK

Build a two-turn chat that plans a trip to Lisbon and then swaps the days. Rosemary prepares each request. The [AI SDK](https://ai-sdk.dev/docs/getting-started/nodejs) generates the replies.

This integration is optional. If your app already calls a model, [use your existing client](getting-started.md#use-your-own-client). The examples below use Vercel AI Gateway for model access. You can also [use a direct provider](#use-a-direct-provider).

## Requirements

[Install Rosemary](getting-started.md#1-install-rosemary) and choose the AI SDK version for your app. If you already have one of these versions, keep it.

| AI SDK | Node.js | Install |
| --- | --- | --- |
| 7 | 22 or 24 | `npm install @alysium/rosemary ai@7` |
| 6 | 20.19+ on the 20.x line, 22, or 24 | `npm install @alysium/rosemary ai@6` |

For the Gateway examples, create a [Vercel AI Gateway key](https://vercel.com/docs/ai-gateway/getting-started) and save it in a local `.env` file. Keep that file out of source control. If you [connect directly to a provider](#use-a-direct-provider), use that provider’s key instead. Model calls can incur charges. To stay offline, run the [booking code example](getting-started.md#2-look-up-a-booking-code).

```dotenv
AI_GATEWAY_API_KEY=your_gateway_key
```

## Generate your first reply

If you created [`turn.mjs`](getting-started.md#3-prepare-a-turn), use the original Gateway model ID and replace the final `for` loop with the code below. Otherwise, start with the [complete chat](#quickstart). The booking code is already in `turn.messages` because the whole conversation fits.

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

Run `node --env-file=.env turn.mjs`. Look for `R-17` in the reply. The script keeps `updatedHistory` in memory until it exits. In your app, save it under the same conversation ID and load it for the next request.

AI SDK 7 returns the response messages in `result.responseMessages`. The fallback reads `result.response.messages` on version 6. The complete examples below use the field for their respective versions.

## Quickstart

Save the complete example for your version as `chat.mjs`. It stores one chat in memory and searches the text of user and assistant messages. Closing the script clears the chat.

<details>
<summary>Show chat.mjs for AI SDK 7</summary>

```js
import { createChatMemory } from '@alysium/rosemary';
import { generateText } from 'ai';

const model = 'anthropic/claude-haiku-5.5';
const maxOutputTokens = 8_192; // This app’s reply budget.
const instructions = 'You plan trips.';
const conversationId = 'lisbon-trip';
let history = [];
let saved = null;

const memory = createChatMemory({
  model,
  maxOutputTokens,
  generate: request => generateText(request),
  store: {
    async get(id) {
      return id === conversationId ? saved : null;
    },
    async save({ conversationId: id, expectedCoveredThrough, ...next }) {
      if (id !== conversationId) return false;
      if ((saved?.coveredThrough ?? 0) !== expectedCoveredThrough) return false;
      saved = next;
      return true;
    },
  },
  searchIndex: {
    async searchCandidates({ conversationId, query, limit }) {
      const terms = words(query);
      return passages(conversationId)
        .map(row => ({ row, hits: words(row.text).filter(w => terms.includes(w)).length }))
        .filter(match => match.hits > 0)
        .sort((a, b) => b.hits - a.hits)
        .slice(0, limit)
        .map(match => match.row);
    },
    async readSource({ conversationId, messageId }) {
      return passages(conversationId).find(row => row.messageId === messageId) ?? null;
    },
  },
});

for (const content of ['Plan two days in Lisbon.', 'Swap the days.']) {
  const message = { role: 'user', content };
  const turn = await memory.prepareTurn({ conversationId, instructions, history, message });
  if (turn.status !== 'ready') throw new Error(turn.reason);

  const result = await generateText({
    model,
    maxOutputTokens,
    instructions,
    messages: turn.messages,
    tools: turn.tools,
    stopWhen: ({ steps }) => steps.length >= 3,
  });
  const last = result.steps.at(-1);
  if (!last || last.finishReason !== 'stop' || last.toolCalls.length || !last.text.trim()) {
    throw new Error('No complete answer within three steps.');
  }

  console.log(last.text);
  history = [...history, message, ...result.responseMessages];
  if (turn.recordDue) await memory.compact({ conversationId, history });
}

// Search the text in this one append-only conversation.
function words(text) {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function passages(id) {
  if (id !== conversationId) return [];
  return history.flatMap(({ role, content }, i) => {
    if (role !== 'user' && role !== 'assistant') return [];
    const text = typeof content === 'string'
      ? content
      : content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    if (!text) return [];
    return [{
      conversationId, messageId: String(i + 1), sequence: i + 1, revision: 'v1',
      speaker: role === 'user' ? 'visitor' : 'agent',
      text, startByte: 0, endByte: Buffer.byteLength(text),
    }];
  });
}
```

</details>

Using [AI SDK 6](#use-ai-sdk-6)? Save that version instead. Run the script in the directory that contains `.env`.

```sh
node --env-file=.env chat.mjs
```

Expect two replies. The second should reverse the itinerary from the first. The wording varies. This short chat normally fits in full, so `recordDue` stays false.

On the first turn, Rosemary sends the trip request. On the second, the model sees that request, its itinerary and “Swap the days.” If the model uses search, save its tool calls and results along with the final text. The example keeps all of these in `history`.

The example uses an 8,192-token reply budget. Choose a value for your app and pass it to both `createChatMemory()` and the model call. If you omit [the reserve](settings.md#maxoutputtokens), Rosemary can fill the entire shared window with input.

## Use AI SDK 6

Use the [same Gateway setup](#requirements). Save this file as `chat.mjs` and run `node --env-file=.env chat.mjs`. AI SDK 6 expects `system` for both replies and summaries. Rosemary always expects `instructions`.

<details>
<summary>Show chat.mjs for AI SDK 6</summary>

```js
import { createChatMemory } from '@alysium/rosemary';
import { generateText } from 'ai';

const model = 'anthropic/claude-haiku-5.5';
const maxOutputTokens = 8_192; // This app’s reply budget.
const instructions = 'You plan trips.';
const conversationId = 'lisbon-trip';
let history = [];
let saved = null;

const memory = createChatMemory({
  model,
  maxOutputTokens,
  generate: ({ instructions, reasoning, ...request }) =>
    generateText({ ...request, system: instructions }),
  store: {
    async get(id) {
      return id === conversationId ? saved : null;
    },
    async save({ conversationId: id, expectedCoveredThrough, ...next }) {
      if (id !== conversationId) return false;
      if ((saved?.coveredThrough ?? 0) !== expectedCoveredThrough) return false;
      saved = next;
      return true;
    },
  },
  searchIndex: {
    async searchCandidates({ conversationId, query, limit }) {
      const terms = words(query);
      return passages(conversationId)
        .map(row => ({ row, hits: words(row.text).filter(w => terms.includes(w)).length }))
        .filter(match => match.hits > 0)
        .sort((a, b) => b.hits - a.hits)
        .slice(0, limit)
        .map(match => match.row);
    },
    async readSource({ conversationId, messageId }) {
      return passages(conversationId).find(row => row.messageId === messageId) ?? null;
    },
  },
});

for (const content of ['Plan two days in Lisbon.', 'Swap the days.']) {
  const message = { role: 'user', content };
  const turn = await memory.prepareTurn({ conversationId, instructions, history, message });
  if (turn.status !== 'ready') throw new Error(turn.reason);

  const result = await generateText({
    model,
    maxOutputTokens,
    system: instructions,
    messages: turn.messages,
    tools: turn.tools,
    stopWhen: ({ steps }) => steps.length >= 3,
  });
  const last = result.steps.at(-1);
  if (!last || last.finishReason !== 'stop' || last.toolCalls.length || !last.text.trim()) {
    throw new Error('No complete answer within three steps.');
  }

  console.log(last.text);
  history = [...history, message, ...result.response.messages];
  if (turn.recordDue) await memory.compact({ conversationId, history });
}

// Search the text in this one append-only conversation.
function words(text) {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function passages(id) {
  if (id !== conversationId) return [];
  return history.flatMap(({ role, content }, i) => {
    if (role !== 'user' && role !== 'assistant') return [];
    const text = typeof content === 'string'
      ? content
      : content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    if (!text) return [];
    return [{
      conversationId, messageId: String(i + 1), sequence: i + 1, revision: 'v1',
      speaker: role === 'user' ? 'visitor' : 'agent',
      text, startByte: 0, endByte: Buffer.byteLength(text),
    }];
  });
}
```

</details>

AI SDK 6 returns the exchange in `result.response.messages`. Version 7 uses `result.responseMessages`. To set low reasoning effort in version 6, keep `system: instructions` and add `anthropic: { effort: 'low' }` to the summary call's `providerOptions`.

## What your app supplies

Replace the demo's in-memory functions with your app's storage and model client.

| Option | Implementation |
| --- | --- |
| [`store`](compaction.md#the-record-store) | Load one record per chat. Save only if its previous `coveredThrough` still matches. |
| [`generate`](compaction.md#the-summary-model) | Forward the summary request. The summary model is `anthropic/claude-haiku-5.5` even if you choose another chat model. |
| [`searchIndex`](search.md#connect-an-index) | Rank candidate passages, then reread each one from the authorized transcript. |

If you have no search index yet, omit `searchIndex` and set `search: false`. To skip summaries, omit `store` and `generate` and set `compaction: false`.

## Prepare each turn

Authorize the caller, load their chat in order and pass the new message separately to `prepareTurn()`. Send the returned messages and tools only on `ready`. For `refused`, [check the reason](api-reference.md#refused) before retrying.

Save the original user message and the complete reply, including tool calls and results. **Keep `turn.messages` out of storage.** It can include temporary notes and omit older messages.

## Answering after search

A model may spend a step calling `search_conversation` and return no text. Allow up to three steps and check the last one before saving. These helpers work with both `generateText` and `streamText` on AI SDK 7. On version 6, change `instructions` to `system: instructions` inside `chatOptions`.

```js
function chatOptions(model, instructions, turn) {
  return {
    model, instructions, messages: turn.messages, tools: turn.tools,
    maxOutputTokens: 8_192, // Match the reply budget in createChatMemory.
    stopWhen: ({ steps }) => steps.length >= 3,
  };
}

async function finishReply(result) {
  const last = (await result.steps).at(-1);
  if (!last) return { error: 'The model returned no answer.' };
  const { finishReason: reason, toolCalls, text } = last;
  if (reason === 'tool-calls' || toolCalls.length) return { error: 'Search step limit reached before an answer.' };
  if (reason !== 'stop') return { error: `Answer stopped (${reason}).` };
  if (!text.trim()) return { error: 'The model returned no answer.' };
  const messages = (await result.responseMessages) ?? (await result.response).messages;
  return { text, messages };
}
```

In the quickstart loop, you can replace the code from `const result` through the `compact()` call with the following block. Keep the helpers at module scope.

```js
const result = await generateText(chatOptions(model, instructions, turn));
const reply = await finishReply(result);
if (reply.error) {
  console.log(reply.error);
} else {
  console.log(reply.text);
  history = [...history, message, ...reply.messages];
  if (turn.recordDue) await memory.compact({ conversationId, history });
}
```

## Stream from a Vercel route

Install `@vercel/functions`. Use the helpers above in your route module with `memory`, `instructions`, and your own `loadChat` and `saveChat` functions. Validate the message and authorize access to the conversation before loading it. This handler assumes your app has completed those checks.

```js
import { waitUntil } from '@vercel/functions';
import { createUIMessageStream, createUIMessageStreamResponse, streamText } from 'ai';

export const maxDuration = 300;

export async function POST(request) {
  const { conversationId, message } = await request.json();
  const history = await loadChat(conversationId);
  const turn = await memory.prepareTurn({ conversationId, instructions, history, message });
  if (turn.status !== 'ready') return new Response(turn.reason, { status: 422 });
  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      const result = streamText(chatOptions('anthropic/claude-haiku-5.5', instructions, turn));
      for await (const part of result.toUIMessageStream({ sendFinish: false })) {
        writer.write(part);
        if (part.type === 'error' || part.type === 'abort') return;
      }
      const reply = await finishReply(result);
      if (reply.error) return writer.write({ type: 'error', errorText: reply.error });
      const chat = [...history, message, ...reply.messages];
      await saveChat(conversationId, chat);
      writer.write({ type: 'finish', finishReason: 'stop' });
      if (turn.recordDue) waitUntil(memory.compact({ conversationId, history: chat }));
    },
  });
  return createUIMessageStreamResponse({ stream });
}
```

The handler saves the completed exchange before it signals the end of the stream. Handle errors in your UI even if some text has arrived. [`waitUntil`](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package#waituntil) shares the function's time limit. Allow time for the reply, [summary calls](limits.md#calls-and-run-time) and storage.

## Run in a workflow

Use [`WorkflowAgent`](https://ai-sdk.dev/docs/reference/ai-sdk-workflow/workflow-agent) with AI SDK 7. Start one workflow run per incoming message. Call `prepareTurn()` in the workflow so its tool functions stay in the same execution context.

<details>
<summary>Show the workflow and database steps</summary>

Install `workflow` and `@ai-sdk/workflow`. In a [configured workflow project](https://workflow-sdk.dev/docs/getting-started), put both blocks in one module. Supply your own `db` implementation. Give every store and index method a `'use step'` directive on its own line. The model list refresh is disabled because the workflow has no global `fetch`.

```js
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
import { generateText } from 'ai';

async function getRecord(conversationId) {
  'use step';
  return db.getRecord(conversationId);
}
async function saveRecord(record) {
  'use step';
  return db.saveRecordIfUnchanged(record);
}
async function searchCandidates(request) {
  'use step';
  return db.searchMessages(request);
}
async function readSource(request) {
  'use step';
  return db.readMessage(request);
}

const instructions = 'You plan trips.';
const memory = createChatMemory({
  model: 'anthropic/claude-haiku-5.5',
  store: { get: getRecord, save: saveRecord },
  generate: (request) => generateText(request),
  searchIndex: { searchCandidates, readSource },
  models: createModelFacts({ refreshMs: false }),
});
```

Save only the new messages from each step. The agent's complete message list also includes the prompt and history.

```js
import { WorkflowAgent } from '@ai-sdk/workflow';
import { getWritable } from 'workflow';

async function loadChat(conversationId) {
  'use step';
  return db.loadMessages(conversationId);
}
async function saveChat(conversationId, messages) {
  'use step';
  await db.saveMessages(conversationId, messages);
}
async function compactChat(conversationId, history) {
  'use step';
  return memory.compact({ conversationId, history });
}

export async function chatTurn(conversationId, message) {
  'use workflow';
  const history = await loadChat(conversationId);
  const turn = await memory.prepareTurn({ conversationId, instructions, history, message });
  if (turn.status !== 'ready') throw new Error(turn.reason);
  const agent = new WorkflowAgent({
    model: 'anthropic/claude-haiku-5.5',
    instructions,
    tools: turn.tools,
  });
  const { steps } = await agent.stream({
    messages: turn.messages, writable: getWritable(), stopWhen: ({ steps }) => steps.length >= 3,
  });
  const last = steps.at(-1);
  if (!last || last.finishReason !== 'stop' || last.toolCalls.length || !last.text.trim()) {
    throw new Error('No complete answer within three steps.');
  }
  const chat = [...history, message, ...steps.flatMap((step) => step.response.messages)];
  await saveChat(conversationId, chat);
  if (turn.recordDue) await compactChat(conversationId, chat);
}
```

</details>

The example tests cover the CLI and streaming route with mock models. Test this workflow with your database. Confirm that a new message can start while compaction runs and that a later turn uses the saved record.

## Use a direct provider

To call Anthropic directly, install `@ai-sdk/anthropic` and configure its API key. Keep the Gateway ID in Rosemary for the [model lookup](model-facts.md). Pass `anthropic('claude-haiku-5-5')` to the chat call. This AI SDK 7 setup assumes you already have a `store` and `searchIndex`.

```js
import { anthropic } from '@ai-sdk/anthropic';
import { createChatMemory } from '@alysium/rosemary';
import { generateText } from 'ai';

const summaryModels = { 'anthropic/claude-haiku-5.5': anthropic('claude-haiku-5-5') };

const memory = createChatMemory({
  model: 'anthropic/claude-haiku-5.5',
  maxOutputTokens: 8_192, // Use the same budget on the chat call.
  store,
  generate: ({ model, providerOptions, ...request }) => generateText({
    model: summaryModels[model], ...request,
    providerOptions: { ...providerOptions, anthropic: { effort: 'low' } },
  }),
  searchIndex,
});
```

Update the mapping if the [summary model changes](../VERSIONING.md).

## Production checklist

- Verify access on each read, write, and model request. Use [history revisions](compaction.md#history-revisions) if earlier messages can change.
- [Test your record store](testing.md#check-your-record-store) for concurrent saves and revoked access.
- Share a [lock](settings.md#lock) across workers and persist [retry state](settings.md#retrystate) if each request creates a new memory.
- Run compaction after saving the reply. A CLI should await it before exit. A server can schedule it in a background job.
- Monitor [failures](events-and-metrics.md#failure-events) and [summary usage](compaction.md#charging-for-summary-calls).
