# Long histories and oversized messages

Without a usable summary, planning took about **1.5 seconds of CPU time for 10,001 short messages** and **7.5 seconds for 20,001** in one app diagnostic.

## Why it matters

A chat with many short messages and a chat with one huge paste stress different parts of the SDK. Repeated counting can slow preparation. A single message can exceed the summary writer’s input budget.

## How we measured it

The app test used a large context window on a busy desktop. It measured processor time as the planner added older messages and recounted the selection. The smaller histories took about 0.06 seconds for 1,001 messages and 0.6 seconds for 5,001. These are individual observations. The 4.48 ms preparation benchmark used a saved summary and a different workload.

In a separate local test on an earlier build, a **48,000-byte** paste fit across three saves. A **200,004-byte** message exceeded the writer’s budget. Rosemary preserved earlier progress, stopped before sending that message to the writer and still served a search. Rosemary v1 can process a long exchange in its own summary call. With the default settings, a single first user message can contain up to **967,479 bytes of JSON-escaped text**. A previous record, tool framing or other reply content can reduce the available space. See [how the writer budgets a long exchange](../limits.md#the-largest-message-one-fold-takes).

[All metrics](README.md) · [Results and test conditions](../performance.md#turn-preparation)
