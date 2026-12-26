import { createChatMemory, createModelFacts } from '@alysium/rosemary';

const memory = createChatMemory({ model: 'anthropic/claude-haiku-5.5', models: createModelFacts({ refreshMs: false }), compaction: false, search: false });

const turn = await memory.prepareTurn({
  conversationId: 'lisbon-trip',
  instructions: 'You plan trips.',
  history: [
    { role: 'user', content: 'Plan two days in Lisbon.' },
    { role: 'assistant', content: 'Day one: Alfama. Day two: Belém.' },
  ],
  message: { role: 'user', content: 'Swap the days.' },
});

console.log(turn); // When ready: streamText({ model, instructions: 'You plan trips.', messages: turn.messages }).
