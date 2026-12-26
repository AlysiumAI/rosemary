# Startup, memory and package size

Importing Rosemary took **20.45 ms median** and **22.43 ms p95**. Creating the memory and preparing the first empty-history turn took another **2.24 ms median** and **2.55 ms p95**.

## Why it matters

Short-lived workers pay startup costs more often. For a long-lived server, measure peak memory at the concurrency you expect. Package size on disk and memory used by a running process answer different questions.

## How we measured it

We started 20 fresh Node.js processes on the earlier control build and timed import separately from setup and preparation. The import timer excluded Node.js startup.

In the separate 1,000-message benchmark, the median peak resident memory was **118.19 MiB** for the whole process, including the test harness. Median JavaScript heap use after the long case was **35.79 MiB**. Garbage collection affects that reading. The test did not measure total allocations.

An earlier documentation build packed to about **240 kB compressed** and **833 kB unpacked**, including guides and examples. It has no runtime dependencies. To check a particular checkout, run `npm pack --offline --dry-run --ignore-scripts --json` and read `size` and `unpackedSize` in bytes.

[All metrics](README.md) · [Results and test conditions](../performance.md#turn-preparation)
