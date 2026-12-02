# Changelog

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
