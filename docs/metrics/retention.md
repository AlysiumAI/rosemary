# Summary retention

After 60 updates, the saved summary still contained every detail needed for **17 of 60 questions (28.3%)**. All 12 standing instructions survived. Only one of 12 questions about an exact detail still had complete evidence.

## Why it matters

A summary can keep a rule like “avoid red-eye flights” while losing a booking code. Keep the original messages searchable when a wrong digit would change the answer.

## How we measured it

In an earlier test with three synthetic chats of 3,454–3,610 messages, we counted from the first saved summary covering the last message needed for each question. We checked the summary text and its quotes for every required phrase, ignoring case. We excluded facts never given and questions designed for search.

Across all eligible questions, the summary held complete evidence for **69/75** at update 1, **56/75** at 10, **29/75** at 30 and **17/60** at 60. Fifteen questions came up too late to reach 60 updates. That checkpoint sets no expiry on stored messages.

## What search recovered

At the end of those chats, automatic search supplied the missing evidence in **43/43** cases. The model answered **42/43** correctly under both strict and intent scoring. We matched question IDs to the saved answers, which came later than update 60. Across all 60, **58/60** answers passed by intent and **55/60** passed the format check as well.

[All metrics](README.md) · [Results and test conditions](../performance.md#record-retention-and-answer-quality)
