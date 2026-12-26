import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Check the final archive without extracting files or running package code.
 * @param {string} archive
 * @param {string} version
 * @param {string} sha256
 */
export function verifyRelease(archive, version, sha256) {
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, 'Expected a stable version such as 1.2.3');
  const bytes = readFileSync(archive);
  const actual = createHash('sha256').update(bytes).digest('hex');
  assert.equal(actual, sha256, 'Archive SHA-256 differs from the reviewed release');
  const manifest = JSON.parse(execFileSync('tar', ['-xOzf', '-', 'package/package.json'], { input: bytes, encoding: 'utf8' }));
  assert.equal(manifest.name, '@alysium/rosemary', 'Unexpected npm package');
  assert.equal(manifest.version, version, 'Archive version differs from the release');
  assert.ok(manifest.private === undefined || manifest.private === false, 'Private builds cannot be published');
  assert.equal(manifest.repository?.url, 'git+https://github.com/AlysiumAI/rosemary.git', 'Wrong publishing repository');
  assert.deepEqual(manifest.publishConfig, { access: 'public' }, 'Expected public access without publishing overrides');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , archive, version, sha256] = process.argv;
  verifyRelease(archive, version, sha256);
  console.log(`Verified @alysium/rosemary@${version} • SHA-256 ${sha256}`);
}
