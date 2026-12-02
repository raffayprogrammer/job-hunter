/**
 * A target is described by an ordered list of strategies. The resolver walks
 * them from most stable to least and reports which tier worked — a target
 * resolving off tier 1 is the early sign that LinkedIn changed its markup.
 */
export type StrategyKind = 'known' | 'aria' | 'semantic' | 'structural';

export const TIER_ORDER: readonly StrategyKind[] = ['known', 'aria', 'semantic', 'structural'] as const;

export type Strategy =
  | { kind: StrategyKind; css: string }
  | { kind: StrategyKind; aria: { role?: string; name?: string } }
  | { kind: StrategyKind; attr: { name: string; contains: string } }
  | { kind: StrategyKind; xpath: string };

export interface Target {
  /** Stable key used for metrics, e.g. "react-button". */
  action: string;
  description: string;
  strategies: Strategy[];
}

export interface Resolved<T> {
  handle: T;
  strategy: StrategyKind;
  used: string;
}
