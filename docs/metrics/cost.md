# Cost per answer, summary and successful task

With compaction and search, the 24-task study estimated **$0.00373 per success**. All attempts cost $0.0820604 in total. Dividing by the 22 successes includes the cost of two failed tasks.

## Why it matters

A low price per answer can hide summary calls, tool follow-ups and retries. Compare configurations on the same tasks and count how many actually succeeded.

## How we measured it

We applied the study’s rates of $0.10 per million input tokens and $0.50 per million output tokens to reported usage. The combined setup used 465,554 input and 71,010 output tokens, including ten writer calls. We counted reasoning tokens once. Full history cost **$0.00248 per success** and passed all 24 tasks.

In a separate 23-chat study, we divided answer costs by questions and writer costs by saved records. Short chats averaged **$0.00156 per answer** and **$0.0034 per record**. Long chats averaged **$0.00157** and **$0.0059**. The answers reused saved summaries.

These are estimates at historical rates. For your app, divide actual charges for all attempts, including summaries, retries, caching and indexing, by verified completions. Leave the metric unknown if charges are missing or no task succeeded.

[All metrics](README.md) · [Results and test conditions](../performance.md#task-completion-and-cost)
