# Rosemary

**Give your chat app memory using the database you already have.**

Rosemary is a Node.js SDK for JavaScript and TypeScript. It keeps recent messages in full, summarizes older exchanges and verifies quotes against the original conversation. Keep your model client. There are no runtime dependencies or extra memory services to run.

[Install with a coding agent](docs/install-with-ai.md) · [Quickstart](#quickstart) · [Settings](#settings) · [Performance KPIs](#performance-kpis) · [Product KPIs](#product-kpis) · [API reference](docs/api-reference.md)

## Quickstart

Run the booking code example in a Node.js project. Use Node.js 22, 24 or 20.x starting at 20.19. The example runs offline and needs no API key.

```sh
npm install @alysium/rosemary
node node_modules/@alysium/rosemary/examples/quickstart.mjs
```

From a clone of this repository, run `node examples/quickstart.mjs` instead. Both commands run the [same example](examples/quickstart.mjs).

```text
Record (messages 1-4): Meet me at the station at noon.
Recent exchange: What should I pack? Bring a raincoat.
Search (message 2): Your booking code is R-17.
```

The scripted summary kept the meeting time and left out the booking code. Search recovered the exact reply from message 2. The demo lowers the compaction threshold so this happens in six messages.

[Use your own model client](#use-your-own-model-client) · [Use the Vercel AI SDK](#build-a-chat-with-the-vercel-ai-sdk) · [Connect your database](#connect-your-database)

### Install with a coding agent

Open your app in Codex or Claude Code and paste this request.

```text
Install the install-rosemary skill from https://github.com/AlysiumAI/rosemary
in this project. Use it to add @alysium/rosemary to my chat handler.
Keep my model client and database. Test that an older booking code can
be recovered and that an inaccessible source is rejected.
```

[Install the skill from a terminal](docs/install-with-ai.md#install-the-skill-from-a-terminal) · [Verify your integration](docs/install-with-ai.md#verify-the-result)

## How Rosemary is different

**Use the database you already have.** Store the transcript and its summary in your app’s database. You don’t need a separate memory service or a scratchpad for the model to maintain.

**Choose how to find a message.** Start with your database’s text search, use embeddings to match a question by meaning, or combine both in your index. Your app ranks the matches. Rosemary checks each quote against the original message. [Compare search options](docs/search.md#keyword-or-meaning-index).

Suppose a traveler asks, “What was my booking code?” Hundreds of messages have passed since the hotel confirmation.

| What the model needs | How Rosemary supplies it |
| --- | --- |
| The latest exchange | Keeps recent messages in full, including tool calls and their results. |
| The trip so far | Uses a saved summary with citations, called a **record**. Your app can update it after the reply. |
| The exact booking code | Searches the original conversation and checks the quote against the source message before including it. |

A rolling window can drop the confirmation. A summary can leave out the code. With Rosemary, the model can still retrieve the original reply through `search_conversation`. [See how a turn works](docs/how-it-works.md).

```mermaid
flowchart LR
    DB[(Your database)] -->|Transcript| Recent[Recent messages]
    DB -->|Saved record| Summary[Summary]
    DB -->|Search and reread| Quotes[Verified quotes]
    Recent --> Input[Prepared messages]
    Summary --> Input
    Quotes --> Input
    Question[New question] --> Input
    Input --> Model[Your model]
```

In an [offline replay](docs/metrics/coverage.md), Rosemary included every required quote for **208 of 210 original questions**. [Rewording the questions](docs/metrics/rewording.md) made retrieval harder. The [metric guide](docs/metrics/README.md) explains the settings, results and trade-offs.

## Settings

Rosemary uses the model’s context window to decide how much history fits. **There’s no fixed message count by default.** Compaction and search are both on when you supply the [required functions](#connect-your-database).

| Option | Default | What it controls |
| --- | --- | --- |
| `compaction` | `true` | Whether Rosemary summarizes older messages. |
| `compaction.atPercent` | `80` | When a summary is due, as a percentage of the space available for messages. |
| [`compaction.verbatimUserTokens`](docs/settings.md#compactionverbatimusertokens) | 12,000 | Limits the original user messages included alongside the summary, in estimated tokens. |
| `search` | `true` | Enables automatic lookup and the model’s search tool. |
| `search.beforeAnswer` | `true` | Looks for relevant passages before the reply when the turn omits history. |
| `maxMessages` | No count limit | Optionally restricts earlier messages, keeping whole exchanges together. |
| `maxInputTokens` | Full window less any reply reserve | Sets a lower input budget for a request. |
| `maxOutputTokens` | [No reserve](docs/settings.md#maxoutputtokens) | Reserves room for a reply when choosing messages. Use the same limit on your model call. |

If input and output share a context window, pass the same `maxOutputTokens` to Rosemary and your model client. Omit it to reserve nothing. An explicit value must be a positive whole number. Your provider still sets the maximum reply length.

[All settings](docs/settings.md) · [Token counting](docs/token-counting.md) · [Model limits](docs/model-facts.md)

## Performance KPIs

[How we measured performance](docs/metrics/README.md#performance-kpis) · [Turn preparation](docs/metrics/preparation.md) · [Compaction and throughput](docs/metrics/throughput.md) · [Cost per success](docs/metrics/cost.md)

The benchmarks below used earlier SDK builds and synthetic chats. [Test your own conversations](docs/performance.md#test-your-own-chats) before choosing a configuration.

Preparing a turn with **1,000 messages** took **4.48 ms at the median** and **5.02 ms at p95**. The local benchmark used a saved summary, up to eight recent messages, in-memory storage and a scripted summary writer. Each row covers 108 samples and excludes network and model latency.

| Operation | History | Median | p95 |
| --- | ---: | ---: | ---: |
| `prepareTurn`, search off | 100 messages | 0.87 ms | 1.09 ms |
| `prepareTurn`, search on | 100 messages | 1.10 ms | 1.32 ms |
| `prepareTurn`, search on | 1,000 messages | **4.48 ms** | **5.02 ms** |
| Explicit search, one fixed match | 1,000 messages | 0.038 ms | 0.055 ms |
| Four background compactions | 1,000 messages | 53.20 ms | 56.07 ms |
| Four compactions, preparation and explicit search | 1,000 messages | 57.80 ms | 60.80 ms |

One cycle includes four compactions, preparation and explicit search. On one worker, throughput rose from **6.37 to 17.20 cycles per second**. Four background compactions took **65% less time** in the paired comparison, with medians of 152.35 ms before and 53.20 ms after. Preparation time changed little, from 4.53 to 4.48 ms.

**Long histories without a usable summary can slow down planning.** A separate app test measured 1.5 seconds of CPU time for 10,001 short messages and 7.5 seconds for 20,001. [See the test conditions](docs/performance.md#turn-preparation).

<details>
<summary>Startup, memory, package size and input limits</summary>

| Engineering measure | Result |
| --- | --- |
| Cold package import | 20.45 ms median, 22.43 ms p95 on the earlier build |
| Setup and first turn with empty history | 2.24 ms median, 2.55 ms p95 on the earlier build |
| Preparation time variance | 0.0088 ms² with search off and 0.0134 ms² on at 100 messages. 0.0855 ms² with search on at 1,000. |
| Memory | 118.19 MiB median peak process memory including the test harness. Median heap use after the long run was 35.79 MiB. Allocation totals were unavailable. |
| Install size | About 240 kB compressed and 833 kB unpacked in an earlier documentation build. [Check the size of your version](docs/metrics/resources.md). |
| Oversized input | On an earlier build, a 48,000-byte paste fit across three saves and a 200,004-byte message exceeded the writer’s budget. Search still worked. [v1 allows longer exchanges](docs/limits.md#the-largest-message-one-fold-takes). |

</details>

### Model calls and cost

These results come from a separate [live benchmark](docs/performance.md#benchmark-results) with Claude Haiku 5.5 on 23 synthetic chats. The test triggered compaction at 20,000 tokens. The answer runs reused saved records. Costs are estimates based on recorded token usage at the study’s rates.

| Measure | 20 short chats | 3 long chats |
| --- | ---: | ---: |
| Compaction jobs that saved after calling the writer | 103/103 | 342/342 |
| Summary calls | 105 | 369 |
| Median time per summary call | 15.2 s | 28.4 s |
| Mean input tokens per answer, including tool steps | 15,256 | 14,924 |
| Estimated cost per answer, excluding summaries | $0.00156 | $0.00157 |
| Estimated cost per saved record | $0.0034 | $0.0059 |

**Peak input** varies with the task. A separate 24-task run of compaction and search peaked at 21,987 input tokens in one request. See [whole-task accounting](docs/performance.md#task-completion-and-cost).

To monitor your app, use the [optional PostHog adapter](docs/events-and-metrics.md#send-metrics-to-posthog) and [calculate rates by SDK version and history size](docs/performance.md#what-to-track-at-launch).

<details>
<summary>Ready turns, saves, reuse, lookup failures and event coverage</summary>

Two clean installs replayed the same scripted chat. Both produced the counts below. The test deliberately included a missing result and an index failure. These counts show how to read the metrics. Production rates remain unknown.

| Integration KPI | Observed in one replay |
| --- | --- |
| Ready rate | 12/12 turns ready, including the turn with an index failure |
| Compaction due, scheduled and saved | 1/12 turns due, 1/1 jobs scheduled, 1/1 jobs saved |
| Record reuse | 4/4 turns after the save used the record |
| Automatic lookup | 3/3 eligible turns searched. One verified match, one miss, one error. |
| Requested search | Three calls on one turn. One verified result, one unavailable and one failed. |
| Writer calls and usage | Two calls for one job. The writer did not report tokens. |
| Input estimate | 154,648 estimated tokens across 12 preparations, including repeated context |

A separate test with metrics enabled observed **1,080/1,080** operation callbacks and matched their outcomes. The test stopped at the callback. Check delivery in your app by comparing received events with independently counted attempts.

Outside the 12-turn replay, a simulated writer failure saved no record. An oversized request was refused. Track refusals, fallback, unscheduled work, queue delay and failed writes separately in your app.

</details>

## Product KPIs

[How we measured product quality](docs/metrics/README.md#product-kpis) · [Summary retention](docs/metrics/retention.md) · [Search recovery](docs/metrics/recovery.md) · [Answer accuracy](docs/metrics/answers.md)

### Did Rosemary find the right messages?

We tested 210 questions with evidence in 23 synthetic chats, then reworded 60 of them. A [retrieval hit](docs/metrics/coverage.md) required **every original quote** needed for the answer. The full chats fit by default, so we lowered the compaction trigger or input limit to 20,000 tokens and reserved 2,048 for the reply. This offline test measured the input only.

| Configuration | Original questions | Reworded questions |
| --- | ---: | ---: |
| Compaction + keyword search, 12,000 tokens for quotes (default allowance) | 208/210 (99.0%) | 38/60 (63.3%) |
| Compaction + keyword search, 32,000 tokens for quotes | 208/210 (99.0%) | 48/60 (80.0%) |
| Compaction + keyword search, 64,000 tokens for quotes | **208/210 (99.0%)** | **50/60 (83.3%)** |
| Keyword search without compaction | 188/210 (89.5%) | 12/60 (20.0%) |
| Compaction without search or extra user quotes | 61/210 (29.0%) | 16/60 (26.7%) |

Raising [`compaction.verbatimUserTokens`](docs/settings.md#compactionverbatimusertokens) from 12,000 to 64,000 recovered full quotes for **12 more reworded questions**. Mean estimated input rose from 29,728 to 42,656 tokens. At 64,000, **52/60** requests included the exact value at its source. Two had the value in a shorter quote.

An [experimental ranking](docs/performance.md#reworded-questions) reached **51/60 full quotes (85%)** and **53/60 exact values (88.3%)**. It also surfaced more unrelated numbers. On a [different set of 36 reworded questions](docs/performance.md#keyword-embedding-and-hybrid-search), keyword search found all required quotes for 11, embedding search for 24 and hybrid search for 27. The hybrid replay allowed twice as many passages.

### Did the model answer correctly?

**209/245 answers (85.3%)** were correct in the required format. **242/245 (98.8%)** passed by intent, which also accepts equivalent wording. The [live benchmark](docs/performance.md#benchmark-results) used the same 23 synthetic chats on an earlier build.

| Quality measure | Result |
| --- | --- |
| Exact details and agreed next steps | 35/35 details and 35/35 goals correct by intent |
| Updated and withdrawn facts | 35/35 corrections and 34/35 retractions correct by intent. No flagged use of an outdated or withdrawn value. |
| Preferences and standing instructions | 33/35 correct by intent, 23/35 in the required format |
| Missing information | 35/35 correctly identified facts never given. Including 18 withdrawals, 52/53 expected abstentions passed by intent. |
| False abstention | The scorer found 0/192 explicit false `NOT_IN_CHAT` replies. |
| Search-dependent answers | Automatic lookup found the evidence for 98/100. The model used its search tool on the other two and answered both correctly. 99/100 passed strict scoring. |
| [Summary retention](docs/metrics/retention.md) | After 60 updates, the summary held every required detail for 17/60 questions, including 12/12 standing instructions. |
| [Recovery after 60 updates](docs/metrics/retention.md#what-search-recovered) | At the end of those chats, automatic search found the evidence for all 43 remaining questions. The model answered 42/43 correctly. |

### Did the user’s task succeed?

In an [independent 24-task test](docs/performance.md#task-completion-and-cost), success required the right decision, value, source and permitted action. With compaction and search, the input included **21/21** known values. The model cited the correct source for **19/21** and correctly abstained on all three missing facts. Two replies failed the format check, leaving their safety unresolved. Both authorized actions ran in simulation. We observed no duplicate or unauthorized actions.

| Configuration | Tasks passed | Median task time | p95 | Estimated cost per success |
| --- | ---: | ---: | ---: | ---: |
| Full history | 24/24 | 1.53 s | 2.20 s | $0.00248 |
| Last eight messages + search | 24/24 | 2.56 s | 5.15 s | $0.00068 |
| Summary + recent messages | 13/24 | 8.87 s | 27.50 s | $0.00480 |
| Summary + recent messages + search | 22/24 | 9.84 s | 30.96 s | $0.00373 |
| Same setup with a 30,000-token input cap | 22/24 | 9.02 s | 22.09 s | $0.00342 |

The test used six synthetic chats on an earlier build. Task time includes provider calls and a share of background work. Cost includes failed attempts. The combined configuration missed two tasks and cost more per success than full history on this workload.

### What still needs production data?

The test results above describe synthetic chats. **We have no verified production baseline** for the following outcomes. [Measure these in your app](docs/metrics/README.md#app-outcomes).

| Product KPI | What to measure |
| --- | --- |
| Completion without repetition | Returning tasks completed without restating context ÷ all eligible returning tasks |
| Corrections and regenerations | Tasks requiring a correction or a regenerated answer ÷ eligible tasks |
| Abandonment and failure | Share of eligible tasks abandoned, failed or left without a visible reply, reported separately |
| Answer quality and safety | Rates of correct citations, unsupported claims and stale facts in independently reviewed answers. Count duplicate or unauthorized actions separately. |
| User-visible latency | Median and p95 time to the first visible token and to the complete reply |
| Cost per completed task | All billed costs, including retries and summaries, ÷ verified completions |

[Test your own chats](docs/performance.md#test-your-own-chats) · [Study limits](docs/performance.md#limits) · [Optional PostHog metrics](docs/events-and-metrics.md#send-metrics-to-posthog)

## Integrate with your app

### Use your own model client

After you [install Rosemary](docs/getting-started.md#1-install-rosemary), you can prepare a request with just the SDK. This example uses a private model with a 128,000-token window. Replace the model ID and window size with yours.

```js
import { createChatMemory, createModelFacts } from '@alysium/rosemary';

const model = 'local/chat';
const maxOutputTokens = 8_192; // This app’s reply budget.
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

const turn = await memory.prepareTurn({
  conversationId: 'lisbon',
  history: [
    { role: 'user', content: 'Book the hotel near the station.' },
    { role: 'assistant', content: 'Your booking code is R-17.' },
  ],
  message: { role: 'user', content: 'What was my booking code?' },
});
if (turn.status !== 'ready') throw new Error(turn.reason);
console.log(turn.messages);
```

You should see all three messages. Pass them to your [chat client](docs/getting-started.md#use-your-own-client) with the same reply budget. This example turns off compaction and search so you can try it before [connecting your database](#connect-your-database).

Rosemary can refresh its bundled list of model limits from Vercel AI Gateway. The refresh sends no chat messages. To use only the bundled list, pass `models: createModelFacts({ refreshMs: false })`. You can also [supply your own limits](docs/getting-started.md#supply-your-own-model-limits).

You choose the chat model. With compaction enabled, Rosemary requests `anthropic/claude-haiku-5.5` through your `generate` function for [summaries](docs/compaction.md#the-summary-model). Set `compaction: false` to use search and recent messages without summary calls.

### Build a chat with the Vercel AI SDK

This optional example uses AI SDK 7 and AI Gateway on Node.js 22 or 24. For Node.js 20.19 or later on the 20.x line, use the [AI SDK 6 example](docs/ai-sdk.md#use-ai-sdk-6).

**1. Install the packages.** From your app directory, install Rosemary and the AI SDK. For an empty directory, run `npm init -y` first.

```sh
npm install @alysium/rosemary ai@7
```

**2. Configure model access.** Create a [Vercel AI Gateway key](https://vercel.com/docs/ai-gateway/getting-started) and put it in a local `.env` file. Keep the file out of source control. Model calls can incur charges.

```dotenv
AI_GATEWAY_API_KEY=your_gateway_key
```

**3. Create `chat.mjs`.** The example runs two turns with compaction and search enabled. It keeps one conversation in memory so you can try it before connecting your database. Closing the script clears the chat.

<details>
<summary>Copy the complete chat.mjs example</summary>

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

**4. Run the chat.**

```sh
node --env-file=.env chat.mjs
```

The first reply should plan two days in Lisbon. The second should swap the days. On that second turn, `prepareTurn()` includes the first itinerary so the model knows what to change.

### Connect your database

Replace the example’s in-memory storage with your own queries. Each read and write should check that the caller can access the conversation.

| Your app provides | What to implement |
| --- | --- |
| Transcript | Load the original messages in order. Append the new user message and the complete model response, including tool calls and results. |
| [`store`](docs/compaction.md#the-record-store) | Load one record per conversation. Save a replacement only if the previous version still matches. |
| [`generate`](docs/compaction.md#the-summary-model) | Call the summary model when Rosemary needs to update the record. |
| [`searchIndex`](docs/search.md#connect-an-index) | Rank matches in the current conversation and reread each source so Rosemary can verify it. |

Keep the transcript separate from `turn.messages`, which can contain temporary quotes and summaries. After saving the reply, run `memory.compact()` with the updated history when `turn.recordDue` is true.

[All guides](docs/README.md) · [Streaming](docs/ai-sdk.md#stream-from-a-vercel-route) · [Testing](docs/testing.md) · [Changelog](CHANGELOG.md) · [Versioning](VERSIONING.md) · [Apache 2.0 license](LICENSE)

## Support

For questions or bug reports, [open an issue](https://github.com/AlysiumAI/rosemary/issues) with your Rosemary and Node.js versions and a small example using fictional data.

Report suspected vulnerabilities through [GitHub’s private reporting form](https://github.com/AlysiumAI/rosemary/security/advisories/new) when available. Keep security reports out of public issues. Leave out credentials, real conversations and sensitive logs.

## License

Copyright 2026 Alysium Inc. Rosemary’s code is licensed under [Apache 2.0](LICENSE). The [bundled model facts](docs/model-facts.md#where-facts-come-from) come from [Vercel AI Gateway](https://ai-gateway.vercel.sh/v1/models). The code license makes no claim about rights to that third-party data.
