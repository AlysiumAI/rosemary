import { longestCompactionMs } from '../core/compact-conversation.mjs';
import { createDefaultLock } from '../core/default-lock.mjs';

/** @typedef {import('../ports/contracts.d.mts').CheckpointSchedulerPort} CheckpointSchedulerPort */
/** @typedef {import('../ports/store-test-kit.d.mts').MemoryStoreUnderTest} MemoryStoreUnderTest */
/** @typedef {import('../ports/store-test-kit.d.mts').RecordStoreUnderTest} RecordStoreUnderTest */

/**
 * One chat's store as the checks use it, whichever form the app passed: the front door's `store` and `lock`, or the
 * `checkpoints` and `scheduler` ports. `saved` and `stale` read a save's answer; `shown` is the answer as the store gave it.
 * @typedef {object} ChatStore
 * @property {string} conversationId
 * @property {CheckpointSchedulerPort} lock
 * @property {{ reserve: string; load: string }} names What the failures call the store's functions.
 * @property {(leaseId: string, expectedCoveredThrough: number, coveredThrough: number) => Promise<{ saved: boolean; stale: boolean; shown: unknown; id: string }>} save
 * @property {(id: string) => Promise<{ loaded: true; id: unknown; coveredThrough: unknown; record: unknown } | { loaded: false; shown: unknown }>} load
 * @property {() => void | Promise<void>} revoke
 * @property {() => Promise<void>} [checkRevision]
 */

const REQUIREMENTS = {
  'rule 1': 'a save succeeds only if nothing else was saved since the job started; otherwise it is refused as stale',
  'rule 2': 'only one compaction runs per chat at a time',
  'rule 3': 'nothing loads or saves once the chat is deleted or its access is revoked',
  'the round trip': 'a saved record loads back unchanged, with its coveredThrough and any id',
};
// The front door's default lock, with the lease of its longest job.
const defaultLock = createDefaultLock(longestCompactionMs(25_600));

/**
 * Check that a record store keeps the rules the SDK relies on.
 * @param {() => RecordStoreUnderTest | MemoryStoreUnderTest | Promise<RecordStoreUnderTest | MemoryStoreUnderTest>} createStore
 * @returns {Promise<void>}
 */
export async function testRecordStore(createStore) {
  // Rule 2 goes first: the other checks need leases.
  const checks = /** @type {const} */ ([['rule 2', checkOneJobPerChat], ['rule 1', checkSaves], ['rule 3', checkEndedAccess]]);
  for (const [rule, check] of checks) {
    try {
      await check(await chatStore(await createStore()));
    } catch (error) {
      throw error instanceof StoreFailure ? error : failure(rule, `The check stopped on an error: ${String(error)}`, error);
    }
  }
}

class StoreFailure extends Error {}

/**
 * @param {RecordStoreUnderTest | MemoryStoreUnderTest} chat
 * @returns {Promise<ChatStore>}
 */
async function chatStore(chat) {
  const { conversationId } = chat;
  if ('store' in chat) {
    const { store } = chat;
    const revision = await store.getHistoryRevision?.(conversationId);
    if (store.getHistoryRevision && (!revision || typeof revision !== 'string' || typeof chat.revise !== 'function')) {
      throw failure('rule 1', 'An editable chat needs a nonempty revision and revise() to exercise an edit.');
    }
    return {
      conversationId,
      lock: chat.lock ?? defaultLock,
      names: { reserve: 'lock.reserve', load: 'get' },
      // The front door's save takes no lease: the lock keeps one job per chat, and the conditional save keeps the rest.
      async save(_, expectedCoveredThrough, coveredThrough) {
        const shown = await store.save({
          conversationId, expectedCoveredThrough, coveredThrough, record: sampleRecord(coveredThrough),
          ...(revision && { expectedHistoryRevision: revision }),
        });
        return { saved: shown === true, stale: shown === false, shown, id: String(coveredThrough) };
      },
      // One record per chat: the id is the one the kit asked for.
      async load(id) {
        const shown = await store.get(conversationId);
        return typeof shown === 'object' && shown !== null
          ? { loaded: true, id, coveredThrough: shown.coveredThrough, record: shown.record }
          : { loaded: false, shown };
      },
      async revoke() {
        await chat.revoke();
        if (revision && (await answerAfterRevoke(async () => store.getHistoryRevision?.(conversationId))) != null)
          throw failure('rule 3', 'The history revision still loads after revoke().');
      },
      ...(revision && { checkRevision: () => checkRevision(chat, revision) }),
    };
  }
  const { checkpoints } = chat;
  return {
    conversationId,
    lock: chat.scheduler,
    names: { reserve: 'scheduler.reserve', load: 'load' },
    async save(leaseId, expectedCoveredThrough, coveredThrough) {
      const result = await checkpoints.install({ conversationId, leaseId, expectedCoveredThrough, coveredThrough, record: sampleRecord(coveredThrough) });
      return { saved: result.status === 'installed', stale: result.status === 'stale', shown: result.status, id: result.status === 'installed' ? result.checkpointId : '' };
    },
    async load(id) {
      const loaded = await checkpoints.load(conversationId, id);
      return loaded.status === 'ready' ? { loaded: true, ...loaded.checkpoint } : { loaded: false, shown: loaded.status };
    },
    revoke: () => chat.revoke(),
  };
}

/** @param {ChatStore} store */
async function checkOneJobPerChat(store) {
  const { conversationId, lock, names } = store;
  const leaseId = await lease(store);
  const second = await lock.reserve(conversationId);
  if (second !== null) {
    throw failure('rule 2', `While lease ${show(leaseId)} was live, ${names.reserve} answered ${show(second)}; it must answer null.`);
  }
  await lock.release(leaseId);
  await lock.release(await lease(store, 'After the only lease was released'));

  // Two jobs that ask at the same time must not both get a lease, though both may be refused.
  const answers = await Promise.all([lock.reserve(conversationId), lock.reserve(conversationId)]);
  const granted = answers.filter((answer) => answer !== null);
  if (granted.length > 1) {
    throw failure('rule 2', `Two jobs that asked at the same time both got a lease: ${granted.map(show).join(' and ')}.`);
  }
  for (const grantedLease of granted) await lock.release(grantedLease);
}

/** @param {ChatStore} store */
async function checkSaves(store) {
  const first = await expectSaved(store, 0, 2);
  const late = await save(store, 0, 4);
  if (!late.stale) {
    throw failure('rule 1', `A save from coveredThrough 0 to 4 answered ${show(late.shown)} after another save had moved the chat to 2.`);
  }
  const problem = await loadProblem(store, first, 2);
  if (problem) throw failure('rule 1', `After a save was refused as stale, the record saved through 2 as ${show(first)} ${problem}.`);
  await expectSaved(store, 2, 4);
  await store.checkRevision?.();
}

/** Replay late saves after an edit, both from empty and after new work reaches the old count.
 * @param {MemoryStoreUnderTest} chat @param {string} old
 */
async function checkRevision(chat, old) {
  const { store, conversationId } = chat;
  await chat.revise?.();
  const current = await store.getHistoryRevision?.(conversationId);
  if (!current || typeof current !== 'string' || current === old || await store.get(conversationId) !== null)
    throw failure('rule 1', 'An edit must change the history revision and invalidate the saved record.');
  const first = { conversationId, expectedCoveredThrough: 0, coveredThrough: 4, record: sampleRecord(4) };
  if (await store.save({ ...first, expectedHistoryRevision: old }) !== false || await store.save(first) !== false)
    throw failure('rule 1', 'A save from an old or missing revision succeeded after an edit.');
  const write = () => store.save({ ...first, expectedHistoryRevision: current });
  const results = await Promise.all([write(), write()]);
  if (!results.includes(true) || !results.includes(false))
    throw failure('rule 1', 'Exactly one concurrent writer must save from the same revision and count.');
  const late = { conversationId, expectedCoveredThrough: 4, coveredThrough: 6, record: sampleRecord(6), expectedHistoryRevision: old };
  if (await store.save(late) !== false || (await store.get(conversationId))?.record !== first.record)
    throw failure('rule 1', 'A late save from an old revision changed the record at the same count.');
}

/** @param {ChatStore} store */
async function checkEndedAccess(store) {
  const { conversationId, lock } = store;
  const saved = await expectSaved(store, 0, 2);
  const running = await lease(store);
  await store.revoke();
  const loaded = await answerAfterRevoke(() => store.load(saved));
  if (loaded?.loaded) throw failure('rule 3', 'The record saved before revoke() still loads.');
  await expectRefused(store, running, 'A job that was running when revoke() was called');
  await answerAfterRevoke(() => lock.release(running));
  const next = await answerAfterRevoke(() => lock.reserve(conversationId));
  if (typeof next === 'string') {
    await expectRefused(store, next, 'A job that started after revoke()');
    await answerAfterRevoke(() => lock.release(next));
  }
}

/**
 * After revoke(), a job's save must be refused, both from the chat's last point and from an empty
 * chat, in case revoke() only cleared the record.
 * @param {ChatStore} store
 * @param {string} leaseId
 * @param {string} job
 */
async function expectRefused(store, leaseId, job) {
  for (const expectedCoveredThrough of [2, 0]) {
    const result = await answerAfterRevoke(() => store.save(leaseId, expectedCoveredThrough, 4));
    if (result?.saved) throw failure('rule 3', `${job} saved from coveredThrough ${expectedCoveredThrough} to 4.`);
  }
}

/**
 * Save from the chat's current point: the save must succeed and load back unchanged.
 * @param {ChatStore} store
 * @param {number} expectedCoveredThrough
 * @param {number} coveredThrough
 */
async function expectSaved(store, expectedCoveredThrough, coveredThrough) {
  const result = await save(store, expectedCoveredThrough, coveredThrough);
  if (!result.saved) {
    const from = `A save from coveredThrough ${expectedCoveredThrough} to ${coveredThrough}`;
    throw failure('rule 1', `${from} answered ${show(result.shown)}, though nothing else had been saved since its job started.`);
  }
  const problem = await loadProblem(store, result.id, coveredThrough);
  if (problem) {
    throw failure('the round trip', `The record saved through ${coveredThrough} as ${show(result.id)} ${problem}.`);
  }
  return result.id;
}

/**
 * How the record saved as id fails to load back unchanged, if it does.
 * @param {ChatStore} store
 * @param {string} savedId
 * @param {number} coveredThrough
 * @returns {Promise<string | undefined>}
 */
async function loadProblem(store, savedId, coveredThrough) {
  const loaded = await store.load(savedId);
  if (!loaded.loaded) return `did not load back: ${store.names.load} answered ${show(loaded.shown)}`;
  const { id, coveredThrough: loadedThrough, record } = loaded;
  const saved = sampleRecord(coveredThrough);
  const changes = [
    id !== savedId && `id ${show(id)}`,
    loadedThrough !== coveredThrough && `coveredThrough ${show(loadedThrough)}`,
    record !== saved && (typeof record === 'string'
      ? `a changed record of ${record.length} characters (${saved.length} were saved)`
      : `record ${show(record)}`),
  ].filter(Boolean);
  return changes.length ? `loaded back with ${changes.join(', ')}` : undefined;
}

/**
 * Save a record under a fresh lease, as a compaction job does.
 * @param {ChatStore} store
 * @param {number} expectedCoveredThrough
 * @param {number} coveredThrough
 */
async function save(store, expectedCoveredThrough, coveredThrough) {
  const leaseId = await lease(store);
  const result = await store.save(leaseId, expectedCoveredThrough, coveredThrough);
  await store.lock.release(leaseId);
  return result;
}

/**
 * @param {ChatStore} store
 * @param {string} [situation] When the lease is asked for, as the failure tells it.
 */
async function lease({ conversationId, lock, names }, situation = 'For a chat with no job running') {
  const leaseId = await lock.reserve(conversationId);
  if (typeof leaseId !== 'string') {
    throw failure('rule 2', `${situation}, ${names.reserve} answered ${show(leaseId)}; it must give a lease.`);
  }
  return leaseId;
}

/**
 * The store's answer after revoke(), or undefined if it throws instead: either way, nothing may load or save.
 * @template T
 * @param {() => Promise<T>} call
 * @returns {Promise<T | undefined>}
 */
async function answerAfterRevoke(call) {
  try {
    return await call();
  } catch {
    return undefined;
  }
}

/**
 * About 5,000 characters, near a first record's size, in text a careless store would change:
 * surrounding whitespace and characters that take 2, 3 and 4 bytes in UTF-8.
 * @param {number} coveredThrough
 */
function sampleRecord(coveredThrough) {
  return ` Covers turns 1–${coveredThrough}: café, 東京, 🙂.\n`.repeat(160);
}

/**
 * @param {keyof typeof REQUIREMENTS} requirement
 * @param {string} detail
 * @param {unknown} [cause]
 */
function failure(requirement, detail, cause) {
  const message = `Record store failed ${requirement}: ${REQUIREMENTS[requirement]}. ${detail}`;
  return new StoreFailure(message, cause === undefined ? undefined : { cause });
}

/** @param {unknown} value */
function show(value) {
  return JSON.stringify(value) ?? String(value);
}
