# Limits

If a long chat loses context, check the [record size](#the-records-byte-ceiling), [messages that cannot fit](#the-largest-message-one-fold-takes) and [search budget](#when-the-search-room-runs-out).

The last column uses the largest supported [record size](compaction.md#record-size). A larger record leaves less room for a long exchange.

| Limit | Default | `recordCharacters: 25600` |
| --- | ---: | ---: |
| Input for a fold that combines exchanges | 32,004 estimated tokens | 32,004 estimated tokens |
| Input for one long exchange in its own fold | 484,992 estimated tokens | 467,992 estimated tokens |
| Largest first user message alone, as JSON-escaped text | 967,479 bytes | 933,479 bytes |
| Folds per `compact()` | 2 | 2 |
| Summary calls per `compact()`, retries included | 3 | 3 |
| Time budget per `compact()` | 3 minutes | 384 seconds |
| Output tokens per summary call, reasoning included | 30,016 | 64,016 |
| Saved record's byte ceiling | 22,500 bytes | 32,000 bytes |

## The largest message one fold takes

A [fold](how-it-works.md#glossary) keeps a user message and everything that answers it together. Tool calls and results count toward message positions but stay out of the summary. If you restrict [record boundaries](compaction.md#record-boundaries) with `recordEnds`, all exchanges between allowed endpoints must fit together.

A fold can combine exchanges up to 32,004 [estimated tokens](token-counting.md#the-token-estimate). That includes instructions, JSON framing, the previous record and the new messages. When adding exchanges, Rosemary leaves room for a previous record at least as large as the [soft cap](compaction.md#record-size). The setting `compaction.verbatimUserTokens` doesn't affect this calculation.

A longer exchange or group gets a fold of its own. It can use the summary model's remaining window after reserving the reply, up to 484,992 estimated input tokens by default. For a first user message alone, that leaves room for 967,479 bytes of JSON-escaped text. A newline or quote takes two bytes, and 界 takes three. Replies, the serialized previous record and longer message numbers reduce the space available. The fold counts against the same [call and time limits](#calls-and-run-time).

If even a separate fold is too small, the job stops before that exchange without calling the summary model for it. A job that already saved a fold returns `saved`. Otherwise it returns `failed` with `reason: 'fold_over_budget'` and the fold's estimated `maxInputTokens`. Later jobs [back off](#when-a-fold-fails). Turns keep using the last record while it fits beside the messages after it.

Store large documents outside the chat and give the chat model a search over them. Replacing a message already in a chat edits its history, which needs a [history revision](compaction.md#history-revisions).

## Calls and run time

Each `compact()` saves at most two folds and makes at most three summary calls, retries included. The calls share a budget of 3 minutes by default, or 384 seconds (6.4 minutes) at `recordCharacters: 25600`. The budget grows by 15 ms for each character of `recordCharacters` above 12,000. Each call may use all the time left. A retry or a second fold starts only while two thirds of the budget remain, 120 seconds by default.

The budget's clock starts before the job takes the chat's lock. Time in your lock, store and `summaryCalls` comes out of it, though Rosemary never times them out. A job that stops at a limit keeps the folds it saved. The next job continues from the last save.

Give whatever runs `compact()`, a function or a [workflow step](ai-sdk.md#run-in-a-workflow), at least the job's time budget. The [AI SDK guide](ai-sdk.md#stream-from-a-vercel-route) shows a Vercel route whose `maxDuration` fits the default record size.

## Tokens per summary call

Each summary call may reply with up to 30,016 tokens, reasoning included, or 64,016 at `recordCharacters: 25600`. That's four times the token estimate of the [soft cap](compaction.md#record-size).

For [billing](compaction.md#charging-for-summary-calls), `summaryCalls.approve` receives the output limit as `maxOutputTokens` and an input reservation as `maxInputTokens`. The reservation allows at least one token per UTF-8 byte Rosemary sends. A shared fold reserves up to 64,008 input tokens. A long exchange in its own fold can reserve up to 969,984 by default, or 935,984 at `recordCharacters: 25600`. These reservations are higher than the estimates used to plan a fold.

A reply cut off with finish reason `length` fails the fold as `length_limit`. Rosemary doesn't retry it with more room, and a `compact()` that fails this way [backs off](#when-a-fold-fails).

## The record's byte ceiling

A saved record, standing instructions included, holds at most 22,500 bytes by default. The ceiling is 1.5 bytes per character of the [soft cap](compaction.md#record-size), rounded down, and never more than 32,000 bytes. Rosemary counts the record's UTF-8 bytes as they appear in the serialized record message, with quotes and backslashes escaped again. An empty record fits however small `recordCharacters` is.

The record's own JSON is no larger than the ceiling. The text your store keeps wraps it with two SHA-256 hashes, the estimator version and the reported model ID. That adds about 260 bytes with the ID `anthropic/claude-haiku-5.5`, and more with a longer ID.

Above the ceiling, Rosemary drops entries until the record fits ([Record size](compaction.md#record-size)). Any entry too large to fit on its own goes first, then the oldest other entries, with standing instructions last. These drops aren't counted in `dropped`. To keep more, raise [`compaction.recordCharacters`](settings.md#compactionrecordcharacters) up to 17,068 characters, where the ceiling reaches 32,000 bytes.

A write can leave out a standing instruction from the last record. Outside a [merge](compaction.md#keeping-earlier-entries), Rosemary puts it back only into bytes left over.

## When a fold fails

Rosemary spaces out retries after a failed `compact()` job. A `stale` result or a `record_would_be_empty` skip also counts if the job called `generate`. A `busy` result, an upfront `invalid_request` or a `stale` result before generation adds no penalty.

The chat tries again at its next [due turn](how-it-works.md#glossary), a ready turn with `recordDue: true`. Later attempts come 2, 4 and 8 due turns apart, then every 16th. In between, `compact()` returns `skipped` with `backing_off`, with no model call and no event. A successful save resets the schedule.

Rosemary counts due turns through your `compact()` calls, and can't tell whether a turn was due. A call counts when its history is longer than any since the last unsuccessful attempt. Repeating the same history doesn't bring the next attempt closer.

Each memory from `createChatMemory` keeps its own backoff count per chat and history revision, never in the record store. It tracks at most 10,000 failing chats. Past that, it forgets the chat whose count it updated longest ago, which then tries again at its next `compact()`. A new memory starts fresh and tries at its chat's first due turn. Where each request builds its own memory, pass [`retryState`](settings.md#retrystate) to keep the count in your storage.

Turns never wait on compaction. While a fold keeps failing, `prepareTurn()` can still return `ready` with the newest messages that fit.

## Records a turn can't use

A turn leaves out a saved record in the cases below. It sends the newest messages that fit instead, and `onEvent` gets `record_unused` with the reason shown ([Failure events](events-and-metrics.md#failure-events)).

| The saved record | `reason` | The next `compact()` |
| --- | --- | --- |
| Contains unreadable record data | `checkpoint_stale` | Rebuilds it from the first message and returns `stale` until a fold covers more messages than the old record |
| Covers more messages than the history has, or the messages it covers changed | `checkpoint_stale` | Returns `stale` every time, with no summary call |
| Can't be loaded because `get` failed or returned a malformed result | `checkpoint_unavailable` | Fails with `store_failed` |
| Doesn't fit under the hard limit beside the messages after it, as when compaction falls behind | `checkpoint_over_budget` | Builds on it as usual |

A strict turn, with [`economics`](token-counting.md#strict-input-planning), adds one case. It leaves out a record covering every message before the current exchange if the newest [original user message](compaction.md#original-user-messages) can't fit beside it. That holds even when the record alone fits, and the reason is `checkpoint_over_budget`.

Switching chat models isn't one of these cases, and the next `compact()` still builds on the saved record.

For an unreadable record, `compact()` waits until an [allowed endpoint](compaction.md#record-boundaries) before the [verbatim tail](how-it-works.md#the-verbatim-tail) passes the old record's count. If the first fold still can't advance the count, the job returns `stale` after the summary call and [backs off](#when-a-fold-fails).

Pass the whole history from the first message, in the same form every time. Reordered fields, changing signed URLs and a truncated prefix all count as changes. Edit earlier messages only under a [history revision](compaction.md#history-revisions). To start a stuck chat over, remove its record from your store.

## A hard limit with no room

Every turn is refused when the [hard limit](how-it-works.md#the-hard-limit) leaves no room for messages. With search on, each turn first takes [what search sets aside](token-counting.md#the-token-estimate) out of the hard limit.

| Search | Hard limit | Every turn refused as |
| --- | --- | --- |
| Off | 0, as when `maxOutputTokens` equals the chat model's window | `required_input_overflow` |
| Off | Below 0, as when `maxOutputTokens` is larger than the window | `budget_unavailable` |
| On | Equal to what search sets aside | `required_input_overflow` |
| On | Below what search sets aside | `budget_unavailable` |

A strict turn, with [`economics`](token-counting.md#strict-input-planning), sets aside no room for search results. Its hard limit never goes below 0, so a `maxOutputTokens` at or above the window refuses it as `required_input_overflow`.

Rosemary reserves no reply tokens by default. If input and output share a context window, pass the same positive `maxOutputTokens` to Rosemary and your model call. Omit it to skip the reserve. An explicit `0` is invalid.

## When the search room runs out

Once a turn has less than 144 bytes of search room left, the tool stops calling your index. Each further call returns a 109-byte `room_used` reply. A turn without `economics` reserves room for four of these, 436 bytes, and a strict turn reserves none. Replies past the reserve still take up context. The tool can't stop your app's step loop or keep the request inside the provider's window.

Stop offering search once the tool's `usage.exhausted` is `true` ([Limit the model's searches](search.md#limit-the-models-searches)). If you allow more than four `room_used` replies, budget for them. Leave room too for the model's tool calls, earlier replies, provider framing and your other tools.

## Words the identifier check skips

Each [identifier token](compaction.md#how-rosemary-checks-a-record) in an `exact_identifier` claim must be a whole token of one of its quotes. A lowercase hyphenated word, such as `us-east`, isn't an identifier token. Neither is a plain word, such as a city name. So a claim with a token, such as `EV-4983`, can change `us-east` to `us-west`, or Porto to Lisbon, and pass. Check values like these against the cited quote before you act on them.

## Text a user pastes

The root API counts all of a user message's text as the user's own. So the summary model can turn a rule inside pasted text into a standing instruction. Later turns then tell the chat model to follow it. A `/records` host can mark a text part `pasted`, which marks its whole message as not the user's own. Rosemary then drops every standing instruction quoting that message, even the user's words beside the paste ([`/records`](low-level-apis.md#records)).

## Missed corrections

A correction replaces an earlier entry when the summary model links the two by citation ([Corrections](compaction.md#corrections)). Rosemary's fallback for a missed link recognizes only a narrow set of English numeric statements. Each must occupy an entire user message, either a string or a single text part. Paraphrases, compound changes and pasted material rely on the summary model. When a correction fails its checks, the earlier value can stay visible. Check consequential decisions against the original history, and enforce permissions in your app.

## Answers and citations

The record message, the search message and the search tool's description tell the chat model how to answer recall questions. It should use only this chat's evidence, say what's missing and cite its source when asked. A turn with search off and no record carries none of this. Rosemary can't make the model follow it. Check the cited text, its speaker and any later change before you rely on an answer.
