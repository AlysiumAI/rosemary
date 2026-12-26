# Search

Use search to recover exact wording from earlier in the same chat. Your app ranks possible matches. Rosemary reads each passage again before it sends the text and citation to the model.

## Try the example

After [installing Rosemary](getting-started.md), run the [keyword search example](../examples/search.mjs) from your app directory.

```sh
node node_modules/@alysium/rosemary/examples/search.mjs
```

The example searches a [fictional chat about a moonlit walk](../examples/moonwalk.json) for `flyer headline`. It runs offline without a model or API key. Look for `status: 'verified'` and the headline “Follow the Moon Through Otter Park” in the assistant's reply (`messageId: '2'`, `speaker: 'agent'`).

## Connect an index

Search is on by default. Pass a `searchIndex` with two functions to `createChatMemory()`, or set `search: false` to disable it.

1. `searchCandidates({ conversationId, query, limit })` returns up to `limit` passage references, best match first.
2. `readSource({ conversationId, messageId, startByte, endByte, revision, maxBytes })` checks access and returns the current passage or `null`.

Save this example as `search.mjs` and run `node search.mjs`. It indexes one message and calls the search tool twice, once before deleting the source and once after.

```js
import { createChatMemory, createModelFacts } from '@alysium/rosemary';

const conversationId = 'walk';
const text = "Let's meet at the north gate at 8 pm on Friday.";
const candidate = {
  conversationId, messageId: 'm1', speaker: 'visitor', sequence: 1,
  revision: 'v1', startByte: 0, endByte: Buffer.byteLength(text),
};
const messages = new Map([['m1', { ...candidate, text }]]);

const memory = createChatMemory({
  model: 'anthropic/claude-haiku-5.5',
  models: createModelFacts({ refreshMs: false }),
  compaction: false,
  searchIndex: {
    async searchCandidates({ conversationId, query }) {
      if (conversationId !== candidate.conversationId) return [];
      return text.includes(query) ? [candidate] : [];
    },
    async readSource({ conversationId, messageId }) {
      if (conversationId !== candidate.conversationId) return null;
      return messages.get(messageId) ?? null;
    },
  },
});

const turn = await memory.prepareTurn({
  conversationId,
  history: [
    { role: 'user', content: text },
    { role: 'assistant', content: 'Got it.' },
  ],
  message: { role: 'user', content: 'When are we meeting at the north gate?' },
});
if (turn.status !== 'ready') throw new Error(turn.reason);

const search = turn.tools.search_conversation;
const result = await search.execute({ query: 'north gate' });
if (result.status === 'verified') console.log(result.passages[0].text);
messages.delete('m1');
console.log((await search.execute({ query: 'north gate' })).status);
```

```text
Let's meet at the north gate at 8 pm on Friday.
unavailable
```

The second query still matches the index. Because you deleted the source message, `readSource` returns `null` and the tool omits the quote. In an app, reload the authorized history and prepare a new turn after a deletion. An earlier turn can still contain the deleted text.

### Use your message store

Authorize the caller before `prepareTurn()`. Scope both functions to the authorized conversation and recheck access on every read. Return `null` for a deleted message, revoked access or a stale revision. Set a timeout on each call. Rosemary waits for your index.

| Candidate field | What to return |
| --- | --- |
| `conversationId`, `messageId` | The requested chat ID and a stable message ID, both strings. |
| `speaker` | `'visitor'` for users and `'agent'` for assistant messages and visible tool results. |
| `sequence` | A stable nonnegative integer. Start at 1 to match record citations. |
| `startByte`, `endByte` | UTF-8 byte offsets in the displayable text. The end is exclusive. |
| `revision` | A string that changes whenever the displayable text changes. |
| `sentAt` | Optional UTC timestamp, such as `2026-12-24T09:30:00Z`. |

From `readSource`, return these fields plus `text` for the exact UTF-8 range, or `null` if it exceeds `maxBytes`. Rosemary [checks the IDs, revision, speaker, sequence, range and byte length](low-level-apis.md#recall). It considers only the first `limit` candidates and drops invalid or duplicate ranges.

Rank matches across the full chat, including later corrections. For an index that searches multiple messages, see the [AI SDK example](ai-sdk.md#quickstart).

## The search before the answer

When a user turn omits older messages, `prepareTurn()` can search once and insert up to three verified passages immediately before the user's message. It skips text already visible in the conversation and exact citations in the record. Keep this extra message out of your saved history.

Set [`search.beforeAnswer`](settings.md#searchbeforeanswer) to `false` to keep only the tool.

### Keyword or meaning index

**Your app chooses the search engine.** You can use an existing full-text index without embeddings. For semantic search, your app can embed passages as you save them, embed the query at search time and rank passages by similarity. Set `searchIndex.matches` to `'meaning'` so automatic lookup sends the user’s wording to your index. Rosemary does not create or store vectors.

For hybrid search, combine keyword and semantic matches in `searchCandidates`. Merge duplicates, rank the results and return at most the requested `limit`. Use `'meaning'` if you want automatic lookup to accept matches with no words in common. The model’s search tool always forwards its query unchanged.

[See how each approach performed on reworded questions](performance.md#keyword-embedding-and-hybrid-search).

| `matches` | Query | Candidates | Relevance check |
| --- | --- | ---: | --- |
| `'words'` (default) | Up to 32 distinctive words | 6 | At least two shared words, or the sole keyword in a question |
| `'meaning'` | Up to 2,048 UTF-8 bytes of the user's message | 3 | Your index sets the similarity threshold |

“What was the flyer headline?” becomes `flyer headline`. Rosemary lowercases words and keeps those with 2 to 64 letters or digits, excluding common English words and numbers under three digits. A single keyword triggers search only with a question mark.

## The search tool

Pass `turn.tools` and `turn.messages` to your model. The tool requests up to eight candidates per call.

| Status | What happened |
| --- | --- |
| `verified` | One or more passages fit. Each has `text` and a `citation`. Use `citation.messageId` to link to the source. |
| `unavailable` | If `message` suggests rephrasing, try another query. Otherwise, no passage passed verification and fit the byte limit. |
| `failed` | Nothing verified and the index failed. Check `reason` for `index_failed` or `read_failed`. |
| `room_used` | Stop searching for this turn. |

Results follow conversation order. Check for later corrections before relying on a quote. A failed read leaves out only that passage. Listen for [`search_failed` events](events-and-metrics.md#failure-events) to catch partial failures.

## The search room

[`search.resultBytes`](settings.md#searchresultbytes) defaults to 8,192 UTF-8 bytes per turn. Automatic search uses at most half, including its instructions. Tool calls run one at a time and share the rest. Check `usage.resultBytes` for bytes used and `usage.controlBytes` for the separate cost of `room_used` replies.

### Limit the model's searches

Read `turn.tools.search_conversation.usage` after each step. Remove the tool when `exhausted` is `true` (fewer than 144 bytes remain). Further calls skip the index but still [consume context](limits.md#when-the-search-room-runs-out).

Limit both steps and calls per step. Leave a step for the final answer. See [Answering after search](ai-sdk.md#answering-after-search) and [Run in a workflow](ai-sdk.md#run-in-a-workflow).
