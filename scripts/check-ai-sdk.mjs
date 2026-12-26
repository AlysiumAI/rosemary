// node scripts/check-ai-sdk.mjs <app with ai 6> <app with ai 7>
// Pack the working tree, including uncommitted examples. Only the local Rosemary tarball is installed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const apps = process.argv.slice(2).map((path) => resolve(path));
assert.ok(apps.length, 'Pass one or more existing app directories with ai installed');
const repo = fileURLToPath(new URL('..', import.meta.url));
const bin = dirname(process.execPath);
const cli = [join(bin, 'node_modules/npm/bin/npm-cli.js'), join(bin, '../lib/node_modules/npm/bin/npm-cli.js')].find((file) => existsSync(file));
assert.ok(cli, 'npm must be installed alongside Node');
const app = mkdtempSync(join(repo, 'node_modules/rosemary-ai-'));
try {
  const flags = ['--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'];
  const archive = execFileSync(process.execPath, [cli, 'pack', ...flags, '--pack-destination', app], { cwd: repo, encoding: 'utf8' }).trim();
  writeFileSync(join(app, 'package.json'), '{"private":true,"type":"module"}');
  execFileSync(process.execPath, [cli, 'install', ...flags, `./${archive}`], { cwd: app });
  console.log(`Node ${process.version}, installed ${archive} offline`);
  for (const file of ['search-example.mjs', 'ai-sdk-consumer.mjs']) {
    copyFileSync(join(repo, 'test/fixtures', file), join(app, file));
  }
  const offline = new URL('../test/fixtures/offline-gateway-fetch.mjs', import.meta.url).href;
  for (const name of ['search', 'standard']) {
    const output = execFileSync(process.execPath, ['--import', offline,
      `node_modules/@alysium/rosemary/examples/${name}.mjs`], { cwd: app, encoding: 'utf8' });
    assert.match(output, name === 'search' ? /messageId: '2'/ : /verified by search \(message 2\)/);
    assert.match(output, /Follow the Moon Through Otter Park/);
    console.log(`examples/${name}.mjs from the installed package passed`);
  }
  for (const dir of apps) {
    execFileSync(process.execPath, ['ai-sdk-consumer.mjs', dir], { cwd: app, stdio: 'inherit', timeout: 60_000 });
  }
} finally {
  rmSync(app, { recursive: true, force: true });
}
