import assert from 'node:assert/strict';
import { test } from 'node:test';

import { testRecordStore } from '@alysium/rosemary';
import { createInMemoryHost } from '@alysium/rosemary/testing';

/** @typedef {import('@alysium/rosemary/core').Checkpoint} Checkpoint */
/** @typedef {import('@alysium/rosemary/testing').InMemoryHost} InMemoryHost */
/** @typedef {import('@alysium/rosemary').MemoryStoreUnderTest} MemoryStoreUnderTest */
/** @typedef {import('@alysium/rosemary').RecordStoreUnderTest} RecordStoreUnderTest */

/** @type {import('@alysium/rosemary/core').WriterPort} */
const writer = { write: async () => assert.fail('The store test kit never writes a record.') };

let chats = 0;

/**
 * A fresh chat on the in-memory host, with any of its parts replaced.
 * @param {(host: InMemoryHost, conversationId: string) => Partial<RecordStoreUnderTest>} [change]
 * @returns {RecordStoreUnderTest}
 */
function chat(change = () => ({})) {
  const conversationId = `kit-chat-${++chats}`;
  const host = createInMemoryHost(conversationId, writer);
  return {
    conversationId,
    checkpoints: host.checkpoints,
    scheduler: host.scheduler,
    revoke: host.revoke,
    ...change(host, conversationId),
  };
}

/**
 * A small store of its own, beside the in-memory host's scheduler. A `conditional` store checks
 * expectedCoveredThrough; in a `guarded` one, revoke() ends access rather than only clearing the record.
 * @param {{ conditional: boolean, guarded: boolean }} options
 */
function ownStore({ conditional, guarded }) {
  /** @type {Checkpoint | undefined} */
  let saved;
  let revoked = false;
  return chat(() => ({
    checkpoints: {
      async load(_, checkpointId) {
        if (revoked && guarded) return { status: 'revoked' };
        return saved?.id === checkpointId ? { status: 'ready', checkpoint: { ...saved } } : { status: 'missing' };
      },
      async install({ expectedCoveredThrough, coveredThrough, record }) {
        if (revoked && guarded) return { status: 'revoked' };
        if (conditional && expectedCoveredThrough !== (saved?.coveredThrough ?? 0)) return { status: 'stale' };
        saved = { id: `own-${coveredThrough}`, coveredThrough, record };
        return { status: 'installed', checkpointId: saved.id };
      },
    },
    revoke() {
      revoked = true;
      saved = undefined;
    },
  }));
}

/**
 * The in-memory host's chat, whose saved records load back changed.
 * @param {(checkpoint: Checkpoint) => Checkpoint} change
 */
function loadsBackChanged(change) {
  return chat((host) => ({
    checkpoints: {
      ...host.checkpoints,
      async load(conversationId, checkpointId) {
        const loaded = await host.checkpoints.load(conversationId, checkpointId);
        return loaded.status === 'ready' ? { ...loaded, checkpoint: change(loaded.checkpoint) } : loaded;
      },
    },
  }));
}

test('should pass the in-memory host, whose saved records load back unchanged', async () => {
  assert.equal(await testRecordStore(() => chat()), undefined);
});

test('should pass a second store that keeps the rules its own way', async () => {
  assert.equal(await testRecordStore(() => ownStore({ conditional: true, guarded: true })), undefined);
});

test('should pass a store that throws instead of answering once access ends', async () => {
  const createStore = () => chat((host) => {
    let ended = false;
    const notFound = async () => {
      throw new Error('Chat not found');
    };
    return {
      checkpoints: {
        load: (conversationId, checkpointId) => (ended ? notFound() : host.checkpoints.load(conversationId, checkpointId)),
        install: (candidate) => (ended ? notFound() : host.checkpoints.install(candidate)),
      },
      scheduler: {
        reserve: (conversationId) => (ended ? notFound() : host.scheduler.reserve(conversationId)),
        release: (leaseId) => (ended ? notFound() : host.scheduler.release(leaseId)),
      },
      revoke() {
        ended = true;
      },
    };
  });

  assert.equal(await testRecordStore(createStore), undefined);
});

test('should pass a scheduler that refuses both of two jobs that ask at the same time', async () => {
  // Like two conflicting serializable transactions, which can both abort.
  const createStore = () => chat((host) => {
    let asking = 0;
    return {
      scheduler: {
        async reserve(conversationId) {
          asking += 1;
          await Promise.resolve();
          const conflict = asking > 1;
          await Promise.resolve();
          asking -= 1;
          return conflict ? null : host.scheduler.reserve(conversationId);
        },
        release: host.scheduler.release,
      },
    };
  });

  assert.equal(await testRecordStore(createStore), undefined);
});

/** @type {['rule 1' | 'rule 2' | 'rule 3' | 'the round trip', string, () => RecordStoreUnderTest][]} */
const brokenStores = [
  ['rule 1', 'saves without checking expectedCoveredThrough', () => ownStore({ conditional: false, guarded: true })],
  ['rule 1', 'refuses every save after the first', () => chat((host) => {
    let saves = 0;
    return {
      checkpoints: {
        ...host.checkpoints,
        install: async (candidate) => (++saves > 1 ? { status: 'stale' } : host.checkpoints.install(candidate)),
      },
    };
  })],
  ['rule 2', 'grants a second lease while the first is live', () => chat((host) => ({
    scheduler: {
      ...host.scheduler,
      reserve: async (conversationId) => (await host.scheduler.reserve(conversationId)) ?? 'second-lease',
    },
  }))],
  ['rule 2', 'checks for a live lease and grants one in two steps', () => chat(() => {
    /** @type {string | null} */
    let live = null;
    let leases = 0;
    return {
      scheduler: {
        async reserve() {
          if ((await Promise.resolve(live)) !== null) return null;
          live = `lease-${++leases}`;
          return live;
        },
        async release(leaseId) {
          if (leaseId === live) live = null;
        },
      },
    };
  })],
  ['rule 2', 'holds its lock only while reserve runs', () => chat(() => {
    let reserving = false;
    let leases = 0;
    return {
      scheduler: {
        async reserve() {
          if (reserving) return null;
          reserving = true;
          try {
            return await Promise.resolve(`lease-${++leases}`);
          } finally {
            reserving = false;
          }
        },
        async release() {},
      },
    };
  })],
  ['rule 2', 'never grants a lease', () => chat((host) => ({ scheduler: { ...host.scheduler, reserve: async () => null } }))],
  ['rule 2', 'keeps a released lease', () => chat((host) => ({ scheduler: { ...host.scheduler, release: async () => {} } }))],
  ['rule 3', 'still loads after revoke()', () => chat((host) => {
    let revoked = false;
    return {
      checkpoints: {
        load: host.checkpoints.load,
        install: async (candidate) => (revoked ? { status: 'revoked' } : host.checkpoints.install(candidate)),
      },
      revoke() {
        revoked = true;
      },
    };
  })],
  ['rule 3', "accepts a running job's save after revoke()", () => chat((host) => {
    let revoked = false;
    return {
      checkpoints: {
        load: async (conversationId, checkpointId) =>
          (revoked ? { status: 'revoked' } : host.checkpoints.load(conversationId, checkpointId)),
        install: host.checkpoints.install,
      },
      revoke() {
        revoked = true;
      },
    };
  })],
  ['rule 3', 'clears its record on revoke() but accepts a new save', () => ownStore({ conditional: true, guarded: false })],
  ['rule 3', 'clears its record and leases on revoke() but lets a new job save', () => chat((host, conversationId) => {
    let current = host;
    return {
      checkpoints: {
        load: (id, checkpointId) => current.checkpoints.load(id, checkpointId),
        install: (candidate) => current.checkpoints.install(candidate),
      },
      scheduler: {
        reserve: (id) => current.scheduler.reserve(id),
        release: (leaseId) => current.scheduler.release(leaseId),
      },
      revoke() {
        current = createInMemoryHost(conversationId, writer);
      },
    };
  })],
  ['the round trip', 'trims the record it saves', () => chat((host) => ({
    checkpoints: {
      ...host.checkpoints,
      install: (candidate) => host.checkpoints.install({ ...candidate, record: candidate.record.trim() }),
    },
  }))],
  ['the round trip', 'loads coveredThrough back as text, as a bigint column can', () => loadsBackChanged((checkpoint) => ({
    ...checkpoint,
    coveredThrough: /** @type {number} */ (/** @type {unknown} */ (String(checkpoint.coveredThrough))),
  }))],
  ['the round trip', 'loads the record back under another id', () => loadsBackChanged((checkpoint) => ({
    ...checkpoint,
    id: `row-${checkpoint.id}`,
  }))],
];

for (const [requirement, flaw, createStore] of brokenStores) {
  test(`should fail ${requirement} for a store that ${flaw}`, async () => {
    await assert.rejects(testRecordStore(createStore), { message: new RegExp(`^Record store failed ${requirement}: `) });
  });
}

test('should name the rule being checked, and keep the cause, when the store throws instead of answering', async () => {
  const tooLong = new Error('value too long for type character varying(255)');
  const createStore = () => chat((host) => ({
    checkpoints: {
      ...host.checkpoints,
      async install(candidate) {
        if (candidate.record.length > 255) throw tooLong;
        return host.checkpoints.install(candidate);
      },
    },
  }));

  await assert.rejects(testRecordStore(createStore), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /^Record store failed rule 1: .+ The check stopped on an error: Error: value too long/);
    assert.equal(error.cause, tooLong);
    return true;
  });
});

/**
 * A fresh chat in a front-door store: get and a save that, when `conditional`, saves only while the chat's count is still
 * the expected one. In a `guarded` store, revoke() ends access rather than only clearing the record.
 * @param {{ conditional?: boolean, guarded?: boolean, lock?: import('@alysium/rosemary').MemoryLock, change?: (record: string) => string }} [options]
 * @returns {MemoryStoreUnderTest}
 */
function frontDoorStore({ conditional = true, guarded = true, lock, change = (record) => record } = {}) {
  /** @type {import('@alysium/rosemary').MemorySavedRecord | null} */
  let saved = null;
  let revoked = false;
  return {
    conversationId: `front-door-chat-${++chats}`,
    store: {
      get: async () => (revoked && guarded ? null : saved && { ...saved, record: change(saved.record) }),
      async save({ expectedCoveredThrough, coveredThrough, record }) {
        if (revoked && guarded) return false;
        if (conditional && expectedCoveredThrough !== (saved?.coveredThrough ?? 0)) return false;
        saved = { coveredThrough, record };
        return true;
      },
    },
    ...(lock && { lock }),
    revoke() {
      revoked = true;
      saved = null;
    },
  };
}

test("should pass the front door's store, with its conditional save, under the default lock or the app's own", async () => {
  assert.equal(await testRecordStore(() => frontDoorStore()), undefined);
  // A lock of the app's own: the in-memory host's, for the same chat.
  assert.equal(await testRecordStore(() => {
    const chat = frontDoorStore();
    return { ...chat, lock: createInMemoryHost(chat.conversationId, writer).scheduler };
  }), undefined);
});

test('should pass a front-door store that throws once access ends', async () => {
  const createStore = () => {
    const chat = frontDoorStore();
    let ended = false;
    const gone = async () => { throw new Error('Chat not found'); };
    return {
      ...chat,
      /** @type {import('@alysium/rosemary').MemoryRecordStore} */
      store: { get: (id) => (ended ? gone() : chat.store.get(id)), save: (saved) => (ended ? gone() : chat.store.save(saved)) },
      revoke() { ended = true; },
    };
  };
  assert.equal(await testRecordStore(createStore), undefined);
});

/** @type {['rule 1' | 'rule 2' | 'rule 3' | 'the round trip', string, () => MemoryStoreUnderTest][]} */
const brokenFrontDoorStores = [
  ['rule 1', 'puts without checking expectedCoveredThrough', () => frontDoorStore({ conditional: false })],
  ['rule 1', 'answers its save with something other than true or false', () => {
    const chat = frontDoorStore();
    /** @type {any} An answer the front door can't read. */
    const answer = async (/** @type {import('@alysium/rosemary').MemoryRecordSave} */ saved) => ((await chat.store.save(saved)) ? 'saved' : 'stale');
    return { ...chat, store: { ...chat.store, save: answer } };
  }],
  ['rule 2', 'locks with a lock that grants a second lease while the first is live', () =>
    frontDoorStore({ lock: { reserve: async () => `lease-${++chats}`, release: async () => {} } })],
  ['rule 3', 'clears its record on revoke() but still saves', () => frontDoorStore({ guarded: false })],
  ['the round trip', 'trims the record it saves', () => frontDoorStore({ change: (record) => record.trim() })],
];

for (const [requirement, flaw, createStore] of brokenFrontDoorStores) {
  test(`should fail ${requirement} for a front-door store that ${flaw}`, async () => {
    await assert.rejects(testRecordStore(createStore), { message: new RegExp(`^Record store failed ${requirement}: `) });
  });
}

test("should name the front door's own calls in its failures", async () => {
  await assert.rejects(testRecordStore(() => frontDoorStore({ conditional: false })), { message: /from coveredThrough 0 to 4 answered true after another save/ });
  await assert.rejects(testRecordStore(() => frontDoorStore({ lock: { reserve: async () => `lease-${++chats}`, release: async () => {} } })),
    { message: /lock\.reserve answered "lease-\d+"; it must answer null/ });
});
