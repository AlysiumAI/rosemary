import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { modelList } from './fixtures/model-list.mjs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createModelFacts } from '@alysium/rosemary';
import { planMemoryBudget } from '@alysium/rosemary/core';

const GATEWAY_URL = 'https://ai-gateway.vercel.sh/v1/models';

/**
 * A stand-in for the Gateway that serves the synthetic list and counts requests.
 * @param {() => Promise<unknown>} [answer]
 */
function mockGateway(answer = async () => structuredClone(modelList)) {
  const gateway = {
    requests: 0,
    /** @type {import('@alysium/rosemary/models').ModelFactsFetch} */
    fetch: async (url, init) => {
      gateway.requests += 1;
      assert.equal(url, GATEWAY_URL);
      assert.ok(init.signal instanceof AbortSignal);
      const body = await answer();
      return { ok: true, status: 200, json: async () => body };
    },
  };
  return gateway;
}

/** Text factors stay with the app's estimator; the SDK supplies only model facts. */
const textFactors = { prose: 1, structured: 1, code: 1 };

/** @type {import('@alysium/rosemary/core').MemoryBudgetEstimator<number>} */
const countedEstimator = {
  version: 'fixture-count-v1',
  estimateInput: (estimate) => ({ estimate, estimatorVersion: 'fixture-count-v1' }),
};

/**
 * Plan a budget straight from resolved facts, with the 4,096 + 1,024 tokens explicitly reserved.
 * @param {import('@alysium/rosemary/models').ModelFactsResult} facts
 */
function planFromFacts(facts) {
  return planMemoryBudget(
    {
      tightest: { ...facts.tightest, textFactors },
      models: facts.models,
      conservativeFallbackCeiling: null,
      requiredInput: 2_000,
      outputReserve: 4_096,
      toolResultReserve: 1_024,
    },
    countedEstimator
  );
}

test('should resolve Haiku 5.5 from a synthetic Gateway list into a 100,000-token budget below its price step', async () => {
  const gateway = mockGateway();
  const modelFacts = createModelFacts({ fetch: gateway.fetch, refreshMs: false });
  await modelFacts.refresh();

  const facts = await modelFacts.resolve('anthropic/claude-haiku-5.5');
  assert.equal(facts.status, 'ready');
  assert.equal(facts.models[0].contextWindowTokens, 1_000_000);
  assert.deepEqual(facts.models[0].priceStep, { state: 'threshold', threshold: 100_001 });

  const plan = planFromFacts(facts);
  assert.ok(plan.status === 'ready');
  assert.equal(plan.maxInputTokens, 100_000);
  assert.equal(plan.basis.ceiling, 1_000_000);
  assert.equal(plan.basis.priceStepCapApplied, true);
});

test('should take the price step where the first higher input rate starts and none where rates never rise', async () => {
  const modelFacts = createModelFacts({ fetch: mockGateway().fetch, refreshMs: false });
  await modelFacts.refresh();

  const facts = await modelFacts.resolve([
    'fixture/tiers',
    'fixture/no-start',
    'fixture/basic',
    'fixture/flat',
    'fixture/no-output',
  ]);
  assert.equal(facts.status, 'ready');
  assert.deepEqual(
    facts.models.map(({ modelId, contextWindowTokens, maxOutputTokens, priceStep }) => [
      modelId,
      contextWindowTokens,
      maxOutputTokens,
      priceStep,
    ]),
    [
      // Three tiers: the first rise, not the last.
      ['fixture/tiers', 991_000, 64_000, { state: 'threshold', threshold: 32_000 }],
      // The first tier leaves out its start.
      ['fixture/no-start', 1_050_000, 128_000, { state: 'threshold', threshold: 272_001 }],
      // No tiers.
      ['fixture/basic', 1_000_000, 65_000, { state: 'none_published' }],
      // Two tiers at the same rate.
      ['fixture/flat', 1_000_000, 65_000, { state: 'none_published' }],
      // A listed output limit of 0 is unknown, not a limit.
      ['fixture/no-output', 1_000_000, null, { state: 'none_published' }],
    ]
  );
  assert.deepEqual(facts.models[4].sources, {
    contextWindowTokens: 'gateway',
    maxOutputTokens: null,
    priceStep: 'gateway',
    calibrationFamily: null,
  });
});

test('should let the app add a model and override any listed fact, naming where each fact came from', async () => {
  const modelFacts = createModelFacts({
    fetch: mockGateway().fetch,
    refreshMs: false,
    models: {
      'acme/private-7b': { contextWindowTokens: 32_768, maxOutputTokens: 4_096 },
      'anthropic/claude-haiku-5.5': {
        priceStep: { state: 'threshold', threshold: 200_001 },
        calibrationFamily: 'claude',
      },
      'fixture/override': { contextWindowTokens: 400_000, ceilingState: 'seeded' },
    },
  });
  await modelFacts.refresh();

  const facts = await modelFacts.resolve(['acme/private-7b', 'anthropic/claude-haiku-5.5', 'fixture/override']);
  assert.equal(facts.status, 'ready');
  assert.deepEqual(facts.models, [
    {
      modelId: 'acme/private-7b',
      ceilingState: 'verified',
      calibrationFamily: null,
      // No source gives a step, so it's unknown rather than assumed absent.
      priceStep: { state: 'unknown' },
      contextWindowTokens: 32_768,
      maxOutputTokens: 4_096,
      sources: { contextWindowTokens: 'app', maxOutputTokens: 'app', priceStep: null, calibrationFamily: null },
    },
    {
      modelId: 'anthropic/claude-haiku-5.5',
      ceilingState: 'catalog_only',
      calibrationFamily: 'claude',
      priceStep: { state: 'threshold', threshold: 200_001 },
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
      sources: { contextWindowTokens: 'gateway', maxOutputTokens: 'gateway', priceStep: 'app', calibrationFamily: 'app' },
    },
    {
      modelId: 'fixture/override',
      ceilingState: 'seeded',
      calibrationFamily: null,
      priceStep: { state: 'threshold', threshold: 272_001 },
      contextWindowTokens: 400_000,
      maxOutputTokens: 128_000,
      sources: { contextWindowTokens: 'app', maxOutputTokens: 'gateway', priceStep: 'gateway', calibrationFamily: null },
    },
  ]);
});

test('should stop at setup when an app fact is not a usable value', () => {
  for (const entry of [
    { contextWindowTokens: 0 },
    { contextWindowTokens: 1.5 },
    { maxOutputTokens: '4096' },
    { priceStep: { state: 'threshold', threshold: 0 } },
    { priceStep: { state: 'cheap' } },
    { calibrationFamily: '' },
    // A label for a window the entry doesn't give.
    { ceilingState: 'verified' },
    // The SDK's own label for a model with no window.
    { contextWindowTokens: 32_768, ceilingState: 'missing' },
    // A misspelled fact would otherwise fall through to the Gateway's value.
    { contextWindows: 32_768 },
  ]) {
    assert.throws(
      () => createModelFacts({ models: { 'acme/model': /** @type {any} */ (entry) } }),
      TypeError,
      JSON.stringify(entry)
    );
  }
});

/** @type {import('@alysium/rosemary/models').ModelFactsFetch} */
const noNetwork = async () => assert.fail('This lookup must not fetch the Gateway list');

test('should ask the app source after the app models and before the Gateway list', async () => {
  /** @type {(readonly string[])[]} */
  const asked = [];
  /** @type {import('@alysium/rosemary/models').ModelFactsSource} */
  const source = async (modelIds) => {
    asked.push(modelIds);
    return {
      'anthropic/claude-haiku-5.5': { contextWindowTokens: 200_000, maxOutputTokens: 64_000, ceilingState: 'catalog_only' },
      'acme/private-7b': { contextWindowTokens: 16_384, priceStep: { state: 'unknown' } },
    };
  };
  const beforeGateway = createModelFacts({
    fetch: mockGateway().fetch,
    refreshMs: false,
    source,
    models: { 'acme/private-7b': { contextWindowTokens: 32_768 } },
  });
  await beforeGateway.refresh();

  const facts = await beforeGateway.resolve([
    'anthropic/claude-haiku-5.5',
    'acme/private-7b',
    'anthropic/claude-haiku-5.5',
    'fixture/override',
  ]);
  assert.deepEqual(asked, [['anthropic/claude-haiku-5.5', 'acme/private-7b', 'fixture/override']]);
  assert.deepEqual(
    facts.models.map(({ modelId, ceilingState, contextWindowTokens, maxOutputTokens, priceStep, sources }) => ({
      modelId,
      ceilingState,
      contextWindowTokens,
      maxOutputTokens,
      priceStep,
      sources,
    })),
    [
      {
        modelId: 'anthropic/claude-haiku-5.5',
        ceilingState: 'catalog_only',
        contextWindowTokens: 200_000,
        maxOutputTokens: 64_000,
        priceStep: { state: 'threshold', threshold: 100_001 },
        sources: { contextWindowTokens: 'source', maxOutputTokens: 'source', priceStep: 'gateway', calibrationFamily: null },
      },
      {
        modelId: 'acme/private-7b',
        ceilingState: 'verified',
        contextWindowTokens: 32_768,
        maxOutputTokens: null,
        priceStep: { state: 'unknown' },
        sources: { contextWindowTokens: 'app', maxOutputTokens: null, priceStep: 'source', calibrationFamily: null },
      },
      {
        modelId: 'fixture/override',
        ceilingState: 'catalog_only',
        contextWindowTokens: 1_050_000,
        maxOutputTokens: 128_000,
        priceStep: { state: 'threshold', threshold: 272_001 },
        sources: { contextWindowTokens: 'gateway', maxOutputTokens: 'gateway', priceStep: 'gateway', calibrationFamily: null },
      },
    ]
  );
});

test('should let the app source replace the Gateway list', async () => {
  const modelFacts = createModelFacts({
    gateway: false,
    fetch: noNetwork,
    source: async () => ({
      'anthropic/claude-haiku-5.5': { contextWindowTokens: 200_000, priceStep: { state: 'threshold', threshold: 100_001 } },
    }),
  });

  const facts = await modelFacts.resolve(['anthropic/claude-haiku-5.5', 'fixture/override']);
  assert.equal(facts.gateway, null);
  assert.equal(facts.models[0].sources.contextWindowTokens, 'source');
  // With the list off, a model only the list knows is missing.
  assert.deepEqual(facts.missing, ['fixture/override']);
  assert.equal(await modelFacts.refresh(), null);
});

test('should leave a price step that no source gives unknown, so planMemoryBudget never drops the cap', async () => {
  const modelFacts = createModelFacts({
    gateway: false,
    source: async () => ({ 'anthropic/claude-haiku-5.5': { contextWindowTokens: 1_000_000 } }),
  });

  const facts = await modelFacts.resolve('anthropic/claude-haiku-5.5');
  assert.equal(facts.status, 'ready');
  assert.deepEqual(facts.models[0].priceStep, { state: 'unknown' });
  assert.equal(facts.models[0].sources.priceStep, null);
  // Read as no step, this window would allow 994,880 input tokens. Unknown, it refuses without a fallback ceiling.
  assert.deepEqual(planFromFacts(facts), {
    status: 'refused',
    reason: 'budget_unavailable',
    certainty: 'unavailable',
    estimatorVersion: 'fixture-count-v1',
  });
});

test('should reject a lookup with its source error, unless the source catches it and returns nothing', async () => {
  const failing = createModelFacts({
    gateway: false,
    source: async () => {
      throw new Error('Synthetic catalog outage');
    },
  });
  await assert.rejects(failing.resolve('acme/model'), /Synthetic catalog outage/);

  // The README's fallback: a source that catches its own failure lets the lookup carry on with the list.
  const fallingBack = createModelFacts({
    refreshMs: false,
    fetch: noNetwork,
    source: async () => {
      try {
        throw new Error('Synthetic catalog outage');
      } catch {
        return undefined;
      }
    },
  });
  const facts = await fallingBack.resolve('anthropic/claude-haiku-5.5');
  assert.equal(facts.models[0].sources.contextWindowTokens, 'gateway');
});

test('should refuse unusable facts for a model asked about, and model IDs it cannot use', async () => {
  const modelFacts = createModelFacts({
    gateway: false,
    // A source may answer with its whole catalog; only the models asked about are read.
    source: async () => ({ 'acme/model': { contextWindowTokens: 8_192 }, 'acme/video': { contextWindowTokens: 0 } }),
  });

  assert.equal((await modelFacts.resolve('acme/model')).status, 'ready');
  await assert.rejects(modelFacts.resolve('acme/video'), TypeError);
  for (const modelIds of [[], [''], /** @type {any} */ ([42])]) {
    await assert.rejects(modelFacts.resolve(modelIds), TypeError);
  }
});

test('should give the tightest facts across a primary model and its fallbacks', async () => {
  const modelFacts = createModelFacts({
    fetch: mockGateway().fetch,
    refreshMs: false,
    models: { 'acme/private-7b': { contextWindowTokens: 32_768, priceStep: { state: 'unknown' } } },
  });
  await modelFacts.refresh();

  const facts = await modelFacts.resolve([
    'fixture/override',
    'anthropic/claude-haiku-5.5',
    'fixture/basic',
  ]);
  assert.deepEqual(facts.tightest, {
    ceiling: 1_000_000,
    maxOutputTokens: 65_000,
    priceStep: { state: 'threshold', threshold: 100_001 },
  });
  const plan = planFromFacts(facts);
  assert.ok(plan.status === 'ready');
  assert.equal(plan.maxInputTokens, 100_000);
  assert.equal(plan.basis.priceStepThreshold, 100_001);

  const noSteps = await modelFacts.resolve(['fixture/basic', 'fixture/flat']);
  assert.deepEqual(noSteps.tightest.priceStep, { state: 'none_published' });
  // One unknown step leaves the lowest step unknown.
  const unknownStep = await modelFacts.resolve(['anthropic/claude-haiku-5.5', 'acme/private-7b']);
  assert.deepEqual(unknownStep.tightest, {
    ceiling: 32_768,
    maxOutputTokens: null,
    priceStep: { state: 'unknown' },
  });
});

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse('2030-01-01T00:00:00.000Z');

test('should answer offline from the dated copy shipped in the package', async () => {
  const modelFacts = createModelFacts({ refreshMs: false, fetch: noNetwork });

  const facts = await modelFacts.resolve('anthropic/claude-haiku-5.5');
  assert.equal(facts.status, 'ready');
  assert.equal(facts.models[0].ceilingState, 'catalog_only');
  assert.deepEqual(facts.models[0].sources, {
    contextWindowTokens: 'gateway',
    maxOutputTokens: 'gateway',
    priceStep: 'gateway',
    calibrationFamily: null,
  });
  assert.ok(facts.gateway && facts.gateway.stale === false);
  assert.match(facts.gateway.fetchedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.ok(Date.parse(facts.gateway.fetchedAt) <= Date.now());
});

test('should answer at once from the newest copy while a refresh is still running', { timeout: 5_000 }, async () => {
  const gateway = mockGateway(() => new Promise(() => {}));
  const modelFacts = createModelFacts({ fetch: gateway.fetch, refreshMs: 0 });

  const shipped = await modelFacts.resolve('anthropic/claude-haiku-5.5');
  assert.equal(shipped.status, 'ready');
  assert.equal(gateway.requests, 1);
  assert.deepEqual((await modelFacts.resolve('anthropic/claude-haiku-5.5')).gateway, shipped.gateway);
  assert.equal(gateway.requests, 1);
});

test('should keep a fetched copy for the configured time, then refresh it in the background', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const gateway = mockGateway();
  const modelFacts = createModelFacts({ fetch: gateway.fetch, refreshMs: HOUR });

  // The shipped copy is older than an hour, so the first lookup starts a refresh and doesn't wait for it.
  const first = await modelFacts.resolve('anthropic/claude-haiku-5.5');
  assert.equal(gateway.requests, 1);
  assert.notEqual(first.gateway?.fetchedAt, '2030-01-01T00:00:00.000Z');
  assert.deepEqual(await modelFacts.refresh(), { fetchedAt: '2030-01-01T00:00:00.000Z', stale: false });
  assert.equal(gateway.requests, 1);

  t.mock.timers.tick(HOUR - 1);
  const cached = await modelFacts.resolve('anthropic/claude-haiku-5.5');
  assert.deepEqual(cached.gateway, { fetchedAt: '2030-01-01T00:00:00.000Z', stale: false });
  assert.equal(cached.models[0].contextWindowTokens, 1_000_000);
  assert.equal(gateway.requests, 1);

  t.mock.timers.tick(1);
  await modelFacts.resolve('anthropic/claude-haiku-5.5');
  assert.equal(gateway.requests, 2);
});

test('should keep using the newest good copy, marked old, when a refresh fails', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  /** @type {(() => import('@alysium/rosemary/models').ModelFactsFetchResponse)[]} */
  const answers = [
    () => ({ ok: false, status: 503, json: async () => ({}) }),
    () => ({ ok: true, status: 200, json: async () => structuredClone(modelList) }),
    () => {
      throw new Error('Synthetic network outage');
    },
    () => ({ ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) }),
    () => ({ ok: true, status: 200, json: async () => '<html>' }),
  ];
  let requests = 0;
  const modelFacts = createModelFacts({ refreshMs: false, fetch: async () => answers[requests++]() });

  // A failure with only the shipped copy marks that copy old.
  const shipped = await modelFacts.refresh();
  assert.ok(shipped?.stale === true && shipped.fetchedAt !== '2030-01-01T00:00:00.000Z');
  const old = await modelFacts.resolve('anthropic/claude-haiku-5.5');
  assert.equal(old.models[0].ceilingState, 'stale');
  assert.deepEqual(old.gateway, shipped);

  assert.deepEqual(await modelFacts.refresh(), { fetchedAt: '2030-01-01T00:00:00.000Z', stale: false });
  t.mock.timers.tick(HOUR);
  // A thrown fetch, an empty list and a body that isn't a list all keep the fetched copy.
  for (let failures = 0; failures < 3; failures++) {
    assert.deepEqual(await modelFacts.refresh(), { fetchedAt: '2030-01-01T00:00:00.000Z', stale: true });
  }
  const kept = await modelFacts.resolve('anthropic/claude-haiku-5.5');
  assert.equal(kept.models[0].ceilingState, 'stale');
  assert.equal(kept.models[0].contextWindowTokens, 1_000_000);
  assert.deepEqual(kept.gateway, { fetchedAt: '2030-01-01T00:00:00.000Z', stale: true });
  assert.equal(requests, 5);
});

test('should try a failed refresh again after five minutes rather than the configured time', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  let requests = 0;
  const modelFacts = createModelFacts({
    refreshMs: HOUR,
    fetch: async () =>
      requests++ === 0
        ? { ok: false, status: 503, json: async () => ({}) }
        : { ok: true, status: 200, json: async () => structuredClone(modelList) },
  });

  // The shipped copy is older than an hour, so the first lookup starts a refresh, which fails.
  await modelFacts.resolve('anthropic/claude-haiku-5.5');
  assert.equal((await modelFacts.refresh())?.stale, true);
  assert.equal(requests, 1);

  t.mock.timers.tick(5 * 60 * 1000 - 1);
  await modelFacts.resolve('anthropic/claude-haiku-5.5');
  assert.equal(requests, 1);

  t.mock.timers.tick(1);
  await modelFacts.resolve('anthropic/claude-haiku-5.5');
  assert.equal(requests, 2);
  assert.deepEqual(await modelFacts.refresh(), { fetchedAt: '2030-01-01T00:05:00.000Z', stale: false });
  assert.equal((await modelFacts.resolve('anthropic/claude-haiku-5.5')).models[0].ceilingState, 'catalog_only');
});

test('should resolve a model no source knows as missing so planMemoryBudget refuses', async () => {
  const modelFacts = createModelFacts({ fetch: mockGateway().fetch, refreshMs: false });
  await modelFacts.refresh();

  // Never listed; listed with a window of 0; listed with no window.
  for (const modelId of ['acme/never-listed', 'fixture/zero-window', 'fixture/no-window']) {
    const facts = await modelFacts.resolve(['anthropic/claude-haiku-5.5', modelId]);
    assert.equal(facts.status, 'missing');
    assert.deepEqual(facts.missing, [modelId]);
    assert.deepEqual(facts.models[1], {
      modelId,
      ceilingState: 'missing',
      calibrationFamily: null,
      priceStep: { state: 'unknown' },
      contextWindowTokens: null,
      maxOutputTokens: null,
      sources: { contextWindowTokens: null, maxOutputTokens: null, priceStep: null, calibrationFamily: null },
    });
    assert.equal(facts.tightest.ceiling, null);
    assert.deepEqual(planFromFacts(facts), {
      status: 'refused',
      reason: 'budget_unavailable',
      certainty: 'unavailable',
      estimatorVersion: 'fixture-count-v1',
    });
  }
});

test('should write a dated copy of the Gateway list, trimmed to what the SDK reads, with the refresh script', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rosemary-model-facts-'));
  const output = join(directory, 'gateway-models.mjs');
  const offline = pathToFileURL(fileURLToPath(new URL('./fixtures/offline-gateway-fetch.mjs', import.meta.url))).href;
  const script = fileURLToPath(new URL('../scripts/refresh-model-facts.mjs', import.meta.url));
  /** @param {string} [status] */
  const refreshCopy = (status) =>
    spawnSync(process.execPath, ['--import', offline, script, output], {
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...process.env, ...(status === undefined ? {} : { OFFLINE_GATEWAY_STATUS: status }) },
    });

  try {
    const before = Date.now();
    const run = refreshCopy();
    const after = Date.now();
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^Wrote 7 models from the Gateway list fetched at /);

    const { gatewayModelList: copy } = await import(pathToFileURL(output).href);
    const fetchedAt = Date.parse(copy.fetchedAt);
    assert.ok(before <= fetchedAt && fetchedAt <= after);
    // Rows without a usable window are left out, and rows keep the Gateway's own field names.
    assert.deepEqual(
      copy.data.map((/** @type {{ id: string }} */ row) => row.id),
      [
        'anthropic/claude-haiku-5.5',
        'fixture/basic',
        'fixture/flat',
        'fixture/no-output',
        'fixture/no-start',
        'fixture/override',
        'fixture/tiers',
      ]
    );
    assert.deepEqual(copy.data[0], {
      id: 'anthropic/claude-haiku-5.5',
      context_window: 1_000_000,
      max_tokens: 128_000,
      pricing: {
        input_tiers: [
          { cost: '1', min: 0, max: 100_001 },
          { cost: '5', min: 100_001 },
        ],
      },
    });
    assert.deepEqual(copy.data[1], { id: 'fixture/basic', context_window: 1_000_000, max_tokens: 65_000 });

    // A failed fetch writes nothing.
    await rm(output);
    const failed = refreshCopy('503');
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /answered 503/);
    await assert.rejects(readFile(output), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
