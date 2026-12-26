// Checks the package as an outside app gets it, offline and with no dependencies:
// 1. packs the committed HEAD (git archive) at a temporary version 0.0.0 and installs the tarball offline, with
//    --ignore-scripts, into an empty app folder;
// 2. checks the root's exact names, and each subpath's;
// 3. runs the AI SDK quickstart, with a stand-in for `ai`, and every example, with the synthetic Gateway list
//    (test/fixtures/offline-gateway-fetch.mjs) in place of the network;
// 4. type-checks test/subpaths.consumer.mts, which imports the root and every subpath, against the installed package
//    with the repository's dev-only TypeScript (`npm ci` installs it).
// It writes nothing in the repository. Run it on a supported Node version after committing:
//   node scripts/check-clean-install.mjs
// It works in a new temporary folder, which it removes when every check passes, and keeps, printing its path, when one fails.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
if (!(major === 20 && minor >= 19 || major === 22 || major === 24 || major === 26)) throw new Error(`Use Node 20.19+, 22, 24 or 26 for the clean-install check (running ${process.version})`);
const repo = fileURLToPath(new URL('..', import.meta.url));
const tsc = join(repo, 'node_modules', 'typescript', 'bin', 'tsc');
if (!existsSync(tsc)) throw new Error('TypeScript is missing: run npm ci first');
// npm's own CLI beside this Node, so no shell is needed on any platform.
const npmCli = [join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')].find((path) => existsSync(path));
if (!npmCli) throw new Error(`Can't find npm beside ${process.execPath}`);

const scratch = mkdtempSync(join(tmpdir(), 'rosemary-clean-install-'));
process.on('exit', (code) => { if (code !== 0) console.error(`clean install: a check failed; its files are in ${scratch}`); });
const pack = join(scratch, 'pack');
const app = join(scratch, 'app');
mkdirSync(pack);
mkdirSync(app);

/** @param {string} file @param {string[]} args @param {string} cwd */
const run = (file, args, cwd) => execFileSync(file, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
/** @param {string[]} args @param {string} cwd */
const npm = (args, cwd) => run(process.execPath, [npmCli, '--no-audit', '--no-fund', '--loglevel=error', ...args], cwd);

// 1. The committed tree, packed at version 0.0.0, so a check's tarball is never taken for the release's.
const head = run('git', ['rev-parse', '--short', 'HEAD'], repo).trim();
run('git', ['archive', '--format=tar', '-o', join(scratch, 'head.tar'), 'HEAD'], repo);
run('tar', ['-xf', 'head.tar', '-C', 'pack'], scratch);
const manifest = JSON.parse(readFileSync(join(pack, 'package.json'), 'utf8'));
writeFileSync(join(pack, 'package.json'), `${JSON.stringify({ ...manifest, version: '0.0.0' }, null, 2)}\n`);
const tarball = join(scratch, npm(['pack', '--ignore-scripts', '--pack-destination', scratch], pack).trim().split('\n').at(-1) ?? '');
writeFileSync(join(app, 'package.json'), `${JSON.stringify({ name: 'clean-install-app', private: true, type: 'module' }, null, 2)}\n`);
npm(['install', '--offline', '--ignore-scripts', tarball], app);
console.log(`Node ${process.version}, HEAD ${head}: installed ${tarball.split(/[\\/]/).at(-1)} (${statSync(tarball).size} bytes) offline into an empty app`);

const offline = pathToFileURL(join(pack, 'test', 'fixtures', 'offline-gateway-fetch.mjs')).href;
/** Runs Node in the app with the synthetic Gateway list in place of the network. @param {string[]} args */
const node = (...args) => {
  const result = spawnSync(process.execPath, ['--import', offline, ...args], { cwd: app, encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, `node ${args.join(' ')} exited ${result.status}:\n${result.stderr}`);
  return result.stdout;
};

// 2. The front door at the root, exactly; each subpath resolves from the installed package (the tests and step 4 check
// their names).
const names = JSON.parse(node('--input-type=module', '-e', `
  const names = {};
  for (const path of ['', '/anthropic', '/core', '/posthog', '/records', '/recall', '/models', '/testing']) names[path || '.'] = Object.keys(await import('@alysium/rosemary' + path));
  console.log(JSON.stringify(names));`));
assert.deepEqual(Object.keys(names).map(path => path === '.' ? path : '.' + path).sort(), Object.keys(manifest.exports).sort());
assert.deepEqual(names['.'], ['createChatMemory', 'createModelFacts', 'testRecordStore']);
assert.deepEqual(names['/posthog'], ['withPostHog']);
console.log(`root exports exactly ${names['.'].join(', ')}; ${Object.keys(names).length - 1} subpaths resolve`);

// Run a detached copy so the skill must resolve Rosemary from the consuming app.
const skill = join(scratch, 'install-rosemary');
cpSync(join(app, 'node_modules', '@alysium', 'rosemary', 'skills', 'install-rosemary'), skill, { recursive: true });
const verified = node(join(skill, 'scripts', 'verify.mjs'), app);
assert.match(verified, /PASS R-17 recovered from m2\. Stale lookup rejected\./);
console.log('install-rosemary: verified lookup from the installed package and rejected stale source');

// 3. The installed AI SDK guide's example, with a stand-in for `ai`: each chat call
// answers with a numbered reply and says how many messages it got.
const guide = readFileSync(join(app, 'node_modules', '@alysium', 'rosemary', 'docs', 'ai-sdk.md'), 'utf8');
const quickstart = guide.match(/## Quickstart\n[\s\S]*?```js\n([\s\S]*?)```/)?.[1];
assert.ok(quickstart, 'the installed guide includes the AI SDK 7 quickstart');
writeFileSync(join(app, 'quickstart.mjs'), quickstart);
mkdirSync(join(app, 'node_modules', 'ai'));
writeFileSync(join(app, 'node_modules', 'ai', 'package.json'), JSON.stringify({ name: 'ai', version: '0.0.0', type: 'module', exports: './index.mjs' }));
writeFileSync(join(app, 'node_modules', 'ai', 'index.mjs'), `let replies = 0;
export async function generateText(request) {
  if (request.prompt !== undefined) throw new Error('the quickstart chat is too short to write a record');
  const text = \`Reply \${++replies} to \${request.messages.length} messages\`;
  if (typeof request.tools.search_conversation?.execute !== 'function') throw new Error('missing search');
  if (request.stopWhen({ steps: [{},{}] }) || !request.stopWhen({ steps: [{},{},{}] })) throw new Error('missing step limit');
  return { text, steps: [{ text, finishReason: 'stop', toolCalls: [] }], responseMessages: [{ role: 'assistant', content: text }] };
}
`);
assert.equal(node('quickstart.mjs'), 'Reply 1 to 1 messages\nReply 2 to 3 messages\n');
console.log(`quickstart.mjs (${quickstart.split('\n').length - 1} lines): 2 turns, each with the chat so far`);

// Every example, as the installed package ships it, with the fictional chat it reads beside it.
const installed = join(app, 'node_modules', '@alysium', 'rosemary');
const examples = readdirSync(join(installed, 'examples'), { recursive: true, encoding: 'utf8' })
  .map(name => name.replaceAll('\\', '/'))
  .filter(name => /^(?:[^/]+|[^/]+\/run)\.mjs$/.test(name)).sort();
const savedRecordMessage = /content: ['"`]These are partial notes on the first 4 messages of this chat:[\s\S]*?\{"schemaVersion":"continuity-record-v1","frame":"user_data"/;
/** What each example's output shows. */
const shows = {
  'anthropic/run.mjs': [/"scenario":"disabled","visible":0,"blanks":1/, /"scenario":"funded","visible":1,"blanks":1/],
  'compaction.mjs': [/status: 'saved',\s+coveredThrough: 4,/, savedRecordMessage],
  'quickstart.mjs': [/Meet me at the station at noon/, /Bring a raincoat/, /Your booking code is R-17/],
  'recent.mjs': [/status: 'ready'/, /content: 'Swap the days\.'/],
  'search.mjs': [/status: 'verified'/, /messageId: '2'/],
  'standard.mjs': [/Saved a record covering messages 1-4/, /verified by search \(message 2\)/, /Follow the Moon Through Otter Park/],
  'spending/run.mjs': [/"admitted":1,"heldAfterCrash":60,"availableAfterSettlement":65/,
    /"writerRefusal":"admission_refused","checkpoint":1/, /"settled":75,"outstanding":0,"available":25/],
  'transport.mjs': [/Shop 153 verified input tokens/, /settled: 1, outstanding: 0, available: 99/, /Coach 3 messages/],
};
assert.deepEqual(examples, Object.keys(shows).sort());
for (const example of examples) {
  const stdout = node(join(installed, 'examples', example));
  for (const shown of shows[/** @type {keyof typeof shows} */ (example)]) assert.match(stdout, shown, example);
  console.log(`examples/${example} (${readFileSync(join(installed, 'examples', example), 'utf8').split('\n').length - 1} lines), from the installed package: ok`);
}

// 4. The declarations, as a TypeScript app reads them: the root's exact names and every subpath.
cpSync(join(pack, 'test', 'subpaths.consumer.mts'), join(app, 'consumer.mts'));
writeFileSync(join(app, 'tsconfig.json'), JSON.stringify({
  compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', target: 'ES2022', strict: true, noEmit: true, skipLibCheck: false, lib: ['ES2022', 'DOM'] },
  files: ['consumer.mts'],
}));
const checked = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.json'], { cwd: app, encoding: 'utf8' });
assert.equal(checked.status, 0, `tsc failed:\n${checked.stdout}${checked.stderr}`);
console.log('consumer.mts, importing the root and every subpath: tsc exit 0');

rmSync(scratch, { recursive: true, force: true });
console.log('clean install: every check passed');
