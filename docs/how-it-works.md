# How Rosemary works

Your app keeps the full conversation. Rosemary selects the messages to send with each model request. When the chat grows, a summary can preserve the plan and search can recover exact wording from an older message.

## Turns

Call `createChatMemory()` once for each model and configuration. Before each reply, load the conversation the caller can access. Pass the history in chronological order and the new message separately.

```js
const turn = await memory.prepareTurn({
  conversationId,
  instructions,
  history,
  message,
});

if (turn.status === 'refused') throw new Error(turn.reason);
```

On a ready turn, send `turn.messages` and `turn.tools` to your model. Pass the same `instructions` separately. Rosemary counts them toward the input limit. A `system` message in `history` or `message` causes an `invalid_turn` refusal.

In the [offline example](../examples/standard.mjs), the user is planning a moonlit walk. The summary keeps the meeting details but leaves out the assistant's suggested flyer headline. When the user asks for the headline, Rosemary finds it in message 2 and prepares these five messages.

| Position | Content | Source |
| --- | --- | --- |
| 1 | A record that includes the meeting at the north gate at 8 pm on Friday | Summary of messages 1–4 |
| 2 | Please remind everyone to bring a flashlight. | User, message 5 |
| 3 | I'll put a reminder at the bottom of the flyer. | Assistant, message 6 |
| 4 | A verified quote containing “Follow the Moon Through Otter Park” | Search of message 2 |
| 5 | What flyer headline did you suggest for the moonlit walk? | New user message |

The example sets `maxMessages: 2` and calls `compact()` directly so you can [see both features in a short chat](testing.md#run-the-offline-examples). By default, Rosemary has no fixed message count. When the whole history fits, the model can read the original reply directly.

### Save the exchange

Append the new user message and the model's complete response, including any tool calls and results, to your original history.

```js
const updatedHistory = [...history, message, ...replyMessages];
```

**Never replace your transcript with `turn.messages`.** That list may omit earlier exchanges and include temporary notes or search results. If you use the [AI SDK](ai-sdk.md), `replyMessages` comes from the generation result.

### The hard limit

Rosemary starts with the full context window. If you supply `maxOutputTokens`, Rosemary subtracts that amount to leave room for the reply. A lower `maxInputTokens` caps input further. Search reserves space for its tool and results. With [strict input planning](token-counting.md#strict-input-planning), your app budgets for search results.

Rosemary keeps whole exchanges so a tool call stays with its result. If the current exchange and instructions alone exceed the budget, the turn can return `required_input_overflow`. Shorten the input before retrying. See [refusal reasons](api-reference.md#refused) and [token counting](token-counting.md) for details.

## Compaction

When `turn.recordDue` is true, save the reply and schedule the following call in a background job.

```js
const result = await memory.compact({ conversationId, history: updatedHistory });
```

The default trigger is 80% of the input space available for messages. The next turn uses the latest saved record, even if another job is running. [Configure compaction](compaction.md).

### The record

A record is a summary with citations. Rosemary checks quoted text against the original message and speaker. A correct quote can still lead to a mistaken conclusion. Recheck permissions in your app before taking action.

`turn.record?.coveredThrough` tells you how many messages the included record covers. A value of `4` means it covers messages 1 through 4. If `turn.record` is `null`, the request has no record.

### The verbatim tail

Compaction keeps recent exchanges in full. By default, these fit within one third of the initial compaction threshold. Set [`maxMessages`](settings.md#maxmessages) to use a message count instead. The new question is separate from that count. A [record boundary](compaction.md#record-boundaries) always falls between exchanges, even if an exchange includes several tool calls.

## Search

When a turn leaves out history, Rosemary can look up relevant passages before the model answers. The model can also call `search_conversation`. Your index ranks matches and reads each source again so Rosemary can verify the quote. [Connect an index](search.md#connect-an-index).

## Who stores what

| Your app supplies | What it does |
| --- | --- |
| Transcript | Holds the original messages for each authorized conversation. |
| `store` | Loads and conditionally saves one record per chat. |
| `generate` | Calls the summary model when compaction runs. |
| `searchIndex` | Finds and rereads passages from the same chat. |

For chats with history disabled, use a temporary conversation ID, set `search: false` and `compaction: false`, and skip persistence.

## Network calls

Rosemary can [refresh its model list](model-facts.md#the-background-refresh) from Vercel AI Gateway. Disable that request with `createModelFacts({ refreshMs: false })`. Model calls, storage and search use the functions you supply.

## Glossary

| Term | Meaning |
| --- | --- |
| Exchange | A user message and everything that follows it up to the next user message. |
| Fold | One batch of older messages added to a record. |
| Due turn | A turn that returns `recordDue: true`. |
| Search room | The byte budget shared by automatic lookup and the model's search tool. |
| History revision | A value your store changes when an earlier message changes. Appending messages leaves it alone. |
