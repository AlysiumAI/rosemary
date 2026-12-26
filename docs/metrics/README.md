# Rosemary metric guide

A booking code can disappear from the summary, turn up in search and still be copied incorrectly into a reply. Each step has its own score.

The benchmarks describe earlier builds on synthetic chats. The [SDK tests](../testing.md) check behavior separately. Local timings exclude model calls. App outcomes need measurements from your own users.

## Product KPIs

- [Summary retention](retention.md) — What survives 60 summary updates?
- [Search recovery](recovery.md) — Can search recover a detail the summary left out?
- [Full quote coverage](coverage.md) — Did the right messages reach the model?
- [Reworded questions and exact values](rewording.md) — How much does the user quote allowance help?
- [Keyword, embedding and hybrid retrieval](search-methods.md) — When does searching by meaning help?
- [Answer accuracy](answers.md) — Did the answer have the right meaning and format?
- [Corrections, withdrawals and instructions](changes.md) — Did the model apply the latest decision?
- [Missing facts and false abstentions](abstention.md) — Did the model know when to say it didn’t know?
- [Task completion](completion.md) — Did the entire task succeed?
- [Source accuracy and action safety](citations.md) — Was the answer supported and the action allowed?

## Performance KPIs

- [Turn preparation time](preparation.md) — How long does Rosemary take to build a request?
- [Compaction time and throughput](throughput.md) — How much background work fits in one second?
- [Startup, memory and package size](resources.md) — What does a cold worker load?
- [Long histories and oversized messages](limits.md) — What happens when a chat or a single message gets large?
- [Summary calls, time and saves](writer.md) — How many model calls does one summary take?
- [Input tokens per answer and peak request size](tokens.md) — How much context does an answer use?
- [Cost per answer, summary and successful task](cost.md) — What does one successful task cost?
- [Task duration and visible reply time](task-time.md) — How long does a user wait?
- [Ready rate and fallback](ready.md) — Could Rosemary prepare a request?
- [Event coverage](events.md) — Are calls missing from the metrics?
- [Compaction scheduling, saves and reuse](records.md) — Did a needed summary get saved and used?
- [Automatic lookup and verified tool results](lookup.md) — Did search run and return a verified passage?

## App outcomes

- [Completion without repetition](continuity.md) — Did returning users have to explain themselves again?
- [Corrections, retries and unfinished tasks](friction.md) — Where do users have to try again or give up?

[Benchmark tables and study limits](../performance.md) · [Measure your app](../events-and-metrics.md)
