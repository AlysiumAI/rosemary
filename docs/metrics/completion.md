# Task completion

With summaries, recent messages and search, **22 of 24 tasks (91.7%)** passed. Full history and the last eight messages with search each passed **24/24**. Summaries with recent messages alone passed **13/24**.

## Why it matters

Seeing a code in the prompt is only the first step. To change a booking, the model also needs to identify the right reservation and act only when authorized.

## How we measured it

An independent test gave each configuration the same four tasks on each of six synthetic chats. We divided complete passes by all 24 tasks. Each reply had to be readable by the parser, give the right decision, value and source when required, and produce only the permitted simulated action. Two unreadable replies counted as failures.

The test used an earlier SDK build. Four chats triggered compaction at 16,000 tokens, one triggered it naturally and one needed no summary. Adding a 30,000-token input cap to the combined setup also scored **22/24**.

These six chats fit in full. If yours do too, include full history as a baseline when you compare configurations.

[All metrics](README.md) · [Results and test conditions](../performance.md#task-completion-and-cost)
