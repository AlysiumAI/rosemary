// Run from the consuming app, even if this skill is installed elsewhere.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const name = '@alysium/rosemary';

async function verify() {
  const app = resolve(process.argv[2] ?? '.');
  const manifest = join(app, 'package.json');
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  if (!pkg.dependencies?.[name] && !pkg.optionalDependencies?.[name]) {
    throw new Error('Expected @alysium/rosemary as a runtime dependency in ' + manifest);
  }
  // Resolve from the selected workspace. Never fall back to the skill's own copy.
  const entry = createRequire(manifest).resolve(name);
  let dir = dirname(entry);
  while (true) {
    try {
      const info = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (info.name === name) {
        console.log(name + '@' + info.version + ' on ' + process.version);
        break;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (dir === dirname(dir)) throw new Error('Could not identify the installed Rosemary package.');
    dir = dirname(dir);
  }
  const { createChatMemory, createModelFacts } = await import(pathToFileURL(entry).href);
  assert.equal(typeof createChatMemory, 'function', 'Expected createChatMemory from the Rosemary root export.');
  assert.equal(typeof createModelFacts, 'function', 'Expected createModelFacts from the Rosemary root export.');

  const conversationId = 'sample-trip';
  const text = 'Lisbon booking code: R-17.';
  const candidate = {
    conversationId, messageId: 'm2', sequence: 2, revision: 'v1',
    speaker: 'agent', startByte: 0, endByte: Buffer.byteLength(text),
  };
  let available = true;
  const model = 'example/offline';
  const memory = createChatMemory({
    model,
    models: createModelFacts({ gateway: false, models: { [model]: { contextWindowTokens: 128_000 } } }),
    maxOutputTokens: 1_024,
    // Only this fixture forces all older messages out of the model input.
    maxMessages: 0,
    compaction: false,
    search: { beforeAnswer: false },
    searchIndex: {
      async searchCandidates(request) {
        return request.conversationId === conversationId && /booking code/i.test(request.query)
          ? [candidate].slice(0, request.limit) : [];
      },
      async readSource(request) {
        if (!available || request.conversationId !== conversationId ||
            request.messageId !== candidate.messageId || request.revision !== candidate.revision ||
            request.startByte !== 0 || request.endByte !== candidate.endByte ||
            candidate.endByte > request.maxBytes) return null;
        return { ...candidate, text };
      },
    },
  });
  const history = [
    { role: 'user', content: 'Book Lisbon.' },
    { role: 'assistant', content: text },
  ];
  const message = { role: 'user', content: 'What was my booking code?' };
  const turn = await memory.prepareTurn({ conversationId, history, message });
  assert.equal(turn.status, 'ready', turn.reason);
  assert.equal(turn.omittedMessages, history.length);
  assert.deepEqual(turn.messages, [message]);
  const search = turn.tools.search_conversation;
  const result = await search.execute({ query: 'booking code' });
  assert.equal(result.status, 'verified');
  assert.equal(result.passages[0].citation.messageId, 'm2');
  assert.equal(result.passages[0].text, text);

  // The index still has the candidate after the source becomes unavailable.
  available = false;
  const stale = await search.execute({ query: 'booking code' });
  assert.equal(stale.status, 'unavailable');
  assert.ok(!JSON.stringify(stale).includes('R-17'));
  console.log('PASS R-17 recovered from m2. Stale lookup rejected. Offline SDK check only.');
}

verify().catch(error => {
  console.error('Rosemary check failed:', error.message);
  process.exitCode = 1;
});
