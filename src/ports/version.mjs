export const MEMORY_HOST_CONTRACT_VERSION = '1.0.0';

/** @satisfies {import('./contracts.d.mts').MemoryHostPortStatus} */
export const MEMORY_HOST_PORT_STATUS = Object.freeze({
  // The front door's estimate, utf8-bytes-div2-v1.
  tokenEstimator: Object.freeze({ status: 'sdk-default' }),
  // The front door takes the app's history as it is.
  selector: Object.freeze({ status: 'fixture-only' }),
  // The app's record store, passed to createChatMemory as store.
  checkpointStore: Object.freeze({ status: 'app-supplied' }),
  // The in-process lock, which the app may replace with its own lock.
  scheduler: Object.freeze({ status: 'sdk-default' }),
  // The default writer, around the app's generate.
  writer: Object.freeze({ status: 'sdk-default' }),
  // The default admission, which admits every summary call, or the app's summaryCalls.
  admissionAndCharge: Object.freeze({ status: 'sdk-default' }),
  // The app's message index, passed to createChatMemory as searchIndex.
  conversationSearch: Object.freeze({ status: 'app-supplied' }),
});
