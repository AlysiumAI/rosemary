# How Rosemary compares

Choose a memory strategy based on what the model needs to remember and where you store the original messages. The [comparison table](#snapshot) covers provider features, libraries and hosted memory services.

## What makes Rosemary different

Rosemary works within one conversation. Your app stores the transcript and controls who can read it.

- [Compaction](compaction.md) runs after a reply. While a summary is in progress, the next request uses the latest saved record that fits.
- [Record checks](compaction.md#how-rosemary-checks-a-record) verify that quoted text appears in the cited message. They cannot establish that a summary interprets the quote correctly.
- [Search](search.md) lets the model retrieve exact passages from the same chat. Your index ranks results and rereads the source before Rosemary includes a quote.

## Snapshot

> [!NOTE]
> This snapshot summarizes public documentation and source code reviewed on December 24, 2026. “None described” means the cited sources don't document the feature. [Performance](performance.md) reports measurements for Rosemary alone.

| Product | Category | When it shortens the chat, by default | Checked against the chat | Search of the chat's own words | Data lives in |
| --- | --- | --- | --- | --- | --- |
| **Rosemary** | Node.js SDK | After a reply, due at [80% of available message space](compaction.md#when-a-record-is-due) | Record quotes and speakers | On by default with your index | Your transcript, record store and search index |
| [AI SDK compaction helpers](#vercel-ai-sdk-compaction-helpers) | Helpers you assemble | When your code calls them | None described. `validateModelMessages` checks structure. | None described | Your app |
| [OpenAI Responses compaction](#openai-responses-compaction) | Provider API | On OpenAI's servers, past your `compact_threshold` or on request | None described. The item is encrypted. | None described | Your input, or OpenAI's stored responses |
| [Anthropic compaction](#anthropic-compaction-and-context-editing) | Provider API (beta) | On Anthropic's servers, on demand or past 150,000 tokens | None described. A signature guards against tampering. | None described | Your app |
| [Anthropic context editing](#anthropic-compaction-and-context-editing) | Provider API (beta) | Clears old tool results past 100,000 tokens | Writes no summary | None described | Your app |
| [LangChain summarization](#langchain-summarization-and-deep-agents) | Agent middleware | Before the model call, once your trigger is met | None described | None described | Your checkpointer |
| [Deep Agents](#langchain-summarization-and-deep-agents) | Agent middleware | Past 85% of the model's input limit, or 170,000 tokens without a model profile | None described | The agent can `grep` a saved history file | Your backend and checkpointer |
| [Mastra Observational Memory](#mastra-observational-memory) | Framework memory | Background observations replace messages past 30,000 tokens | None described | Optional `recall` tool, off by default | Your storage adapter |
| [Mem0](#mem0-zep-and-letta) | Memory service | You send retrieved facts | None described | Off by default | Mem0 Platform, or self-hosted |
| [Zep](#mem0-zep-and-letta) | Memory service | You send a Context Block | None described | Optional `graph.search_episodes` | Zep Cloud, or your cloud on Enterprise |
| [Letta](#mem0-zep-and-letta) | Agent platform | Near the model's context limit | None described | Built in | Letta Cloud, or self-hosted |

## Vercel AI SDK compaction helpers

The [AI SDK compaction helpers](https://github.com/vercel/ai/blob/5c5b6c36ce27dcc1ef5fbe9b3120d04bbdd6abfa/content/docs/03-ai-sdk-core/22-compaction.mdx#L8-L12) let you build your own compaction step. You decide when to compact and write the summary with your own `generateText` call.

| Helper | What it does |
| --- | --- |
| [`createSummaryMessage`](https://github.com/vercel/ai/blob/5c5b6c36ce27dcc1ef5fbe9b3120d04bbdd6abfa/content/docs/03-ai-sdk-core/22-compaction.mdx#L50-L63) | Makes your summary a message to put in place of older ones |
| [`splitMessages`](https://github.com/vercel/ai/blob/5c5b6c36ce27dcc1ef5fbe9b3120d04bbdd6abfa/content/docs/03-ai-sdk-core/22-compaction.mdx#L84-L101) | Splits the history into older and recent messages, never between a tool call and its result |
| [`mapToolResults`](https://github.com/vercel/ai/blob/5c5b6c36ce27dcc1ef5fbe9b3120d04bbdd6abfa/content/docs/03-ai-sdk-core/22-compaction.mdx#L113-L124) | Shortens or replaces large tool results |
| [`validateModelMessages`](https://github.com/vercel/ai/blob/5c5b6c36ce27dcc1ef5fbe9b3120d04bbdd6abfa/content/docs/03-ai-sdk-core/22-compaction.mdx#L143-L154) | Checks the new history's structure, such as tool-call pairing |

The docs describe no check of a summary's content and no search over older messages.

**Choose Rosemary when** you want compaction and search built in, with every quote in a record checked against the chat. **Choose the AI SDK helpers when** you want to pick the summary model, prompt and tool-result handling yourself. See how to [use Rosemary with the AI SDK](ai-sdk.md).

## OpenAI Responses compaction

[OpenAI's Responses API compaction](https://developers.openai.com/api/docs/guides/compaction) replaces earlier context with an encrypted compaction item that OpenAI's servers write. It runs inside a request once the input passes your `compact_threshold`. You can also ask for it with a `compaction_trigger` item or the stateless [`/responses/compact` endpoint](https://developers.openai.com/api/docs/guides/compaction#standalone-compact-endpoint).

The guide calls the item opaque, so you can't read or check what replaced your messages. The guide describes no way for the model to search them.

OpenAI [keeps response objects for 30 days](https://developers.openai.com/api/docs/guides/conversation-state) unless you set `store: false`. Items in Conversation objects have no 30-day limit.

**Choose Rosemary when** you need to read and check what replaces older messages, or search them for exact words. **Choose OpenAI compaction when** your app uses only OpenAI models and wants no background work, record store or search index. Rosemary asks your `generate` for Claude Haiku 5.5 for every record, so it must reach that model.

## Anthropic compaction and context editing

[Anthropic's compaction](https://platform.claude.com/docs/en/build-with-claude/compaction) (beta) has Claude summarize older messages on Anthropic's servers and return a signed `compaction` block in their place. [On demand](https://platform.claude.com/docs/en/build-with-claude/compaction-on-demand), your code decides when and can [run the request in the background](https://platform.claude.com/docs/en/build-with-claude/compaction-background).

[At a threshold](https://platform.claude.com/docs/en/build-with-claude/compaction-threshold), the API summarizes inside an ordinary request once input reaches its trigger. The trigger defaults to 150,000 tokens, with a minimum of 50,000. The docs say that mode summarizes with the request's own model and has no option for a cheaper one.

The summary is [readable text](https://platform.claude.com/docs/en/build-with-claude/compaction-on-demand), and `instructions` replaces the default prompt. The API rejects a block whose signature or content changed, which guards against tampering. The docs describe no check of the summary against the original messages, and no search of summarized messages.

[Context editing](https://platform.claude.com/docs/en/build-with-claude/context-editing) (beta) clears content by rule and writes no summary, while your app keeps the full history. It replaces the oldest tool results with placeholders. By default it starts past 100,000 input tokens and keeps the last 3 tool uses.

**Choose Rosemary when** your chat model isn't Claude, or you want records with checked quotes and search over older messages. **Choose Anthropic compaction when** your chat model is Claude and you want the summary written server-side, with your own prompt. **Choose context editing when** old tool results fill the window and you need no summary.

## LangChain summarization and Deep Agents

LangChain's [`summarizationMiddleware`](https://docs.langchain.com/oss/javascript/langchain/middleware/built-in#summarization) replaces older messages with a model-written summary, in JavaScript and [Python](https://github.com/langchain-ai/langchain/blob/3e218566f2d6b0534ae47c30f834e23b57a4c545/libs/langchain_v1/langchain/agents/middleware/summarization.py#L270-L276). It does nothing until you set a `trigger`, then keeps the last 20 messages by default and summarizes the rest. By default its summary model reads only the last 4,000 tokens of what it replaces.

It runs in the [`beforeModel` hook](https://github.com/langchain-ai/langchainjs/blob/8f3084a95d7bb1b0b384244728e517a3f3f4b366/libs/langchain/src/agents/middleware/summarization.ts#L302), so the agent's model call waits while it summarizes. In the JavaScript source, a failed summary call [still replaces the messages, with an error message as the summary](https://github.com/langchain-ai/langchainjs/blob/8f3084a95d7bb1b0b384244728e517a3f3f4b366/libs/langchain/src/agents/middleware/summarization.ts#L976-L980). With a checkpointer, replaced messages [stay in earlier checkpoints](https://docs.langchain.com/oss/javascript/langchain/short-term-memory), but the docs describe no tool to search them.

[Deep Agents](https://github.com/langchain-ai/deepagentsjs/blob/358ff48a18e70c7ffb9bb26b7cffc27778ad3962/libs/deepagents/src/middleware/summarization.ts#L25-L40), LangChain's agent harness, extends this middleware. With a known model profile, it triggers past 85% of the model's input limit, and at 170,000 tokens otherwise.

It saves the replaced messages to a Markdown file, and its summary names that file. The agent can open and [`grep`](https://github.com/langchain-ai/deepagentsjs/blob/358ff48a18e70c7ffb9bb26b7cffc27778ad3962/libs/deepagents/src/middleware/fs.ts#L162) it if it decides to look.

**Choose Rosemary when** turns shouldn't wait on a summary, or you want records with checked quotes and search outside LangChain. **Choose LangChain's middleware when** your agent already runs on LangChain or LangGraph, in JavaScript or Python. **Choose Deep Agents when** you also want every replaced message kept in a file the agent can search.

## Mastra Observational Memory

[Mastra's Observational Memory](https://mastra.ai/docs/memory/observational-memory), part of its TypeScript agent framework since `@mastra/memory` 1.1.0, replaces older messages with short, dated observations. A background Observer writes them about every 6,000 tokens, and the agent waits only if it falls behind. By default, observations replace a thread's unobserved messages once those pass 30,000 tokens.

Observations point to their source messages, and the docs say they drop the original wording. The docs describe no check of an observation against its sources. A [`recall` tool](https://mastra.ai/reference/memory/observational-memory), off by default, lets the agent page through the raw messages behind each observation group.

**Choose Rosemary when** you don't build on Mastra, or you want records with checked quotes and search on by default. **Choose Mastra Observational Memory when** your agents run on Mastra and you want dated observations in place of older messages.

## Mem0, Zep and Letta

[Mem0's docs](https://docs.mem0.ai/core-concepts/how-it-works) describe remembering facts across sessions and users, and [Zep's Context Block](https://help.getzep.com/retrieving-context) can draw on a user's other threads.

[Mem0](https://docs.mem0.ai/core-concepts/how-it-works) uses an LLM to extract facts from the messages you send to `add`. Before the next turn, your app calls `search` and sends the returned memories. To retrieve original wording, store raw content with `infer=False`. Mem0 runs as the managed Mem0 Platform or as [open source you host](https://docs.mem0.ai/open-source/overview).

[Zep](https://help.getzep.com/retrieving-context) builds a temporal graph from your messages and returns a Context Block each turn. You send the block and the last 4 to 6 messages instead of the full history. Ingestion can take a few minutes, so the block can miss the newest messages.

[Episodes](https://help.getzep.com/episodes) keep each message word for word, and `graph.search_episodes` searches them if you give an agent that tool. Zep runs as Zep Cloud, or in your own cloud on Enterprise. Its [Community Edition is deprecated](https://help.getzep.com/faq).

[Letta](https://docs.letta.com/concepts/conversations) is a platform for stateful agents. It compacts a conversation near the model's limit and keeps the full message history searchable through a [built-in recall subagent](https://github.com/letta-ai/letta-code/blob/68dbc963e027af2d979a732eddfae87adf98bfdd/src/agent/prompts/recall_subagent.md#L10-L36). Its docs say a summary can lose exact wording. Letta runs on Letta Cloud or [on your own machine or server](https://docs.letta.com/self-hosting).

The docs for all three describe no check of a fact or summary against the messages it came from.

**Choose Rosemary when** one long chat must fit the window, with its exact words searchable in your own app. **Choose Mem0 or Zep when** you need to remember facts about a person across chats. **Choose Letta when** you want a platform that runs stateful agents for you, with compaction and searchable history built in.
