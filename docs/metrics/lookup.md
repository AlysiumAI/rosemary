# Automatic lookup and verified tool results

Automatic lookup ran on **3/3 eligible turns** in a scripted replay. It found one verified match, missed once and hit an index error once. Across all 12 ready turns, **1/12** included automatic evidence.

## Why it matters

A lookup may correctly find nothing when the user asks about a fact they never supplied. Verification confirms that a quote matches the source message. Relevance still needs a separate check.

## How we measured it

We scripted the three automatic outcomes. On one turn we also called `search_conversation` three times. **1/3** calls returned a verified result, one returned `unavailable` and one failed. Automatic lookup counts turns. Tool search counts calls.

## How to measure your app

Divide ready turns with `automatic_evidence` set to true by ready turns reporting that field. A false value also includes turns that skipped lookup. Track eligibility, actual index calls, misses and errors separately in your app.

For requested search, divide `verified` results by all tool executions, including repeats. Report `room_used` separately. It means the remaining space was too small for another result and the tool did not query the index.

[All metrics](README.md) · [Results and test conditions](../performance.md#what-to-track-at-launch)
