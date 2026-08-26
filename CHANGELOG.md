# Changelog

## 0.1.0

- Initial release: library half of `market-data-feeder` extracted into its own package —
  `domain/` (types, constants, `FeederSource`/`StreamLiveness`/`ManagedSource`/`SymbolLoadOutcome`
  contracts), `protocol/` (codec, message types, client message validation), `source/` (kline
  collection core), `client/` (`MarketDataClient`, mirror, staleness), `embedded/` (in-process
  source), `utils/` (`startIntervalScheduler`, `withTimeout`).
- The feeder server keeps its own repository (`market-data-feeder`) and depends on this package.
