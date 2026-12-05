import type { ExchangeConnector, ExchangeNameEnum } from '@solncebro/trade-engine';

import type { KlineInterval } from '../domain/marketData.types.js';
import type { FeederSource } from '../domain/feederSource.types.js';

interface SymbolIssueArgs {
  symbol: string;
  reason: string;
}

interface EmbeddedMarketDataSourceArgs {
  source: FeederSource;
  onNotify?: (message: string) => void;
  onSymbolIssue?: (args: SymbolIssueArgs) => void;
  teardownConnection?: () => Promise<void> | void;
}

interface CreateEmbeddedMarketDataSourceArgs {
  exchangeName: ExchangeNameEnum;
  exchangeApiKey: string;
  exchangeSecret: string;
  interval: KlineInterval;
  onNotify?: (message: string) => void;
  onSymbolIssue?: (args: SymbolIssueArgs) => void;
  /** An already initialized connector to take trade symbols and tickers from, instead of loading and polling them again. */
  marketDataLeader?: ExchangeConnector;
  /** Forwarded to MarketDataManager; defaults to true. */
  shouldRecalculateMaOnUnclosedKline?: boolean;
}

export type { CreateEmbeddedMarketDataSourceArgs, EmbeddedMarketDataSourceArgs, SymbolIssueArgs };
