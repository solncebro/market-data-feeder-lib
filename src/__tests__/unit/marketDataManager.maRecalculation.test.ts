import { afterEach, describe, expect, it, vi } from 'vitest';

import { RateLimitedRequestQueue } from '@solncebro/trade-engine';
import type { ExchangeConnector, Kline } from '@solncebro/trade-engine';

import { MarketDataManager } from '../../source/marketDataManager.js';
import type { MarketDataManagerSettingsArgs } from '../../source/marketDataManager.types.js';
import type { MaValues } from '../../domain/marketData.types.js';

const INTERVAL_MS = 1_800_000;
const SYMBOL = 'BTCUSDT';
const HISTORY_LENGTH = 30;
const HISTORY_CLOSE_PRICE = 100;
const FIRST_OPEN_MS = 1_700_000_000_000 - (1_700_000_000_000 % INTERVAL_MS);
const LIVE_OPEN_MS = FIRST_OPEN_MS + HISTORY_LENGTH * INTERVAL_MS;

function makeKline(openTimestamp: number, closePrice: number, isClosed: boolean): Kline {
  return {
    openTimestamp,
    openPrice: closePrice,
    highPrice: closePrice,
    lowPrice: closePrice,
    closePrice,
    volume: 1,
    closeTimestamp: openTimestamp + INTERVAL_MS - 1,
    quoteAssetVolume: 1,
    numberOfTrades: 1,
    takerBuyBaseAssetVolume: 1,
    takerBuyQuoteAssetVolume: 1,
    isClosed,
  };
}

interface Harness {
  manager: MarketDataManager;
  pushKline: (kline: Kline) => void;
  updatedMaList: MaValues[];
  closedMaList: MaValues[];
}

async function createLoadedManager(options?: MarketDataManagerSettingsArgs): Promise<Harness> {
  let streamHandler: ((symbol: string, kline: Kline) => void) | null = null;
  const historyList = Array.from({ length: HISTORY_LENGTH }, (_value, index) => makeKline(FIRST_OPEN_MS + index * INTERVAL_MS, HISTORY_CLOSE_PRICE, true));
  const futuresClient = {
    fetchKlines: vi.fn(async () => historyList),
    subscribeKlines: vi.fn((args: { symbol: string; handler: (symbol: string, kline: Kline) => void }) => {
      streamHandler = args.handler;
    }),
    unsubscribeKlines: vi.fn(),
  };
  const connector = {
    getFuturesSymbols: vi.fn(async () => [SYMBOL]),
    getTicker: vi.fn(() => undefined),
    get futures() {
      return futuresClient;
    },
  } as unknown as ExchangeConnector;
  const queue = new RateLimitedRequestQueue({ rateLimit: 1000, intervalMs: 1000 });
  const manager = options === undefined
    ? new MarketDataManager(connector, '30m', queue)
    : new MarketDataManager(connector, '30m', queue, options);
  const updatedMaList: MaValues[] = [];
  const closedMaList: MaValues[] = [];

  manager.on('klineUpdated', (_symbol: string, _kline: Kline, maValues: MaValues) => {
    updatedMaList.push(maValues);
  });
  manager.on('klineClosed', (_symbol: string, _kline: Kline, maValues: MaValues) => {
    closedMaList.push(maValues);
  });

  const loadPromise = manager.loadAllSymbols();
  await vi.advanceTimersByTimeAsync(2000);
  await loadPromise;

  return {
    manager,
    pushKline: (kline: Kline): void => {
      streamHandler?.(SYMBOL, kline);
    },
    updatedMaList,
    closedMaList,
  };
}

describe('MarketDataManager moving-average recalculation on the unclosed kline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('by default recalculates on the first unclosed update and carries the old values within the 5 s throttle', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(LIVE_OPEN_MS);
    const { manager, pushKline, updatedMaList } = await createLoadedManager();

    expect(manager.getMaValues(SYMBOL).ma25).toBe(HISTORY_CLOSE_PRICE);

    pushKline(makeKline(LIVE_OPEN_MS, 200, false));

    const afterFirstUpdate = (24 * HISTORY_CLOSE_PRICE + 200) / 25;
    expect(updatedMaList).toHaveLength(1);
    expect(updatedMaList[0].ma25).toBeCloseTo(afterFirstUpdate, 9);

    await vi.advanceTimersByTimeAsync(1000);
    pushKline(makeKline(LIVE_OPEN_MS, 300, false));

    expect(updatedMaList).toHaveLength(2);
    expect(updatedMaList[1].ma25).toBeCloseTo(afterFirstUpdate, 9);

    await vi.advanceTimersByTimeAsync(5000);
    pushKline(makeKline(LIVE_OPEN_MS, 300, false));

    expect(updatedMaList).toHaveLength(3);
    expect(updatedMaList[2].ma25).toBeCloseTo((24 * HISTORY_CLOSE_PRICE + 300) / 25, 9);

    await manager.shutdown();
  });

  it('with shouldRecalculateMaOnUnclosedKline false the unclosed updates carry the last calculated values', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(LIVE_OPEN_MS);
    const { manager, pushKline, updatedMaList } = await createLoadedManager({ shouldRecalculateMaOnUnclosedKline: false });
    const loadedMaValues = manager.getMaValues(SYMBOL);

    expect(loadedMaValues.ma25).toBe(HISTORY_CLOSE_PRICE);

    expect(manager.getLastUpdateTimestamp(SYMBOL)).toBeUndefined();

    pushKline(makeKline(LIVE_OPEN_MS, 200, false));

    const firstUpdateTimestamp = manager.getLastUpdateTimestamp(SYMBOL);
    expect(typeof firstUpdateTimestamp).toBe('number');

    await vi.advanceTimersByTimeAsync(6000);
    pushKline(makeKline(LIVE_OPEN_MS, 300, false));

    const secondUpdateTimestamp = manager.getLastUpdateTimestamp(SYMBOL);
    expect(typeof secondUpdateTimestamp).toBe('number');
    expect(secondUpdateTimestamp).toBeGreaterThan(firstUpdateTimestamp ?? Number.POSITIVE_INFINITY);

    await vi.advanceTimersByTimeAsync(6000);
    pushKline(makeKline(LIVE_OPEN_MS, 400, false));

    expect(updatedMaList).toHaveLength(3);

    for (const maValues of updatedMaList) {
      expect(maValues).toEqual(loadedMaValues);
    }

    expect(manager.getMaValues(SYMBOL)).toEqual(loadedMaValues);
    expect(manager.getCurrentKline(SYMBOL)?.closePrice).toBe(400);

    await manager.shutdown();
  });

  it('with shouldRecalculateMaOnUnclosedKline false a closed kline still recalculates the averages', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(LIVE_OPEN_MS);
    const { manager, pushKline, updatedMaList, closedMaList } = await createLoadedManager({ shouldRecalculateMaOnUnclosedKline: false });

    pushKline(makeKline(LIVE_OPEN_MS, 200, false));
    expect(updatedMaList[0].ma25).toBe(HISTORY_CLOSE_PRICE);

    pushKline(makeKline(LIVE_OPEN_MS, 400, true));

    const expectedMa25 = (24 * HISTORY_CLOSE_PRICE + 400) / 25;
    expect(closedMaList).toHaveLength(1);
    expect(closedMaList[0].ma25).toBeCloseTo(expectedMa25, 9);
    expect(manager.getMaValues(SYMBOL).ma25).toBeCloseTo(expectedMa25, 9);

    await manager.shutdown();
  });
});
