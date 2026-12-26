# Input tokens per answer and peak request size

Including tool follow-ups, each answer used an average of **15,256 input tokens** in short chats and **14,924** in long chats. A separate task study recorded a peak of **21,987 input tokens in one request**.

## Why it matters

The average helps estimate usage. The largest single request helps size the context window. An answer that uses a search tool can send much of the same context twice.

## How we measured it

In the live answer study, we summed provider-reported input across all answer steps, including tool follow-ups. We divided 2,135,893 tokens across 158 calls by 140 short-chat questions and 1,567,037 tokens across 122 calls by 105 long-chat questions. The model reused saved summaries. The study predates extra original user quotes.

For peak input, we selected the largest request among 31 calls in a separate 24-task test, including seven writer calls. This observed peak sets no SDK limit.

## How to check your app

A scripted 12-turn replay totaled **154,648 estimated input tokens** including repeated context. Keep `estimated_input_tokens`, `counted_conversation_tokens` and `plan_input_tokens` separate because they overlap. Report writer input and output separately and count how often the provider returned usage.

[All metrics](README.md) · [Results and test conditions](../performance.md#benchmark-results)
