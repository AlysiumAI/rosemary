import { createChatMemory } from '@alysium/rosemary';
import { createCountedTokenEstimator, defaultTokenEstimator, planMemoryTurn } from '@alysium/rosemary/core';
import type {
  CompactionOptions, CompactionWindowReport, CompactResult, ConversationSearchPorts, MemoryCompactionUsage,
  MemoryCountFailure, MemoryDroppedEntries, MemoryEvent, MemoryGenerate, MemoryGenerateRequest, MemoryLock, MemoryRecordMessage,
  MemoryRecordStore, MemorySearchResult, MemorySummaryCallReport, MemorySummaryCalls, MemoryTokenCount, ModelPriceStep,
  PreparedTurn,
} from '@alysium/rosemary';
import type { SourceHistoryGroup } from '@alysium/rosemary/core';

// A structural copy of the AI SDK's `ModelMessage` (the `ai` package, 7.1.1), so this check needs no install. The four
// messages match; the provider types inside the parts are simplified.
type ProviderOptions = Record<string, Record<string, unknown>>;
type JSONValue = null | string | number | boolean | { readonly [key: string]: JSONValue | undefined } | readonly JSONValue[];
type DataContent = string | Uint8Array | ArrayBuffer | Buffer;
interface TextPart { type: 'text'; text: string; providerOptions?: ProviderOptions }
interface ImagePart { type: 'image'; image: DataContent | URL; mediaType?: string; providerOptions?: ProviderOptions }
interface FilePart { type: 'file'; data: DataContent | URL; filename?: string; mediaType: string; providerOptions?: ProviderOptions }
interface ReasoningPart { type: 'reasoning'; text: string; providerOptions?: ProviderOptions }
interface ToolCallPart {
  type: 'tool-call'; toolCallId: string; toolName: string; input: unknown; providerOptions?: ProviderOptions; providerExecuted?: boolean;
}
type ToolResultOutput =
  | { type: 'text' | 'error-text'; value: string; providerOptions?: ProviderOptions }
  | { type: 'json' | 'error-json'; value: JSONValue; providerOptions?: ProviderOptions }
  | { type: 'execution-denied'; reason?: string; providerOptions?: ProviderOptions }
  | { type: 'content'; value: Array<{ type: 'text'; text: string } | { type: 'image-url'; url: string }> };
interface ToolResultPart { type: 'tool-result'; toolCallId: string; toolName: string; output: ToolResultOutput; providerOptions?: ProviderOptions }
interface ToolApprovalRequest { type: 'tool-approval-request'; approvalId: string; toolCallId: string; reason?: string }
interface ToolApprovalResponse { type: 'tool-approval-response'; approvalId: string; approved: boolean; reason?: string }
type ModelMessage =
  | { role: 'system'; content: string; providerOptions?: ProviderOptions }
  | { role: 'user'; content: string | Array<TextPart | ImagePart | FilePart>; providerOptions?: ProviderOptions }
  | {
      role: 'assistant';
      content: string | Array<TextPart | FilePart | ReasoningPart | ToolCallPart | ToolResultPart | ToolApprovalRequest>;
      providerOptions?: ProviderOptions;
    }
  | { role: 'tool'; content: Array<ToolResultPart | ToolApprovalResponse>; providerOptions?: ProviderOptions };

// The AI SDK's function tool (`ai` 7.1.1), simplified to what a tool built on a Standard Schema uses: its input schema
// is a Standard Schema with a JSON Schema converter (the `StandardSchema` member of `FlexibleSchema`).
type SchemaIssue = { readonly message: string; readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined };
type SchemaResult<Output> = { readonly value: Output; readonly issues?: undefined } | { readonly issues: ReadonlyArray<SchemaIssue> };
type JsonSchemaOptions = { readonly target: 'draft-2020-12' | 'draft-07' | 'openapi-3.0' | ({} & string); readonly libraryOptions?: Record<string, unknown> };
interface StandardSchema<Output> {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown, options?: { readonly libraryOptions?: Record<string, unknown> }) => SchemaResult<Output> | Promise<SchemaResult<Output>>;
    readonly types?: { readonly input: unknown; readonly output: Output };
    readonly jsonSchema?: {
      readonly input: (options: JsonSchemaOptions) => Record<string, unknown>;
      readonly output: (options: JsonSchemaOptions) => Record<string, unknown>;
    };
  };
}
interface FunctionTool<Input, Output> {
  description?: string;
  inputSchema: StandardSchema<Input>;
  execute?: (input: Input, options: { toolCallId: string; messages: ModelMessage[]; abortSignal?: AbortSignal }) =>
    AsyncIterable<Output> | PromiseLike<Output> | Output;
}
type ToolSet = Record<string, FunctionTool<any, any>>;

declare function streamText(options: { model: string; instructions?: string; messages: ModelMessage[]; tools?: ToolSet }): void;

// The app's own AI SDK messages go in, and what comes back goes to the AI SDK as it is, with the instructions beside it.
export async function sendWithTheAiSdk(history: ModelMessage[], message: ModelMessage) {
  const instructions = 'You plan trips.';
  const memory = createChatMemory({ model: 'anthropic/claude-haiku-5.5', compaction: false, search: false });
  const turn: PreparedTurn<ModelMessage> = await memory.prepareTurn({ conversationId: 'lisbon-trip', instructions, history, message });
  if (turn.status === 'ready') {
    streamText({ model: 'anthropic/claude-haiku-5.5', instructions, messages: turn.messages, tools: turn.tools });
    // @ts-expect-error The kept messages keep their type.
    const notMessages: number[] = turn.messages;
    turn.estimatedInputTokens satisfies number;
    turn.maxInputTokens satisfies number;
    turn.priceStep satisfies ModelPriceStep;
    return notMessages;
  }
  const reason: typeof turn.reason = 'model_unavailable';
  return reason;
}

// Compaction and search are on by default. Compaction needs the app's store and generate; search needs its index.
export function setupNeedsWhatEachSettingUses(searchIndex: ConversationSearchPorts, store: MemoryRecordStore, generate: MemoryGenerate) {
  // @ts-expect-error compaction is on, with no store or generate, and search with no index.
  createChatMemory({ model: 'anthropic/claude-haiku-5.5' });
  // @ts-expect-error search is on, with no index.
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', compaction: false });
  // @ts-expect-error search is on, with no index.
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', search: { resultBytes: 16_384 }, store, generate });
  // @ts-expect-error compaction is on, with no store or generate.
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', search: false });
  // @ts-expect-error compaction is on, with no generate.
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', compaction: true, search: false, store });
  // @ts-expect-error compaction is on, with no store.
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', searchIndex, generate });
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', compaction: false, search: false });
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', compaction: true, search: false, store, generate });
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', searchIndex, store, generate });
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', compaction: false, search: true, searchIndex });
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', store, generate, searchIndex: { ...searchIndex, matches: 'meaning' } });
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', store, generate, searchIndex: { ...searchIndex, matches: 'words' } });
  // @ts-expect-error the index declares either word or meaning matching.
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', store, generate, searchIndex: { ...searchIndex, matches: 'hybrid' } });
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', compaction: { atPercent: 70 }, search: { resultBytes: 16_384 }, searchIndex, store, generate });
  // Parts passed with their feature off are unused, which is allowed.
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', compaction: false, search: false, searchIndex, store, generate });
}

// With search on, the turn's tools go to the AI SDK beside its messages, and the app can call the tool itself.
export async function searchWithTheAiSdk(
  searchIndex: ConversationSearchPorts, store: MemoryRecordStore, generate: MemoryGenerate, history: ModelMessage[], message: ModelMessage,
) {
  const events: MemoryEvent[] = [];
  // Both on, as by default.
  const memory = createChatMemory({ model: 'anthropic/claude-haiku-5.5', searchIndex, store, generate, onEvent: (event) => { events.push(event); } });
  const turn = await memory.prepareTurn({ conversationId: 'lisbon-trip', history, message });
  if (turn.status !== 'ready') return turn.reason;
  streamText({ model: 'anthropic/claude-haiku-5.5', messages: turn.messages, tools: turn.tools });
  // The app's own tools sit beside the SDK's.
  const weather: FunctionTool<{ city: string }, number> = {
    inputSchema: { '~standard': { version: 1, vendor: 'app', validate: (value) => ({ value: value as { city: string } }) } },
    execute: async () => 21,
  };
  streamText({ model: 'anthropic/claude-haiku-5.5', messages: turn.messages, tools: { ...turn.tools, weather } });

  const search = turn.tools.search_conversation;
  if (!search) return 'search is off';
  // @ts-expect-error The tool takes a query and nothing else that is required.
  search.execute({ conversationId: 'lisbon-trip' });
  const result: MemorySearchResult = await search.execute({ query: 'Porto' });
  if (result.status === 'verified') result.passages[0]?.citation.messageId satisfies string | undefined;
  if (result.status === 'failed') result.reason satisfies 'index_failed' | 'read_failed';
  const [event] = events;
  if (event?.type === 'search_failed') event.reason satisfies 'index_failed' | 'read_failed';
  return result.status;
}

// When a record is due: whichever of atPercent and atTokens comes first. recordCharacters is the record's size.
export async function compactWhenDue(store: MemoryRecordStore, generate: MemoryGenerate, history: ModelMessage[], message: ModelMessage) {
  const compaction: CompactionOptions = { atPercent: 80, atTokens: 400_000, recordCharacters: 12_000 };
  const memory = createChatMemory({ model: 'anthropic/claude-haiku-5.5', compaction, search: false, maxInputTokens: 100_000, store, generate });
  // @ts-expect-error atPercent is a number, not a share.
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', compaction: { atPercent: '80%' }, search: false, store, generate });
  // @ts-expect-error a misspelled setting.
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', compaction: { atToken: 400_000 }, search: false, store, generate });
  const turn = await memory.prepareTurn({ conversationId: 'lisbon-trip', history, message });
  if (turn.status === 'ready') {
    const due: boolean = turn.recordDue;
    // Absent with compaction off.
    // @ts-expect-error The report may be absent.
    turn.compactionWindow.thresholdTokens;
    const report: CompactionWindowReport | undefined = turn.compactionWindow;
    if (report) {
      const setBy: 'target' | 'percent' | 'hard_limit' = report.setBy;
      const raisedFrom: 'target' | 'percent' | null = report.raisedFrom;
      const hardLimitSetBy: 'model_limit' | 'host_budget' = report.hardLimitSetBy;
      return [due, report.thresholdTokens, report.hardLimitTokens, setBy, raisedFrom, hardLimitSetBy];
    }
    return [due];
  }
  // @ts-expect-error A refused turn has no recordDue.
  return turn.recordDue;
}

// The provider's own count, synchronous or not, given the model and the whole conversation as text.
export async function countWithTheProvider(history: ModelMessage[], message: ModelMessage, providerCount: (text: string) => Promise<number>) {
  const events: MemoryEvent[] = [];
  const memory = createChatMemory({
    model: 'anthropic/claude-haiku-5.5', compaction: false, search: false, onEvent: (event) => { events.push(event); },
    countTokens: async ({ modelId, text }) => { modelId satisfies string; return providerCount(text); },
  });
  createChatMemory({ model: 'openai/gpt-5', compaction: false, search: false, countTokens: ({ text }) => text.length });
  // @ts-expect-error A count is a number of tokens.
  createChatMemory({ model: 'openai/gpt-5', compaction: false, search: false, countTokens: () => '42' });
  // @ts-expect-error countTokens is a function.
  createChatMemory({ model: 'openai/gpt-5', compaction: false, search: false, countTokens: 42 });
  const turn = await memory.prepareTurn({ conversationId: 'lisbon-trip', history, message });
  if (turn.status !== 'ready') return turn.reason;
  const tokenCount: MemoryTokenCount = turn.tokenCount;
  tokenCount.status satisfies 'estimated' | 'counted' | 'failed';
  // @ts-expect-error Only a counted turn has a measured count.
  tokenCount.tokens satisfies number;
  if (tokenCount.status === 'counted') tokenCount.tokens satisfies number;
  if (tokenCount.status === 'failed') tokenCount.reason satisfies MemoryCountFailure;
  const [event] = events;
  if (event?.type === 'count_failed') event.reason satisfies 'threw' | 'invalid_count' | 'timeout';
  // @ts-expect-error A count failure has a count's reasons, not a search's.
  if (event?.type === 'count_failed') event.reason satisfies 'index_failed' | 'read_failed';
  return tokenCount.status;
}

// The one direct /core call a front-door turn equals (see the README's "Front door"), with a count when there is one.
export async function planDirectly(requiredInput: string, history: SourceHistoryGroup[], maxInputTokens: number, count?: number) {
  const conversation = { modelId: 'anthropic/claude-haiku-5.5', requiredInput, history };
  const counted = count === undefined ? undefined : createCountedTokenEstimator(count, conversation);
  counted?.version satisfies 'counted-utf8-bytes-div2-v1' | undefined;
  const plan = await planMemoryTurn<SourceHistoryGroup>(
    { conversationId: 'lisbon-trip', mode: 'recent', maxInputTokens, ...conversation },
    { estimator: counted ?? defaultTokenEstimator, checkpoints: { load: async () => ({ status: 'missing' }) } },
  );
  if (plan.status === 'ready') plan.history satisfies readonly SourceHistoryGroup[];
}

// AI SDK 7's generateText, simplified to what compact() passes and reads (`ai` 7.1.1).
type FinishReason = 'stop' | 'length' | 'content-filter' | 'tool-calls' | 'error' | 'other';
interface LanguageModelUsage { inputTokens: number | undefined; outputTokens: number | undefined; totalTokens: number | undefined }
type ProviderMetadata = Record<string, Record<string, JSONValue>>;
declare function generateText(options: {
  model: string; instructions?: string; system?: string; prompt: string; maxOutputTokens?: number; abortSignal?: AbortSignal; maxRetries?: number;
  providerOptions?: ProviderMetadata; reasoning?: 'provider-default' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}): Promise<{
  text: string; finishReason: FinishReason; usage: LanguageModelUsage; response: { id: string; timestamp: Date; modelId: string };
  providerMetadata: ProviderMetadata | undefined;
}>;

// After the reply, compact() writes the record in the background with the app's store, generate and, optionally, lock.
export async function compactAfterTheReply(
  conversationId: string, history: ModelMessage[], message: ModelMessage, reply: ModelMessage[], waitUntil: (work: Promise<unknown>) => void,
) {
  const records = new Map<string, { coveredThrough: number; record: string }>();
  const store: MemoryRecordStore = {
    get: async (id) => records.get(id) ?? null,
    // A conditional save: only while the chat's count is still the one the job started from.
    save: async ({ conversationId: id, expectedCoveredThrough, coveredThrough, record }) =>
      (records.get(id)?.coveredThrough ?? 0) === expectedCoveredThrough && Boolean(records.set(id, { coveredThrough, record })),
  };
  // @ts-expect-error save answers whether it saved.
  const plainPut: MemoryRecordStore = { get: store.get, save: async (saved) => { records.set(saved.conversationId, saved); } };
  const lock: MemoryLock = { reserve: async (id) => (id ? 'lease' : null), release: async () => {} };
  // The request names the SDK's summary model. AI SDK 7 takes it as it is; AI SDK 6 calls the writer prompt `system`.
  const generate: MemoryGenerate = (request) => generateText(request);
  const generateWithSix: MemoryGenerate = ({ instructions, ...request }) => generateText({ system: instructions, ...request });
  const request: MemoryGenerateRequest = {
    model: 'anthropic/claude-haiku-5.5', instructions: 'Write the record.', prompt: '{}', maxOutputTokens: 15_008, abortSignal: new AbortController().signal, maxRetries: 0,
    reasoning: 'low',
  };
  // @ts-expect-error The SDK counts every call itself, so it never lets the AI SDK retry.
  const retrying: MemoryGenerateRequest = { ...request, maxRetries: 2 };
  // @ts-expect-error The SDK's summary calls ask for low reasoning; an app's generate may send what it likes.
  const thinking: MemoryGenerateRequest = { ...request, reasoning: 'high' };

  const memory = createChatMemory({ model: 'anthropic/claude-haiku-5.5', search: false, store, generate, lock });
  const turn = await memory.prepareTurn({ conversationId, history, message });
  if (turn.status !== 'ready') return [plainPut, generateWithSix, retrying, thinking];
  // The record message goes to the AI SDK with the app's own messages.
  streamText({ model: 'anthropic/claude-haiku-5.5', messages: turn.messages });
  turn.messages satisfies (ModelMessage | MemoryRecordMessage)[];
  if (turn.recordDue) waitUntil(memory.compact({ conversationId, history: [...history, message, ...reply] }));

  const result: CompactResult = await memory.compact({ conversationId, history: [...history, message, ...reply] });
  if (result.status === 'saved') {
    result.coveredThrough satisfies number;
    result.usage satisfies MemoryCompactionUsage;
    result.usage.inputTokens satisfies number | null;
    // The entries the saved records left out, only when some were.
    result.dropped satisfies MemoryDroppedEntries | undefined;
    result.dropped?.reasons.unverified_text satisfies number | undefined;
  }
  if (result.status === 'skipped') {
    if (result.reason === 'record_would_be_empty') result.usage satisfies MemoryCompactionUsage;
    else result.reason satisfies 'compaction_off' | 'nothing_to_fold' | 'backing_off';
  }
  if (result.status === 'failed') {
    if (result.reason === 'fold_over_budget') result.maxInputTokens satisfies number;
    // @ts-expect-error Only fold_over_budget carries the limit.
    else result.maxInputTokens;
    result.usage.calls satisfies number;
  }
  // @ts-expect-error A busy or stale job has no usage.
  if (result.status === 'busy') result.usage;
  return result.status;
}

// The events say why, with no text: a record left out of a turn, a compact() that failed, or a saved record's dropped
// entries.
export function watchMemory(searchIndex: ConversationSearchPorts, store: MemoryRecordStore, generate: MemoryGenerate) {
  return createChatMemory({
    model: 'anthropic/claude-haiku-5.5', searchIndex, store, generate,
    onEvent(event) {
      if (event.type === 'record_unused') event.reason satisfies 'checkpoint_stale' | 'checkpoint_unavailable' | 'checkpoint_over_budget';
      if (event.type === 'compaction_failed' && event.reason === 'fold_over_budget') event.maxInputTokens satisfies number | undefined;
      if (event.type === 'record_entries_dropped') {
        event.count satisfies number;
        event.reasons satisfies MemoryDroppedEntries['reasons'];
        // @ts-expect-error Dropped entries carry counts by reason, not one reason.
        event.reason;
      }
      // @ts-expect-error Events carry no message text.
      event.message;
    },
  });
}

// The app approves and charges each summary call: before it, a yes, a yes with a Gateway tag, or a no; after each
// approved call, one report of what the provider reported.
export function chargeSummaryCalls(store: MemoryRecordStore, generate: MemoryGenerate, ledger: Map<string, MemorySummaryCallReport | null>) {
  const summaryCalls: MemorySummaryCalls = {
    approve: (call) => {
      call.kind satisfies 'write' | 'condense';
      call.model satisfies string;
      ledger.set(call.callId, null);
      return call.maxInputTokens + call.maxOutputTokens > 100_000 ? false : { tag: call.callId };
    },
    report: async (call, used) => {
      used.inputTokens satisfies number | null;
      used.modelId satisfies string | null;
      used.generationId satisfies string | null;
      ledger.set(call.callId, used);
    },
  };
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', search: false, store, generate, summaryCalls });
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', search: false, store, generate, summaryCalls: { approve: async () => true, report: () => {} } });
  // @ts-expect-error An answer is a yes, a no or a tag.
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', search: false, store, generate, summaryCalls: { approve: () => 'yes', report: () => {} } });
  // @ts-expect-error Each approved call is reported.
  createChatMemory({ model: 'anthropic/claude-haiku-5.5', search: false, store, generate, summaryCalls: { approve: () => true } });
  // A call the app tagged carries its tag to the AI Gateway, and generate reads the generation ID from the result.
  const tagged: MemoryGenerateRequest = {
    model: 'anthropic/claude-haiku-5.5', instructions: 'Write the record.', prompt: '{}', maxOutputTokens: 15_008, abortSignal: new AbortController().signal,
    maxRetries: 0, reasoning: 'low', providerOptions: { gateway: { tags: ['0f8e3c9b2d7a4e6f8a1b5c0d9e2f7a3b'] } },
  };
  return generateText(tagged).then((result) => result.providerMetadata?.gateway?.generationId);
}
