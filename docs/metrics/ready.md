# Ready rate and fallback

In a scripted chat, **12/12 turns** returned `ready`, including one with an index failure. A separate oversized request returned `refused`.

## Why it matters

A ready turn gives the app a request it can send to the model. A search failure may leave out context while the rest of the request still fits. Checking only the ready rate can hide a broken index.

## How we measured it

Two clean installs replayed the same 12-turn script. The counts above describe one replay. We checked the returned status on every call, then tested refusal separately. These scenarios exercise known outcomes. They give no estimate of production reliability.

## How to measure your app

Divide `ready` outcomes by all observed `prepareTurn` attempts, including `refused` and `error`. Report the refusal and error shares separately, grouped by reason and history size.

To track degraded service, count ready turns with a failed search, failed token count or unused record using `onEvent` in your app. Count a turn once per reason even if it emits multiple events. Divide by ready turns. The optional metrics adapter leaves those failure events out.

[All metrics](README.md) · [Results and test conditions](../performance.md#what-to-track-at-launch)
