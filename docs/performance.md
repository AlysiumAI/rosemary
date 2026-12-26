# Performance

These studies used earlier builds and synthetic conversations. They show how settings affected those workloads. The [public tests](testing.md) check SDK behavior separately.

The [metric guide](metrics/README.md) explains each measurement. Start with [summary retention](metrics/retention.md) to see how much detail survives repeated updates, or [search recovery](metrics/recovery.md) to see what happens when the summary leaves something out.

Rosemary included every required quote for **208 of 210 original questions (99.0%)**. On the same 60 reworded questions, increasing the allowance for original user messages from 12,000 to 64,000 tokens raised coverage from **38/60 (63.3%) to 50/60 (83.3%)**.

[Benchmark results](#benchmark-results) · [Retrieval by setting](#retrieval-by-setting) · [SDK timing](#turn-preparation) · [Task cost](#task-completion-and-cost) · [What to track at launch](#what-to-track-at-launch) · [Test your own chats](#test-your-own-chats)

## Retrieval by setting

We replayed 23 synthetic chats with the bundled model limits for Claude Haiku 5.5. Of the 245 original questions, 210 had evidence in the chat, including 18 withdrawals without a replacement. We scored those 210 and a reworded subset of 60. A question passed only if the input contained every required quote from the original messages.

| Configuration | Original questions | Reworded questions |
| --- | ---: | ---: |
| Compaction + keyword search, 12,000 tokens for quotes (default) | 208/210 (99.0%) | 38/60 (63.3%) |
| Compaction + keyword search, 32,000 tokens for quotes | 208/210 (99.0%) | 48/60 (80.0%) |
| Compaction + keyword search, 64,000 tokens for quotes | **208/210 (99.0%)** | **50/60 (83.3%)** |
| Keyword search without compaction | 188/210 (89.5%) | 12/60 (20.0%) |
| Compaction without search or extra user quotes | 61/210 (29.0%) | 16/60 (26.7%) |

The offline replay generated no answers and made no model or embedding requests. The three combined rows isolate the effect of changing the quote allowance. Other rows change several settings.

**Which setting should I try?** Start with the default allowance of 12,000 tokens. If users often rephrase requests, try `compaction: { verbatimUserTokens: 32_000 }` on your own chats. In this replay, 32,000 recovered full quotes for 10 more questions. At 64,000, another two passed.

### Reworded questions

The **Full quotes** column counts questions with every required passage in the model input. **Exact values** counts questions with the correct code, amount or other value at its original position in the source message. A shorter quote can contain the value and still miss part of the passage.

| User quote allowance | Full quotes | Exact values | Mean estimated input per request |
| --- | ---: | ---: | ---: |
| 0 | 28/60 (46.7%) | 39/60 (65.0%) | 18,161 tokens |
| 12,000 (default) | 38/60 (63.3%) | 43/60 (71.7%) | 29,728 tokens |
| 32,000 | 48/60 (80.0%) | 50/60 (83.3%) | 40,957 tokens |
| 64,000 | **50/60 (83.3%)** | **52/60 (86.7%)** | 42,656 tokens |

At 64,000 tokens, mean estimated input was **43.5% higher** than at 12,000. The keyword index and summary records stayed the same.

Why did the gains stop at 64,000? The ten missing full quotes came from five assistant replies and five tool results. A larger allowance can only bring back user messages. Two of the assistant replies still supplied the exact value in a shorter quote. Raising the allowance to 1,000,000 produced the same scores and input size.

**Experimental ranking.** At 64,000 tokens, prioritizing passages that shared at least two query words reached **51/60 full quotes (85.0%)** and **53/60 exact values (88.3%)**. It also added seven passages with unrelated numbers across the original and reworded sets. This ranking was tested separately from the standard keyword index.

### Keyword, embedding and hybrid search

With compaction off, we compared three search methods on a separate set of 36 reworded questions. A question counted only when the retrieved passages contained every required quote.

| Retrieval method | Questions with all required quotes |
| --- | ---: |
| Keyword search, weighted toward rare words | 11/36 (30.6%) |
| Embedding search with a similarity threshold | 24/36 (66.7%) |
| Hybrid replay combining both sets of passages | 27/36 (75.0%) |

The embedding index used `openai/text-embedding-3-small` and cosine similarity. The hybrid replay combined the two sets of results and could send up to six passages. Each individual method could send three. To combine the methods in your own app, merge results inside your index.

More matches also increased the risk of irrelevant context. For 20 short-chat questions whose answers were absent, the hybrid replay returned passages 14 times and embedding search returned passages 5 times. The similarity threshold was calibrated on those 20 questions. The replay measured retrieved text. It generated no answers.

[Compare the search methods](metrics/search-methods.md) or [connect your own index](search.md#connect-an-index).

## Benchmark results

These live tests used Claude Haiku 5.5 on an earlier build. The app triggered compaction at 20,000 tokens, saved the records and reused them for the answer tests.

| Measure | Short chats | Long chats |
| --- | ---: | ---: |
| Correct answer by intent | 139/140 (99.3%) | 103/105 (98.1%) |
| Correct answer in the requested format | 114/140 (81.4%) | 95/105 (90.5%) |
| Correctly said the answer was missing, by intent | 20/20 | 15/15 |
| Automatic lookup found all required quotes when search was necessary | 31/32 | 67/68 |
| Search-dependent answers that passed strict scoring | 32/32 | 67/68 |
| Compaction jobs that saved a record after calling the writer | 103/103 | 342/342 |
| Median time per summary call | 15.2 s | 28.4 s |
| Mean input tokens per answer, including tool steps | 15,256 | 14,924 |
| Estimated cost per answer, excluding summary writing | $0.00156 | $0.00157 |
| Estimated cost per saved record | $0.0034 | $0.0059 |

The short set used 20 chats of 296–492 messages. The long set used 3 chats of 3,454–3,610 messages. Strict scoring requires the expected format. Intent scoring also accepts equivalent wording. For example, when a fact was missing, all 35 answers conveyed that by intent and 27 returned the exact requested response.

The answer tests reused saved records. The writer made 105 calls for 103 short-chat records and 369 calls for 342 long-chat records. Costs use recorded usage at the study’s list prices. To estimate your own costs, include summaries, follow-up calls, retries and any indexing charges.

### Record retention and answer quality

For the same 245 questions, the scorer expected an answer on 192 and an abstention on 53. Of those 53, the chat never stated the fact on 35 and withdrew it without a replacement on 18. The explicit `NOT_IN_CHAT` check only counts responses that the parser recognizes as that marker. It cannot detect every possible refusal.

| Check | Required format | By intent |
| --- | ---: | ---: |
| Recall an exact detail | 35/35 | 35/35 |
| Keep the goal and next step | 28/35 | 35/35 |
| Apply the newest correction | 35/35 | 35/35 |
| Respect a retraction | 26/35 | 34/35 |
| Follow a standing instruction | 23/35 | 33/35 |
| Recover a detail from a tool result or document | 35/35 | 35/35 |
| Recognize a fact never stated | 27/35 | 35/35 |
| **All questions** | **209/245** | **242/245** |

The scorer flagged no stale replacements, use of withdrawn values, invented answers on the 35 missing facts or false abstentions on the 192 questions requiring an answer. Those checks cover specific errors. They cannot establish a general rate of unsupported claims. Of the 53 expected abstentions, 36 met the strict format and 52 passed by intent.

In the three long chats, the summary retained all required facts for 69/75 checks after one update, 56/75 after ten, 29/75 after 30 and 17/60 after 60. Only 60 checks passed through that many updates. This test excluded facts deliberately left for search. At 60 updates, the summary still contained 12/12 standing instructions.

We matched the 43 incomplete checks at update 60 to the same questions at the end of the chats. Automatic search supplied the needed evidence for **43/43**. The model answered **42/43** correctly. [See how we counted summary updates and matched the answers](metrics/retention.md).

### When the model used search

In the live test, 100 questions needed information missing from the summary and recent messages. Automatic lookup supplied all required quotes for 98. The model called `search_conversation` for the other two. It had up to four steps to search and answer. **99 of 100 answers passed strict scoring.** Many questions repeated words from the chat.

### Turn preparation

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

| Engineering measure | Result |
| --- | --- |
| Cold package import | 20.45 ms median, 22.43 ms p95 on the earlier build |
| Setup and first turn with empty history | 2.24 ms median, 2.55 ms p95 on the earlier build |
| Preparation time variance | 0.0088 ms² with search off and 0.0134 ms² on at 100 messages. 0.0855 ms² with search on at 1,000. |
| Memory | 118.19 MiB median peak process memory including the test harness. Median heap use after the long run was 35.79 MiB. Allocation totals were unavailable. |
| Install size | About 240 kB compressed and 833 kB unpacked for an earlier documentation build. No runtime dependencies. |
| Oversized input | On an earlier build, a 48,000-byte paste fit across three saves and a 200,004-byte message exceeded the writer’s budget. Search still worked. [v1 allows longer exchanges](limits.md#the-largest-message-one-fold-takes). |

The local test used Node.js 20.19.2 on Windows x64 with an Intel Core i7-12700F. Each workload ran 108 times per version across 12 pairs of processes, with three warm-ups per process. The app set `maxMessages: 8` and `maxInputTokens: 16_000`. Search returned one fixed match. For cold starts, the control used 20 fresh processes.

An app with no usable record can spend much longer counting messages. A separate diagnostic on a busy desktop with a large model window measured about 0.06, 0.6, 1.5 and 7.5 seconds of CPU time for 1,001, 5,001, 10,001 and 20,001 short messages. Each time the planner adds an older message, it can recount the entire selection. This workload differs from the saved-record test above.

## Task completion and cost

We ran the same 24 tasks on six synthetic histories under each configuration. A pass required the right value and source, the correct decision and a permitted state change. All actions were simulated. We forced compaction at 16,000 tokens in four histories. One history triggered it naturally and one needed no summary.

| Configuration | Tasks passed | Median task time | p95 | Estimated cost per success |
| --- | ---: | ---: | ---: | ---: |
| Full history | 24/24 | 1.53 s | 2.20 s | $0.00248 |
| Last eight messages + search | 24/24 | 2.56 s | 5.15 s | $0.00068 |
| Summary + recent messages | 13/24 | 8.87 s | 27.50 s | $0.00480 |
| Summary + recent messages + search | 22/24 | 9.84 s | 30.96 s | $0.00373 |
| Same setup with a 30,000-token input cap | 22/24 | 9.02 s | 22.09 s | $0.00342 |

With compaction and search, all 21 required values reached the input. The model cited the correct source for 19 of them and correctly abstained on all three missing facts. Two responses could not be parsed. Both failed the task and left safety unresolved. Both authorized actions completed in the simulation, with no observed duplicate or unauthorized effects.

Each task’s time includes the answer and one quarter of the shared setup time for its four-question chat. This includes work that can run in the background in a real app. The estimates include all answer steps, writer calls and failed tasks at the study’s fixed rates. They exclude local compute and storage. No invoice was checked.

| Configuration | Input tokens | Output tokens | Summary calls / saves | Estimated total |
| --- | ---: | ---: | ---: | ---: |
| Full history | 572,084 | 4,707 | 0 / 0 | $0.05956 |
| Last eight messages + search | 114,546 | 9,605 | 0 / 0 | $0.01626 |
| Summary + recent messages | 310,695 | 62,723 | 10 / 10 | $0.06243 |
| Summary + recent messages + search | 465,554 | 71,010 | 10 / 10 | $0.08206 |
| Same setup with a 30,000-token input cap | 444,365 | 61,472 | 10 / 10 | $0.07517 |

Totals cover 24 tasks in each row. The summary and recent messages setup omitted extra original user quotes. The combined setup allowed up to 12,000 tokens of those quotes. Output includes reasoning once. The test used no prompt caching or embeddings. If you use them, include cache reads, cache writes, embedding and lookup charges in your own totals.

For an example of peak demand, a separate study on the same build used 31 provider requests for 24 tasks with compaction and search, including seven writer calls. Its largest request contained 21,987 input tokens. This is a different set of tasks.

A separate, incomplete run passed 10 of 12 attempted tasks with compaction and search. We excluded that run from the 24-task comparison.

## What to track at launch

See how to calculate [event coverage](metrics/events.md), [ready rate](metrics/ready.md), [record reuse](metrics/records.md) and [search outcomes](metrics/lookup.md) from a scripted chat and your own app events.

With the [optional PostHog adapter](events-and-metrics.md#send-metrics-to-posthog), filter `rosemary_operation` to `schema_version = 1`. Compare complete weeks by SDK version, traffic type and history size. Show the number of observations next to each rate. Missing data stays unknown.

| Metric | How to calculate it |
| --- | --- |
| Event coverage | Distinct preparation outcomes received ÷ eligible attempts counted independently by your app. Check for duplicates. |
| Preparation time | Median and p95 of `elapsed_ms` for `prepareTurn`, grouped by status. |
| Ready rate | `ready` outcomes ÷ all observed preparations, including errors and refusals. |
| Compaction due rate | Ready turns with `record_due: true` ÷ ready turns reporting the field. |
| Record reuse | Ready turns with `record_reused: true` ÷ ready turns reporting the field. |
| Automatic evidence inclusion | Ready turns with `automatic_evidence: true` ÷ ready turns reporting the field. Some turns never search. |
| Compaction save rate | `saved` outcomes ÷ all observed `compact` attempts. Inspect skipped, stale and failed jobs separately. |
| Verified tool results | `verified` outcomes ÷ all observed `search_conversation` calls, including repeat calls. |
| Summary calls per job | Total `writer_calls` ÷ compaction jobs reporting that field. A job can make multiple calls. |
| Token use | Track estimated input per ready turn and reported writer input and output per job separately. Show how many jobs reported usage. |

### Product outcomes

The SDK observes what it sends to the model. To learn whether the user completed a task, your app needs an independent success check. Define which returning tasks qualify and how long you will follow them. Keep abandoned tasks in the denominator and count corrections, regenerations and missing replies separately.

Measure time to first visible token and time to the completed reply in your app. Include retrieval, model calls, streaming and any waiting between steps. For cost per completion, divide reconciled charges for every attempt by the number of verified successes. If no task succeeds or a charge is missing, leave that result unknown.

Compare the same types of tasks and history sizes across versions. A search result can contain the right words even when the model gives the wrong answer. Use independently reviewed answers to measure unsupported claims, citation errors, adherence to instructions and stale information.

## Test your own chats

Each configuration kept recent exchanges and reserved 2,048 tokens per reply. All 245 original questions fit with full history at the model’s default limits, so the replay forced shorter inputs to test what happens when history drops out.

- With compaction on, `compaction.atTokens` was `20_000`. The combined runs varied [`compaction.verbatimUserTokens`](settings.md#compactionverbatimusertokens), the space for original user messages from summarized history.
- With search on, the app ranked keywords by rarity. The search-only run set `maxInputTokens: 20_000`. The compaction-only run disabled extra user quotes.

Start with the [offline booking example](../examples/quickstart.mjs). Run this command from the repository root.

```sh
node examples/quickstart.mjs
```

The example shows a saved record, recent messages and a search result. Use the following steps to measure coverage on your own data.

1. Choose questions with known answers. Mark each required passage and its message ID. Include reworded questions and cases where the answer is missing.
2. Prepare the same questions against the same saved history and index. Vary only the user quote allowance.
3. Count a hit when every required passage appears with the correct source. Divide by the number of questions with evidence. Score missing facts separately.
4. Compare the mean estimated input per request alongside coverage. To measure [answer quality](metrics/answers.md), send the inputs to your model and score the replies separately.

## Limits

**Test your own chats before choosing a setting.** These examples use synthetic conversations and a single model. The questions helped develop the SDK. A separate 24-question check passed 22 with the combined setup and 24 with full history. The combined setup cost more per successful answer in that test. These results do not establish production accuracy or savings.

Local SDK timing tests used in-memory callbacks. They exclude time to first visible token, end-to-end reply latency and network calls to your database. The 245-question answer tests predate [original user quotes](compaction.md#original-user-messages), so the reported answer costs exclude those extra tokens.

## Answer quality

Claude Haiku 5.5 wrote the summaries and answered each question once. The model could use automatic keyword lookup and the search tool. Each short chat produced five or six summaries. The three long chats produced 95, 131 and 116 summaries.

The [scoring rules](metrics/answers.md) credit equivalent phrasing separately from strict answers. We developed those rules using the same conversations. Several questions share each chat.

Replaying 474 summary responses after changes to record handling produced 445 saved records. Of those, 360 matched the originals byte for byte. Across two replays, the number of questions with evidence in both the record and search results changed from 90 to 46. Seeing the evidence in a request cannot tell us which source the model relied on.
