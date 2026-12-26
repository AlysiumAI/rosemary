import assert from 'node:assert/strict';
import { test } from 'node:test';

/** The front door, the only names at the package root, and the subpath each one also comes from. */
const frontDoor = { createChatMemory: 'core', createModelFacts: 'models', testRecordStore: 'testing' };

/** Each subpath and the exact names it exports. */
const subpaths = {
  anthropic: ['answerWithSearch'],
  core: [
    'MEMORY_HOST_CONTRACT_VERSION',
    'MEMORY_HOST_PORT_STATUS',
    'createCountedTokenEstimator',
    'createChatMemory',
    'defaultTokenEstimator',
    'dispatchMemoryRequest',
    'planMemoryAssembly',
    'planMemoryBudget',
    'planMemoryPromptCache',
    'planMemoryTurn',
    'prepareMemoryCheckpoint',
    'reserveConversationSpend',
    'selectMemoryHistory',
    'settleConversationSpend',
  ],
  posthog: ['withPostHog'],
  records: [
    'CONTINUITY_RECORD_SCHEMA_VERSION',
    'createContinuitySizer',
    'planContinuityFolds',
    'planSizedContinuityFolds',
    'prepareContinuitySnapshot',
    'validateContinuityRecord',
    'writeContinuityRecord',
  ],
  recall: [
    'CONVERSATION_SEARCH_CONTRACT_VERSION',
    'MIN_RESULT_BYTES',
    'RECALL_GUIDANCE',
    'SEARCH_CONTROL_BYTES',
    'SEARCH_TOOL_DEFINITION',
    'createSearchTool',
    'readConversationSearchSource',
    'recallConversationPassages',
    'searchBeforeAnswer',
    'searchConversation',
  ],
  models: ['createModelFacts'],
  testing: ['createInMemoryHost', 'testRecordStore'],
};

test('the package root exports exactly the front door: createChatMemory, createModelFacts and testRecordStore', async () => {
  assert.deepEqual(Object.keys(await import('@alysium/rosemary')), Object.keys(frontDoor));
});

for (const [subpath, names] of Object.entries(subpaths)) {
  test(`@alysium/rosemary/${subpath} exports exactly its names`, async () => {
    assert.deepEqual(Object.keys(await import(`@alysium/rosemary/${subpath}`)), [...names].sort());
  });
}

test('each front-door name is the same value as in its subpath, and every name is in exactly one subpath', async () => {
  /** @type {Record<string, unknown>} */
  const root = await import('@alysium/rosemary');
  for (const [name, subpath] of Object.entries(frontDoor)) {
    /** @type {Record<string, unknown>} */
    const from = await import(`@alysium/rosemary/${subpath}`);
    assert.equal(root[name], from[name], name);
  }
  const names = Object.values(subpaths).flat();
  assert.deepEqual([...new Set(names)], names);
});
