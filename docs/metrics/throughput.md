# Compaction time and throughput

Four background compactions on 1,000 messages took **53.20 ms median** and **56.07 ms p95**. The earlier median was 152.35 ms. The paired comparison found a **65% reduction**.

## Why it matters

Faster compaction lets a worker update more summaries between replies. Foreground preparation changed only from 4.53 to 4.48 ms. The speedup applies to local background processing.

## How we measured it

On the same Windows desktop with Node.js 20.19.2, we alternated which build ran first across 12 pairs of processes. Each process supplied nine timed samples after warm-up. We calculated the percentage drop between each pair’s median times, then took the median of those 12 percentages.

One cycle ran four compactions, prepared a turn and performed one explicit search. A scripted writer made seven saves. The cycle took **57.80 ms median** and **60.80 ms p95**. The explicit search alone took **0.038 ms median** and **0.055 ms p95** with one fixed in-memory match.

Dividing 1,000 by mean cycle time in milliseconds gave **17.20 cycles per second** on one worker, up from **6.37**. Real database queries and model calls add waiting time.

[All metrics](README.md) · [Results and test conditions](../performance.md#turn-preparation)
