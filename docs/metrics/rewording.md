# Reworded questions and exact values

Increasing `compaction.verbatimUserTokens` from 12,000 to 64,000 raised full quote coverage from **38/60 (63.3%) to 50/60 (83.3%)**. Exact value coverage rose from **43/60 to 52/60**.

## Why it matters

A user might ask for a “confirmation number” after calling it a “booking code.” A larger allowance can bring back the original message even if the keyword index misses it. Mean estimated input rose from 29,728 to 42,656 tokens, a 43.5% increase.

## How we measured it

We reworded 60 short-chat questions about details, corrections and information in tools or documents. We kept the summaries and keyword index fixed. Full coverage required every original passage. For exact value coverage, a shorter quote counted if it included the value at the right position in the source message. The replay generated no answers.

At **32,000** tokens, full quotes reached **48/60** and exact values **50/60**. At 64,000, all ten missing passages came from assistant or tool messages. More user quotes could no longer help.

At 64,000 tokens, an experimental ranking that favored passages sharing at least two query words reached **51/60** full quotes and **53/60** exact values. It also added seven passages with unrelated numbers across both question sets.

[All metrics](README.md) · [Results and test conditions](../performance.md#reworded-questions)
