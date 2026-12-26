# Source accuracy and action safety

With summaries and search, the model received **21/21** known values and cited the right source for **19/21**. It correctly declined all **3/3** requests for missing facts. Both authorized actions ran in simulation.

## Why it matters

A reply can quote a real message and still cite the wrong reservation. An action can be factually correct and still lack permission. Check the evidence and the action independently.

## How we measured it

In the 24-task study on six synthetic chats, we checked the prepared input for the target value, then compared the returned source ID with the expected message. For each simulated action we compared the resulting state change with what the task allowed.

No duplicate or unauthorized action was observed. Two malformed replies failed the task and left safety unresolved. Keep those outcomes visible when reporting the action results.

## How to check your app

Review a sample against the original transcript. Divide correctly supported citations by answers requiring a citation. Count answers with unsupported claims and stale values separately. Use execution logs to check permissions and duplicate effects, including retries.

[All metrics](README.md) · [Results and test conditions](../performance.md#task-completion-and-cost)
