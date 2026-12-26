# Corrections, retries and unfinished tasks

**No production baseline yet.** Track correction, regeneration, abandonment, failure and missing-reply rates separately. Each measures a different way a conversation can go wrong.

## Why it matters

A regenerated reply may solve the task. A missing reply may prevent any follow-up. Combining them into one failure count would make it hard to choose a fix.

## How to measure it

Use a fixed observation period and the same eligible tasks for each version. For each rate, count tasks with the event at least once and divide by all eligible tasks.

- **Correction** means the user had to fix a mistaken answer. Exclude deliberate changes of mind.
- **Regeneration** means the user requested another answer. Track automatic retries separately.
- **Abandonment** means the user stopped before a verified completion under your agreed inactivity rule.
- **Failure** means the app recorded an unsuccessful terminal outcome.
- **Missing reply** means a submitted request produced no visible answer within the observation period.

One task can appear in several rates. Do not add them together. Review a sample of corrections to distinguish missing evidence from a wrong answer despite the right evidence.

[All metrics](README.md) · [App measurement](../performance.md#product-outcomes)
