# CLAUDE.md — market-data-feeder-lib

> Architecture and development guide for the library half of the market-data feeder. The standalone
> feeder **server** lives in the `market-data-feeder` repository and builds on this package.

## Purpose

`@solncebro/market-data-feeder-lib` is the library half of the market-data feeder, extracted on
2026-08-25 from `market-data-feeder`: everything an app embeds into its own process. The split
exists because the two roles have opposite dependency needs — a library must borrow the shared
engines from its host (one copy of `trade-engine`/`websocket-engine` per process), while the
standalone server needs its own installed dependencies. This package is published; the shared
engines are peer dependencies. Peer floors (`trade-engine >=3.29.0 <4.0.0`, `websocket-engine >=0.3.0`)
cover every real consumer tree; the collection core / embedded source are exercised against
`^3.29` / `0.6.2` (feeder server, rubber).

What lives here:
- **Collection core (`MarketDataManager`, `src/source/`)** — the only component actually
  subscribed to the exchange; used by the feeder server AND by the embedded source.
- **Client (`MarketDataClient`, `src/client/`)** — the in-RAM mirror of the feeder channel,
  imported by strategy apps (rubber, volume-breaker, ma-chaser).
- **Embedded source (`src/embedded/`)** — the collection core run in-process by a
  single-consumer app (no WS, no mirror, no second process).
- **Wire protocol (`src/protocol/`)** — codec, message types and client-message validation,
  shared by the client here and the server in `market-data-feeder`.
- **Domain (`src/domain/`)** — types, constants and the source contracts: `FeederSource` +
  `StreamLiveness` (`feederSource.types.ts`) and `ManagedSource` + `SymbolLoadOutcome`
  (`managedSource.types.ts`) — moved here from the server's `subscriptionRegistry.types.ts`
  during the split, because `FeederSource extends ManagedSource`.
- **Utils** — `startIntervalScheduler`, `withTimeout` (the server imports `withTimeout` from
  here too).

`src/index.ts` is a pass-through barrel on purpose: the feeder server consumes these modules
directly, and a hand-picked export list would silently lag behind what it actually needs.

## Canonical source (`MarketDataManager`)

`src/source/marketDataManager.ts` is the only component actually subscribed to the exchange. An `EventEmitter`, it implements `FeederSource` (= `ManagedSource` + read methods + typed `on`/`off`). One instance per interval, created by the registry.

- **Buffer** `KLINE_BUFFER_SIZE = 499` candles per symbol (`klineListBySymbol`), plus `maValuesBySymbol`, `currentKlineBySymbol`, `subscriptionBySymbol`, `handlerBySymbol`.
- **Loading**: `loadAllSymbols` takes `getFuturesSymbols({ excludeTradifi: true })` — **crypto perpetuals only** (excludes tokenized TradFi perps via the normalized `TradeSymbol.isTradifi` flag — Binance marks them with contractType `TRADIFI_PERPETUAL`, Bybit with `symbolType` `stock`/`commodity` on an ordinary `LinearPerpetual` contractType; requires trade-engine ≥ 3.11.0 + exchange-engine ≥ 0.18.0) — filters `endsWith('USDT')`, loads all symbols over REST through the shared pacer (`RateLimitedRequestQueue` from `@solncebro/trade-engine`, per-fetch timeout `LOAD_KLINES_TIMEOUT_MS = 60_000` via `withTimeout`, progress every `KLINE_LOAD_PROGRESS_LOG_EVERY = 100`), then `subscribeToKlines`. **The backfill rate is per-exchange** (`resolveBackfillRequestsPerSecond` in `src/domain/constants.ts`): **Binance 16 req/s** (16 × weight-2 klines = 1920 weight/min, under Binance's per-IP `REQUEST_WEIGHT` cap of 2400/min, leaving headroom for the 30s ticker poll + `exchangeInfo`) and **Bybit 80 req/s** (Bybit uses per-endpoint IP limits, not a weight budget). `feeder.ts` builds ONE process-wide queue at the exchange's rate and injects it into every `MarketDataManager` (3rd constructor argument), so 5m/30m/4h share it and cannot stack into a burst; `DEFAULT_BACKFILL_QUEUE` (80) remains only the no-arg fallback for tests. Reads in `trade-engine` are not rate-limited (its rate-limit queue is for writes); the Binance HTTP client in `exchange-engine` adds its own per-IP weight throttle (parses `X-MBX-USED-WEIGHT-1M`, pre-emptively pauses reads near the cap, and backs off on HTTP 418), which covers every read path — backfill, ticker poll and watchdog refetch alike. `ensureSymbolLoaded(symbol)` does the same for a single symbol on demand through the same pacer; before fetching it checks the (cached) exchange symbol list — a symbol absent from a NON-empty list resolves `'notOnExchange'` without any REST call; after the awaited fetch it re-checks the buffer (`'alreadyLoaded'` if the bulk load populated it meanwhile) and `isShutDown` (`'aborted'`). The bulk apply-loop symmetrically skips symbols that already have a live handler (loaded on demand mid-bulk-load) so a stale REST copy never rolls back a live buffer — but overwrites handler-less leftovers of a previously failed bulk attempt. `loadAllSymbols` bails out on `isShutDown` at every stage (after the symbol-list fetch — so ~530 no-op tasks are not queued into the shared pacer; inside each queue task before the request; after `loadKlines` before subscriptions and load accounting — so an aborted load does not spray `symbolLoadFailed` into the digest).
- **MA**: `calculateAllMaValues` (`src/source/indicators.ts`) — SMA over `closePrice` for periods 25/50/100/200 (`MaValues`). Recomputed on every kline event, except the throttled branches.
- **`handleKline`** (wrapped in try/catch so an exception on one symbol does not kill the SDK callback loop) → `handleKlineUnsafe`: `isOlder` guard (a replayed candle older than the last one in the buffer → increment `skippedOlderKlineCountBySymbol` and return), a candle transition (`isNewCandle`) closes the previous candle and emits `klineClosed`, MA-recompute throttle `KLINE_UPDATE_THROTTLE_MS = 5000` (on a throttled tick the MA is taken from cache and `throttledMaRecomputeCount` is incremented), then `klineUpdated` + `klineUpdatedTick` emits.
- **Emits under a freshness guard** (`isKlineFresh`: age ≤ `STALENESS_THRESHOLD_MULTIPLIER × intervalMs`): `emitGuarded` (closed/updated) and `emitTickGuarded` (tick) drop stale/replayed candles — this protects downstream consumers in the apps from historical replays.
- **Gap repair** — the feeder self-heals holes and imprecise closes instead of relying on the trade-engine watchdog alone (the watchdog advances its per-symbol timestamp on any live kline, so after a short blip the missed candles are never replayed; and replayed candles older than the live tail are dropped by the `isOlder` guard anyway). Detection in `handleKlineUnsafe`: a candle arriving more than one interval past the buffer tail (a hole), or a candle transition without the exchange's closing frame (the "local seal" branch — its occurrences are counted in `locallyClosedCandleCount` and flushed once per heartbeat). Action: `scheduleGapRepair(symbol, fetchCount)` → a FIFO queue bounded by `MAX_CONCURRENT_GAP_REPAIRS = 3` (a mass-gap avalanche after a transport blip must not monopolize the shared pacer) with a per-symbol `GAP_REPAIR_COOLDOWN_MS = 600_000` (bounds sparse symbols whose "gaps" are legit — the exchange never created the candle). `runGapRepair` refetches the last `gap + 2` candles (cap `KLINE_BUFFER_SIZE`) through the shared pacer, re-checks `isShutDown` and that the symbol is still buffered (released/delisted mid-repair → drop), then `mergeRepairedKlines` (`src/source/gapRepair.ts`, pure): only exchange-confirmed CLOSED candles strictly below the live forming candle are merged (the live tail is never rolled back to an older REST snapshot of itself); equal timestamps replace only when the values differ (corrects a locally sealed close price), missing candles are inserted in order, then sort + trim. A non-empty merge recomputes MA and emits `symbolReseeded`; a failed/empty refetch emits `symbolLoadFailed` (digest) and leaves the hole until the next detection. **Accepted limitations** (deliberate): `klineClosed` is never re-emitted retroactively for repaired candles (a double signal to a strategy is worse than a missed one — the strategy already acted), and the client re-emits nothing on a reseed (same semantics as a reconnect snapshot).
- **Undergrown backfill** — a symbol whose buffer sits far below the history its anchor implies (a truncated REST load: the exchange momentarily served 1-4 candles instead of the full window — the AEHRUSDT incident) would otherwise stay broken until a full restart, because `computeSymbolListDelta` never re-adds an already-loaded symbol. Detection rides the 60s staleness scan (`scanUndergrownSymbols`): `expected = min(KLINE_BUFFER_SIZE, floor((now − anchor) / intervalMs))` where the anchor is `TradeSymbol.launchTimestamp` (via `connector.futures.tradeSymbols`) overridden by an accepted history start (below); an unknown anchor (symbol momentarily absent from the trade-symbol cache) leaves the symbol's state fully untouched — unknown must read neither as healthy nor as broken. Undergrown = `bufferLen + UNDERGROWN_TOLERANCE (3) < expected` — a genuinely young symbol is NOT flagged. Action: `scheduleGapRepair(symbol, KLINE_BUFFER_SIZE)` through the same gap-repair queue (concurrency cap 3 + shared pacer + per-symbol cooldown bound the REST cost; the healed buffer reaches clients as a reseed). **Convergence guard** (the load-bearing correctness mechanism, in `handleRepairConverged`): only a FULL-window refetch (`fetchCount >= KLINE_BUFFER_SIZE`) that adds nothing (`changedCount === 0`) while still undergrown may vote that the exchange serves no more — a 2-candle seal/hole repair returning known candles proves nothing about the missing depth — and the latch requires TWO consecutive votes (`pendingBackfillConvergeSet`; the incident itself IS a transient full-window truncation, so one measurement never latches — mirrors the mass-removal confirm-on-second-sync guard). The latch (`backfillConvergedSet`) emits `symbolBackfillStuck` (once per episode), pauses the scan's full backfills, and switches to an **hourly re-probe** (`CONVERGED_REPROBE_INTERVAL_MS`) so a persistent transient heals within the hour instead of never. Any merge that adds data drops the latch and resumes normal retries; `symbolBackfillRecovered` fires only when the buffer actually caught up (a partial merge is not a recovery). After `CONVERGED_ACCEPT_REPROBE_COUNT (2)` consecutive reconfirming re-probes the short history is **accepted as the exchange's truth** (`acceptedHistoryStartMsBySymbol` — the expectation re-anchors at the symbol's own first candle, `symbolBackfillRecovered` fires, the symbol leaves the digest): a contract that starts trading later than its listing time is the Bybit norm (~a day ahead), not an anomaly to alarm on for weeks. Accepted limitation: a truncation that outlives ~2 latched hourly re-probes is indistinguishable from the exchange's truth and is accepted (the operator saw the stuck episode in the digest meanwhile). All four structures are cleaned in `releaseSymbol`/`shutdown` so a re-listing backfills afresh.
- **Staleness watchdog** (`startIntervalScheduler`, `STALENESS_CHECK_INTERVAL_MS = 60_000`, heartbeat every `STALENESS_HEARTBEAT_EVERY_N_TICKS = 15` ticks): counts `consecutiveStaleScanCountBySymbol`; at `PERSISTENT_STALE_THRESHOLD_TICK_COUNT = 10` it emits the `persistentStaleSymbol` event (and `persistentStaleRecovered` when a fresh candle later returns for that symbol). The heartbeat also flushes the aggregates of skipped older candles and skipped stale emits (`skippedStaleEmitCount`) — both are counted and logged once per heartbeat, never per event, to keep log volume bounded.
- **Silence watchdog** (`SILENCE_CHECK_INTERVAL_MS = 10_000`, threshold `SILENCE_THRESHOLD_MS = 45_000`): `lastInboundAtMs` (updated by `recordInboundMessage` on any inbound message, anchored at the first subscription); edge-triggered `streamSilent` when silence exceeds the threshold, `streamResumed` on return. The main fast transport-death detector — see "Active diagnostics".
- **`syncAllSymbols`**: FIRST `await exchangeConnector.refreshFuturesTradeSymbols()` (trade-engine ≥3.9.0) — `getFuturesSymbols` reads an in-memory cache that otherwise loads once at `initialize()`, so without the refresh the hourly sync compared the cached list against itself and could never see a listing or delisting. Then `getFuturesSymbols({ excludeTradifi: true })` → guards → `computeSymbolListDelta` (`src/source/symbolListDelta.ts`) → for added: `ensureSymbolLoaded` + `emit('symbolAdded')` (per-symbol try/catch — one failed new listing does not kill the sync; retried next hour); for removed: the **mass-removal guard** (`src/source/symbolRemovalGuard.ts`, pure `evaluateSymbolRemovalList`). Guards: an empty fetched list → warn + skip the whole sync (no mass purge on a broken list read); a mass removal (`removedCount ≥ MIN_REMOVED_SYMBOL_COUNT_FOR_GUARD = 10` AND share > `MAX_REMOVED_SYMBOL_SHARE = 0.2` of the loaded count at delta time) is **deferred and applied only when the NEXT hourly sync confirms it** (intersection of two consecutive removal sets — a transient glitch never confirms, a real mass delisting converges on the second sync); small removals apply immediately. A deferral raises the edge-triggered `symbolSyncAnomaly` event (immediate Telegram alert, non-escalating). Known limitation: `loadAllSymbols` at startup trusts the list the same way — an empty list at startup yields a "successful" zero-symbol load.
- **`releaseSymbol`**: `unsubscribeKlines` + full cleanup of every per-symbol Map for that symbol.
- **Post-shutdown guard**: `shutdown()` sets `isShutDown`; `handleKline` early-returns on a late SDK callback, `ensureSymbolLoaded`/`loadAllSymbols`/`subscribeToKlines`/gap repairs all bail — so a torn-down source can neither emit nor re-subscribe on the exchange after teardown. Each `unsubscribeKlines` in `shutdown()` is individually try/caught (one throwing unsubscribe must not strand the rest subscribed).
- **Teardown frees memory eagerly + logs it**: after unsubscribing, `shutdown()` **explicitly clears every per-symbol Map** (`klineListBySymbol`, `maValuesBySymbol`, `currentKlineBySymbol`, the staleness/gap-repair/volume bookkeeping) and calls `removeAllListeners()`. Relying on the whole instance to be garbage-collected was not enough: a backfill/gap-repair task still queued in the shared pacer keeps the source reachable through its closure, so the kline history (up to `KLINE_BUFFER_SIZE` candles per symbol — the heavy part) stayed resident until that task drained. Clearing here releases the candles the moment the interval is torn down. `shutdown()` then logs `[MarketData] Interval torn down — released N symbols, M klines [interval]` — the teardown used to be silent, so it was impossible to confirm from the logs that an unused interval was actually released.
- **24h volume** — `getVolume24h` reads `exchangeConnector.getTicker(symbol, Futures)?.quoteVolume` (cache miss → `+Infinity`). A background scheduler `startVolumeRefreshScheduler` (`VOLUME_REFRESH_INTERVAL_MS = 30_000`) polls `getVolume24h` for every buffered symbol and emits `volume24h` whenever the value changes (skips `+Infinity`). The server forwards the event to clients via `broadcastScoped`; the client applies it to the mirror store. There is no dedicated ticker WebSocket subscription.
- The source of interval lengths in ms is `resolveIntervalMs` (`src/domain/constants.ts`, the `INTERVAL_MS_BY_KEY` map).
- **Diagnostic getters** (for the Telegram bot): `getStreamLiveness()` → `{ lastInboundAtMs, silenceMs, isStreamSilent }` (the live state of the source stream), `getFreshSymbolCount()` (symbols minus stale), `getPersistentStaleCount()` (`consecutiveStaleScanCountBySymbol.size`). The heartbeat-reset counters `skippedOlderKlineCountBySymbol` / `throttledMaRecomputeCount` are intentionally NOT exposed (a menu read would catch a meaningless partial sample, since they reset on the ~15-min heartbeat).

## Client (`MarketDataClient`)

`src/client/marketDataClient.ts` is an `EventEmitter` that implements `MarketDataSource` (`src/client/marketDataSource.types.ts`), an in-RAM mirror of the channel. Created **one per interval** that the app needs.

- Transport — `ReliableWebSocket` from `@solncebro/websocket-engine` (auto-reconnect). On `onOpen` it sends a `subscribe` message (`interval` / `scope` / `events` / `wantMa` from `MarketDataClientArgs`). The transport-level stale detector is NOT used (it only arms when a `heartbeat` constructor arg is passed; the previously passed `staleThreshold` config was inert dead code and has been removed) — data staleness is handled by the client itself, see the self-heal below.
- **Staleness self-healing**: a periodic check (every `CLIENT_STALE_CHECK_INTERVAL_MS = 15_000`) tracks how long `isStale()` has been continuously true; past `CLIENT_FORCE_RECONNECT_STALE_MULTIPLIER (2) × dataStaleThresholdMs` the client warns, emits `connectionLost('stale data — forcing reconnect')` and **recreates the transport** (the socket field is mutable; `createSocket()` builds a fresh `ReliableWebSocket`). This covers a silently lost server-side subscription (socket alive, heartbeats flowing, no data) AND resurrects a transport that exhausted its retry budget into a terminal FAILED state during a long feeder outage. Known benign edge: a symbols-scope of entirely absent symbols cycles a reconnect once per ~2 thresholds. `staleThresholdMs` / `staleCheckIntervalMs` are injectable via `MarketDataClientArgs` (test seams).
- **`MirrorStore`** (`src/client/mirrorStore.ts`) holds candle buffers (cap `KLINE_BUFFER_SIZE`), MA, the current forming candle and the 24h volume. `applySnapshot`/`applySymbolAdded` seed symbols; `applyKlineClosed`/`applyKlineUpdated`/`applyKlineTick` update the buffer (via `applyKlineToBuffer`: older → drop, same `openTimestamp` → replace, new → push with trim); `retainSymbols` after the final snapshot drops symbols outside the snapshot (and the client prunes `lastUpdateMsBySymbol` for the dropped symbols at the same moment — no slow leak of delisted keys).
- **Same events out**: for each server message the client applies it to the mirror and re-emits `klineClosed` / `klineUpdated` / `klineUpdatedTick` / `symbolAdded` / `symbolRemoved` — identical to the in-process manager, so strategy code switches to the feeder without edits.
- **Read API** `MarketDataSource`: `getInterval` / `getIntervalMs` / `getMaValues` / `getKlineList` / `getCurrentKline` / `getSymbolList` / `getLastKlineOpenTimestamp` / `getLastUpdateTimestamp` / `getVolume24h` / `isStale` / `getStaleSymbolList`.
- `waitUntilReady(timeoutMs = 30_000)` resolves on the first `snapshot` with `isFinal: true` (or rejects on timeout). `isStale` is true until the final snapshot or if the last **data** message (any message except `heartbeat`) is older than the resolved threshold (`resolveDataStaleThresholdMs` in `dataStaleness.ts`): the base `CLIENT_STALE_THRESHOLD_MS = 45_000` for subscriptions with a high-frequency event (`klineUpdated`/`klineUpdatedTick`), and `intervalMs + base` for closed-only subscriptions (one message per interval is legit — the flat 45s made a healthy closed-only channel read stale most of every interval). Heartbeats are intentionally excluded so a live-but-stale connection is correctly detected. **Trade-off (documented for app owners):** on a closed-only channel `isStale()` reacts up to one interval late to a genuinely dead subscription; `volume24h` traffic usually masks this for liquid scopes, and a tight health gate should include `klineUpdated` in the event set. The pre-ready phase uses a larger self-heal floor (`CLIENT_PRE_READY_FORCE_RECONNECT_MS = 300_000`) so a cold-feeder bulk load (minutes on Binance) is never mistaken for a dead subscription.
- **`connectionLost` / `connectionRestored`** events are emitted on `onNotify` from `ReliableWebSocket` and on the next snapshot completion, respectively. Apps can listen to react to feeder disconnects.
- **`volume24h`** messages from the server are applied to the mirror store (`applyVolume24h`) so `getVolume24h` always returns the latest polled value.

## Embedded source (`src/embedded/embeddedMarketDataSource.ts`)

For a machine where ONE app is the only consumer, a separate feeder process doubles the RAM: the server buffer and the client mirror hold the same `KLINE_BUFFER_SIZE` klines per symbol, plus a second Node runtime and the WS/JSON hop. `createEmbeddedMarketDataSource({ exchangeName, exchangeApiKey, exchangeSecret, interval, onNotify?, onSymbolIssue?, marketDataLeader?, shouldRecalculateMaOnUnclosedKline? })` runs the core in-process instead: it builds its **own** `ExchangeConnector` for the futures market only (`marketType: Futures` — no spot lists, tickers or streams; kline watchdog tuned with the same `KLINE_WATCHDOG_*` constants as `feeder.ts`, so market data never shares a connector with the host's order path; with `marketDataLeader` it takes trade symbols and tickers from that already initialized connector via `shareMarketDataFrom`), a dedicated `RateLimitedRequestQueue` (`resolveBackfillRequestsPerSecond`) and one `MarketDataManager` (fourth constructor argument `MarketDataManagerSettingsArgs`: `shouldRecalculateMaOnUnclosedKline`, default `true`; `false` — moving averages are recalculated only on a closed kline, unclosed-kline updates carry the last calculated values, the last-update timestamp is still written), and wraps them in `EmbeddedMarketDataSource` — a thin adapter implementing the client-side `MarketDataSource` contract:

- Delegating read API + pass-through `klineClosed`/`klineUpdated`/`klineUpdatedTick`/`symbolAdded`/`symbolRemoved`.
- `streamSilent` → `connectionLost(reason)`, `streamResumed` → `connectionRestored`: exchange-stream silence is the embedded counterpart of losing the feeder socket, so host-side guards (e.g. trade-engine's `FeederConnectionGuard`) work unchanged. `isStale()` reads `getStreamLiveness().isStreamSilent` (flips after `SILENCE_THRESHOLD_MS` = 45s — stricter than the client's closed-only `interval + 45s`).
- `waitUntilReady(timeoutMs)` = `start()` + `loadAllSymbols()` under `withTimeout`, then arms the hourly `syncAllSymbols` scheduler (`SYMBOL_LIST_SYNC_INTERVAL_MS` — in the standalone process that timer lives in `FeederServer.startSymbolListSync`; without the adapter's own timer the embedded universe would freeze at its startup composition).
- Whole-source degradations (`sourceMassStale`/`sourceMassStaleRecovered`/`symbolSyncAnomaly`) go to `onNotify`; per-symbol issues (`persistentStaleSymbol`/`symbolLoadFailed`/`symbolBackfillStuck`) never go to `onNotify` (no health-monitor dedup/batching here, so per-symbol forwarding would spam the channel) — the host receives them only through the optional `onSymbolIssue({ symbol, reason })` callback (`SymbolIssueArgs`, `reason` = the core event name) and does its own dedup/batching; without the callback they stay in the core's own logs.
- `shutdown()` (idempotent): stop the sync scheduler → `manager.shutdown()` → tear down its own connector.

The standalone server topology is untouched — pick per machine: shared feeder process for many consumers, embedded core for one. First consumer: rubber (`MARKET_DATA_SOURCE=embedded`).

## Consumers

- **Apps** (rubber, volume-breaker, ma-chaser) import `MarketDataClient` /
  `createEmbeddedMarketDataSource` from this package.
- **The feeder server** (`market-data-feeder`) imports the collection core, the protocol and the
  contracts as a regular dependency.
- A fourth consumer speaks the wire protocol WITHOUT this package: `kliner-autotrade-funding`
  has an in-house client — any protocol change must stay compatible with it, not only with
  `MarketDataClient`.

## Stack and commands

| | |
|---|---|
| Runtime | Node.js (ESM, `type: module`, NodeNext) |
| TypeScript | ^5.7, strict |
| Transport (client) | `@solncebro/websocket-engine` (`ReliableWebSocket`) — peer dependency |
| Exchange | `@solncebro/trade-engine` (`ExchangeConnector`, `logger`, `ExchangeNameEnum`) — peer dependency |
| Tests | vitest (`src/__tests__/unit/`, 26 files) |

`yarn build` (lint + test + `tsc`) · `yarn lint` / `yarn typecheck` (`tsc --noEmit`) · `yarn test` / `yarn test:watch`.

Publishing is done by the owner (`prepublishOnly` runs the full build). 0.1.0 was published on
2026-08-26; consumers install it from the registry by version — no hand-copied `dist/` in their
`node_modules` any more.

## `src/` structure

```
src/
  index.ts                        # pass-through barrel (see Purpose)
  domain/
    constants.ts                  # KLINE_BUFFER_SIZE, STALENESS_THRESHOLD_MULTIPLIER, SYMBOL_LIST_SYNC_INTERVAL_MS, KLINE_WATCHDOG_*, resolveIntervalMs, resolveBackfillRequestsPerSecond
    marketData.types.ts           # Kline, KlineInterval, MaValues, StaleSymbolInfo
    events.types.ts               # source listener types
    snapshot.types.ts             # MarketDataSnapshotEntry
    subscription.types.ts         # SubscriptionScope, FeedEventName
    feederSource.types.ts         # FeederSource (canonical-source contract) + StreamLiveness
    managedSource.types.ts        # ManagedSource + SymbolLoadOutcome (the registry-facing half of the contract)
  source/
    marketDataManager.types.ts    # MarketDataManagerSettingsArgs (manager settings, fourth constructor argument)
    marketDataManager.ts          # canonical source: subscriptions/buffer/MA/staleness/sync/liveness getters + volume24h refresh scheduler + mass-stale detector + gap repair
    indicators.ts                 # calculateAllMaValues (SMA 25/50/100/200)
    symbolListDelta.ts + .types.ts # computeSymbolListDelta (added/removed)
    symbolRemovalGuard.ts         # evaluateSymbolRemovalList (mass-removal confirm-on-second-sync guard)
    gapRepair.ts                  # mergeRepairedKlines (pure merge of a REST-refetched slice into a live buffer)
    massStale.ts                  # crossesMassStaleThreshold (ratio + min-symbols guard)
  client/
    marketDataClient.ts + .types.ts      # in-RAM channel mirror, event re-emit; connectionLost/connectionRestored events; isStale by data messages only
    marketDataSource.types.ts            # MarketDataSource (shared read+event contract)
    mirrorStore.ts + .types.ts           # client-side mirror buffers
    dataStaleness.ts              # isDataStale / isDataFreshnessMessage (heartbeat excluded from staleness clock)
  embedded/
    embeddedMarketDataSource.ts + .types.ts  # in-process adapter over MarketDataManager (see "Embedded source")
  protocol/
    messages.types.ts             # ClientMessage / ServerMessage / FeederMessage
    codec.ts                      # encodeMessage / decodeMessage (+ type validation)
    clientMessageValidation.ts    # isValidSubscribe (interval/scope/symbol/cap validation at the boundary)
  utils/
    intervalScheduler.ts          # startIntervalScheduler (tick + heartbeat + error handling)
    timeout.ts                    # withTimeout
  __tests__/unit/                 # vitest (26 files: core, client, embedded, protocol)
```

## Conventions

- **Interfaces without the `I` prefix** (`FeederSource`, `MarketDataSource`, `ManagedSource`, `Kline`, `MaValues`).
- Booleans — `is*` / `has*` / `should*`; never `bar`, only `kline`/`klineClosed`/`klineUpdated`.
- Collections — `*BySymbol` / `*ByInterval` / `*List` / `*Set`.
- Only `info` / `warn` / `error`; the symbol and key parameters go in the log text, not only in the JSON payload.
- All relative quantities are in percent, not bps (project rule).
- No Cyrillic anywhere in the codebase.
