interface MarketDataManagerSettingsArgs {
  /**
   * Default true. When false, moving averages are recalculated only on a closed kline;
   * updates of the unclosed kline carry the last calculated values.
   */
  shouldRecalculateMaOnUnclosedKline?: boolean;
}

export type { MarketDataManagerSettingsArgs };
