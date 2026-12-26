// Run separately with --strict --exactOptionalPropertyTypes to distinguish omitted and explicit undefined.
import type { MemoryGenerate, MemoryGenerateResult } from '@alysium/rosemary';

// AI SDK 7 can return an explicit undefined even with exactOptionalPropertyTypes enabled.
const reply = { text: '{}', finishReason: 'stop' };
const omitted: MemoryGenerate = async () => reply;
const absent: MemoryGenerate = async () => ({ ...reply, providerMetadata: undefined });
const tagged: MemoryGenerate = async () => ({ ...reply, providerMetadata: { gateway: { generationId: 'gen' } } });

// A malformed gateway must still fail even if the outer metadata field is optional.
type Reject<T extends false> = T;
type InvalidGateway = Reject<
  { gateway: string } extends MemoryGenerateResult['providerMetadata'] ? true : false
>;
