# Search recovery

Automatic search supplied every required quote for **98 of 100** questions that needed search. The model called `search_conversation` on the other two questions and answered both correctly. **99 of 100** answers met the strict scoring rules.

## Why it matters

When a booking code drops out of recent messages and the summary, the model needs another way to find it. Automatic lookup can supply the code before generation. A tool call gives the model a second chance and can add another round trip.

## How we measured it

In a live test on an earlier build, Claude Haiku 5.5 answered 245 questions across 23 synthetic chats. We selected the 100 questions whose deciding evidence was missing from both the saved record and the recent messages.

We checked for all required quotes from the right message IDs in the automatic search result. For tool calls, the logs recorded whether a verified passage came back. We scored each final answer separately. The model had up to four steps to search and answer.

The keyword index favored rare words. Many questions repeated words from the transcript. Test reworded questions separately before choosing an index.

[All metrics](README.md) · [Results and test conditions](../performance.md#when-the-model-used-search)
