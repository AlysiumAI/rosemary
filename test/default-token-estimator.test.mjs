import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultTokenEstimator } from '@alysium/rosemary/core';

/** @typedef {import('@alysium/rosemary/core').MemorySourceEvent} MemorySourceEvent */

/**
 * @param {{ requiredInput: string, history?: readonly import('@alysium/rosemary/core').MemoryHistoryGroup[],
 *   checkpoint?: import('@alysium/rosemary/core').Checkpoint, modelId?: string }} request
 */
const estimate = ({ modelId = 'fixture/answer', history = [], ...rest }) =>
  defaultTokenEstimator.estimateInputTokens({ modelId, history, ...rest });

test('the default estimate counts each text as its UTF-8 bytes over 2, rounded up, plus 4, whatever the model', () => {
  assert.equal(defaultTokenEstimator.version, 'utf8-bytes-div2-v1');
  // é is 2 bytes, € 3 and 😀 4.
  for (const [requiredInput, tokens] of [['', 4], ['abc', 6], ['abcd', 6], ['abcde', 7], ['é€😀', 9]]) {
    assert.equal(estimate({ requiredInput: String(requiredInput) }), tokens, `${requiredInput}`);
  }
  // Each history message and a checkpoint's record count the same way: Hello 7, Hi there 8, abcdef 7, x 5, abcdefghi 9.
  assert.equal(estimate({ requiredInput: 'abc', history: [{ sequence: 0, user: 'Hello', assistant: 'Hi there' }] }), 6 + 7 + 8);
  /** @type {MemorySourceEvent[]} */
  const events = [{ id: 'a', sequence: 0, role: 'user', content: 'abcdef' }, { id: 'b', sequence: 1, role: 'assistant', content: 'x' }];
  assert.equal(estimate({ requiredInput: 'abc', history: [{ sequence: 0, events }] }), 6 + 7 + 5);
  assert.equal(estimate({ requiredInput: 'abc', checkpoint: { id: 'c', coveredThrough: 0, record: 'abcdefghi' } }), 6 + 9);
  assert.equal(estimate({ requiredInput: 'abc', modelId: 'openai/gpt-5' }), estimate({ requiredInput: 'abc', modelId: 'anthropic/claude-haiku-5.5' }));
  // A text that isn't a string has no estimate, and the planner refuses a turn it can't estimate.
  assert.ok(Number.isNaN(estimate({ requiredInput: /** @type {any} */ (42) })));
});

test('a history group edited in place is measured again', () => {
  const paired = { sequence: 0, user: 'Hello', assistant: 'Hi' };
  assert.equal(estimate({ requiredInput: '', history: [paired] }), 4 + 7 + 5);
  paired.assistant = 'Hi there';
  assert.equal(estimate({ requiredInput: '', history: [paired] }), 4 + 7 + 8);

  /** @type {{ sequence: number, events: MemorySourceEvent[] }} */
  const source = { sequence: 0, events: [{ id: 'a', sequence: 0, role: 'user', content: 'abc' }] };
  assert.equal(estimate({ requiredInput: '', history: [source] }), 4 + 6);
  source.events.push({ id: 'b', sequence: 1, role: 'assistant', content: 'abcdef' });
  assert.equal(estimate({ requiredInput: '', history: [source] }), 4 + 6 + 7);
});
