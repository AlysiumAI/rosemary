# Answer accuracy

Claude Haiku 5.5 answered **242/245 (98.8%)** correctly by intent. **209/245 (85.3%)** also met the required format.

## Why it matters

If an app expects just a booking code, “Your code is R-17” can help a person but fail a parser expecting `R-17`. Use the strict score when the next step depends on a machine-readable response.

## How we measured it

On an earlier build, we asked 35 questions in each of seven categories across 20 short and three long synthetic chats. Each question counted once. The model used saved summaries, recent messages and keyword search.

Strict scoring checked the expected value, option letter or missing-answer marker after formatting normalization. Intent scoring used additional rules to accept equivalent replies. Those rules credited 33 more answers. We developed them on these examples, so the result can overstate performance on unfamiliar chats.

All **35/35** exact details and **35/35** tool or document lookups passed both checks. For goals and next steps, **35/35** passed by intent and **28/35** passed strict scoring.

[All metrics](README.md) · [Results and test conditions](../performance.md#record-retention-and-answer-quality)
