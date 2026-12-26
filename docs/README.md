# Rosemary documentation

Rosemary uses your existing database to bring older conversation details into a model request. [See how it works](../README.md#how-rosemary-is-different) or compare [retrieval results by setting](performance.md#retrieval-by-setting).

- [Install with a coding agent](install-with-ai.md) to connect Rosemary to an existing app and verify a lookup.
- [Run the offline example](getting-started.md#2-look-up-a-booking-code) to see a summary, recent messages and a verified quote.
- [Use your own client](getting-started.md#use-your-own-client) with [local model limits](getting-started.md#supply-your-own-model-limits) and no Gateway requests.
- [Build a chat with the Vercel AI SDK](../README.md#build-a-chat-with-the-vercel-ai-sdk) to generate and save replies.

## Guides

| I want to… | Guide |
| --- | --- |
| Understand what to send and what to save | [How Rosemary works](how-it-works.md) |
| Generate a reply with AI SDK 7 or 6 | [Vercel AI SDK](ai-sdk.md#generate-your-first-reply) |
| Stream a response and save it | [Vercel Functions](ai-sdk.md#stream-from-a-vercel-route) |
| Run a chat in a durable workflow | [Workflow SDK](ai-sdk.md#run-in-a-workflow) |
| Summarize earlier messages after a reply | [Compaction](compaction.md) |
| Choose keyword, embedding or hybrid search | [Search indexes](search.md#keyword-or-meaning-index) |
| Find the original wording of a message | [Search](search.md) |
| Check my storage code and run examples | [Testing](testing.md) |

## Reference

- [API reference](api-reference.md) and [settings](settings.md)
- [Model IDs and context windows](model-facts.md)
- [Token counting](token-counting.md) and [limits](limits.md)
- [Events and metrics](events-and-metrics.md)
- [Low-level APIs and adapters](low-level-apis.md)

## Evaluation

Use the [metric guide](metrics/README.md) to see what each number means, why it matters and how to measure it. Start with [summary retention](metrics/retention.md), [turn preparation time](metrics/preparation.md) or [cost per successful task](metrics/cost.md).

[Compare benchmark results](performance.md) · [Compare approaches to chat memory](comparisons.md)
