import { beforeEach, describe, expect, it, vi } from 'vitest';

const callOrderList: string[] = [];
const connectorConstructorArgsList: unknown[][] = [];
const managerConstructorArgsList: unknown[][] = [];
const shareMarketDataFromMock = vi.fn((leader: unknown) => {
  callOrderList.push(`share:${String(leader)}`);
});

vi.mock('@solncebro/trade-engine', async (importOriginal) => {
  const original = await importOriginal<typeof import('@solncebro/trade-engine')>();

  class FakeExchangeConnector {
    constructor(...args: unknown[]) {
      connectorConstructorArgsList.push(args);
    }

    shareMarketDataFrom(leader: unknown): void {
      shareMarketDataFromMock(leader);
    }

    initialize(): Promise<void> {
      callOrderList.push('initialize');

      return Promise.resolve();
    }

    disconnect(): Promise<void> {
      return Promise.resolve();
    }
  }

  return { ...original, ExchangeConnector: FakeExchangeConnector };
});

vi.mock('../../source/marketDataManager.js', () => {
  class FakeMarketDataManager {
    on(): this {
      return this;
    }

    constructor(...args: unknown[]) {
      managerConstructorArgsList.push(args);
    }
  }

  return { MarketDataManager: FakeMarketDataManager };
});

import { ExchangeNameEnum, MarketTypeEnum } from '@solncebro/trade-engine';
import type { ExchangeConnector } from '@solncebro/trade-engine';

import { createEmbeddedMarketDataSource } from '../../embedded/embeddedMarketDataSource.js';

const BASE_ARGS = {
  exchangeName: ExchangeNameEnum.Binance,
  exchangeApiKey: 'key',
  exchangeSecret: 'secret',
  interval: '30m' as const,
};

describe('createEmbeddedMarketDataSource', () => {
  beforeEach(() => {
    callOrderList.length = 0;
    connectorConstructorArgsList.length = 0;
    managerConstructorArgsList.length = 0;
    shareMarketDataFromMock.mockClear();
  });

  it('creates a futures-only connection', async () => {
    await createEmbeddedMarketDataSource(BASE_ARGS);

    expect(connectorConstructorArgsList).toHaveLength(1);
    expect(connectorConstructorArgsList[0]?.[1]).toMatchObject({ marketType: MarketTypeEnum.Futures });
  });

  it('shares market data from the leader once, before initialize()', async () => {
    const leader = 'leader-connector' as unknown as ExchangeConnector;

    await createEmbeddedMarketDataSource({ ...BASE_ARGS, marketDataLeader: leader });

    expect(shareMarketDataFromMock).toHaveBeenCalledTimes(1);
    expect(shareMarketDataFromMock).toHaveBeenCalledWith(leader);
    expect(callOrderList).toEqual(['share:leader-connector', 'initialize']);
  });

  it('does not share market data without a leader', async () => {
    await createEmbeddedMarketDataSource(BASE_ARGS);

    expect(shareMarketDataFromMock).not.toHaveBeenCalled();
    expect(callOrderList).toEqual(['initialize']);
  });

  it('forwards shouldRecalculateMaOnUnclosedKline=false to the manager options', async () => {
    await createEmbeddedMarketDataSource({ ...BASE_ARGS, shouldRecalculateMaOnUnclosedKline: false });

    expect(managerConstructorArgsList[0]?.[3]).toEqual({ shouldRecalculateMaOnUnclosedKline: false });
  });

  it('leaves shouldRecalculateMaOnUnclosedKline undefined in the manager options by default', async () => {
    await createEmbeddedMarketDataSource(BASE_ARGS);

    expect((managerConstructorArgsList[0]?.[3] as { shouldRecalculateMaOnUnclosedKline?: boolean }).shouldRecalculateMaOnUnclosedKline).toBeUndefined();
  });
});
