# Summary calls, time and saves

Every compaction job that called the writer saved a record in this study. **103 jobs used 105 calls** in 20 short chats. **342 jobs used 369 calls** in three long chats. Median time per model call was **15.2 seconds** and **28.4 seconds**, respectively.

## Why it matters

One job can divide older messages into several batches. Budget for each model call. If your app waits for compaction before sending a reply, those calls can dominate the wait.

## How we measured it

On an earlier build, we triggered compaction at 20,000 tokens in 23 synthetic chats with Claude Haiku 5.5. We timed individual writer requests and divided calls by jobs that used the writer. That worked out to **1.02 calls per job** for short chats and **1.08** for long chats.

The save rate depends on which attempts you count. **445/445** jobs that called the writer saved a record. Another 445 checks skipped because there was nothing to summarize. Counting every attempt gives **445/890** saved. A skip can be the expected result.

For app monitoring, sum `writer_calls` and divide by jobs reporting the field. Show the number of reporting jobs alongside the result.

[All metrics](README.md) · [Results and test conditions](../performance.md#benchmark-results)
