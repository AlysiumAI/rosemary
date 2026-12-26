# Compaction scheduling, saves and reuse

One of 12 ready turns needed compaction. The app scheduled **1/1** due job and it saved a summary. **4/4** later turns used that summary, or **4/12** across the whole chat.

## Why it matters

A missing summary can mean the app never scheduled work, the writer failed or a later turn could not use the record. Each rate points to a different place to look.

## How we measured it

In one scripted replay, turn eight made the summary due. One job called the writer twice and advanced the saved record twice. A separate simulated writer failure saved nothing. The script reported no writer token totals.

## How to measure your app

- **Due rate** divides ready turns with `record_due` set to true by ready turns reporting the field.
- **Scheduling rate** divides due turns with a queued job by all due turns. Track unscheduled work and time from enqueue to start in your scheduler.
- **Save rate** divides `saved` results by all `compact` attempts. Separate `skipped`, `busy`, `stale`, `failed` and errors. An early save may survive a later failure or a stale result.
- **Reuse rate** divides ready turns with `record_reused` set to true by ready turns reporting it. To measure reuse after a save, restrict both counts to those later turns.

[All metrics](README.md) · [Results and test conditions](../performance.md#what-to-track-at-launch)
