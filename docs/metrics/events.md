# Event coverage

The optional metrics adapter reported **1,080 of 1,080 operations** to a local callback. Every reported outcome matched the corresponding SDK result. Delivery to an analytics service was outside this test.

## Why it matters

A missing event can make an error rate look better than it is. Delivery retries can inflate counts. Check event coverage before interpreting readiness, search or save rates.

## How we measured it

We compared 60 scripted runs of 18 operations each with their callback events. Each run included 12 normal preparations, one refusal, two compaction attempts and three search tool calls. The test allowed the asynchronous callbacks to run before checking results.

## How to measure your app

Count eligible `prepareTurn` calls in your app independently, including failed attempts and repeats. For the same time interval, consent policy and sampling, divide distinct preparation events received by the app’s count. Use `rosemary_operation` with `schema_version` 1 and filter by operation.

The adapter supplies no call ID. Deduplicate delivery retries in your own queue. Matching totals alone can conceal one missing event and one duplicate.

[All metrics](README.md) · [Results and test conditions](../performance.md#what-to-track-at-launch)
