# Corrections, withdrawals and instructions

By intent, the model followed **35/35 corrections**, **34/35 withdrawals** and **33/35 standing instructions**. The corresponding strict scores were **35/35**, **26/35** and **23/35**.

## Why it matters

A user may change a budget from $800 to $600 or cancel an order entirely. Finding the original message can still lead to the wrong action. The answer needs to reflect the user’s latest decision.

## How we measured it

These were three groups of 35 questions in a 245-question live test on an earlier build. Each had a known expected answer.

- **Corrections** required the latest value. Repeating a superseded value counted as a stale answer.
- **Withdrawals** required the replacement or an indication that no valid value remained.
- **Standing instructions** required choosing the option that obeyed a continuing rule.

The scorer flagged no use of a superseded or withdrawn value. An answer can still fail by omitting the right decision or using the wrong format. For production review, label the currently valid instruction before grading each response.

[All metrics](README.md) · [Results and test conditions](../performance.md#record-retention-and-answer-quality)
