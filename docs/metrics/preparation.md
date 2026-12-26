# Turn preparation time

On a 1,000-message chat with a saved summary, `prepareTurn()` took **4.48 ms at the median** and **5.02 ms at p95**. Half the preparations finished in about 4.48 ms or less. About 95% finished within 5.02 ms.

## Why it matters

Preparation runs before the model can reply. Compare this time across similar histories to find delays in planning, loading a summary or searching your index.

## How we measured it

On Node.js 20.19.2, Windows x64 and an Intel Core i7-12700F, we timed the public call with in-memory callbacks, a 16,000-token input cap and up to eight recent messages. The test included automatic lookup and excluded network and model time.

Twelve processes each contributed nine measurements after warm-up. We sorted the 108 times. The median uses the middle pair and p95 uses the 103rd value. Sample variance, the sum of squared deviations from the mean divided by 107, was **0.0855 ms²**.

At 100 messages, enabling lookup moved the median from **0.87 to 1.10 ms** and p95 from **1.09 to 1.32 ms**. Variance rose from 0.0088 to 0.0134 ms². In your app, group `elapsed_ms` by history size and status.

[All metrics](README.md) · [Results and test conditions](../performance.md#turn-preparation)
