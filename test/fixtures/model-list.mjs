// Synthetic responses for the Gateway parser. Prices and limits are test inputs.
export const modelList = {
  object: 'list',
  data: [
    { id: 'anthropic/claude-haiku-5.5', context_window: 1_000_000, max_tokens: 128_000,
      pricing: { input_tiers: [{ cost: '1', min: 0, max: 100_001 }, { cost: '5', min: 100_001 }] } },
    { id: 'fixture/tiers', context_window: 991_000, max_tokens: 64_000,
      pricing: { input_tiers: [{ min: 0, cost: 1 }, { min: 32_000, cost: 2 }, { min: 128_000, cost: 3 }] } },
    { id: 'fixture/no-start', context_window: 1_050_000, max_tokens: 128_000,
      pricing: { input_tiers: [{ cost: '2' }, { min: 272_001, cost: '3' }] } },
    { id: 'fixture/override', context_window: 1_050_000, max_tokens: 128_000,
      pricing: { input_tiers: [{ min: 0, cost: 1 }, { min: 272_001, cost: 2 }] } },
    { id: 'fixture/flat', context_window: 1_000_000, max_tokens: 65_000,
      pricing: { input_tiers: [{ min: 0, cost: 2 }, { min: 500_000, cost: 2 }] } },
    { id: 'fixture/basic', context_window: 1_000_000, max_tokens: 65_000, description: 'Ignored field' },
    { id: 'fixture/no-output', context_window: 1_000_000, max_tokens: 0 },
    { id: 'fixture/zero-window', context_window: 0 },
    { id: 'fixture/no-window' },
  ],
};
