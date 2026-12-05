# Changelog

## [0.3.0] - 2026-12-05 — futures-only embedded source, shared connector, optional MA recalculation

### Changed

- **The embedded source (`createEmbeddedMarketDataSource`) now creates its `ExchangeConnector` for the
  futures market only** (`marketType: MarketTypeEnum.Futures`, `src/embedded/embeddedMarketDataSource.ts`):
  spot instrument lists, the spot tickers summary and spot streams are no longer created. The manager
  only ever read futures, so the data is unchanged; the connector no longer polls or loads spot.

### Added

- **`marketDataLeader`** — optional field of `CreateEmbeddedMarketDataSourceArgs`
  (`src/embedded/embeddedMarketDataSource.types.ts`): an already initialized `ExchangeConnector` to take
  trade symbols and tickers from (`shareMarketDataFrom`) instead of loading and polling them again.
  Without it nothing changes.
- **`shouldRecalculateMaOnUnclosedKline`** — optional setting (default `true`), passed as the fourth
  argument of `MarketDataManager` (`MarketDataManagerSettingsArgs`, new exported type from
  `src/source/marketDataManager.types.ts`) and as a field of `CreateEmbeddedMarketDataSourceArgs`. With
  `false` the moving averages are recalculated only on a closed kline; updates of the unclosed kline
  carry the last calculated values. The last-update timestamp is written as before.

### Dependencies

- `peerDependencies`: `@solncebro/trade-engine` `>=3.16.0 <4.0.0` → `>=3.29.0 <4.0.0` (the futures-only
  connector needs `config.marketType`, added in trade-engine 3.29.0; the peer floor rises accordingly).
  `devDependencies`: `@solncebro/trade-engine` `^3.28.0` → `^3.29.0`. `websocket-engine` is unchanged.

### Verified

- `yarn build`: lint clean, 26 test files / 129 tests passed, `tsc` clean.

## [0.2.0] - 2026-12-02 — per-symbol issue callback for the embedded source

### Added

- **`onSymbolIssue`** — optional callback on `createEmbeddedMarketDataSource` and on
  `EmbeddedMarketDataSource` (`src/embedded/embeddedMarketDataSource.ts`,
  `embeddedMarketDataSource.types.ts`): `onSymbolIssue?: (args: SymbolIssueArgs) => void`. It is
  called once per per-symbol core event: `persistentStaleSymbol`, `symbolLoadFailed`,
  `symbolBackfillStuck`. Without it nothing changes (the events stay in the core's own logs and are
  still not sent to `onNotify`), so existing callers are unaffected. The host is expected to dedup
  and batch these itself — hundreds of symbols can fire at once.
- **`SymbolIssueArgs`** — new exported type `{ symbol: string; reason: string }`; `reason` is the
  core event name (`'persistentStaleSymbol' | 'symbolLoadFailed' | 'symbolBackfillStuck'`, typed as
  `string`).

### Dependencies

- `devDependencies` only: `@solncebro/trade-engine` `^3.21.0` → `^3.28.0`,
  `@solncebro/websocket-engine` `>=0.6.0 <1.0.0` → `>=0.6.2 <1.0.0`. `peerDependencies`
  (`trade-engine >=3.16.0 <4.0.0`, `websocket-engine >=0.3.0 <1.0.0`) are unchanged.

### Verified

- `yarn build`: lint clean, 24 test files / 121 tests passed, `tsc` clean.

## 0.1.0

- Initial release: library half of `market-data-feeder` extracted into its own package —
  `domain/` (types, constants, `FeederSource`/`StreamLiveness`/`ManagedSource`/`SymbolLoadOutcome`
  contracts), `protocol/` (codec, message types, client message validation), `source/` (kline
  collection core), `client/` (`MarketDataClient`, mirror, staleness), `embedded/` (in-process
  source), `utils/` (`startIntervalScheduler`, `withTimeout`).
- The feeder server keeps its own repository (`market-data-feeder`) and depends on this package.
