# Full quote coverage

Rosemary put every required quote in the model input for **208 of 210 original questions (99.0%)** with compaction, keyword search and a 12,000-token allowance for original user messages.

## Why it matters

“Use R-17” and “Cancel R-17” contain the same code. Preserving the complete passage gives the model the context it needs to interpret that code.

## How we measured it

We replayed 23 synthetic chats offline. Of 245 questions, 35 concerned facts never mentioned. The remaining 210 had evidence in the transcript, including 18 withdrawals without a replacement.

We counted a question once if **every** required passage appeared with its source in recent messages, saved quotes, automatic search results or extra original user messages. A question needing two passages failed if either was missing. We generated no answers.

The full history fit by default. We triggered compaction at 20,000 tokens and reserved 2,048 for a reply. Keyword search alone with a 20,000-token input cap covered **188/210**. Compaction without search or extra user quotes covered **61/210**. Those comparisons change more than one setting.

[All metrics](README.md) · [Results and test conditions](../performance.md#retrieval-by-setting)
