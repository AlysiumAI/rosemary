# Task duration and visible reply time

The 24-task study measured **9.84 seconds median** and **30.96 seconds p95** with summaries, recent messages and search. It included a share of background work. Time to the first visible token remains unmeasured.

## Why it matters

Users may see text before a reply finishes. They may also wait for a tool call after the first token appears. Tracking both milestones helps identify where delays occur.

## How we measured it

Each of six synthetic chats had four tasks. We added one quarter of the chat’s shared setup time to the answer time for each task, then calculated the median and 95th percentile across tasks. Setup included work that can run in the background. Full history took **1.53 seconds median** and **2.20 seconds p95** on these same tasks.

## How to measure visible latency

Start both timers when the user submits the message. Stop one when the first token appears on screen and the other when the full reply is visible. Include network, model and tool waits. Report median and p95 for each, alongside the share of turns with no visible reply. Compare similar history sizes and models.

[All metrics](README.md) · [Results and test conditions](../performance.md#task-completion-and-cost)
