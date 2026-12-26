# Model facts

Rosemary looks up the context window for your `model` ID before preparing a turn. If you see `model_unavailable`, check the ID first. For a private model, [provide its limits](#add-a-model).

The package includes selected fields for 378 model IDs from [Vercel AI Gateway’s public model list](https://ai-gateway.vercel.sh/v1/models). The [snapshot](../src/models/gateway-models.mjs) was fetched on December 16, 2026 at 21:07:14 UTC. You can [disable background updates](#turn-off-the-refresh) for offline use.

The window determines the [input limit](how-it-works.md#the-hard-limit). Rosemary reports the [price step](#the-price-step) but only applies it automatically to [original user messages](compaction.md#original-user-messages) in a record. Check `maxOutputTokens` against your provider's output limit yourself.

## Where facts come from

`createModelFacts()` returns a resolver. A lookup is a call to its `resolve()`, which takes each fact from the first source that gives it:

| Order | Option | What it is | Named in `sources` |
| --- | --- | --- | --- |
| 1 | `models` | The entries you pass to `createModelFacts` | `'app'` |
| 2 | `source` | Your own async function from model IDs to facts | `'source'` |
| 3 | `gateway` | The AI Gateway's model list, on by default | `'gateway'` |

An entry can leave a fact out to take it from the next source. Each model's `sources` says where each of its facts came from, or `null` when no source gave it. The [API reference](api-reference.md#createmodelfacts) lists every option and result field.

A lookup's result holds one entry per requested model and the copy of the list it used:

```js
import { createModelFacts } from '@alysium/rosemary';

const models = createModelFacts();
const facts = await models.resolve('anthropic/claude-haiku-5.5');
const [haiku] = facts.models;
haiku.contextWindowTokens; // 1_000_000
haiku.sources.contextWindowTokens; // 'gateway'
facts.gateway.stale; // false
```

Rosemary never guesses a window. When no source gives one, the model is missing. Its turns are refused as `model_unavailable`, and `compact()` fails with the same reason.

## Add a model

Rosemary refuses every turn for a model the AI Gateway's model list doesn't know, such as a private one. Give its facts in the `models` option of `createModelFacts`. Then pass the resolver to `createChatMemory`, also as `models`:

```js
import { createChatMemory, createModelFacts } from '@alysium/rosemary';

const models = createModelFacts({
  models: {
    'acme/private-7b': { contextWindowTokens: 32_768, maxOutputTokens: 4_096, priceStep: { state: 'none_published' } },
  },
});
const memory = createChatMemory({ model: 'acme/private-7b', models, store, generate, searchIndex });
```

`store`, `generate` and `searchIndex` are your app's parts from the [AI SDK guide](ai-sdk.md#what-your-app-supplies).

- Give `priceStep: { state: 'none_published' }` for a model you add that has no price step. Otherwise the step is `{ state: 'unknown' }`, which [`planMemoryBudget`](low-level-apis.md#budget-planning) refuses without a `conservativeFallbackCeiling`.
- `createModelFacts` throws a `TypeError` for a fact it can't use, such as a window of 0.

## Use your own source

Use a `source` to look facts up while your app runs, such as from your own database. It takes the requested model IDs and returns their facts, keyed by model ID. Rosemary calls it on every lookup, at most once per turn or `compact()` call. Rosemary waits for it with no time limit, so a slow source delays every turn.

```js
import { createModelFacts } from '@alysium/rosemary';

const models = createModelFacts({
  async source(modelIds) {
    try {
      return await loadModelFacts(modelIds); // your app's own lookup
    } catch {
      return undefined; // fall back to the Gateway list
    }
  },
});
```

- A source that throws makes `resolve()` reject with its error. A fact Rosemary can't use makes it reject with a `TypeError`. Either way, a memory refuses the turn, or fails `compact()`, as `model_unavailable`.
- To fall back to the AI Gateway's model list instead, catch inside the source and return `undefined`, as above.
- A source can return more models than were asked for. Rosemary reads only the requested ones.

## The background refresh

Rosemary's only network call is the refresh of the AI Gateway's model list, in the background or when you call [`refresh()`](#turn-off-the-refresh). The refresh is a `GET` of `https://ai-gateway.vercel.sh/v1/models` with no key and no body, and it calls no model. It times out after 10 seconds. Model calls, record reads and writes, searches and token counts go through functions you pass in.

- A lookup never waits for the refresh. Once the copy is `refreshMs` old, a lookup starts a refresh in the background. Each lookup answers from the newest copy Rosemary holds. `refreshMs` defaults to 24 hours.
- When a refresh fails or returns an unusable list, Rosemary keeps the newest good copy, marked stale. Windows from it get `ceilingState: 'stale'`, and the result's `gateway.stale` is `true`. `gateway.fetchedAt` says when that copy was fetched. The next lookup after 5 minutes tries again, or after `refreshMs` if that's shorter.
- A refreshed list replaces the copy whole. A model the AI Gateway stops listing then resolves as missing, so add it with `models` if you still use it.

> [!WARNING]
> Create one resolver with `createModelFacts()` and pass it to every memory. Each new resolver starts from the package's copy. Its first lookup fetches the list once that copy is a day old. A memory without `models` makes its own resolver. So a resolver or a memory per request fetches the list on every request.

## Turn off the refresh

Pass `refreshMs: false` to stop automatic refreshes, for example in an offline app:

```js
import { createChatMemory, createModelFacts } from '@alysium/rosemary';

const models = createModelFacts({ refreshMs: false });
const memory = createChatMemory({ model: 'anthropic/claude-haiku-5.5', models, store, generate, searchIndex });
```

Lookups then answer from the package's copy until you call `refresh()`.

- `models.refresh()` fetches the list now, as in `waitUntil(models.refresh())`. It never rejects, and it resolves to the copy's `{ fetchedAt, stale }`.
- `gateway: false` drops the list and leaves only your `models` and `source`. Rosemary then makes no network call, and `refresh()` resolves to `null`.
- `fetch` replaces the global `fetch` for the list, such as one that serves a recorded list in tests. Rosemary calls it as `fetch(url, { signal })` and reads `ok`, `status` and `json()`.

## The price step

The price step is the input size, in tokens, where a model's listed input rate first rises. For a model on the AI Gateway's model list, Rosemary reads it from the list's `pricing.input_tiers`. In the copy the package ships, fetched December 16, 2026, the step for `anthropic/claude-haiku-5.5` is at 100,001 input tokens. Rosemary reads the tiers only for the step and exposes no prices.

| `priceStep` | Meaning |
| --- | --- |
| `{ state: 'threshold', threshold }` | A higher input rate starts at `threshold` input tokens. |
| `{ state: 'none_published' }` | The list shows no higher rate, or an entry in `models` or `source` says so. |
| `{ state: 'unknown' }` | No source gives a step, the list's tiers can't be read, or an entry in `models` or `source` says so. |

To keep turns under the step, see [Token counting](token-counting.md#staying-under-a-price-step).

## How far to trust a window

Each model's `ceilingState` says where its window came from:

| `ceilingState` | Meaning |
| --- | --- |
| `'verified'` | You gave it, in `models` or `source`. |
| `'catalog_only'` | From the AI Gateway's model list. |
| `'stale'` | From an old copy of the list, after a refresh failed. |
| `'missing'` | No source gave one. |

To label a window you give, set `ceilingState` in the same entry: `'verified'`, `'catalog_only'`, `'seeded'`, `'stale'` or `'inactive'`. Default: `'verified'`. `'seeded'` and `'inactive'` appear only when you give them.

Only [strict input planning](token-counting.md#strict-input-planning) reads `ceilingState`, and it needs `'verified'`. So give the window yourself to use it. A strict turn also uses its route's `priceStep` instead of the model facts' step.
