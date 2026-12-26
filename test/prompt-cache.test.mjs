import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { planMemoryPromptCache } from '@alysium/rosemary/core';

/** @typedef {import('@alysium/rosemary/core').MemoryPromptCacheRequest} MemoryPromptCacheRequest */

/** @type {MemoryPromptCacheRequest['parts']} */
const prompt = Object.freeze([
  { stability: 'stable', identity: 'tool-definitions@1' },
  { stability: 'stable', identity: 'system@1' },
  { stability: 'stable', identity: 'settled-history@1' },
  { stability: 'turn_local' }, // Current upload excerpt.
  { stability: 'stable', identity: 'system-reminder@1' },
]);

const providerFixtures = /** @type {const} */ ([
  ['Anthropic', 'explicit'],
  ['OpenAI', 'implicit'],
  ['Google', 'implicit'],
]);

describe('public memory prompt cache planner', () => {
  for (const [provider, providerCaching] of providerFixtures) {
    const qualified = {
      historyEnabled: true,
      carriesCheckpoint: false,
      providerCaching,
      qualification: /** @type {const} */ ('qualified'),
      route: /** @type {const} */ ('primary'),
      parts: prompt,
    };

    test(`should plan a stable prefix for a qualified ${provider} request`, () => {
      assert.deepEqual(planMemoryPromptCache(qualified), {
        status: 'eligible',
        affinity: 'scoped',
        providerCaching,
        prefixLength: 3,
        matchingPreviousParts: null,
      });
    });

    test(`should disable scoped affinity for privacy-ineligible ${provider} requests`, () => {
      assert.deepEqual(planMemoryPromptCache({ ...qualified, historyEnabled: false }), {
        status: 'ineligible',
        reason: 'history_off',
        affinity: 'off',
        providerCaching,
      });
      assert.deepEqual(planMemoryPromptCache({ ...qualified, carriesCheckpoint: true }), {
        status: 'ineligible',
        reason: 'checkpoint_carried',
        affinity: 'off',
        providerCaching,
      });
      assert.deepEqual(planMemoryPromptCache({ ...qualified, providerCaching: 'unknown' }), {
        status: 'ineligible',
        reason: 'unknown_caching_type',
        affinity: 'off',
        providerCaching: 'unknown',
      });
    });

    test(`should preserve default affinity for ordinary ineligible ${provider} requests`, () => {
      for (const qualification of /** @type {const} */ ([
        undefined,
        'missing_entry',
        'surface_ineligible',
        'provider_boundary_unverified',
      ])) {
        assert.deepEqual(planMemoryPromptCache({ ...qualified, qualification }), {
          status: 'ineligible',
          reason: qualification ?? 'missing_entry',
          affinity: 'default',
          providerCaching,
        });
      }
    });

    test(`should omit primary cache intent for a known ${provider} fallback attempt`, () => {
      assert.deepEqual(planMemoryPromptCache({ ...qualified, route: 'fallback' }), {
        status: 'ineligible',
        reason: 'fallback_route',
        affinity: 'default',
        providerCaching,
      });
      assert.deepEqual(
        planMemoryPromptCache({ ...qualified, route: 'fallback', historyEnabled: false }),
        {
          status: 'ineligible',
          reason: 'history_off',
          affinity: 'off',
          providerCaching,
        }
      );
    });
  }

  /** @type {MemoryPromptCacheRequest} */
  const comparable = {
    historyEnabled: true,
    carriesCheckpoint: false,
    providerCaching: 'explicit',
    qualification: 'qualified',
    route: 'primary',
    parts: prompt,
    previousStablePrefix: ['tool-definitions@1', 'system@1', 'settled-history@1'],
  };

  test('should compare only the exact contiguous prefix across changing turns', () => {
    assert.deepEqual(planMemoryPromptCache(comparable), {
      status: 'eligible',
      affinity: 'scoped',
      providerCaching: 'explicit',
      prefixLength: 3,
      matchingPreviousParts: 3,
    });
    assert.deepEqual(
      planMemoryPromptCache({
        ...comparable,
        parts: [
          ...prompt.slice(0, 1),
          { stability: 'stable', identity: 'system@2' },
          ...prompt.slice(2),
        ],
      }),
      {
        status: 'eligible',
        affinity: 'scoped',
        providerCaching: 'explicit',
        prefixLength: 3,
        matchingPreviousParts: 1,
      }
    );
    assert.deepEqual(
      planMemoryPromptCache({
        ...comparable,
        parts: prompt.slice(1),
      }),
      {
        status: 'eligible',
        affinity: 'scoped',
        providerCaching: 'explicit',
        prefixLength: 2,
        matchingPreviousParts: 0,
      }
    );
  });

  test('should stop at current data even when a later part is stable', () => {
    assert.deepEqual(planMemoryPromptCache({ ...comparable, parts: prompt.slice(3) }), {
      status: 'ineligible',
      reason: 'no_stable_prefix',
      affinity: 'default',
      providerCaching: 'explicit',
    });
    assert.deepEqual(planMemoryPromptCache({ ...comparable, parts: [] }), {
      status: 'ineligible',
      reason: 'no_stable_prefix',
      affinity: 'default',
      providerCaching: 'explicit',
    });
  });
});
