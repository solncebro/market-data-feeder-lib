import type { ExchangeNameEnum } from '@solncebro/trade-engine';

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
}

export type { CreateEmbeddedMarketDataSourceArgs, EmbeddedMarketDataSourceArgs, SymbolIssueArgs };
