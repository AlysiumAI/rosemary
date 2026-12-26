import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { verifyRelease } from '../scripts/verify-npm-release.mjs';

test('only the reviewed public Rosemary archive can proceed to npm', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rosemary-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'package'));
  const archive = join(dir, 'rosemary.tgz');
  const manifest = {
    name: '@alysium/rosemary', version: '1.2.3',
    repository: { type: 'git', url: 'git+https://github.com/AlysiumAI/rosemary.git' },
    publishConfig: { access: 'public' },
  };
  /** @param {object} overrides */
  function pack(overrides) {
    writeFileSync(join(dir, 'package/package.json'), JSON.stringify({ ...manifest, ...overrides }));
    execFileSync('tar', ['-czf', archive, '-C', dir, 'package/package.json']);
    return createHash('sha256').update(readFileSync(archive)).digest('hex');
  }
  const digest = pack({});
  assert.doesNotThrow(() => verifyRelease(archive, '1.2.3', digest));
  assert.throws(() => verifyRelease(archive, '1.2.3', '0'.repeat(64)), /SHA-256/);
  assert.throws(() => verifyRelease(archive, '1.2.4', digest), /version/);
  assert.throws(() => verifyRelease(archive, '1.2.3-beta', digest), /stable/);
  for (const overrides of [
    { private: true },
    { name: '@example/other-package' },
    { repository: { url: 'https://github.com/AlysiumAI/other.git' } },
    { publishConfig: { access: 'restricted' } },
    { publishConfig: { access: 'public', registry: 'https://example.invalid/' } },
  ]) {
    const hash = pack(overrides);
    assert.throws(() => verifyRelease(archive, '1.2.3', hash), assert.AssertionError);
  }
});
