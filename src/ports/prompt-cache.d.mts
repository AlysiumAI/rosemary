export type MemoryPromptCachingType = 'explicit' | 'implicit' | 'unknown';

export type MemoryPromptCacheQualification =
  | 'qualified'
  | 'missing_entry'
  | 'surface_ineligible'
  | 'provider_boundary_unverified';

export type MemoryPromptCachePart =
  | {
      readonly stability: 'stable';
      /** Opaque host identity covering the exact final serialized part at this position. */
      readonly identity: string;
    }
  | { readonly stability: 'turn_local' };

export interface MemoryPromptCacheRequest {
  readonly historyEnabled: boolean;
  readonly carriesCheckpoint: boolean;
  /**
   * Host verdict that a request carrying a record may be cached in this scope: its record frame is byte-identical for
   * the record's life, and the provider boundary, isolation and retention are approved. Left out, such a request is
   * ineligible with `checkpoint_carried`. When qualified, give the record's part a `stable` identity that changes
   * whenever its bytes do; the usual qualification, route and prefix checks still apply.
   */
  readonly checkpointQualification?: 'qualified';
  readonly providerCaching: MemoryPromptCachingType;
  /** Host verdict for this surface, provider, model and content boundary. */
  readonly qualification?: MemoryPromptCacheQualification;
  /** Known route of this attempt. Transparent substitution is determined from served-route evidence. */
  readonly route: 'primary' | 'fallback';
  /** Final prompt order, including tools or framing before the messages when the provider does so. */
  readonly parts: readonly MemoryPromptCachePart[];
  /**
   * Optional exact part identities from a prior qualified attempt in the same authorized scope,
   * model, and epoch. The host supplies these for comparison only.
   */
  readonly previousStablePrefix?: readonly string[];
}

export type MemoryPromptCachePlan =
  | {
      readonly status: 'eligible';
      /** The host may use an authorized session belonging to this epoch. */
      readonly affinity: 'scoped';
      readonly providerCaching: Exclude<MemoryPromptCachingType, 'unknown'>;
      /** Position immediately after the last contiguous host-approved stable part. */
      readonly prefixLength: number;
      /** Exact common-prefix parts, or null when no prior comparable prefix was provided. */
      readonly matchingPreviousParts: number | null;
    }
  | {
      readonly status: 'ineligible';
      readonly reason: 'history_off' | 'checkpoint_carried' | 'unknown_caching_type';
      readonly affinity: 'off';
      readonly providerCaching: MemoryPromptCachingType;
    }
  | {
      readonly status: 'ineligible';
      readonly reason:
        | Exclude<MemoryPromptCacheQualification, 'qualified'>
        | 'fallback_route'
        | 'no_stable_prefix';
      readonly affinity: 'default';
      readonly providerCaching: Exclude<MemoryPromptCachingType, 'unknown'>;
    };
