# Connect the model call

## Plain JavaScript and TypeScript

Use the server package's existing client. Give Rosemary the actual model ID as a string. Keep the provider's model object for its own generation call. With a private model, configure its documented window with `createModelFacts({ gateway: false, models: { [model]: { contextWindowTokens } } })`. To use bundled limits without an automatic catalog refresh, use `createModelFacts({ refreshMs: false })`.

The following helper prepares a text chat with authorized transcript search. Pass the app's search adapter and app-selected reply budget. For an offline, runnable example, see the skill's `scripts/verify.mjs`.

```js
import { createChatMemory } from '@alysium/rosemary';

export function createMemoryForChat({ model, models, searchIndex, maxOutputTokens }) {
  return createChatMemory({
    model, models, searchIndex, maxOutputTokens,
    compaction: false,
  });
}
```

Call `await memory.prepareTurn({ conversationId, instructions, history, message })`. Pass the existing system prompt as `instructions`. Keep system messages out of `history`. If the result is `refused`, surface its `reason` through the app's error flow. Handle an oversized latest message explicitly. Do not fall back to sending the full history.

For a ready turn, send `turn.messages` in order. Forward the same instructions separately. Translate the prepared messages, tool schemas, calls and results into the provider's own format. Register `turn.tools.search_conversation` when present, execute it with the validated query and return its result to the model. Bound follow-ups with the app's step and spend limits. If the client cannot execute tools, keep the supported automatic lookup path and describe that limitation.

## Vercel AI SDK

Check the installed `ai` major before editing. Keep the current provider and version. Convert UI messages to model messages on the server. Preserve tool results and attachments. Use the existing provider adapter for the answer and a separately supported writer for compaction.

For **AI SDK 7** the text-only reply path can use this helper after a ready turn. Preserve the app's own stricter stopping rules and its behavior for non-text outputs.

```js
import { generateText } from 'ai';

export async function answer({ turn, model, instructions, maxOutputTokens, tools = {} }) {
  if (turn.status !== 'ready') throw new Error(turn.reason);
  if (turn.tools?.search_conversation && 'search_conversation' in tools) {
    throw new Error('Resolve the existing search_conversation tool before enabling Rosemary.');
  }
  const result = await generateText({
    model, instructions, maxOutputTokens, messages: turn.messages,
    tools: { ...tools, ...turn.tools },
    stopWhen: ({ steps }) => steps.length >= 3,
  });
  const last = result.steps.at(-1);
  if (!last || last.finishReason !== 'stop' || last.toolCalls.length || !last.text.trim()) {
    throw new Error('No complete text reply within the step budget.');
  }
  return { text: last.text, messages: result.responseMessages };
}
```

For **AI SDK 6**, send `system: instructions` and use `result.response.messages`. Adapt the writer with `generate: ({ instructions, reasoning, ...request }) => generateText({ ...request, system: instructions })`. Version 7 accepts `generate: request => generateText(request)` when the configured provider can handle the requested model. With a direct provider, map the writer's model ID explicitly. Passing a string into an unconfigured client may select a different provider.

## Streaming and persistence

Use the same inputs with `streamText`. Keep the existing stream transport and cancellation signal. Commit once from the final completion callback, after confirming a complete response. Keep the full generated exchange across steps, including tool calls, results and final messages. Avoid a second save in a response handler. Never store the prepared prompt or generated search context as original messages.

Start compaction only after the exchange is durable. Use the app's background worker or managed continuation. In a workflow, keep database writes and provider calls inside durable steps and make retries idempotent. A dropped promise after a serverless response may never finish.

The installed package's `docs/ai-sdk.md` shows full examples for streaming, direct providers and workflows for the supported AI SDK versions.
