import {
  planMemoryAssembly, planMemoryTurn, selectMemoryHistory, type MemoryAssemblyPorts, type MemoryAssemblyRequest,
  type MemoryHistoryRequest, type MemoryTurn, type MemoryTurnPorts,
} from '@alysium/rosemary/core';

// The original consumer shape still needs no count policy.
const legacyTurn: MemoryTurn = {
  conversationId: 'public-consumer', modelId: 'fixture/answer', mode: 'recent',
  requiredInput: 'Current question', maxInputTokens: 100, history: [],
};

export async function varyRecentPolicy(
  turnPorts: MemoryTurnPorts,
  history: MemoryHistoryRequest<number, string>,
  ports: MemoryAssemblyPorts<number, string, string, never>,
) {
  for (const recentMessageLimit of [5, 10, 20]) {
    const turn = await planMemoryTurn({ ...legacyTurn, recentMessageLimit }, turnPorts);
    if (turn.status === 'ready') {
      const state: 'intact' | 'policy_limited' | 'budget_limited' = turn.selection.state;
      console.log(state, turn.history.length * 2);
    } else if (turn.reason === 'invalid_recent_message_limit') {
      console.log(turn.estimatorVersion);
    }
    const request = { ...history, recentMessageLimit };
    const selected = await selectMemoryHistory(request, ports);
    if (selected.status === 'selected') console.log(selected.included, selected.rows);
    const assemblyRequest: MemoryAssemblyRequest<number, string> = {
      history: request, lifecycle: 'admitted', context: { mode: 'request_local' },
    };
    const assembled = await planMemoryAssembly(assemblyRequest, ports);
    if (assembled.status === 'refused' && assembled.reason === 'invalid_recent_message_limit') {
      console.log(assembled.estimatorVersion);
    }
  }
  // @ts-expect-error The SDK does not coerce a string policy.
  await planMemoryTurn({ ...legacyTurn, recentMessageLimit: '5' }, turnPorts);
  // @ts-expect-error Null is invalid rather than an omitted policy.
  await selectMemoryHistory({ ...history, recentMessageLimit: null }, ports);
}
