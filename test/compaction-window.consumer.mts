import { planMemoryTurn, type CompactionWindowReport, type MemoryTurn, type MemoryTurnPorts } from '@alysium/rosemary/core';

const turn: MemoryTurn = {
  conversationId: 'public-consumer', modelId: 'fixture/answer', mode: 'compaction',
  requiredInput: 'Current question', maxInputTokens: 200_000, history: [],
};
// @ts-expect-error A soft target is a token count; with no target, compaction is due at the percentage of the hard limit.
const modelLimitTarget: MemoryTurn = { ...turn, compactionWindow: 'model_limit' };

export async function planEachAgentWindow(ports: MemoryTurnPorts) {
  for (const settings of [{}, { compactionWindow: 400_000 }, { compactionPercentOfLimit: 100 }]) {
    const plan = await planMemoryTurn({ ...turn, modelMaxInputTokens: 1_000_000, ...settings }, ports);
    if (plan.status === 'ready' && plan.compactionWindow) {
      const report: CompactionWindowReport = plan.compactionWindow;
      const setBy: 'target' | 'percent' | 'hard_limit' = report.setBy;
      const hardLimitSetBy: 'model_limit' | 'host_budget' = report.hardLimitSetBy;
      const raisedFrom: 'target' | 'percent' | null = report.raisedFrom;
      const target: number | null = report.target;
      const estimated: number | null = report.estimatedConversationTokens;
      const due: boolean | null = report.due;
      if (due) console.log(report.thresholdTokens, report.hardLimitTokens, hardLimitSetBy, report.percentOfLimit, setBy, raisedFrom, target, estimated);
    } else if (plan.status === 'refused' && plan.reason === 'invalid_compaction_window') {
      console.log(plan.estimatorVersion, modelLimitTarget);
    }
  }
}
