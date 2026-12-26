// Refresh the dated copy of the AI Gateway's public model list that the package ships.
//   node scripts/refresh-model-facts.mjs [output path]
// The list is public and needs no key. This makes no model call and reads no credentials.
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { GATEWAY_MODELS_URL, fetchGatewayModelList, readGatewayModels, trimGatewayRow } from '../src/models/gateway-list.mjs';

const output = process.argv[2] ?? fileURLToPath(new URL('../src/models/gateway-models.mjs', import.meta.url));
const fetchedAt = new Date().toISOString();
const list = /** @type {{ data: Record<string, any>[] }} */ (await fetchGatewayModelList(fetch));
// Throws, writing nothing, unless the list is a good copy.
const models = readGatewayModels(list);

// Keep only the models with a window and the fields the SDK reads, so the copy stays small and its diffs stay readable.
const rows = list.data
  .filter((row) => models.has(row?.id))
  .sort((a, b) => (a.id < b.id ? -1 : 1))
  .map(trimGatewayRow);

await writeFile(
  output,
  `// A dated copy of the AI Gateway's public model list (${GATEWAY_MODELS_URL}),
// trimmed to the models and fields the SDK reads. Don't edit it by hand:
// refresh it with \`node scripts/refresh-model-facts.mjs\`.
/** @type {{ readonly fetchedAt: string; readonly data: readonly object[] }} */
export const gatewayModelList = {
  fetchedAt: '${fetchedAt}',
  data: [
${rows.map((row) => `    ${JSON.stringify(row)},`).join('\n')}
  ],
};
`
);
console.log(`Wrote ${rows.length} models from the Gateway list fetched at ${fetchedAt} to ${output}`);
