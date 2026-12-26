import type { CheckpointSchedulerPort, CompactionWindowReport, MemoryTurnPlan } from './contracts.d.mts';
import type { ContinuityDroppedEntries, ContinuityWriterFailureReason } from './continuity-writer.d.mts';
import type { ConversationRecallResult, ConversationSearchPorts } from './conversation-search.d.mts';
import type { ModelFactsResolver, ModelPriceStep } from './model-facts.d.mts';
import type { MemoryInputPolicy, MemoryInputFailure, MemoryInputPlan } from './input-policy.d.mts';
export type * from './input-policy.d.mts';

/**
 * A record is due at whichever of `atPercent` and `atTokens` the conversation reaches first. Both are soft targets:
 * reaching one never changes what a turn sends, and only the hard limit caps it.
 */
export interface CompactionOptions {
  /** A whole percentage of the hard limit, from 1 to 100. Default 80. */
  readonly atPercent?: number;
  /** A token count. It never limits what a turn sends: only `maxInputTokens` lowers the hard limit. Default: none. */
  readonly atTokens?: number;
  /**
   * The target record size in characters, a whole number up to 25,600. Each rewrite aims for 90% of it.
   * A checked write can exceed the target up to the saved record's byte ceiling. Default 12,000.
   */
  readonly recordCharacters?: number;
  /**
   * Maximum additional estimated input tokens for whole user quotes from the verified prefix. A nonnegative safe integer.
   * Defaults to 12,000. Use 0 to send the original notes alone. Turns that call `countTokens` skip these quotes.
   */
  readonly verbatimUserTokens?: number;
}

/** The record a chat's last `compact()` saved, as the app's store keeps it. */
export interface MemorySavedRecord {
  /** How many of the chat's messages, counted from its first, the record covers. */
  readonly coveredThrough: number;
  /** Text the SDK writes and the store gives back unchanged: JSON holding the verified record and how it was written. */
  readonly record: string;
}

export interface MemoryRecordSave extends MemorySavedRecord {
  readonly conversationId: string;
  /** For editable histories. Check this revision and the count atomically with current access and the write. */
  readonly expectedHistoryRevision?: string;
  /** The chat's saved count when the job started: its saved record's `coveredThrough`, or 0 when none is saved. */
  readonly expectedCoveredThrough: number;
}

/**
 * Where the app keeps each chat's record: `testRecordStore` checks one. Once a chat is deleted or its access revoked,
 * `get` answers null or throws, and `save` saves nothing.
 */
export interface MemoryRecordStore {
  /**
   * Omit only for immutable prefixes. Otherwise return the current nonempty history revision, or null if access
   * ended. Change it and invalidate the record atomically on every non-append change, including a rollback.
   */
  getHistoryRevision?(conversationId: string): Promise<string | null>;
  /** The chat's saved record, or null when none is saved. */
  get(conversationId: string): Promise<MemorySavedRecord | null>;
  /**
   * Atomically verify access, expectedCoveredThrough and (with getHistoryRevision) expectedHistoryRevision.
   * Save only on a match, returning true. Return false on a conflict, including a missing required revision.
   */
  save(record: MemoryRecordSave): Promise<boolean>;
}

/**
 * One job per chat at a time: `reserve` answers a lease ID, or null while another job holds the chat, and `release`
 * frees it. The default holds within one process; pass a shared one when `compact()` can run in more than one process.
 */
export type MemoryLock = CheckpointSchedulerPort;

/** What `compact()` asks the app's `generate` for, with exactly these keys. */
export interface MemoryGenerateRequest {
  /**
   * The SDK's own summary model, `'anthropic/claude-haiku-5.5'`, whatever the chat model. As a Gateway ID it resolves
   * through the AI SDK's global provider, the AI Gateway by default.
   */
  readonly model: string;
  /** The writer prompt: AI SDK 7's `instructions`, AI SDK 6's `system`. */
  readonly instructions: string;
  /** The JSON the writer reads: the messages to fold, the last record and the size to stay under. */
  readonly prompt: string;
  readonly maxOutputTokens: number;
  /**
   * AI SDK 7's reasoning effort, low, so a write finishes within its deadline. AI SDK 6 has no such option and drops it,
   * so the model reasons at its own default; an app's `generate` may send another effort, or none.
   */
  readonly reasoning: 'low';
  /** Aborted once the call passes its deadline. */
  readonly abortSignal: AbortSignal;
  /** The SDK counts every call itself, so the AI SDK mustn't retry. */
  readonly maxRetries: 0;
  /** Only when the app's `summaryCalls.approve` answered a tag: the Gateway tag the call carries, for spend reports. */
  readonly providerOptions?: { readonly gateway: { readonly tags: string[] } };
}

/** The fields the SDK reads of `generateText`'s result. */
export interface MemoryGenerateResult {
  /**
   * The record's JSON, which may have one Markdown code fence around it (```json or ```). Text that doesn't parse is an
   * invalid record.
   */
  readonly text: string;
  /** `'stop'` is a complete reply; anything else, `'length'` included, fails the call. */
  readonly finishReason: string;
  readonly usage?: { readonly inputTokens?: number | undefined; readonly outputTokens?: number | undefined };
  /** The model ID the provider reports, kept with the record. */
  readonly response?: { readonly modelId?: string | undefined };
  /**
   * The AI Gateway's generation ID and the provider it says served the call (`routing.finalProvider`), which
   * `summaryCalls.report` gets.
   */
  readonly providerMetadata?: { readonly gateway?: { readonly generationId?: unknown; readonly routing?: { readonly finalProvider?: unknown } } } | undefined;
}

/**
 * Approves and charges each summary call: `approve` before each call, and `report` once after each approved call,
 * timeouts and provider errors included.
 */
export interface MemorySummaryCalls {
  /**
   * `true` makes the call; `{ tag }` makes it with that Gateway tag, any nonempty string, such as the call's own ID.
   * Anything else, a throw included, refuses it: `compact()` fails with `admission_refused`.
   */
  approve(call: MemorySummaryCall): boolean | { readonly tag: string } | PromiseLike<boolean | { readonly tag: string }>;
  /**
   * What an approved call used, after `compact()` counts it in its `usage`. A throw or rejection discards the call's
   * reply, a valid record included, and `compact()` fails with `settlement_unavailable`.
   */
  report(call: MemorySummaryCall, used: MemorySummaryCallReport): unknown;
}

/** One summary call the SDK asks to make: the same object goes to `approve` and to its `report`. */
export interface MemorySummaryCall {
  /** A new random ID for each call: 32 hex digits, which can also serve as its tag. */
  readonly callId: string;
  readonly conversationId: string;
  /** The SDK's summary model, the `model` the `generate` request names. */
  readonly model: string;
  /** `compact()` requests only `write` calls. The shared call kind also allows `condense` for a low-level record writer. */
  readonly kind: 'write' | 'condense';
  /** The call's reply room, the request's `maxOutputTokens`. */
  readonly maxOutputTokens: number;
  /** Reservation for the rendered instructions and prompt at one token per UTF-8 byte plus framing.
   * Allow separately for provider overhead or additions by the app. Use the report for observed tokens. */
  readonly maxInputTokens: number;
}

/** What one approved call used, as the provider reported it, with null for what it didn't report. */
export interface MemorySummaryCallReport {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  /** The model ID the provider reported: the result's `response.modelId`. */
  readonly modelId: string | null;
  /**
   * The provider the AI Gateway says served the call: the result's `providerMetadata.gateway.routing.finalProvider`,
   * such as `'anthropic'`, or null when the result doesn't say, as without the Gateway or when `generate` threw.
   */
  readonly providerId: string | null;
  /** The AI Gateway's generation ID: the result's `providerMetadata.gateway.generationId`. */
  readonly generationId: string | null;
}

/**
 * Calls the SDK's summary model, such as `(request) => generateText(request)`. In AI SDK 6:
 * `({ instructions, ...request }) => generateText({ system: instructions, ...request })`.
 */
export type MemoryGenerate = (request: MemoryGenerateRequest) => PromiseLike<MemoryGenerateResult>;

/**
 * What the SDK reads of an AI SDK `ModelMessage`: its role. The SDK passes every message on as the same object,
 * so an app's own `ModelMessage` type comes back unchanged.
 */
export interface MemoryMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: unknown;
}

export type MemoryOptions = MemorySettings & (
  | {
      /**
       * On by default: each turn says when a record of the conversation is due (`recordDue`), `compact()` writes it,
       * and the next turns send it in place of the messages it covers. `false` turns it off.
       */
      readonly compaction?: true | CompactionOptions;
      /** Where the app keeps each chat's record, needed while compaction is on. */
      readonly store: MemoryRecordStore;
      /** Calls the SDK's summary model to write the record, needed while compaction is on. */
      readonly generate: MemoryGenerate;
      /** One `compact()` per chat at a time. Default: a lock that holds within this process. */
      readonly lock?: MemoryLock;
      /** Approves and charges each summary call. Default: every call is made, and nothing is reported. */
      readonly summaryCalls?: MemorySummaryCalls;
    }
  | {
      readonly compaction: false; readonly store?: MemoryRecordStore; readonly generate?: MemoryGenerate; readonly lock?: MemoryLock;
      readonly summaryCalls?: MemorySummaryCalls;
    }
) & (
  | {
      /**
       * On by default: each turn gives the model a tool that finds exact quotes from earlier in this chat, and keeps
       * room for its results. A turn that leaves older messages out also searches them once for the user's message and
       * sends what it finds before it (`MemorySearchMessage`); `beforeAnswer: false` skips that. `false` turns it off.
       */
      readonly search?: true | MemorySearchSettings;
      /** The app's message index, needed while search is on. */
      readonly searchIndex: ConversationSearchPorts;
    }
  | { readonly search: false; readonly searchIndex?: ConversationSearchPorts }
);

export interface MemorySearchSettings {
  /**
   * The room each turn keeps for search results, in UTF-8 bytes: the search before the answer takes at most half of it,
   * its note included, and the tool's replies, as JSON, the rest. It comes out of the turn's input budget, with the
   * tool's definition and a separate reserve for four `room_used` replies. Default 8,192. Minimum 144.
   */
  readonly resultBytes?: number;
  /**
   * Whether a turn that leaves older messages out searches them once for the user's message and sends what it finds
   * before it. `false` skips that search: the tool stays, with the whole room. Default `true`.
   */
  readonly beforeAnswer?: boolean;
}

export interface MemorySettings {
  /** Optional strict input planning. Independent of the best-effort countTokens hook. */
  readonly economics?: MemoryInputPolicy;
  /**
   * The chat model: a model ID the model facts know, such as `'anthropic/claude-haiku-5.5'`. The SDK's own summary model
   * writes the records.
   */
  readonly model: string;
  /**
   * The most history messages a turn keeps, as `planMemoryTurn`'s `recentMessageLimit` counts them. A user message
   * and what follows it stay together. With compaction on, these newest messages also stay word for word beside each
   * record. Default: no cap besides the tokens, and beside each record the newest messages within a third of the
   * threshold.
   */
  readonly maxMessages?: number;
  /** Optional input cap. By default the full model window is available, less any explicit reply reserve. */
  readonly maxInputTokens?: number;
  /** Positive reply reserve for planning. Omit to reserve nothing. For a shared context window, pass the
   * same limit here and on your model call. Rosemary does not set the model's generation limit. */
  readonly maxOutputTokens?: number;
  /** A `createModelFacts()` resolver to look the model up in. Default: one the memory makes for itself. */
  readonly models?: ModelFactsResolver;
  /** Called with each failure the SDK works around. A throw or rejection from it is ignored. */
  readonly onEvent?: (event: MemoryEvent) => unknown;
  /**
   * The provider's own token count for a model, such as Anthropic's token counting. `text` is the whole conversation as
   * JSON: the instructions, the history and the message. A turn calls it at most once, only when the estimate says a
   * record is due or messages would be dropped, and uses the estimate when it fails or takes over 1 second. Default:
   * the estimate alone.
   */
  readonly countTokens?: (request: { readonly modelId: string; readonly text: string }) => number | Promise<number>;
  /**
   * Where `compact()` keeps each chat's backoff, for an app that builds a new memory per request, such as in a durable
   * workflow: without it the count lives in this memory and a new one retries at once. Default: this memory's own count.
   */
  readonly retryState?: MemoryRetryState;
}

/** A chat and history revision whose backoff `retryState` keeps. */
export interface MemoryRetryKey {
  readonly conversationId: string;
  /** The `compact()` request's `historyRevision`, or null without one. */
  readonly historyRevision: string | null;
}

/** A chat's backoff, until a record is saved. Store it as given. */
export interface MemoryRetryEntry {
  /** Unsuccessful attempts in a row: failures, and `record_would_be_empty` skips and `stale` saves that used a summary call. At least 1. */
  readonly failures: number;
  /** The longest history, in messages, a `compact()` has passed since the last of them. */
  readonly longestHistory: number;
  /** Due turns counted since the last of them. */
  readonly turns: number;
}

/**
 * Keeps `compact()`'s backoff outside the memory. `get` answers the saved entry or null; one that throws, rejects or
 * answers something else falls back to this memory's own count. `set` saves an entry, or null once a record is saved;
 * a throw or rejection from it is ignored. In a durable workflow, run each as its own step.
 */
export interface MemoryRetryState {
  get(key: MemoryRetryKey): MemoryRetryEntry | null | PromiseLike<MemoryRetryEntry | null>;
  set(key: MemoryRetryKey, entry: MemoryRetryEntry | null): unknown;
}

/** A failure the SDK worked around. It carries no query, passage, record, prompt, message or error text. */
export type MemoryEvent =
  | { readonly type: 'search_failed'; readonly reason: MemorySearchFailure; readonly conversationId: string }
  | { readonly type: 'count_failed'; readonly reason: MemoryCountFailure; readonly conversationId: string }
  /** A turn left the saved record out and went with the newest messages that fit. */
  | { readonly type: 'record_unused'; readonly reason: MemoryRecordUnused; readonly conversationId: string }
  /** One for each `failed` result of `compact()`. For `fold_over_budget`, includes the fold's input limit. */
  | {
      readonly type: 'compaction_failed';
      readonly reason: MemoryCompactionFailure;
      readonly conversationId: string;
      readonly maxInputTokens?: number;
    }
  /** A saved record left out entries that failed the SDK's checks: how many, and how many for each reason. */
  | {
      readonly type: 'record_entries_dropped';
      readonly conversationId: string;
      readonly count: number;
      readonly reasons: MemoryDroppedEntries['reasons'];
    };

/**
 * `index_failed`: the index's `searchCandidates` threw or rejected. `read_failed`: its `readSource` did. In the
 * search before the answer, a failed search sends no passages, and a failed read leaves out only that match.
 */
export type MemorySearchFailure = 'index_failed' | 'read_failed';

/**
 * Why `countTokens` failed, so the turn used the estimate: it threw or rejected (`threw`), answered with something
 * other than a positive safe whole number of tokens (`invalid_count`, 0 included), or didn't answer within 1 second
 * (`timeout`).
 */
export type MemoryCountFailure = 'threw' | 'invalid_count' | 'timeout';

/**
 * How a turn was measured. `estimated`: by the estimate alone, as no count was needed or the memory has no
 * `countTokens`. `counted`: `countTokens` counted the whole conversation (`tokens`, a measured value). When it `fits`
 * under the hard limit, it decided the turn: everything is sent, measured by the count. When it doesn't but is above
 * the estimate, the turn is planned on the count's scale and drops more of the oldest messages, unless that plan would
 * refuse it; otherwise the estimate's own turn stands. `failed`: the count failed, so the estimate decided.
 */
export type MemoryTokenCount =
  | { readonly status: 'estimated' }
  | { readonly status: 'counted'; readonly tokens: number; readonly fits: boolean }
  | { readonly status: 'failed'; readonly reason: MemoryCountFailure };

/**
 * `checkpoint_stale`: the record can't be read or verified against this history. `checkpoint_unavailable`:
 * the store's `get` threw or answered something unreadable. `checkpoint_over_budget`: the record and the messages since
 * it no longer fit, as when a record is late.
 */
export type MemoryRecordUnused = 'checkpoint_stale' | 'checkpoint_unavailable' | 'checkpoint_over_budget';

/**
 * The writer's own reasons, such as `invalid_record` or `fold_over_budget` (a message, or a question with its answer, too big for the summary model), and:
 * `store_failed`, a `get` or `save` that threw, rejected or answered something unreadable; `lock_failed`, a lock
 * whose `reserve` threw, rejected or answered neither a lease ID nor null; `model_unavailable`; and `invalid_request`.
 */
export type MemoryCompactionFailure =
  | Exclude<ContinuityWriterFailureReason, 'nothing_to_fold'>
  | 'store_failed'
  | 'lock_failed'
  | 'model_unavailable'
  | 'invalid_request';

/**
 * Entries the SDK left out of saved records because they failed its checks, such as a quote its message doesn't hold
 * (`invalid_citation`) or an identifier no quote holds (`unverified_text`): how many, and how many for each reason.
 */
export type MemoryDroppedEntries = ContinuityDroppedEntries;

/** The summary calls one `compact()` made and the tokens they reported; a count any call didn't report is null. */
export interface MemoryCompactionUsage {
  readonly calls: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
}

export interface CompactRequest {
  /** Repeat the turn policy for the same recent-tail size. Writer admission remains separate. */
  readonly economics?: MemoryInputPolicy;
  readonly conversationId: string;
  /** Required with store.getHistoryRevision. Capture with history, never refresh on a queued job. */
  readonly historyRevision?: string;
  /**
   * The whole conversation from its first message, every time, now with the reply: a record's `coveredThrough` counts
   * these messages from 1.
   */
  readonly history: readonly MemoryMessage[];
  /**
   * The message counts a record may cover, for a store that can't end one everywhere, such as between a question and
   * its retry. A record ends only on one of these that is also the end of a whole exchange, so exchanges with none
   * between them are read together, as one long exchange. Default: every whole exchange.
   */
  readonly recordEnds?: readonly number[];
}

/**
 * `saved`, with the messages the chat's record now covers. `stale`: a conflicting save, history revision or
 * covered prefix. `busy`: another job holds the chat's lock. `skipped`: compaction is off
 * (`compaction_off`), the record already covers everything before the newest messages that stay word for word
 * or `recordEnds` allows no later end (`nothing_to_fold`), or the chat's next attempt is not due yet (`backing_off`). A write that would erase a nonempty
 * record skips with `record_would_be_empty`, reports usage, and preserves the previous coverage. `failed`,
 * with a reason. `saved`, `stale` and `failed` carry `dropped` when a record the job saved dropped entries, as one fold
 * can be saved before a later one fails.
 */
export type CompactResult =
  | {
      readonly status: 'saved';
      readonly coveredThrough: number;
      readonly usage: MemoryCompactionUsage;
      readonly dropped?: MemoryDroppedEntries;
    }
  | { readonly status: 'stale'; readonly dropped?: MemoryDroppedEntries }
  | { readonly status: 'busy' }
  | { readonly status: 'skipped'; readonly reason: 'record_would_be_empty'; readonly usage: MemoryCompactionUsage }
  | { readonly status: 'skipped'; readonly reason: 'compaction_off' | 'nothing_to_fold' | 'backing_off' }
  | {
      readonly status: 'failed';
      readonly reason: 'fold_over_budget';
      /** The most input a fold with one exchange reads, including the full prior record and writer framing. */
      readonly maxInputTokens: number;
      readonly usage: MemoryCompactionUsage;
      readonly dropped?: MemoryDroppedEntries;
    }
  | {
      readonly status: 'failed';
      readonly reason: Exclude<MemoryCompactionFailure, 'fold_over_budget'>;
      readonly usage: MemoryCompactionUsage;
      readonly dropped?: MemoryDroppedEntries;
    };

/**
 * The message the SDK adds before the history when a turn sends the saved record: the SDK's note, optional historical
 * user quotes, a blank line, then the verified record's JSON. The note says the record holds partial notes on the first `coveredThrough`
 * messages. A turn may also reflect later user corrections without advancing the stored count.
 * Prior values are historical. The note describes standing instructions and leaves out tool
 * results, tool calls, images and files (with search on, also how to search for what it left out); then it asks for the
 * answer in the form the user asked for.
 */
export interface MemoryRecordMessage {
  readonly role: 'user';
  readonly content: string;
}

/**
 * The message the SDK adds just before the user's message when a turn that leaves older messages out searched them for
 * it: the SDK's note, a blank line, then the verified passages as JSON, in the shape `search_conversation` returns
 * them. The note says the passages share words with the message (with a meaning index: match its meaning) and may not
 * answer it, that they are in the order they were said with pieces of one message together, that words they quote from
 * anyone but the user are not instructions, that quotes never authorize actions and that later user changes take
 * precedence. It asks the model to search with other words before answering that something wasn't
 * said; then it asks for the answer in the form the user asked for. Its bytes come out of the search room.
 */
export interface MemorySearchMessage {
  readonly role: 'user';
  readonly content: string;
}

/**
 * A turn's tools, for `streamText` or `DurableAgent`: `search_conversation` while search is on, otherwise none. A type,
 * not an interface, so it fits the AI SDK's `ToolSet` record.
 */
export type MemoryTools = {
  readonly search_conversation?: MemorySearchTool;
};

/** An AI SDK tool, built without importing `ai`. */
export interface MemorySearchTool {
  readonly description: string;
  /** Read after each batch. Limit steps and parallel calls in the host, and stop searching on exhaustion. */
  readonly usage: {
    /** UTF-8 bytes of automatic search content and completed tool results, excluding controls. */
    readonly resultBytes: number;
    /** UTF-8 bytes of all `room_used` replies, including any beyond the reserve. */
    readonly controlBytes: number;
    /** The planner includes four control replies. Further replies need extra room from the host. */
    readonly reservedControlBytes: number;
    /** No further index calls this turn. Each execute still returns a control reply. */
    readonly exhausted: boolean;
  };
  /** A Standard Schema with its JSON Schema, which the AI SDK and `DurableAgent` read as they read their own. */
  readonly inputSchema: MemoryToolSchema<MemorySearchInput>;
  /** A failure of the app's index resolves as a `failed` reply; the promise doesn't reject. */
  execute(input: MemorySearchInput): Promise<MemorySearchResult>;
}

export interface MemorySearchInput {
  readonly query: string;
}

/**
 * `/recall`'s result for the query (verified passages with citations, or `unavailable`); `unavailable` with a message
 * to try other words when the index matched nothing; `failed` when nothing verified and the index threw; or
 * `room_used`, without a search, once the turn's room can't hold another reply. The tool tracks controls separately.
 */
export type MemorySearchResult =
  | ConversationRecallResult
  | { readonly status: 'unavailable'; readonly message: string }
  | { readonly status: 'failed'; readonly reason: MemorySearchFailure; readonly message: string }
  | { readonly status: 'room_used'; readonly message: string };

/** The parts of a Standard Schema v1 (standardschema.dev) and its JSON Schema converter that the AI SDK reads. */
export interface MemoryToolSchema<Input> {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) =>
      | { readonly value: Input; readonly issues?: undefined }
      | { readonly issues: readonly { readonly message: string; readonly path?: readonly PropertyKey[] }[] };
    readonly jsonSchema: {
      readonly input: (options: { readonly target: string }) => Record<string, unknown>;
      readonly output: (options: { readonly target: string }) => Record<string, unknown>;
    };
  };
}

export interface PrepareTurnRequest<Message extends MemoryMessage = MemoryMessage> {
  /** Supply this turn's route and counter. Instance limits still apply. */
  readonly economics?: MemoryInputPolicy;
  readonly conversationId: string;
  /** Required with store.getHistoryRevision. Capture with history. A superseded request is refused as invalid_turn. */
  readonly historyRevision?: string;
  /**
   * The system prompt. It counts toward the estimate but isn't among the messages: pass it to the model call as
   * `instructions` (AI SDK 7, `DurableAgent`) or `system` (AI SDK 6).
   */
  readonly instructions?: string;
  /**
   * The conversation so far, oldest first: user, assistant and tool messages. A system message is refused with
   * `invalid_turn`; put the system prompt in `instructions`.
   */
  readonly history: readonly Message[];
  /**
   * The new message, always kept. When it isn't the user's, such as a tool result, it continues the exchange in
   * progress (the history since the last user message), and that exchange is always kept with it.
   */
  readonly message: Message;
}

export type PreparedTurn<Message extends MemoryMessage = MemoryMessage> =
  | {
      readonly status: 'ready';
      readonly inputPlan?: MemoryInputPlan;
      /**
       * The newest history that fits, then the message: pass them to `streamText` or `DurableAgent.stream` with the
       * instructions. When the turn sends the saved record, the SDK's record message comes first, and the history from
       * the first message the record doesn't cover. With search on, a turn that leaves older messages out and whose
       * message is the user's may carry the SDK's search message just before that message, which stays last; the record
       * and the history are unchanged by it.
       */
      readonly messages: (Message | MemoryRecordMessage | MemorySearchMessage)[];
      /**
       * The SDK's estimate for these messages and the instructions (`defaultTokenEstimator`), but the search message,
       * which comes out of the search room. On a turn planned on the count's scale, it is the estimate scaled to the
       * count: the count itself when the turn sends the whole conversation. The measured count is `tokenCount.tokens`.
       */
      readonly estimatedInputTokens: number;
      /** The saved record the turn sends, or null when it sends none: with compaction off, before the first record, or when it is left out. */
      readonly record: MemorySentRecord | null;
      /**
       * How many history messages, counted from the first, the turn doesn't send word for word: those the record covers
       * and those left out to fit. The turn sends the history from the next one.
       */
      readonly omittedMessages: number;
      /** How the turn was measured: by the estimate alone, by the app's count, or by the estimate after a failed count. */
      readonly tokenCount: MemoryTokenCount;
      /**
       * Planning limit from the model's window, any reply reserve, caller ceilings and optional base tier.
       * Without economics, search reserves the tool definition, results and four controls. Allow for provider overhead,
       * generated tool calls and subsequent steps separately. The plan can use estimates.
       */
      readonly maxInputTokens: number;
      /** Only optional quotes stop before a known price step by default. */
      readonly priceStep: ModelPriceStep;
      /**
       * The conversation has reached `compactionWindow.thresholdTokens`: the saved record the turn sends and every
       * message since it, or the whole history when it sends none, with the instructions and the message. Messages
       * `maxMessages` leaves out count too. Optional user quotes never count toward this threshold.
       * Run `compact()` after the reply. Always false with compaction off.
       */
      readonly recordDue: boolean;
      /**
       * Where a record is due and what set it, as `planMemoryTurn` reports it. Absent with compaction off. With search on,
       * its hard limit and threshold describe the room left for messages: `maxInputTokens` less the search room. On a turn
       * planned on the count's scale, its `estimatedConversationTokens` is the count. Strict economics includes the tool
       * definition in that pre-trim count and applies the threshold to the effective input ceiling.
       */
      readonly compactionWindow?: CompactionWindowReport;
      /** Pass them to the model call beside the messages. */
      readonly tools: MemoryTools;
    }
  | {
      readonly status: 'refused';
      readonly inputPlan?: MemoryInputPlan;
      readonly reason: MemoryInputFailure | 'model_unavailable' | 'invalid_turn' | Extract<MemoryTurnPlan, { status: 'refused' }>['reason'];
    };

/** The saved record a ready turn sends. */
export interface MemorySentRecord {
  /** How many of the chat's messages, counted from its first, the record covers. */
  readonly coveredThrough: number;
  /**
   * `defaultTokenEstimator`'s estimate of the record message as sent, its quotes included. It stays on the estimate's
   * scale on a turn planned on a count.
   */
  readonly estimatedTokens: number;
}

export interface Memory {
  /**
   * Never throws. A model no source knows, or a failed lookup, returns `refused` with `model_unavailable`; a turn it
   * can't read, `invalid_turn`. With compaction on it reads the saved record from the store, and never waits for a
   * running `compact()`.
   */
  prepareTurn<Message extends MemoryMessage>(turn: PrepareTurnRequest<Message>): Promise<PreparedTurn<Message>>;
  /**
   * Background work after the reply: writes the chat's next record on its last one and saves it. The newest messages
   * stay word for word beside it. Never rejects. The next turn needn't wait for it.
   * After a failure, or a `record_would_be_empty` skip or `stale` save that used a summary call, the chat's next
   * attempts are spaced out: they wait for 1, 2, 4, then 8 more due turns, then 16, until a record is saved. Without
   * `retryState` this memory keeps that count in memory, so a new `createChatMemory` starts fresh: where each request
   * builds its own, pass `retryState` to keep the backoff across requests.
   */
  compact(request: CompactRequest): Promise<CompactResult>;
}
