# Completion without repetition

**No production baseline yet.** Measure the share of returning tasks that users complete without having to supply earlier context again.

## Why it matters

A model might eventually find a booking after the traveler retypes the code. That can count as a completed booking while still being a failure of conversation memory.

## How to measure it

Choose a task with an independently verifiable outcome, such as a confirmed booking change. Define when a task qualifies as returning, which prior facts it needs and how long you will follow it. Keep the same definitions across versions.

Divide verified completions without a required restatement by all eligible returning tasks. Keep abandoned and failed tasks in the denominator. Count a task once even if it takes several turns.

For example, if 80 of 100 eligible tasks finish and 10 of those require a repeated detail, the rate is **70/100 (70%)**. These numbers illustrate the calculation.

Review whether the user repeated information because the model lost it. A deliberate change of plans or a required confirmation should not count as lost context.

[All metrics](README.md) · [App measurement](../performance.md#product-outcomes)
