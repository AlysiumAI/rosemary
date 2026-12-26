// Preload with node --import to test refresh and error handling without a network.
import { modelList } from './model-list.mjs';

globalThis.fetch = async (url) => {
  if (String(url) !== 'https://ai-gateway.vercel.sh/v1/models') throw new Error(`Unexpected fetch of ${url}`);
  const status = Number(process.env.OFFLINE_GATEWAY_STATUS ?? 200);
  return Response.json(status === 200 ? modelList : {}, { status });
};
