import type {
  BacktestMetrics,
  BacktestRequestConfig,
  BacktestRun,
  BreakdownBucket,
  BuiltInStrategyCode,
  Candle,
  CriterionEvaluation,
  DatasetRecord,
  EquityPoint,
  FundingPoint,
  HmmComparisonSummary,
  HmmStateLabel,
  HmmTimelinePoint,
  RejectionRecord,
  SlippageScenario,
  StabilityCell,
  StrategyCode,
  TradeRecord,
  VerdictStatus,
  WalkForwardWindow,
} from '../types/nautilab';
import { runCausalHmmFilter, verifyHmmNoLookahead } from './hmm';
import { aggregateTimeframeCausal } from './indicators';
import {
  buildStrategyContext,
  evaluateStrategySignalAtBar,
  manageOpenPosition,
  STRATEGY_DEFINITIONS,
} from './strategies';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SimOptions {
  bars: Candle[];
  funding: FundingPoint[];
  ctVal: number;
  lotSize: number;
  strategy: StrategyCode;
  params: Record<string, number>;
  config: BacktestRequestConfig;
  slippageBpsOverride?: number;
  useHmmOverride?: boolean;
  hmmTimeline1h?: HmmTimelinePoint[];
  idx1hAtBase?: number[];
  sampleLabel?: 'prueba' | 'final' | 'completo';
  warmupBars?: number;
}

interface SimOutput {
  trades: TradeRecord[];
  equityCurve: EquityPoint[];
  rejections: RejectionRecord[];
  ambiguousBarsCount: number;
  timeInMarketBars: number;
  evaluatedBars: number;
}

function getFundingRateAt(funding: FundingPoint[], timeSec: number): number {
  // Binary search latest funding point <= timeSec
  let lo = 0;
  let hi = funding.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (funding[mid].time <= timeSec) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans >= 0 ? funding[ans].rate : 0;
}

function simulateSingleRun(opts: SimOptions): SimOutput {
  const {
    bars,
    funding,
    ctVal,
    lotSize,
    strategy,
    params,
    config,
    slippageBpsOverride,
    useHmmOverride,
    hmmTimeline1h,
    idx1hAtBase,
    sampleLabel = 'completo',
    warmupBars = 60,
  } = opts;

  const costs = config.costs;
  const slipRatio = ((slippageBpsOverride ?? costs.slippageBps) || 0) / 10000;
  const takerFee = costs.takerFeePct / 100;
  const makerFee = costs.makerFeePct / 100;
  const useHmm = useHmmOverride ?? costs.useHmmFilter;

  const ctx = buildStrategyContext(bars, strategy, params, config.customStrategy);

  let balance = costs.initialCapital;
  const firstRefClose = bars[Math.min(warmupBars, bars.length - 1)]?.close || 1;
  let peakEquity = balance;

  const trades: TradeRecord[] = [];
  const equityCurve: EquityPoint[] = [];
  const rejections: RejectionRecord[] = [];

  let ambiguousBarsCount = 0;
  let timeInMarketBars = 0;
  let evaluatedBars = 0;

  let currentDayKey = '';
  let dayStartEquity = balance;
  let consecutiveLosses = 0;

  interface OpenPos {
    side: 'long' | 'short';
    contracts: number;
    entryPrice: number;
    entryTime: number;
    entryBar: number;
    stopPrice: number;
    targetPrice: number;
    maxHoldBars: number;
    riskUsdt: number;
    entryFee: number;
    accumulatedFunding: number;
    regimeAtEntry: HmmStateLabel | 'sin_filtro';
    ambiguous: boolean;
  }

  let openPos: OpenPos | null = null;
  let pendingLimit: {
    side: 'long' | 'short';
    limitPrice: number;
    stopPrice: number;
    targetPrice: number;
    maxHoldBars: number;
    expiresAtBar: number;
    regimeAtEntry: HmmStateLabel | 'sin_filtro';
    label: string;
  } | null = null;

  let tradeId = 1;

  for (let i = warmupBars; i < bars.length; i++) {
    const bar = bars[i];
    const prevBar = bars[i - 1];
    evaluatedBars++;

    const dayKey = new Date(bar.time * 1000).toISOString().slice(0, 10);
    if (dayKey !== currentDayKey) {
      currentDayKey = dayKey;
      dayStartEquity = balance;
    }

    // 1. Check pending FVG limit order if any
    if (!openPos && pendingLimit) {
      if (i > pendingLimit.expiresAtBar) {
        pendingLimit = null;
      } else {
        const filled =
          pendingLimit.side === 'long'
            ? bar.low <= pendingLimit.limitPrice
            : bar.high >= pendingLimit.limitPrice;
        if (filled) {
          const entryPrice = pendingLimit.limitPrice;
          const stopDist = Math.abs(entryPrice - pendingLimit.stopPrice);
          const feePerContract = entryPrice * ctVal * (makerFee + takerFee);
          const riskPerContract = stopDist * ctVal + feePerContract;
          const riskBudget = balance * (costs.riskPct / 100);
          let contracts = riskPerContract > 0 ? Math.floor(riskBudget / riskPerContract / lotSize) * lotSize : 0;
          const maxContracts =
            entryPrice * ctVal > 0
              ? Math.floor((balance * costs.maxLeverage) / (entryPrice * ctVal) / lotSize) * lotSize
              : 0;
          contracts = Math.min(contracts, maxContracts);
          if (contracts >= lotSize) {
            const entryFee = contracts * entryPrice * ctVal * makerFee;
            balance -= entryFee;
            openPos = {
              side: pendingLimit.side,
              contracts,
              entryPrice,
              entryTime: bar.time,
              entryBar: i,
              stopPrice: pendingLimit.stopPrice,
              targetPrice: pendingLimit.targetPrice,
              maxHoldBars: pendingLimit.maxHoldBars,
              riskUsdt: contracts * riskPerContract,
              entryFee,
              accumulatedFunding: 0,
              regimeAtEntry: pendingLimit.regimeAtEntry,
              ambiguous: false,
            };
          }
          pendingLimit = null;
        }
      }
    }

    // 2. Manage open position on bar [low, high]
    if (openPos) {
      timeInMarketBars++;

      // Check 8h funding settlement crossing (00:00, 08:00, 16:00 UTC)
      const prevFundingSlot = Math.floor(prevBar.time / 28800);
      const currFundingSlot = Math.floor(bar.time / 28800);
      if (currFundingSlot > prevFundingSlot) {
        const rate = getFundingRateAt(funding, bar.time);
        const notional = openPos.contracts * bar.close * ctVal;
        // Long pays positive funding, short receives positive funding
        const fCost = openPos.side === 'long' ? -notional * rate : notional * rate;
        openPos.accumulatedFunding += fCost;
        balance += fCost;
      }

      const stopHit =
        openPos.side === 'long' ? bar.low <= openPos.stopPrice : bar.high >= openPos.stopPrice;
      const targetHit =
        openPos.side === 'long' ? bar.high >= openPos.targetPrice : bar.low <= openPos.targetPrice;

      if (stopHit && targetHit) {
        ambiguousBarsCount++;
        openPos.ambiguous = true;
      }

      let closedReason: TradeRecord['exitReason'] | null = null;
      let exitPrice = bar.close;

      if (stopHit) {
        closedReason = 'Stop';
        // Gap-aware stop execution: if bar opens beyond stop, fill at open; apply slippage
        if (openPos.side === 'long') {
          const baseFill = Math.min(bar.open, openPos.stopPrice);
          exitPrice = baseFill * (1 - slipRatio);
        } else {
          const baseFill = Math.max(bar.open, openPos.stopPrice);
          exitPrice = baseFill * (1 + slipRatio);
        }
      } else if (targetHit) {
        closedReason = 'Objetivo';
        // market_if_touched exit (taker + slippage)
        exitPrice =
          openPos.side === 'long'
            ? openPos.targetPrice * (1 - slipRatio)
            : openPos.targetPrice * (1 + slipRatio);
      } else if (i - openPos.entryBar >= openPos.maxHoldBars) {
        closedReason = 'Tiempo';
        exitPrice =
          openPos.side === 'long' ? bar.close * (1 - slipRatio) : bar.close * (1 + slipRatio);
      } else {
        // Strategy management on closed bar
        const action = manageOpenPosition(ctx, i, strategy, openPos.side, openPos.stopPrice);
        if (action?.closeNow) {
          closedReason = action.exitReason ?? 'Señal';
          exitPrice =
            openPos.side === 'long' ? bar.close * (1 - slipRatio) : bar.close * (1 + slipRatio);
        } else {
          if (action?.newStopPrice !== undefined) openPos.stopPrice = action.newStopPrice;
          if (action?.newTargetPrice !== undefined) openPos.targetPrice = action.newTargetPrice;
        }
      }

      if (closedReason) {
        const grossUsdt =
          openPos.side === 'long'
            ? (exitPrice - openPos.entryPrice) * openPos.contracts * ctVal
            : (openPos.entryPrice - exitPrice) * openPos.contracts * ctVal;
        const exitFee = openPos.contracts * exitPrice * ctVal * takerFee;
        balance += grossUsdt - exitFee;
        const totalFees = openPos.entryFee + exitFee;
        const netUsdt = grossUsdt - totalFees + openPos.accumulatedFunding;
        const rMultiple = openPos.riskUsdt > 0 ? netUsdt / openPos.riskUsdt : 0;

        if (netUsdt < 0) consecutiveLosses++;
        else consecutiveLosses = 0;

        trades.push({
          id: tradeId++,
          entryTime: openPos.entryTime,
          exitTime: bar.time,
          side: openPos.side,
          contracts: openPos.contracts,
          entryPrice: openPos.entryPrice,
          exitPrice,
          stopPrice: openPos.stopPrice,
          targetPrice: openPos.targetPrice,
          exitReason: closedReason,
          grossUsdt,
          feesUsdt: totalFees,
          fundingUsdt: openPos.accumulatedFunding,
          netUsdt,
          rMultiple,
          regimeAtEntry: openPos.regimeAtEntry,
          ambiguousBar: openPos.ambiguous,
          sample: sampleLabel,
        });
        openPos = null;
      }
    }

    // 3. Evaluate new signal strictly on closed bar i, execute on next bar open (i + 1)
    if (!openPos && !pendingLimit && i + 1 < bars.length) {
      const plan = evaluateStrategySignalAtBar(
        ctx,
        i,
        strategy,
        params,
        Boolean(costs.allowFvgLimitVariant)
      );
      if (plan) {
        const hmmIdx = idx1hAtBase ? idx1hAtBase[i] : -1;
        const hmmPoint = useHmm && hmmTimeline1h && hmmIdx >= 0 ? hmmTimeline1h[hmmIdx] : null;
        const regime: HmmStateLabel | 'sin_filtro' = hmmPoint ? hmmPoint.state : 'sin_filtro';

        // Daily loss & consecutive loss optional filters
        const dailyLossPct = dayStartEquity > 0 ? ((dayStartEquity - balance) / dayStartEquity) * 100 : 0;
        let rejectReason: string | null = null;

        if (costs.maxDailyLossPct > 0 && dailyLossPct >= costs.maxDailyLossPct) {
          rejectReason = `Límite pérdida diaria (${dailyLossPct.toFixed(2)}%)`;
        } else if (costs.maxConsecutiveLosses > 0 && consecutiveLosses >= costs.maxConsecutiveLosses) {
          rejectReason = `Racha máxima de pérdidas (${consecutiveLosses})`;
        } else if (useHmm && hmmPoint) {
          const p = hmmPoint.probabilities;
          if (strategy === 'BBR') {
            if (p.sideways < 0.5) {
              rejectReason = `HMM vetó ${plan.side}: P(sideways)=${(p.sideways * 100).toFixed(1)}% < 50%`;
            }
          } else if (plan.side === 'long') {
            const pTrendUp = p.up + p.strong_up;
            if (pTrendUp < 0.6) {
              rejectReason = `HMM vetó largo: P(up+strong_up)=${(pTrendUp * 100).toFixed(1)}% < 60%`;
            }
          } else {
            const pTrendDown = p.down + p.strong_down;
            if (pTrendDown < 0.6) {
              rejectReason = `HMM vetó corto: P(down+strong_down)=${(pTrendDown * 100).toFixed(1)}% < 60%`;
            }
          }
        }

        const nextBar = bars[i + 1];
        const entryPrice =
          plan.limitEntryPrice !== undefined
            ? plan.limitEntryPrice
            : plan.side === 'long'
              ? nextBar.open * (1 + slipRatio)
              : nextBar.open * (1 - slipRatio);

        const stopDist = Math.abs(entryPrice - plan.stopPrice);
        const roundTripFeePerUnit = entryPrice * ctVal * (takerFee * 2);
        const lossPerContract = stopDist * ctVal + roundTripFeePerUnit;
        const costRatioR = lossPerContract > 0 ? roundTripFeePerUnit / lossPerContract : 1;

        if (!rejectReason && costs.useCostFilter && costRatioR > costs.costFilterMaxR) {
          rejectReason = `Filtro de coste: comisiones ${(costRatioR * 100).toFixed(1)}%R > ${(costs.costFilterMaxR * 100).toFixed(0)}%R`;
        }

        const riskBudget = balance * (costs.riskPct / 100);
        let contracts =
          lossPerContract > 0 ? Math.floor(riskBudget / lossPerContract / lotSize) * lotSize : 0;
        const maxContracts =
          entryPrice * ctVal > 0
            ? Math.floor((balance * costs.maxLeverage) / (entryPrice * ctVal) / lotSize) * lotSize
            : 0;
        contracts = Math.min(contracts, maxContracts);

        if (!rejectReason && contracts < lotSize) {
          rejectReason = 'Saldo insuficiente o distancia al stop por debajo del lote mínimo';
        }

        if (rejectReason) {
          rejections.push({
            time: bar.time,
            side: plan.side,
            signalLabel: plan.label,
            reason: rejectReason,
            regime,
          });
        } else if (plan.limitEntryPrice !== undefined) {
          pendingLimit = {
            side: plan.side,
            limitPrice: plan.limitEntryPrice,
            stopPrice: plan.stopPrice,
            targetPrice: plan.targetPrice,
            maxHoldBars: plan.maxHoldBars,
            expiresAtBar: i + (plan.limitValidBars ?? 8),
            regimeAtEntry: regime,
            label: plan.label,
          };
        } else {
          // Enter immediately at next bar open
          const entryFee = contracts * entryPrice * ctVal * takerFee;
          balance -= entryFee;
          openPos = {
            side: plan.side,
            contracts,
            entryPrice,
            entryTime: nextBar.time,
            entryBar: i + 1,
            stopPrice: plan.stopPrice,
            targetPrice: plan.targetPrice,
            maxHoldBars: plan.maxHoldBars,
            riskUsdt: contracts * lossPerContract,
            entryFee,
            accumulatedFunding: 0,
            regimeAtEntry: regime,
            ambiguous: false,
          };
        }
      }
    }

    // 4. Mark-to-market equity point
    let unrealized = 0;
    if (openPos) {
      unrealized =
        openPos.side === 'long'
          ? (bar.close - openPos.entryPrice) * openPos.contracts * ctVal
          : (openPos.entryPrice - bar.close) * openPos.contracts * ctVal;
    }
    const equity = Math.max(0, balance + unrealized);
    if (equity > peakEquity) peakEquity = equity;
    const drawdownPct = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
    const buyHoldEquity = costs.initialCapital * (bar.close / firstRefClose);

    equityCurve.push({
      time: bar.time,
      balance,
      equity,
      drawdownPct,
      buyHoldEquity,
    });
  }

  // Close remaining open position at end of period
  if (openPos && bars.length > 0) {
    const lastBar = bars[bars.length - 1];
    const exitPrice =
      openPos.side === 'long' ? lastBar.close * (1 - slipRatio) : lastBar.close * (1 + slipRatio);
    const grossUsdt =
      openPos.side === 'long'
        ? (exitPrice - openPos.entryPrice) * openPos.contracts * ctVal
        : (openPos.entryPrice - exitPrice) * openPos.contracts * ctVal;
    const exitFee = openPos.contracts * exitPrice * ctVal * takerFee;
    balance += grossUsdt - exitFee;
    const totalFees = openPos.entryFee + exitFee;
    const netUsdt = grossUsdt - totalFees + openPos.accumulatedFunding;
    const rMultiple = openPos.riskUsdt > 0 ? netUsdt / openPos.riskUsdt : 0;
    trades.push({
      id: tradeId++,
      entryTime: openPos.entryTime,
      exitTime: lastBar.time,
      side: openPos.side,
      contracts: openPos.contracts,
      entryPrice: openPos.entryPrice,
      exitPrice,
      stopPrice: openPos.stopPrice,
      targetPrice: openPos.targetPrice,
      exitReason: 'Cierre final',
      grossUsdt,
      feesUsdt: totalFees,
      fundingUsdt: openPos.accumulatedFunding,
      netUsdt,
      rMultiple,
      regimeAtEntry: openPos.regimeAtEntry,
      ambiguousBar: openPos.ambiguous,
      sample: sampleLabel,
    });
  }

  return {
    trades,
    equityCurve,
    rejections,
    ambiguousBarsCount,
    timeInMarketBars,
    evaluatedBars,
  };
}

function blockBootstrapCi95(rValues: number[], seed: number, iterations = 10000): [number, number] {
  if (rValues.length < 4) {
    const mean = rValues.length > 0 ? rValues.reduce((a, b) => a + b, 0) / rValues.length : 0;
    return [mean, mean];
  }
  const rng = mulberry32(seed + 77);
  const n = rValues.length;
  const blockSize = Math.max(2, Math.min(8, Math.floor(Math.sqrt(n))));
  const numBlocks = Math.ceil(n / blockSize);
  const means = new Float64Array(iterations);

  for (let b = 0; b < iterations; b++) {
    let sum = 0;
    let count = 0;
    for (let k = 0; k < numBlocks; k++) {
      const start = Math.floor(rng() * (n - blockSize + 1));
      for (let j = 0; j < blockSize && count < n; j++) {
        sum += rValues[start + j];
        count++;
      }
    }
    means[b] = sum / count;
  }

  means.sort();
  return [means[Math.floor(iterations * 0.025)], means[Math.floor(iterations * 0.975)]];
}

function runRandomBaselineBenchmark(
  bars: Candle[],
  trades: TradeRecord[],
  config: BacktestRequestConfig,
  ctVal: number,
  seed: number,
  iterations = 200
): { percentile: number; medianNetUsdt: number } {
  if (trades.length === 0 || bars.length < 40) {
    return { percentile: 50, medianNetUsdt: 0 };
  }
  const rng = mulberry32(seed + 999);
  const nTrades = trades.length;
  const longProb = trades.filter((t) => t.side === 'long').length / nTrades;
  const avgHoldBars = Math.max(
    4,
    Math.round(
      trades.reduce((acc, t) => acc + Math.max(1, (t.exitTime - t.entryTime) / 900), 0) / nTrades
    )
  );
  const slipRatio = config.costs.slippageBps / 10000;
  const feeRoundTrip = (config.costs.takerFeePct / 100) * 2;
  const actualNet = trades.reduce((s, t) => s + t.netUsdt, 0);

  const randomNets = new Float64Array(iterations);
  const maxEntryIdx = Math.max(1, bars.length - avgHoldBars - 2);

  for (let iter = 0; iter < iterations; iter++) {
    let eq = config.costs.initialCapital;
    for (let k = 0; k < nTrades; k++) {
      const entryIdx = Math.floor(rng() * maxEntryIdx);
      const exitIdx = Math.min(bars.length - 1, entryIdx + avgHoldBars);
      const isLong = rng() < longProb;
      const entryP = bars[entryIdx].open * (1 + (isLong ? slipRatio : -slipRatio));
      const exitP = bars[exitIdx].close * (1 + (isLong ? -slipRatio : slipRatio));
      const ret = isLong ? (exitP - entryP) / entryP : (entryP - exitP) / entryP;
      // Match ~1% risk exposure with average leverage ~2x
      const notional = eq * Math.min(config.costs.maxLeverage, 1.5);
      const net = notional * (ret - feeRoundTrip);
      eq += net;
    }
    randomNets[iter] = eq - config.costs.initialCapital;
  }

  randomNets.sort();
  let beats = 0;
  for (let i = 0; i < iterations; i++) {
    if (actualNet > randomNets[i]) beats++;
  }
  return {
    percentile: (beats / iterations) * 100,
    medianNetUsdt: randomNets[Math.floor(iterations / 2)],
  };
}

function computeMetricsFromSim(
  sim: SimOutput,
  bars: Candle[],
  config: BacktestRequestConfig,
  ctVal: number,
  randomBench: { percentile: number; medianNetUsdt: number },
  neighborStabilityPositive: boolean,
  finalTestExpectancyR: number | null,
  finalTestTrades: number
): BacktestMetrics {
  const trades = sim.trades;
  const eq = sim.equityCurve;
  const totalTrades = trades.length;
  const wins = trades.filter((t) => t.netUsdt > 0);
  const losses = trades.filter((t) => t.netUsdt <= 0);

  const grossUsdt = trades.reduce((s, t) => s + t.grossUsdt, 0);
  const feesUsdt = trades.reduce((s, t) => s + t.feesUsdt, 0);
  const fundingUsdt = trades.reduce((s, t) => s + t.fundingUsdt, 0);
  const netUsdt = trades.reduce((s, t) => s + t.netUsdt, 0);

  const grossProfit = wins.reduce((s, t) => s + t.netUsdt, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netUsdt, 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 9.99 : 0;

  const rVals = trades.map((t) => t.rMultiple);
  const expectancyR = totalTrades > 0 ? rVals.reduce((s, r) => s + r, 0) / totalTrades : 0;
  const [ci95LowerR, ci95UpperR] = blockBootstrapCi95(rVals, config.seed);

  const avgCostR =
    totalTrades > 0
      ? trades.reduce((s, t) => {
          const approxRisk = Math.abs(t.entryPrice - t.stopPrice) * t.contracts * ctVal + t.feesUsdt;
          return s + (approxRisk > 0 ? t.feesUsdt / approxRisk : 0);
        }, 0) / totalTrades
      : 0;

  const avgWinR = wins.length > 0 ? wins.reduce((s, t) => s + t.rMultiple, 0) / wins.length : 0;
  const avgLossR = losses.length > 0 ? losses.reduce((s, t) => s + t.rMultiple, 0) / losses.length : 0;

  // Max drawdown & worst streak duration in days
  let maxDrawdownPct = 0;
  let peakTime = eq[0]?.time ?? 0;
  let peakVal = config.costs.initialCapital;
  let worstStreakDays = 0;
  for (const pt of eq) {
    if (pt.drawdownPct > maxDrawdownPct) maxDrawdownPct = pt.drawdownPct;
    if (pt.equity >= peakVal) {
      peakVal = pt.equity;
      peakTime = pt.time;
    } else {
      const days = (pt.time - peakTime) / 86400;
      if (days > worstStreakDays) worstStreakDays = days;
    }
  }

  // Daily returns for Sharpe & Sortino
  const dailyMap = new Map<string, number>();
  for (const pt of eq) {
    const day = new Date(pt.time * 1000).toISOString().slice(0, 10);
    dailyMap.set(day, pt.equity);
  }
  const dailyEquities = Array.from(dailyMap.values());
  const dailyRets: number[] = [];
  for (let i = 1; i < dailyEquities.length; i++) {
    const prev = dailyEquities[i - 1];
    if (prev > 0) dailyRets.push((dailyEquities[i] - prev) / prev);
  }
  const meanDaily = dailyRets.length > 0 ? dailyRets.reduce((a, b) => a + b, 0) / dailyRets.length : 0;
  const stdDaily =
    dailyRets.length > 1
      ? Math.sqrt(dailyRets.reduce((a, r) => a + (r - meanDaily) ** 2, 0) / dailyRets.length)
      : 0;
  const downSideRets = dailyRets.filter((r) => r < 0);
  const downDev =
    downSideRets.length > 0
      ? Math.sqrt(downSideRets.reduce((a, r) => a + r * r, 0) / dailyRets.length)
      : 0;
  const sharpe = stdDaily > 0 ? (meanDaily / stdDaily) * Math.sqrt(365) : 0;
  const sortino = downDev > 0 ? (meanDaily / downDev) * Math.sqrt(365) : 0;

  const spanDays =
    eq.length >= 2 ? Math.max(1, (eq[eq.length - 1].time - eq[0].time) / 86400) : 1;
  const tradesPerMonth = (totalTrades / spanDays) * 30.4375;
  const timeInMarketPct =
    sim.evaluatedBars > 0 ? (sim.timeInMarketBars / sim.evaluatedBars) * 100 : 0;

  const firstB = bars[0]?.close ?? 1;
  const lastB = bars[bars.length - 1]?.close ?? firstB;
  const buyHoldReturnPct = firstB > 0 ? ((lastB - firstB) / firstB) * 100 : 0;
  let bhPeak = firstB;
  let buyHoldMaxDrawdownPct = 0;
  for (const b of bars) {
    if (b.close > bhPeak) bhPeak = b.close;
    const dd = bhPeak > 0 ? ((bhPeak - b.close) / bhPeak) * 100 : 0;
    if (dd > buyHoldMaxDrawdownPct) buyHoldMaxDrawdownPct = dd;
  }

  return {
    totalTrades,
    winRatePct: totalTrades > 0 ? (wins.length / totalTrades) * 100 : 0,
    netUsdt,
    grossUsdt,
    feesUsdt,
    fundingUsdt,
    avgCostR,
    expectancyR,
    ci95LowerR,
    ci95UpperR,
    profitFactor,
    avgWinR,
    avgLossR,
    maxDrawdownPct,
    worstStreakDays,
    sharpe,
    sortino,
    timeInMarketPct,
    tradesPerMonth,
    ambiguousBarsCount: sim.ambiguousBarsCount,
    buyHoldReturnPct,
    buyHoldMaxDrawdownPct,
    randomPercentile: randomBench.percentile,
    randomMedianNetUsdt: randomBench.medianNetUsdt,
    neighborStabilityPositive,
    finalTestExpectancyR,
    finalTestTrades,
  };
}

function buildBreakdowns(trades: TradeRecord[]) {
  const bucketize = (keyFn: (t: TradeRecord) => string): BreakdownBucket[] => {
    const map = new Map<string, TradeRecord[]>();
    for (const t of trades) {
      const k = keyFn(t);
      const arr = map.get(k);
      if (arr) arr.push(t);
      else map.set(k, [t]);
    }
    return Array.from(map.entries())
      .map(([key, arr]) => {
        const wins = arr.filter((x) => x.netUsdt > 0).length;
        return {
          key,
          trades: arr.length,
          winRatePct: (wins / arr.length) * 100,
          netUsdt: arr.reduce((s, x) => s + x.netUsdt, 0),
          expectancyR: arr.reduce((s, x) => s + x.rMultiple, 0) / arr.length,
        };
      })
      .sort((a, b) => a.key.localeCompare(b.key));
  };

  return {
    byYear: bucketize((t) => new Date(t.entryTime * 1000).toISOString().slice(0, 4)),
    byMonth: bucketize((t) => new Date(t.entryTime * 1000).toISOString().slice(0, 7)),
    bySide: bucketize((t) => (t.side === 'long' ? 'Largo' : 'Corto')),
    byExitReason: bucketize((t) => t.exitReason),
    byRegime: bucketize((t) => t.regimeAtEntry),
  };
}

export function executeBacktestPipeline(
  dataset: DatasetRecord,
  config: BacktestRequestConfig,
  attemptNumber: number,
  onProgress?: (pct: number, stage: string) => void
): BacktestRun {
  const t0 = performance.now();

  if (dataset.quality.fundingBlocked) {
    throw new Error(
      dataset.quality.blockReason ||
        'Backtest bloqueado: falta funding en el periodo seleccionado; nunca se rellena con ceros.'
    );
  }

  const startTs = Math.floor(new Date(`${config.startDate}T00:00:00Z`).getTime() / 1000);
  const endTs = Math.floor(new Date(`${config.endDate}T23:59:59Z`).getTime() / 1000);
  const bars = dataset.candles.filter((c) => c.time >= startTs && c.time <= endTs);

  if (bars.length < 150) {
    throw new Error(
      `Datos insuficientes en el rango seleccionado (${bars.length} velas). Se requieren al menos 150 velas cerradas.`
    );
  }

  onProgress?.(12, 'Preparando series 1h y filtro causal HMM');

  // Precompute 1h aggregation & causal HMM if enabled
  const agg1h = aggregateTimeframeCausal(bars, 3600);
  let hmmTimeline1h: HmmTimelinePoint[] = [];
  let indistinguishableWarning = false;
  let lookaheadPassed = true;

  if (config.costs.useHmmFilter && agg1h.bars.length >= 60) {
    const hmmRes = runCausalHmmFilter(agg1h.bars, config.seed);
    hmmTimeline1h = hmmRes.timeline;
    indistinguishableWarning = hmmRes.indistinguishableStatesWarning;
    lookaheadPassed = verifyHmmNoLookahead(agg1h.bars, config.seed);
  }

  onProgress?.(35, 'Ejecutando simulación principal de estrategia');

  const mainSim = simulateSingleRun({
    bars,
    funding: dataset.funding,
    ctVal: dataset.spec.ctVal,
    lotSize: dataset.spec.lotSize,
    strategy: config.strategy,
    params: config.params,
    config,
    hmmTimeline1h,
    idx1hAtBase: agg1h.closedIndexAtBase,
    sampleLabel: 'completo',
  });

  // With vs without HMM comparison
  let hmmComparison: HmmComparisonSummary | undefined;
  if (config.costs.useHmmFilter) {
    onProgress?.(48, 'Comparando métricas con y sin filtro HMM');
    const noHmmSim = simulateSingleRun({
      bars,
      funding: dataset.funding,
      ctVal: dataset.spec.ctVal,
      lotSize: dataset.spec.lotSize,
      strategy: config.strategy,
      params: config.params,
      config,
      useHmmOverride: false,
      sampleLabel: 'completo',
    });
    const noHmmTrades = noHmmSim.trades;
    const noHmmExp =
      noHmmTrades.length > 0
        ? noHmmTrades.reduce((s, t) => s + t.rMultiple, 0) / noHmmTrades.length
        : 0;
    const noHmmDd = noHmmSim.equityCurve.reduce((m, p) => Math.max(m, p.drawdownPct), 0);
    const noHmmNet = noHmmTrades.reduce((s, t) => s + t.netUsdt, 0);

    const withTrades = mainSim.trades;
    const withExp =
      withTrades.length > 0
        ? withTrades.reduce((s, t) => s + t.rMultiple, 0) / withTrades.length
        : 0;
    const withDd = mainSim.equityCurve.reduce((m, p) => Math.max(m, p.drawdownPct), 0);
    const withNet = withTrades.reduce((s, t) => s + t.netUsdt, 0);
    const vetoed = mainSim.rejections.filter((r) => r.reason.startsWith('HMM vetó')).length;

    hmmComparison = {
      withoutFilter: {
        trades: noHmmTrades.length,
        expectancyR: noHmmExp,
        maxDrawdownPct: noHmmDd,
        netUsdt: noHmmNet,
      },
      withFilter: {
        trades: withTrades.length,
        expectancyR: withExp,
        maxDrawdownPct: withDd,
        netUsdt: withNet,
        vetoedSignals: vetoed,
        indistinguishableStatesWarning: indistinguishableWarning,
        lookaheadInvariantPassed: lookaheadPassed,
      },
    };
  }

  onProgress?.(60, 'Calculando escenarios de deslizamiento (1, 2 y 5 pb)');
  const slippageScenarios: SlippageScenario[] = [1, 2, 5].map((bps) => {
    const sc =
      bps === config.costs.slippageBps
        ? mainSim
        : simulateSingleRun({
            bars,
            funding: dataset.funding,
            ctVal: dataset.spec.ctVal,
            lotSize: dataset.spec.lotSize,
            strategy: config.strategy,
            params: config.params,
            config,
            slippageBpsOverride: bps,
            hmmTimeline1h,
            idx1hAtBase: agg1h.closedIndexAtBase,
          });
    const wins = sc.trades.filter((t) => t.netUsdt > 0).reduce((s, t) => s + t.netUsdt, 0);
    const losses = Math.abs(sc.trades.filter((t) => t.netUsdt <= 0).reduce((s, t) => s + t.netUsdt, 0));
    const netUsdt = sc.trades.reduce((s, t) => s + t.netUsdt, 0);
    const expR =
      sc.trades.length > 0 ? sc.trades.reduce((s, t) => s + t.rMultiple, 0) / sc.trades.length : 0;
    return {
      bps,
      netUsdt,
      profitFactor: losses > 0 ? wins / losses : wins > 0 ? 9.99 : 0,
      expectancyR: expR,
    };
  });

  onProgress?.(72, 'Ejecutando referencia aleatoria (200x) y estabilidad');
  const randomBench = runRandomBaselineBenchmark(
    bars,
    mainSim.trades,
    config,
    dataset.spec.ctVal,
    config.seed,
    200
  );

  // Neighbor stability 3x3 heatmap (params[0] x params[1])
  const def = config.customStrategy ?? STRATEGY_DEFINITIONS[config.strategy as BuiltInStrategyCode];
  const primarySchema = def?.params[0];
  const secondarySchema = def?.params[1];
  const neighborHeatmap: StabilityCell[] = [];
  let neighborStabilityPositive = false;

  if (primarySchema) {
    const base0 = config.params[primarySchema.key] ?? primarySchema.defaultValue;
    const vals0 = Array.from(
      new Set([
        Number(Math.max(primarySchema.min, base0 - primarySchema.step).toFixed(4)),
        Number(base0.toFixed(4)),
        Number(Math.min(primarySchema.max, base0 + primarySchema.step).toFixed(4)),
      ])
    );

    const base1 = secondarySchema
      ? (config.params[secondarySchema.key] ?? secondarySchema.defaultValue)
      : 0;
    const vals1 = secondarySchema
      ? Array.from(
          new Set([
            Number(Math.max(secondarySchema.min, base1 - secondarySchema.step).toFixed(4)),
            Number(base1.toFixed(4)),
            Number(Math.min(secondarySchema.max, base1 + secondarySchema.step).toFixed(4)),
          ])
        )
      : [undefined];

    for (const v0 of vals0) {
      for (const v1 of vals1) {
        const isCenter =
          v0 === Number(base0.toFixed(4)) &&
          (v1 === undefined || v1 === Number(base1.toFixed(4)));
        if (isCenter) {
          const exp =
            mainSim.trades.length > 0
              ? mainSim.trades.reduce((s, t) => s + t.rMultiple, 0) / mainSim.trades.length
              : 0;
          const net = mainSim.trades.reduce((s, t) => s + t.netUsdt, 0);
          neighborHeatmap.push({
            param0Key: primarySchema.key,
            param0Val: v0,
            param1Key: secondarySchema?.key,
            param1Val: v1,
            trades: mainSim.trades.length,
            expectancyR: exp,
            netUsdt: net,
            isCenter: true,
          });
          continue;
        }
        const testParams: Record<string, number> = { ...config.params, [primarySchema.key]: v0 };
        if (secondarySchema && v1 !== undefined) testParams[secondarySchema.key] = v1;

        const nSim = simulateSingleRun({
          bars,
          funding: dataset.funding,
          ctVal: dataset.spec.ctVal,
          lotSize: dataset.spec.lotSize,
          strategy: config.strategy,
          params: testParams,
          config,
          hmmTimeline1h,
          idx1hAtBase: agg1h.closedIndexAtBase,
        });
        const exp =
          nSim.trades.length > 0
            ? nSim.trades.reduce((s, t) => s + t.rMultiple, 0) / nSim.trades.length
            : -1;
        const net = nSim.trades.reduce((s, t) => s + t.netUsdt, 0);
        neighborHeatmap.push({
          param0Key: primarySchema.key,
          param0Val: v0,
          param1Key: secondarySchema?.key,
          param1Val: v1,
          trades: nSim.trades.length,
          expectancyR: exp,
          netUsdt: net,
          isCenter: false,
        });
      }
    }

    const immediateNeighbors = neighborHeatmap.filter(
      (c) =>
        !c.isCenter &&
        (c.param1Val === undefined || c.param1Val === Number(base1.toFixed(4)))
    );
    neighborStabilityPositive =
      immediateNeighbors.length > 0 && immediateNeighbors.every((c) => c.expectancyR > 0);
  }

  onProgress?.(85, 'Walk-Forward (rejilla hasta 25 comb.) y prueba final 6m');
  const walkForwardWindows: WalkForwardWindow[] = [];
  let finalTestExpectancyR: number | null = null;
  let finalTestTrades = 0;

  const totalSpanDays = (bars[bars.length - 1].time - bars[0].time) / 86400;
  const FINAL_TEST_SEC = 180 * 86400; // 6 months
  const wfCutoffTime = bars[bars.length - 1].time - FINAL_TEST_SEC;

  if (config.runMode === 'walk_forward' && totalSpanDays >= 420) {
    // Final 6-month holdout test (locked per version)
    const finalBars = bars.filter((b) => b.time > wfCutoffTime);
    if (finalBars.length >= 60) {
      const fAgg1h = aggregateTimeframeCausal(finalBars, 3600);
      const finalSim = simulateSingleRun({
        bars: finalBars,
        funding: dataset.funding,
        ctVal: dataset.spec.ctVal,
        lotSize: dataset.spec.lotSize,
        strategy: config.strategy,
        params: config.params,
        config,
        hmmTimeline1h: config.costs.useHmmFilter ? runCausalHmmFilter(fAgg1h.bars, config.seed).timeline : [],
        idx1hAtBase: fAgg1h.closedIndexAtBase,
        sampleLabel: 'final',
      });
      finalTestTrades = finalSim.trades.length;
      finalTestExpectancyR =
        finalTestTrades > 0
          ? finalSim.trades.reduce((s, t) => s + t.rMultiple, 0) / finalTestTrades
          : 0;
    }

    // Build small grid (max 2 params, max 25 combinations) for 12m train selection
    const buildGridAxis = (
      schema: NonNullable<typeof def>['params'][number] | undefined
    ): number[] => {
      if (!schema) return [0];
      const center = config.params[schema.key] ?? schema.defaultValue;
      const pts: number[] = [];
      for (let d = -2; d <= 2; d++) {
        const val = Number(
          Math.max(schema.min, Math.min(schema.max, center + d * schema.step)).toFixed(4)
        );
        if (!pts.includes(val)) pts.push(val);
      }
      return pts.slice(0, 5);
    };

    const axis0 = buildGridAxis(primarySchema);
    const axis1 = secondarySchema ? buildGridAxis(secondarySchema) : [undefined];
    const gridCombos: Array<Record<string, number>> = [];
    for (const v0 of axis0) {
      for (const v1 of axis1) {
        if (gridCombos.length >= 25) break;
        const p: Record<string, number> = { ...config.params };
        if (primarySchema) p[primarySchema.key] = v0;
        if (secondarySchema && v1 !== undefined) p[secondarySchema.key] = v1;
        gridCombos.push(p);
      }
    }

    // Walk-forward 12m train / 3m test / 3m step on pre-holdout bars
    const trainSec = 365 * 86400;
    const testSec = 90 * 86400;
    const wfBars = bars.filter((b) => b.time <= wfCutoffTime);
    if (wfBars.length > 0) {
      let cursor = wfBars[0].time + trainSec;
      let winIdx = 1;
      while (cursor + testSec <= wfBars[wfBars.length - 1].time + 86400 && winIdx <= 16) {
        const trainStart = cursor - trainSec;
        const trainEnd = cursor;
        const tStart = cursor;
        const tEnd = cursor + testSec;

        const trainSlice = wfBars.filter((b) => b.time >= trainStart && b.time < trainEnd);
        const testSlice = wfBars.filter((b) => b.time >= tStart && b.time < tEnd);

        if (testSlice.length >= 40 && trainSlice.length >= 120) {
          // Optimize across small grid (<= 25 combos) on 12m training slice, requiring >= 50 trades
          let bestParams = { ...config.params };
          let bestTrainExp = -Infinity;
          let bestTrainTrades = 0;

          for (const combo of gridCombos) {
            const trSim = simulateSingleRun({
              bars: trainSlice,
              funding: dataset.funding,
              ctVal: dataset.spec.ctVal,
              lotSize: dataset.spec.lotSize,
              strategy: config.strategy,
              params: combo,
              config,
              useHmmOverride: false,
              sampleLabel: 'prueba',
              warmupBars: Math.min(40, Math.floor(trainSlice.length * 0.1)),
            });
            if (trSim.trades.length >= 50) {
              const exp = trSim.trades.reduce((s, t) => s + t.rMultiple, 0) / trSim.trades.length;
              if (exp > bestTrainExp) {
                bestTrainExp = exp;
                bestTrainTrades = trSim.trades.length;
                bestParams = combo;
              }
            }
          }

          if (bestTrainExp === -Infinity) {
            const defSim = simulateSingleRun({
              bars: trainSlice,
              funding: dataset.funding,
              ctVal: dataset.spec.ctVal,
              lotSize: dataset.spec.lotSize,
              strategy: config.strategy,
              params: config.params,
              config,
              useHmmOverride: false,
              sampleLabel: 'prueba',
              warmupBars: Math.min(40, Math.floor(trainSlice.length * 0.1)),
            });
            bestTrainTrades = defSim.trades.length;
            bestTrainExp =
              bestTrainTrades > 0
                ? defSim.trades.reduce((s, t) => s + t.rMultiple, 0) / bestTrainTrades
                : 0;
          }

          const wSim = simulateSingleRun({
            bars: testSlice,
            funding: dataset.funding,
            ctVal: dataset.spec.ctVal,
            lotSize: dataset.spec.lotSize,
            strategy: config.strategy,
            params: bestParams,
            config,
            sampleLabel: 'prueba',
            warmupBars: Math.min(30, Math.floor(testSlice.length * 0.2)),
          });
          const expR =
            wSim.trades.length > 0
              ? wSim.trades.reduce((s, t) => s + t.rMultiple, 0) / wSim.trades.length
              : 0;
          const netU = wSim.trades.reduce((s, t) => s + t.netUsdt, 0);
          walkForwardWindows.push({
            windowIndex: winIdx,
            trainStart,
            trainEnd,
            testStart: tStart,
            testEnd: tEnd,
            selectedParams: bestParams,
            trainTrades: bestTrainTrades,
            trainExpectancyR: bestTrainExp,
            testTrades: wSim.trades.length,
            testExpectancyR: expR,
            testNetUsdt: netU,
            positive: expR > 0 && wSim.trades.length > 0,
          });
          winIdx++;
        }
        cursor += testSec;
      }
    }
  } else if (totalSpanDays >= 210) {
    const finalBars = bars.filter((b) => b.time > wfCutoffTime);
    if (finalBars.length >= 60) {
      const fTrades = mainSim.trades.filter((t) => t.entryTime > wfCutoffTime);
      finalTestTrades = fTrades.length;
      finalTestExpectancyR =
        finalTestTrades > 0
          ? fTrades.reduce((s, t) => s + t.rMultiple, 0) / finalTestTrades
          : 0;
    }
  }

  onProgress?.(95, 'Evaluando criterios fijos de veredicto');
  const metrics = computeMetricsFromSim(
    mainSim,
    bars,
    config,
    dataset.spec.ctVal,
    randomBench,
    neighborStabilityPositive,
    finalTestExpectancyR,
    finalTestTrades
  );

  const th = config.thresholds;
  const slip2pb = slippageScenarios.find((s) => s.bps === 2);
  const wfPositiveRatio =
    walkForwardWindows.length > 0
      ? walkForwardWindows.filter((w) => w.positive).length / walkForwardWindows.length
      : 0;

  const criteria: CriterionEvaluation[] = [
    {
      id: 'min_trades',
      label: 'Operaciones fuera de muestra',
      thresholdText: `>= ${th.minOutOfSampleTrades}`,
      actualText: `${metrics.totalTrades}`,
      passed: metrics.totalTrades >= th.minOutOfSampleTrades,
      insufficient: metrics.totalTrades < th.minOutOfSampleTrades,
    },
    {
      id: 'expectancy_ci',
      label: 'Esperanza e IC 95% (bootstrap 10k)',
      thresholdText: `> ${th.minExpectancyR}R (IC inf > ${th.minCi95LowerR}R)`,
      actualText: `${metrics.expectancyR.toFixed(3)}R (IC inf ${metrics.ci95LowerR.toFixed(3)}R)`,
      passed: metrics.expectancyR > th.minExpectancyR && metrics.ci95LowerR > th.minCi95LowerR,
    },
    {
      id: 'profit_factor',
      label: 'Profit factor neto',
      thresholdText: `>= ${th.minProfitFactor.toFixed(2)}`,
      actualText: metrics.profitFactor.toFixed(2),
      passed: metrics.profitFactor >= th.minProfitFactor,
    },
    {
      id: 'max_dd',
      label: 'Drawdown máximo marcado a mercado',
      thresholdText: `<= ${th.maxDrawdownPct}%`,
      actualText: `${metrics.maxDrawdownPct.toFixed(2)}%`,
      passed: metrics.maxDrawdownPct <= th.maxDrawdownPct,
    },
    {
      id: 'slippage_2pb',
      label: 'Neto positivo con 2 pb por lado',
      thresholdText: '> 0 USDT',
      actualText: `${(slip2pb?.netUsdt ?? 0).toFixed(2)} USDT`,
      passed: (slip2pb?.netUsdt ?? 0) > 0,
    },
    {
      id: 'walk_forward',
      label: 'Ventanas walk-forward positivas',
      thresholdText: `>= ${(th.minPositiveWfRatio * 100).toFixed(0)}%`,
      actualText:
        walkForwardWindows.length > 0
          ? `${(wfPositiveRatio * 100).toFixed(0)}% (${walkForwardWindows.filter((w) => w.positive).length}/${walkForwardWindows.length})`
          : 'Sin ventanas WF',
      passed: walkForwardWindows.length > 0 && wfPositiveRatio >= th.minPositiveWfRatio,
      insufficient: walkForwardWindows.length === 0,
    },
    {
      id: 'random_baseline',
      label: 'Frente a referencia aleatoria (200x)',
      thresholdText: `> P${th.minRandomPercentile}`,
      actualText: `P${metrics.randomPercentile.toFixed(1)}`,
      passed: metrics.randomPercentile > th.minRandomPercentile,
    },
    {
      id: 'stability',
      label: 'Estabilidad parámetros vecinos',
      thresholdText: 'Esperanza > 0R',
      actualText: metrics.neighborStabilityPositive ? 'Positiva' : 'Negativa',
      passed: metrics.neighborStabilityPositive,
    },
    {
      id: 'final_test',
      label: 'Prueba final de 6 meses',
      thresholdText: 'Esperanza > 0R',
      actualText:
        finalTestExpectancyR !== null
          ? `${finalTestExpectancyR.toFixed(3)}R (${finalTestTrades} ops)`
          : 'Historia < 7 meses',
      passed: finalTestExpectancyR !== null && finalTestExpectancyR > 0,
      insufficient: finalTestExpectancyR === null,
    },
  ];

  let verdict: VerdictStatus = 'Candidata a demo';
  let verdictReason = 'Supera los 9 criterios cuantitativos fuera de muestra.';

  const hasInsufficient = criteria.some((c) => c.insufficient);
  const failedNonInsufficient = criteria.filter((c) => !c.passed && !c.insufficient);

  if (failedNonInsufficient.length > 0) {
    verdict = 'Descartada';
    verdictReason = `Incumple ${failedNonInsufficient.length} criterio(s): ${failedNonInsufficient
      .map((c) => c.label)
      .slice(0, 3)
      .join(', ')}.`;
  } else if (hasInsufficient) {
    verdict = 'Insuficiente';
    verdictReason =
      'Faltan operaciones fuera de muestra (>= 100) o ventanas walk-forward/prueba final de 6 meses.';
  }

  return {
    id: `run_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    attemptNumber,
    createdAt: new Date().toISOString(),
    config,
    dataHash: dataset.quality.sha256,
    verdict,
    verdictReason,
    criteria,
    metrics,
    slippageScenarios,
    trades: mainSim.trades,
    equityCurve: mainSim.equityCurve,
    rejections: mainSim.rejections,
    walkForwardWindows,
    neighborHeatmap,
    hmmComparison,
    hmmTimeline: hmmTimeline1h,
    breakdowns: buildBreakdowns(mainSim.trades),
    durationMs: Math.round(performance.now() - t0),
  };
}
