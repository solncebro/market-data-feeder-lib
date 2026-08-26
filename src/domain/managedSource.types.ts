import type { KlineInterval } from './marketData.types.js';

// The outcome distinguishes a legit absence from a transient failure: 'notOnExchange' means the
// exchange list simply lacks the symbol and 'noHistory' means it is listed but has no candles yet
// (e.g. a contract listed before trading starts) — both are legit absences (an empty snapshot is
// the correct answer; one such symbol must not blank a whole multi-symbol scope into a retry
// loop). A transient failure (REST error, timeout) REJECTS so the caller can roll back and let the
// client retry via reconnect.
type SymbolLoadOutcome = 'loaded' | 'alreadyLoaded' | 'notOnExchange' | 'noHistory' | 'aborted';

interface ManagedSource {
  start: () => void;
  loadAllSymbols: () => Promise<void>;
  ensureSymbolLoaded: (symbol: string) => Promise<SymbolLoadOutcome>;
  releaseSymbol: (symbol: string) => void;
  syncAllSymbols: () => Promise<void>;
  shutdown: () => Promise<void>;
  getInterval: () => KlineInterval;
}

export type { ManagedSource, SymbolLoadOutcome };
