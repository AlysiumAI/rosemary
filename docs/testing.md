# Testing

Run the example that matches your setup, then check that your store handles concurrent writes and revoked access.

## Run the offline examples

After [installing Rosemary](getting-started.md), run the full example from your app directory. It checks that a later turn uses the saved meeting details and that automatic lookup and the search tool both find the flyer headline.

```sh
node node_modules/@alysium/rosemary/examples/standard.mjs
```

```text
Saved a record covering messages 1-4 of 6. Kept messages 5-6 in full.
Reused from the record: Let's meet at the north gate at 8 pm on Friday.
Found automatically and verified by search (message 2): “Follow the Moon Through Otter Park”
```

The examples use fictional data and need no provider key. To try another example, replace `standard.mjs` with a filename from the table.

| File | What to look for |
| --- | --- |
| [`quickstart.mjs`](../examples/quickstart.mjs) | A meeting time, packing advice and a quote containing booking code `R-17`. |
| [`recent.mjs`](../examples/recent.mjs) | A ready turn with the Lisbon itinerary and its follow-up question. |
| [`compaction.mjs`](../examples/compaction.mjs) | A saved record covering four messages, followed by the turn that uses it. |
| [`search.mjs`](../examples/search.mjs) | A verified quote of the flyer headline from message 2. |
| [`standard.mjs`](../examples/standard.mjs) | A record, the last exchange in full and the same headline from both searches. |
| [`transport.mjs`](../examples/transport.mjs) | A request checked against an input budget. |
| [`anthropic/run.mjs`](../examples/anthropic/run.mjs) | An empty reply and a second attempt with a reserved budget. |
| [`spending/run.mjs`](../examples/spending/run.mjs) | A shared spending ledger across processes. |

To disable the [background model list refresh](model-facts.md#the-background-refresh) in your own tests, pass `models: createModelFacts({ refreshMs: false })` to `createChatMemory()`.

## Check your record store

Compaction depends on rules that your record store, and your lock if you pass one, must keep. If the store's save ignores `expectedCoveredThrough`, an old job's record can replace a newer one. If it still saves after a chat is deleted, a running job can bring the record back.

Run `testRecordStore()` in your test suite to check three rules.

1. A save succeeds only if nothing else was saved since the job started. Otherwise it's refused as stale.
2. Only one compaction runs per chat at a time. The lock's `reserve` gives a lease when no job holds the chat, including after `release`, and answers `null` while one does. Two jobs that ask at once can't both get a lease.
3. Nothing loads or saves once the chat is deleted or its access is revoked.

Supply a function that creates a fresh chat and returns its ID, your store and a `revoke()` function.

```js
import { test } from 'node:test';
import { testRecordStore } from '@alysium/rosemary';
import { createTestChat, deleteChat, store } from './records.mjs'; // your record store and test helpers

test('the record store keeps the rules compaction relies on', () =>
  testRecordStore(async () => {
    const conversationId = await createTestChat();
    return { conversationId, store, revoke: () => deleteChat(conversationId) };
  }));
```

`testRecordStore()` calls your function once per rule, so each call must return a new chat with nothing saved. Make `revoke()` end access to that chat the way your app does. Run `testRecordStore()` once for each way your app ends access, such as deleting the chat or revoking its access.

Return `lock` as well if you pass one to `createChatMemory()`. Otherwise rule 2 checks the [default lock](settings.md#lock). The [API reference](api-reference.md#testrecordstore) lists each field's type for the `store` form.

For a `/core` pipeline, return `{ conversationId, checkpoints, scheduler, revoke }` as a `RecordStoreUnderTest`. Its `checkpoints` [port](low-level-apis.md#core) has `load` and `install`, and its `scheduler` has `reserve` and `release`. The [in-memory host](#test-with-the-in-memory-host) passes every check in this form.

Rule 3 covers jobs already running at `revoke()` and jobs that start later. After `revoke()`, `get` must answer `null` and `save` must answer `false`. Either may throw instead.

`testRecordStore()` checks that each saved record loads back unchanged, with the same `coveredThrough` number. Its test records hold about 5,000 characters, or 6,720 UTF-8 bytes. They include surrounding whitespace and characters of 2, 3 and 4 bytes.

A store that trims, truncates or re-encodes text fails. So does a store that reads `coveredThrough` back as a string, such as from a `bigint` column.

`testRecordStore()` resolves when the store passes. Otherwise it rejects with an error naming the first failed check. If a check stops on an error your store threw, that error is the rejection's `cause`.

For example, ignoring `expectedCoveredThrough` causes the first check to fail.

```text
Record store failed rule 1: a save succeeds only if nothing else was saved since the job started; otherwise it is refused as stale. A save from coveredThrough 0 to 4 answered true after another save had moved the chat to 2.
```

### Stores with history revisions

When `store` has `getHistoryRevision`, return `revise()` as well. It edits the chat, rotating its history revision and invalidating its record. `testRecordStore()` then checks rule 1 across an edit.

- After `revise()`, the revision changes and `get` answers `null`.
- A save with the old revision, or without `expectedHistoryRevision`, answers `false`.
- When the same save from the new revision runs twice at once, one answers `true` and the other `false`.

Rule 3 also requires `getHistoryRevision` to answer `null` or throw after `revoke()`. [History revisions](compaction.md#history-revisions) describes the contract.

## Test with the in-memory host

`createInMemoryHost(conversationId, writer)` returns a host that serves one synthetic chat and refuses calls for any other. It keeps the chat's record, lease and charges in memory. Like the `/core` planners, it calls a saved record a checkpoint.

```js
import assert from 'node:assert/strict';
import { prepareMemoryCheckpoint } from '@alysium/rosemary/core';
import { createInMemoryHost } from '@alysium/rosemary/testing';

// A stand-in for the summary call: it returns the record and the tokens it used.
const host = createInMemoryHost('trip', {
  write: async () => ({ status: 'written', record: 'The user plans two days in Lisbon.', usage: { inputTokens: 10, outputTokens: 2 } }),
});
const fold = {
  conversationId: 'trip',
  modelId: 'fixture/summary',
  expectedCoveredThrough: 0,
  history: [
    { sequence: 1, user: 'Plan two days in Lisbon.', assistant: 'Day one: Alfama. Day two: Belém.' },
    { sequence: 2, user: 'Swap the days.', assistant: 'Day one: Belém. Day two: Alfama.' },
  ],
};

assert.deepEqual(await prepareMemoryCheckpoint(fold, host), { status: 'installed', checkpointId: 'checkpoint-2' });
assert.deepEqual(host.charges(), [{ inputTokens: 10, outputTokens: 2 }]);

host.revoke();
assert.deepEqual(await host.checkpoints.load('trip', 'checkpoint-2'), { status: 'revoked' });
```

Use these members to inspect the result and simulate revoked access.

| Member | What it does |
| --- | --- |
| `checkpoints` | `install` saves a record only under the current lease, from the current `coveredThrough` to a higher one. Otherwise it answers `stale`. `load` answers `missing` before the first install, and `stale` for an ID that isn't the current record's. |
| `scheduler` | `reserve` grants one lease at a time, and `release` frees it. |
| `admissionAndCharge` | `admit` allows a summary call only under the current lease. Each lease's admission accepts one `charge` before the lease is released, and any other charge throws. |
| `writer` | The `writer` you passed, your stand-in for the summary call. `prepareMemoryCheckpoint()` calls it once per fold. |
| `revoke()` | Ends access. The record is gone, `load` and `install` answer `revoked`, and `admit` answers `null`. |
| `charges()` | Returns the usage charged so far. |

The first four are the ports [`prepareMemoryCheckpoint()`](low-level-apis.md#checkpoints) takes. Your own host's ports must make the same checks.

To plan a turn from the installed record, call [`planMemoryTurn()`](low-level-apis.md#turn-planning) on a turn with `mode: 'compaction'` and `checkpointId: 'checkpoint-2'`. Pass `{ estimator, checkpoints: host.checkpoints }` as its ports. After `host.revoke()`, the same turn plans with `mode: 'fallback'` and `fallbackReason: 'checkpoint_revoked'`.

> [!WARNING]
> Semantic versioning covers `testRecordStore()` wherever you import it from. `createInMemoryHost()` comes only from a subpath, so it can change incompatibly in a minor release. See [Versioning](../VERSIONING.md).

## What Rosemary's checks cover

Scripted tests exercise message selection, record storage, search and tool calls. The AI SDK checks use mock models to verify that instructions reach both the chat and summary calls. See [Performance](performance.md) for measurements with live models.

Test your own [workflow](ai-sdk.md#run-in-a-workflow) end to end. Start a new message while the previous summary is running. Confirm that the reply can finish, that search can read your index, and that a later turn uses the saved record.
