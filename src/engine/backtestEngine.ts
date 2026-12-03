import type {
  BacktestMetrics,
  BacktestRequestConfig,
  BacktestRun,
  BaseTimeframe,
  BreakdownBucket,
  BuiltInStrategyCode,
  Candle,
  CriterionEvaluation,
  CustomStrategyDefinition,
  DatasetRecord,
  EquityPoint,
  FundingPoint,
  HmmComparisonSummary,
  HmmStateLabel,
  HmmTimelinePoint,
  NeighborGridSummary,
  RejectionRecord,
  RuleTimeframe,
  SlippageScenario,
  StabilityCell,
  StrategyCode,
  TradeRecord,
  VerdictStatus,
  WalkForwardWindow,
} from '../types/nautilab';
import {
  auditFundingCoverage,
  isLegacyOpenTimestampImport,
  isSyntheticOrContaminatedDataset,
  sha256HexSync,
  timeframeToSeconds,
  type FundingCoverageAudit,
} from '../data/dataIntegrity';
import { HMM_MIN_WARMUP_HOURS, runCausalHmmFilter, verifyHmmNoLookahead } from './hmm';
import { resolveCausalSeriesForTf } from './indicators';
import {
  buildStrategyContext,
  checkTimeframeCompatibility,
  evaluateStrategySignalAtBar,
  manageOpenPosition,
  type PrecomputedStrategyContext,
  STRATEGY_DEFINITIONS,
} from './strategies';
import { CURRENT_ENGINE_VERSION, isLegacyEngineVersion } from './version';

export { CURRENT_ENGINE_VERSION };

export function isLegacyEngineRun(run: Pick<BacktestRun, 'engineVersion'>): boolean {
  return isLegacyEngineVersion(run.engineVersion);
}

export interface PriorRunHoldoutRef {
  id: string;
  strategy: StrategyCode;
  market: string;
  startDate: string;
  endDate: string;
  runMode: 'simple' | 'walk_forward';
  finalTestExpectancyR: number | null;
  syntheticData?: boolean;
}

export interface ExecutePipelineOptions {
  priorRuns?: PriorRunHoldoutRef[];
  hmmTimelineOverride?: HmmTimelinePoint[];
  supportDatasets?: DatasetRecord[];
}

export interface ValidatedSupportAsset {
  dataset: DatasetRecord;
  sortedFunding: FundingPoint[];
  periodBars: Candle[];
  periodFundingAudit: FundingCoverageAudit;
}

export function validateSupportDatasets(
  evaluatedDataset: DatasetRecord,
  config: BacktestRequestConfig,
  candidateSupports: DatasetRecord[] | undefined,
  startTs: number,
  endTs: number
): ValidatedSupportAsset[] {
  const rawIds = config.supportDatasetIds;
  if (!rawIds || rawIds.length === 0) return [];

  const uniqueIds: string[] = [];
  for (const id of rawIds) {
    if (!id || id === evaluatedDataset.id) continue;
    if (!uniqueIds.includes(id)) uniqueIds.push(id);
  }
  if (uniqueIds.length === 0) return [];

  const byId = new Map<string, DatasetRecord>();
  for (const ds of candidateSupports ?? []) {
    byId.set(ds.id, ds);
  }

  const evalOrigin = evaluatedDataset.quality?.source;
  const evalTsConv = evaluatedDataset.quality?.timestampConvention ?? 'close_v2';
  const validated: ValidatedSupportAsset[] = [];

  for (const id of uniqueIds) {
    const sup = byId.get(id);
    if (!sup) {
      throw new Error(
        `Activo de apoyo no encontrado en el catálogo local (${id}). Descárgalo o vuelve a seleccionarlo antes de ejecutar.`
      );
    }
    if (isSyntheticOrContaminatedDataset(sup)) {
      throw new Error(
        `Activo de apoyo rechazado (${sup.market}): contiene datos sintéticos o contaminados.`
      );
    }
    if (sup.timeframe !== evaluatedDataset.timeframe) {
      throw new Error(
        `Activo de apoyo rechazado (${sup.market}): temporalidad ${sup.timeframe} distinta del activo evaluado (${evaluatedDataset.timeframe}).`
      );
    }
    if (sup.quality?.source !== evalOrigin) {
      throw new Error(
        `Activo de apoyo rechazado (${sup.market}): origen "${sup.quality?.source ?? 'desconocido'}" distinto del activo evaluado ("${evalOrigin ?? 'desconocido'}").`
      );
    }
    if (
      isLegacyOpenTimestampImport(sup) ||
      (sup.quality?.timestampConvention ?? null) !== evalTsConv
    ) {
      throw new Error(
        `Activo de apoyo rechazado (${sup.market}): convención de marcas de tiempo incompatible o importación heredada sin hora de cierre UTC (${sup.quality?.timestampConvention ?? 'sin formato'}).`
      );
    }
    if ((sup.quality?.incoherentBars ?? 0) > 0) {
      throw new Error(
        `Activo de apoyo rechazado (${sup.market}): contiene ${sup.quality.incoherentBars} velas incoherentes.`
      );
    }
    if (sup.quality?.fundingBlocked) {
      throw new Error(
        `Activo de apoyo rechazado (${sup.market}): funding bloqueado o incompleto (${sup.quality.blockReason || 'no se degrada a estimado'}).`
      );
    }

    const supCompat = checkTimeframeCompatibility(
      sup.timeframe,
      config.strategy,
      config.customStrategy,
      config.costs.useHmmFilter
    );
    if (!supCompat.ok) {
      throw new Error(`Activo de apoyo rechazado (${sup.market}): ${supCompat.reason}`);
    }

    if (sup.candles.length < 2) {
      throw new Error(
        `Activo de apoyo rechazado (${sup.market}): no contiene velas cerradas suficientes.`
      );
    }

    const sortedFunding = [...sup.funding].sort((a, b) => a.time - b.time);
    const periodBars = sup.candles.filter((c) => c.time >= startTs && c.time <= endTs);
    const barsForAudit = periodBars.length >= 2 ? periodBars : sup.candles;
    const periodFundingAudit = auditFundingCoverage(barsForAudit, sortedFunding);
    if (periodFundingAudit.fundingBlocked) {
      throw new Error(
        `Activo de apoyo rechazado (${sup.market}): ${
          periodFundingAudit.blockReason ||
          'funding histórico incompleto en el periodo (nunca se degrada a estimado).'
        }`
      );
    }

    validated.push({
      dataset: sup,
      sortedFunding,
      periodBars,
      periodFundingAudit,
    });
  }

  return validated;
}

export function isSupportAssetEligibleForWindow(
  supWfBars: Candle[],
  trainStart: number,
  trainEnd: number,
  maxWarmupSec: number,
  baseTfSec: number
): { eligible: boolean; trainStartIdx: number; trainEndIdx: number; reason?: string } {
  if (supWfBars.length < 120) {
    return {
      eligible: false,
      trainStartIdx: 0,
      trainEndIdx: 0,
      reason: 'Sin velas suficientes antes de los 6m finales',
    };
  }
  if (supWfBars[0].time > trainStart - maxWarmupSec) {
    return {
      eligible: false,
      trainStartIdx: 0,
      trainEndIdx: 0,
      reason: 'Historia previa causal insuficiente al inicio de la ventana',
    };
  }
  if (supWfBars[supWfBars.length - 1].time < trainEnd - Math.max(baseTfSec, 86400)) {
    return {
      eligible: false,
      trainStartIdx: 0,
      trainEndIdx: 0,
      reason: 'Sin cobertura hasta el cierre de la ventana',
    };
  }
  const trainStartIdx = lowerBoundTime(supWfBars, trainStart);
  const trainEndIdx = lowerBoundTime(supWfBars, trainEnd);
  if (trainEndIdx - trainStartIdx < 120) {
    return {
      eligible: false,
      trainStartIdx,
      trainEndIdx,
      reason: 'Menos de 120 velas en el tramo de ajuste',
    };
  }
  return { eligible: true, trainStartIdx, trainEndIdx };
}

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

function ruleTfToSeconds(tf: RuleTimeframe): number {
  if (tf === '15m') return 900;
  if (tf === '1h') return 3600;
  if (tf === '4h') return 14400;
  return 86400;
}

/**
 * Computes minimum causal pre-window history (in seconds) required by indicators + HMM filter.
 */
export function computeRequiredPreWindowHistorySec(
  strategy: StrategyCode,
  customStrategy: CustomStrategyDefinition | undefined,
  params: Record<string, number>,
  useHmmFilter: boolean
): { sec: number; reason: string } {
  const hmmSec = useHmmFilter ? HMM_MIN_WARMUP_HOURS * 3600 : 0;
  let stratSec = 0;
  let stratLabel = 'indicadores base';

  if (customStrategy) {
    const execTfSec = ruleTfToSeconds(customStrategy.baseTimeframe);
    stratSec = 15 * execTfSec; // ATR(14) on execution TF
    const allRules = [
      ...customStrategy.longConditions,
      ...customStrategy.shortConditions,
    ];
    for (const r of allRules) {
      const refs = [r.left, ...(r.right?.kind === 'indicator' ? [r.right] : [])];
      for (const ref of refs) {
        const tfSec = ruleTfToSeconds(ref.timeframe);
        const period = Math.max(1, Math.round(ref.period ?? 14));
        let barsNeeded = 2;
        if (ref.indicator === 'adx') barsNeeded = period * 2 + 1;
        else if (ref.indicator.startsWith('macd')) barsNeeded = 35;
        else if (ref.indicator.startsWith('stoch')) barsNeeded = period + 5;
        else if (ref.indicator.startsWith('supertrend')) barsNeeded = period + 2;
        else if (ref.indicator.startsWith('kc')) barsNeeded = Math.max(period, 10) + 1;
        else if (
          ref.indicator === 'ema' ||
          ref.indicator === 'sma' ||
          ref.indicator === 'rsi' ||
          ref.indicator === 'atr' ||
          ref.indicator.startsWith('bb')
        ) {
          barsNeeded = period + 2;
        }
        const need = barsNeeded * tfSec;
        if (need > stratSec) {
          stratSec = need;
          stratLabel = `${ref.indicator}(${period}) [${ref.timeframe}]`;
        }
      }
    }
  } else {
    switch (strategy) {
      case 'EMA': {
        const slow = Math.max(20, Math.round(params.emaSlow ?? 50));
        stratSec = slow * 900;
        stratLabel = `EMA(${slow}) 15m`;
        break;
      }
      case 'BBR': {
        stratSec = Math.max(20 * 900, 29 * 3600); // 1h ADX(14) = 29 bars
        stratLabel = 'ADX(14) 1h';
        break;
      }
      case 'ST': {
        const dailyEma = Math.max(10, Math.round(params.dailyEma ?? 50));
        const stAtr = Math.max(7, Math.round(params.atrPeriod ?? 10));
        stratSec = Math.max(dailyEma * 86400, (stAtr + 2) * 14400);
        stratLabel = `EMA(${dailyEma}) diaria`;
        break;
      }
      case 'KC': {
        stratSec = Math.max(29 * 86400, 21 * 14400); // Daily ADX(14) needs 2*14+1 daily bars
        stratLabel = 'ADX(14) diario (29 días)';
        break;
      }
      case 'TSSMC': {
        stratSec = Math.max(35 * 14400, 24 * 3600, 20 * 900); // 4h MACD(12,26,9)
        stratLabel = 'MACD(12,26,9) 4h';
        break;
      }
      default: {
        stratSec = 60 * 900;
      }
    }
  }

  const maxSec = Math.max(hmmSec, stratSec);
  const reason =
    hmmSec >= stratSec && hmmSec > 0
      ? `HMM (${HMM_MIN_WARMUP_HOURS} velas 1h = ${(hmmSec / 86400).toFixed(0)}d)`
      : `${stratLabel} (${(stratSec / 86400).toFixed(1)}d)`;

  return { sec: maxSec, reason };
}

function lowerBoundTime(bars: Candle[], targetTime: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time < targetTime) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface SimOptions {
  bars: Candle[];
  funding: FundingPoint[];
  baseTimeframe?: BaseTimeframe;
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
  precomputedCtx?: PrecomputedStrategyContext;
  evalStartTime?: number;
  evalEndTime?: number;
  initialBalance?: number;
  skipEquityCurve?: boolean;
}

export interface SimOutput {
  trades: TradeRecord[];
  equityCurve: EquityPoint[];
  rejections: RejectionRecord[];
  ambiguousBarsCount: number;
  timeInMarketBars: number;
  evaluatedBars: number;
  finalBalance: number;
}

function findFirstFundingIndexAfter(sortedFunding: FundingPoint[], timeSec: number): number {
  let lo = 0;
  let hi = sortedFunding.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedFunding[mid].time <= timeSec) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

export function simulateSingleRun(opts: SimOptions): SimOutput {
  const {
    bars,
    funding,
    baseTimeframe = '15m',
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
    precomputedCtx,
    evalStartTime,
    evalEndTime,
    initialBalance,
    skipEquityCurve = false,
  } = opts;

  const baseTfSec = timeframeToSeconds(baseTimeframe);
  const defaultWarmup = baseTimeframe === '1m' && bars.length >= 1200 ? 60 * 15 : 60;
  const endIdx = evalEndTime !== undefined ? lowerBoundTime(bars, evalEndTime) : bars.length;
  const startIdx =
    evalStartTime !== undefined
      ? Math.max(opts.warmupBars ?? 0, lowerBoundTime(bars, evalStartTime))
      : Math.min(endIdx, opts.warmupBars ?? defaultWarmup);

  let isFundingSorted = true;
  for (let fi = 1; fi < funding.length; fi++) {
    if (funding[fi].time < funding[fi - 1].time) {
      isFundingSorted = false;
      break;
    }
  }
  const sortedFunding = isFundingSorted ? funding : [...funding].sort((a, b) => a.time - b.time);

  const costs = config.costs;
  const slipRatio = ((slippageBpsOverride ?? costs.slippageBps) || 0) / 10000;
  const takerFee = costs.takerFeePct / 100;
  const makerFee = costs.makerFeePct / 100;
  const useHmm = useHmmOverride ?? costs.useHmmFilter;

  const ctx =
    precomputedCtx ??
    buildStrategyContext(bars, strategy, params, config.customStrategy, baseTimeframe);

  let balance = initialBalance ?? costs.initialCapital;
  const startingBalance = balance;
  const firstRefClose =
    bars[Math.min(startIdx, Math.max(0, endIdx - 1))]?.close || 1;
  let peakEquity = balance;

  const trades: TradeRecord[] = [];
  const equityCurve: EquityPoint[] = [];
  const rejections: RejectionRecord[] = [];

  let ambiguousBarsCount = 0;
  let timeInMarketBars = 0;
  let evaluatedBars = 0;

  let currentDayKey = -1;
  let dayStartEquity = balance;
  let consecutiveLosses = 0;

  interface OpenPos {
    side: 'long' | 'short';
    contracts: number;
    entryPrice: number;
    entryTime: number; // Real execution timestamp (UTC seconds)
    entryBar: number;
    isLimitEntry: boolean;
    filledAtOpen?: boolean;
    stopPrice: number;
    targetPrice: number;
    maxHoldBars: number;
    maxHoldDurationSec: number;
    lastFundingCheckTime: number;
    riskUsdt: number;
    entryFee: number;
    accumulatedFunding: number;
    regimeAtEntry: HmmStateLabel | 'sin_filtro';
    ambiguous: boolean;
    pendingExitReason?: TradeRecord['exitReason'];
  }

  let openPos: OpenPos | null = null;
  let pendingMarketEntry: {
    side: 'long' | 'short';
    stopPrice: number;
    targetPrice: number;
    maxHoldBars: number;
    maxHoldDurationSec: number;
    regimeAtEntry: HmmStateLabel | 'sin_filtro';
    label: string;
    signalTime: number;
  } | null = null;

  let pendingLimit: {
    side: 'long' | 'short';
    limitPrice: number;
    stopPrice: number;
    targetPrice: number;
    maxHoldBars: number;
    maxHoldDurationSec: number;
    expiresAtTime: number;
    regimeAtEntry: HmmStateLabel | 'sin_filtro';
    label: string;
    signalTime: number;
  } | null = null;

  let tradeId = 1;

  for (let i = startIdx; i < endIdx; i++) {
    const bar = bars[i];
    evaluatedBars++;

    const dayKey = Math.floor(bar.time / 86400);
    if (dayKey !== currentDayKey) {
      currentDayKey = dayKey;
      dayStartEquity = balance;
      consecutiveLosses = 0;
    }

    // 1a. Execute queued time/signal exit from previous bar's close at this bar's open
    if (openPos && openPos.pendingExitReason) {
      const exitExecTime = bar.time - baseTfSec;
      const exitPrice =
        openPos.side === 'long' ? bar.open * (1 - slipRatio) : bar.open * (1 + slipRatio);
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
        exitTime: exitExecTime,
        side: openPos.side,
        contracts: openPos.contracts,
        entryPrice: openPos.entryPrice,
        exitPrice,
        stopPrice: openPos.stopPrice,
        targetPrice: openPos.targetPrice,
        exitReason: openPos.pendingExitReason,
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

    // 1b. Execute queued market order at bar open (real execution instant = bar.time - baseTfSec)
    if (!openPos && pendingMarketEntry) {
      const entryExecTime = bar.time - baseTfSec;
      const entryPrice =
        pendingMarketEntry.side === 'long'
          ? bar.open * (1 + slipRatio)
          : bar.open * (1 - slipRatio);

      const validSide =
        pendingMarketEntry.side === 'long'
          ? entryPrice > pendingMarketEntry.stopPrice
          : entryPrice < pendingMarketEntry.stopPrice;

      if (!validSide) {
        rejections.push({
          time: pendingMarketEntry.signalTime,
          side: pendingMarketEntry.side,
          signalLabel: pendingMarketEntry.label,
          reason: 'Hueco de apertura superó el stop inicial',
          regime: pendingMarketEntry.regimeAtEntry,
        });
      } else {
        const stopDist = Math.abs(entryPrice - pendingMarketEntry.stopPrice);
        const roundTripFeePerUnit = entryPrice * ctVal * (takerFee * 2);
        const lossPerContract = stopDist * ctVal + roundTripFeePerUnit;
        const costRatioR = lossPerContract > 0 ? roundTripFeePerUnit / lossPerContract : 1;

        if (costs.useCostFilter && costRatioR > costs.costFilterMaxR) {
          rejections.push({
            time: pendingMarketEntry.signalTime,
            side: pendingMarketEntry.side,
            signalLabel: pendingMarketEntry.label,
            reason: `Filtro de coste: comisiones ${(costRatioR * 100).toFixed(1)}%R > ${(costs.costFilterMaxR * 100).toFixed(0)}%R`,
            regime: pendingMarketEntry.regimeAtEntry,
          });
        } else {
          const riskBudget = balance * (costs.riskPct / 100);
          let contracts =
            lossPerContract > 0 ? Math.floor(riskBudget / lossPerContract / lotSize) * lotSize : 0;
          const maxContracts =
            entryPrice * ctVal > 0
              ? Math.floor((balance * costs.maxLeverage) / (entryPrice * ctVal) / lotSize) * lotSize
              : 0;
          contracts = Math.min(contracts, maxContracts);

          if (contracts < lotSize) {
            rejections.push({
              time: pendingMarketEntry.signalTime,
              side: pendingMarketEntry.side,
              signalLabel: pendingMarketEntry.label,
              reason: 'Saldo insuficiente o distancia al stop por debajo del lote mínimo',
              regime: pendingMarketEntry.regimeAtEntry,
            });
          } else {
            const entryFee = contracts * entryPrice * ctVal * takerFee;
            balance -= entryFee;
            openPos = {
              side: pendingMarketEntry.side,
              contracts,
              entryPrice,
              entryTime: entryExecTime,
              entryBar: i,
              isLimitEntry: false,
              stopPrice: pendingMarketEntry.stopPrice,
              targetPrice: pendingMarketEntry.targetPrice,
              maxHoldBars: pendingMarketEntry.maxHoldBars,
              maxHoldDurationSec: pendingMarketEntry.maxHoldDurationSec,
              lastFundingCheckTime: entryExecTime,
              riskUsdt: contracts * lossPerContract,
              entryFee,
              accumulatedFunding: 0,
              regimeAtEntry: pendingMarketEntry.regimeAtEntry,
              ambiguous: false,
            };
          }
        }
      }
      pendingMarketEntry = null;
    }

    // 1c. Check pending FVG limit order: price must strictly cross the limit (not merely touch)
    if (!openPos && pendingLimit) {
      if (bar.time > pendingLimit.expiresAtTime) {
        pendingLimit = null;
      } else {
        const gappedAtOpen =
          pendingLimit.side === 'long'
            ? bar.open < pendingLimit.limitPrice
            : bar.open > pendingLimit.limitPrice;
        const crossedLimit =
          gappedAtOpen ||
          (pendingLimit.side === 'long'
            ? bar.low < pendingLimit.limitPrice
            : bar.high > pendingLimit.limitPrice);
        if (crossedLimit) {
          const entryPrice = gappedAtOpen ? bar.open : pendingLimit.limitPrice;
          // Conservative timestamp convention: open-gapped fills execute at bar open (bar.time - baseTfSec);
          // intrabar limit touches/crosses register strictly at the bar close (bar.time), never mid-bar.
          const entryExecTime = gappedAtOpen ? bar.time - baseTfSec : bar.time;
          const validSide =
            pendingLimit.side === 'long'
              ? entryPrice > pendingLimit.stopPrice
              : entryPrice < pendingLimit.stopPrice;

          if (!validSide) {
            rejections.push({
              time: entryExecTime,
              side: pendingLimit.side,
              signalLabel: pendingLimit.label,
              reason: 'Orden límite FVG: hueco de apertura superó el stop inicial',
              regime: pendingLimit.regimeAtEntry,
            });
          } else {
            const stopDist = Math.abs(entryPrice - pendingLimit.stopPrice);
            const feePerContract = entryPrice * ctVal * (makerFee + takerFee);
            const riskPerContract = stopDist * ctVal + feePerContract;
            const costRatioR = riskPerContract > 0 ? feePerContract / riskPerContract : 1;

            if (costs.useCostFilter && costRatioR > costs.costFilterMaxR) {
              rejections.push({
                time: entryExecTime,
                side: pendingLimit.side,
                signalLabel: pendingLimit.label,
                reason: `Filtro de coste límite FVG: comisiones ${(costRatioR * 100).toFixed(1)}%R > ${(costs.costFilterMaxR * 100).toFixed(0)}%R`,
                regime: pendingLimit.regimeAtEntry,
              });
            } else {
              const riskBudget = balance * (costs.riskPct / 100);
              let contracts =
                riskPerContract > 0
                  ? Math.floor(riskBudget / riskPerContract / lotSize) * lotSize
                  : 0;
              const maxContracts =
                entryPrice * ctVal > 0
                  ? Math.floor((balance * costs.maxLeverage) / (entryPrice * ctVal) / lotSize) * lotSize
                  : 0;
              contracts = Math.min(contracts, maxContracts);
              if (contracts < lotSize) {
                rejections.push({
                  time: entryExecTime,
                  side: pendingLimit.side,
                  signalLabel: pendingLimit.label,
                  reason:
                    'Orden límite FVG: saldo insuficiente o distancia al stop por debajo del lote mínimo',
                  regime: pendingLimit.regimeAtEntry,
                });
              } else {
                const entryFee = contracts * entryPrice * ctVal * makerFee;
                balance -= entryFee;
                openPos = {
                  side: pendingLimit.side,
                  contracts,
                  entryPrice,
                  entryTime: entryExecTime,
                  entryBar: i,
                  isLimitEntry: true,
                  filledAtOpen: gappedAtOpen,
                  stopPrice: pendingLimit.stopPrice,
                  targetPrice: pendingLimit.targetPrice,
                  maxHoldBars: pendingLimit.maxHoldBars,
                  maxHoldDurationSec: pendingLimit.maxHoldDurationSec,
                  lastFundingCheckTime: entryExecTime,
                  riskUsdt: contracts * riskPerContract,
                  entryFee,
                  accumulatedFunding: 0,
                  regimeAtEntry: pendingLimit.regimeAtEntry,
                  ambiguous: false,
                };
              }
            }
          }
          pendingLimit = null;
        }
      }
    }

    // 2. Manage open position on bar [low, high]
    if (openPos) {
      timeInMarketBars++;

      // Intrabar FVG limit fills register at bar close (never mid-bar); do not assume favorable order
      // if the same bar also touched target/stop — record intrabar conflict under the Ambiguas counter.
      const isIntrabarLimitEntryBar =
        openPos.isLimitEntry && i === openPos.entryBar && !openPos.filledAtOpen;
      const canCheckTarget = !isIntrabarLimitEntryBar;
      const stopHit =
        openPos.side === 'long' ? bar.low <= openPos.stopPrice : bar.high >= openPos.stopPrice;
      const rawTargetHit =
        openPos.side === 'long' ? bar.high >= openPos.targetPrice : bar.low <= openPos.targetPrice;
      const targetHit = canCheckTarget && rawTargetHit;

      if ((stopHit && rawTargetHit) || (isIntrabarLimitEntryBar && (stopHit || rawTargetHit))) {
        ambiguousBarsCount++;
        openPos.ambiguous = true;
      }

      let closedReason: TradeRecord['exitReason'] | null = null;
      let exitPrice = bar.close;
      let isIntrabarExit = false;

      if (stopHit) {
        closedReason = 'Stop';
        isIntrabarExit = true;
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
        isIntrabarExit = true;
        // market_if_touched exit (taker + slippage)
        exitPrice =
          openPos.side === 'long'
            ? openPos.targetPrice * (1 - slipRatio)
            : openPos.targetPrice * (1 + slipRatio);
      } else if (bar.time - openPos.entryTime >= openPos.maxHoldDurationSec) {
        if (i + 1 < endIdx) {
          openPos.pendingExitReason = 'Tiempo';
        } else {
          closedReason = 'Tiempo';
          exitPrice =
            openPos.side === 'long' ? bar.close * (1 - slipRatio) : bar.close * (1 + slipRatio);
        }
      } else if (!isIntrabarLimitEntryBar) {
        // Strategy management on closed bar
        const action = manageOpenPosition(ctx, i, strategy, openPos.side, openPos.stopPrice);
        if (action?.closeNow) {
          const sigReason = action.exitReason ?? 'Señal';
          if (i + 1 < endIdx) {
            openPos.pendingExitReason = sigReason;
          } else {
            closedReason = sigReason;
            exitPrice =
              openPos.side === 'long' ? bar.close * (1 - slipRatio) : bar.close * (1 + slipRatio);
          }
        } else {
          if (action?.newStopPrice !== undefined) openPos.stopPrice = action.newStopPrice;
          if (action?.newTargetPrice !== undefined) openPos.targetPrice = action.newTargetPrice;
        }
      }

      // Funding settlement: every real record with entryTime < t <= bar.time (at most once).
      // Conservative documented rule for intrabar exits (Stop/Objetivo inside bar i):
      // charge any adverse funding (fCost < 0), do not credit favorable funding (fCost > 0).
      let fIdx = findFirstFundingIndexAfter(sortedFunding, openPos.lastFundingCheckTime);
      while (fIdx < sortedFunding.length && sortedFunding[fIdx].time <= bar.time) {
        const fp = sortedFunding[fIdx];
        const notional = openPos.contracts * bar.close * ctVal;
        const fCost = openPos.side === 'long' ? -notional * fp.rate : notional * fp.rate;
        if (!(isIntrabarExit && fCost > 0)) {
          openPos.accumulatedFunding += fCost;
          balance += fCost;
        }
        fIdx++;
      }
      openPos.lastFundingCheckTime = bar.time;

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

    // 3. Evaluate new signal strictly on closed bar i, queue execution at next bar open (i + 1)
    if (!openPos && !pendingMarketEntry && !pendingLimit && i + 1 < endIdx) {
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

        if (rejectReason) {
          rejections.push({
            time: bar.time,
            side: plan.side,
            signalLabel: plan.label,
            reason: rejectReason,
            regime,
          });
        } else if (plan.limitEntryPrice !== undefined) {
          const limitLifeSec = plan.limitValidDurationSec ?? (plan.limitValidBars ?? 8) * baseTfSec;
          pendingLimit = {
            side: plan.side,
            limitPrice: plan.limitEntryPrice,
            stopPrice: plan.stopPrice,
            targetPrice: plan.targetPrice,
            maxHoldBars: plan.maxHoldBars,
            maxHoldDurationSec: plan.maxHoldDurationSec,
            expiresAtTime: bar.time + limitLifeSec,
            regimeAtEntry: regime,
            label: plan.label,
            signalTime: bar.time,
          };
        } else {
          pendingMarketEntry = {
            side: plan.side,
            stopPrice: plan.stopPrice,
            targetPrice: plan.targetPrice,
            maxHoldBars: plan.maxHoldBars,
            maxHoldDurationSec: plan.maxHoldDurationSec,
            regimeAtEntry: regime,
            label: plan.label,
            signalTime: bar.time,
          };
        }
      }
    }

    if (!skipEquityCurve) {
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
      const buyHoldEquity = startingBalance * (bar.close / firstRefClose);

      equityCurve.push({
        time: bar.time,
        balance,
        equity,
        drawdownPct,
        buyHoldEquity,
      });
    }
  }

  // Close remaining open position at end of period (last bar close inside [startIdx, endIdx))
  if (openPos && endIdx > startIdx) {
    const lastBar = bars[endIdx - 1];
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
    finalBalance: balance,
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

export interface RandomBaselineResult {
  percentile: number;
  medianNetUsdt: number;
  medianExpectancyR: number;
}

/**
 * Out-of-sample random reference benchmark (200 seeded simulations):
 * - Samples ONLY inside `oosIntervals` (e.g. walk-forward test windows)
 * - Matches exact OOS trade count, long/short ratio, empirical duration distribution (in real seconds),
 *   empirical relative stop distance distribution, risk sizing, leverage cap, commissions, slippage and real funding
 * - Compares expectancy in R (not net USDT).
 */
export function runRandomBaselineBenchmark(
  bars: Candle[],
  sortedFunding: FundingPoint[],
  oosTrades: TradeRecord[],
  oosIntervals: Array<{ start: number; end: number }>,
  config: BacktestRequestConfig,
  ctVal: number,
  lotSize: number,
  seed: number,
  baseTfSec: number,
  iterations = 200
): RandomBaselineResult {
  if (oosTrades.length === 0 || bars.length < 20 || oosIntervals.length === 0) {
    return { percentile: 50, medianNetUsdt: 0, medianExpectancyR: 0 };
  }

  const eligibleEntries: Array<{ barIdx: number; ivEndTime: number }> = [];
  for (const iv of oosIntervals) {
    const startIdx = lowerBoundTime(bars, iv.start);
    const endIdx = lowerBoundTime(bars, iv.end);
    // Need at least 1 bar remaining inside the interval after entry
    for (let idx = startIdx; idx < endIdx - 1; idx++) {
      eligibleEntries.push({ barIdx: idx, ivEndTime: iv.end });
    }
  }

  if (eligibleEntries.length === 0) {
    return { percentile: 50, medianNetUsdt: 0, medianExpectancyR: 0 };
  }

  const rng = mulberry32(seed + 999);
  const nTrades = oosTrades.length;
  const longProb = oosTrades.filter((t) => t.side === 'long').length / nTrades;
  const durationsSec = oosTrades.map((t) => Math.max(baseTfSec, t.exitTime - t.entryTime));
  const relStopDists = oosTrades.map((t) => {
    const d = t.entryPrice > 0 ? Math.abs(t.entryPrice - t.stopPrice) / t.entryPrice : 0.01;
    return Math.max(0.0005, d);
  });

  const slipRatio = (config.costs.slippageBps || 0) / 10000;
  const takerFee = config.costs.takerFeePct / 100;
  const actualExpR = oosTrades.reduce((s, t) => s + t.rMultiple, 0) / nTrades;

  const randomExpRs = new Float64Array(iterations);
  const randomNets = new Float64Array(iterations);

  for (let iter = 0; iter < iterations; iter++) {
    let balance = config.costs.initialCapital;
    let sumR = 0;

    for (let k = 0; k < nTrades; k++) {
      const cand = eligibleEntries[Math.floor(rng() * eligibleEntries.length)];
      const isLong = rng() < longProb;
      const durSec = durationsSec[Math.floor(rng() * durationsSec.length)];
      const relStop = relStopDists[Math.floor(rng() * relStopDists.length)];

      const entryBar = bars[cand.barIdx];
      const entryTime = entryBar.time - baseTfSec;
      const entryPrice = entryBar.open * (1 + (isLong ? slipRatio : -slipRatio));
      const stopPrice = isLong ? entryPrice * (1 - relStop) : entryPrice * (1 + relStop);

      const stopDist = Math.abs(entryPrice - stopPrice);
      const roundTripFeePerUnit = entryPrice * ctVal * (takerFee * 2);
      const lossPerContract = stopDist * ctVal + roundTripFeePerUnit;

      const riskBudget = Math.max(0, balance) * (config.costs.riskPct / 100);
      let contracts =
        lossPerContract > 0 ? Math.floor(riskBudget / lossPerContract / lotSize) * lotSize : 0;
      const maxContracts =
        entryPrice * ctVal > 0
          ? Math.floor((Math.max(0, balance) * config.costs.maxLeverage) / (entryPrice * ctVal) / lotSize) *
            lotSize
          : 0;
      contracts = Math.min(contracts, maxContracts);

      if (contracts < lotSize) {
        continue;
      }

      const entryFee = contracts * entryPrice * ctVal * takerFee;
      balance -= entryFee;
      const riskUsdt = contracts * lossPerContract;

      const targetExitTime = entryTime + durSec;
      let exitTime = entryBar.time;
      let exitPrice = entryBar.close * (1 + (isLong ? -slipRatio : slipRatio));
      let isIntrabarStop = false;
      let accumulatedFunding = 0;
      let lastFundTime = entryTime;

      for (let j = cand.barIdx; j < bars.length; j++) {
        const b = bars[j];
        if (b.time >= cand.ivEndTime) break;

        const stopHit = isLong ? b.low <= stopPrice : b.high >= stopPrice;
        const isLastAllowed = j + 1 >= bars.length || bars[j + 1].time >= cand.ivEndTime;
        const timeReached = b.time >= targetExitTime || isLastAllowed;

        if (stopHit) {
          isIntrabarStop = true;
          const baseFill = isLong ? Math.min(b.open, stopPrice) : Math.max(b.open, stopPrice);
          exitPrice = baseFill * (1 + (isLong ? -slipRatio : slipRatio));
          exitTime = b.time;
        } else if (timeReached) {
          exitPrice = b.close * (1 + (isLong ? -slipRatio : slipRatio));
          exitTime = b.time;
        }

        let fIdx = findFirstFundingIndexAfter(sortedFunding, lastFundTime);
        while (fIdx < sortedFunding.length && sortedFunding[fIdx].time <= b.time) {
          const fp = sortedFunding[fIdx];
          const notional = contracts * b.close * ctVal;
          const fCost = isLong ? -notional * fp.rate : notional * fp.rate;
          if (!((stopHit && fCost > 0) || (!stopHit && isIntrabarStop && fCost > 0))) {
            accumulatedFunding += fCost;
            balance += fCost;
          }
          fIdx++;
        }
        lastFundTime = b.time;

        if (stopHit || timeReached) break;
      }

      const grossUsdt = isLong
        ? (exitPrice - entryPrice) * contracts * ctVal
        : (entryPrice - exitPrice) * contracts * ctVal;
      const exitFee = contracts * exitPrice * ctVal * takerFee;
      balance += grossUsdt - exitFee;
      const netUsdt = grossUsdt - (entryFee + exitFee) + accumulatedFunding;
      const rMultiple = riskUsdt > 0 ? netUsdt / riskUsdt : 0;
      sumR += rMultiple;
    }

    randomExpRs[iter] = sumR / nTrades;
    randomNets[iter] = balance - config.costs.initialCapital;
  }

  randomExpRs.sort();
  randomNets.sort();

  let beats = 0;
  for (let i = 0; i < iterations; i++) {
    if (actualExpR > randomExpRs[i]) beats++;
  }

  return {
    percentile: (beats / iterations) * 100,
    medianNetUsdt: randomNets[Math.floor(iterations / 2)],
    medianExpectancyR: randomExpRs[Math.floor(iterations / 2)],
  };
}

function computeMetricsFromSim(
  sim: SimOutput,
  contextBars: Candle[],
  config: BacktestRequestConfig,
  ctVal: number,
  randomBench: RandomBaselineResult,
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

  const firstB = contextBars[0]?.close ?? 1;
  const lastB = contextBars[contextBars.length - 1]?.close ?? firstB;
  const buyHoldReturnPct = firstB > 0 ? ((lastB - firstB) / firstB) * 100 : 0;
  let bhPeak = firstB;
  let buyHoldMaxDrawdownPct = 0;
  for (const b of contextBars) {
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
    randomMedianExpectancyR: randomBench.medianExpectancyR,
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

function buildRejectionSummary(
  oosRejections: RejectionRecord[],
  fullRangeRejections: RejectionRecord[]
) {
  let oosHmmVetoes = 0;
  let oosCostVetoes = 0;
  let oosOtherVetoes = 0;
  for (const r of oosRejections) {
    if (r.reason.startsWith('HMM vetó')) oosHmmVetoes++;
    else if (r.reason.startsWith('Filtro de coste')) oosCostVetoes++;
    else oosOtherVetoes++;
  }
  let fullRangeHmmVetoes = 0;
  let fullRangeCostVetoes = 0;
  for (const r of fullRangeRejections) {
    if (r.reason.startsWith('HMM vetó')) fullRangeHmmVetoes++;
    else if (r.reason.startsWith('Filtro de coste')) fullRangeCostVetoes++;
  }
  return {
    oosHmmVetoes,
    oosCostVetoes,
    oosOtherVetoes,
    fullRangeHmmVetoes,
    fullRangeCostVetoes,
  };
}

function getIndicatorContextSignature(
  strategy: StrategyCode,
  customStrategy: CustomStrategyDefinition | undefined,
  params: Record<string, number>
): string {
  if (customStrategy) return 'custom';
  if (strategy === 'EMA') {
    return `EMA:${Math.round(params.emaFast ?? 20)}:${Math.round(params.emaSlow ?? 50)}`;
  }
  if (strategy === 'ST') {
    return `ST:${Math.round(params.atrPeriod ?? 10)}:${params.multiplier ?? 3.0}:${Math.round(params.dailyEma ?? 50)}`;
  }
  if (strategy === 'KC') {
    return `KC:${params.keltnerMult ?? 2.0}`;
  }
  return String(strategy);
}

function resolveHmmSeries(
  baseBars: Candle[],
  baseTimeframe: BaseTimeframe,
  config: BacktestRequestConfig,
  hmmOverride?: HmmTimelinePoint[],
  skipLookaheadVerify = false
): {
  timeline: HmmTimelinePoint[];
  idxAtBase: number[];
  indistinguishableWarning: boolean;
  lookaheadPassed: boolean;
} {
  const agg1h = resolveCausalSeriesForTf(baseBars, baseTimeframe, 3600);
  if (!config.costs.useHmmFilter || agg1h.bars.length === 0) {
    return {
      timeline: [],
      idxAtBase: agg1h.closedIndexAtBase,
      indistinguishableWarning: false,
      lookaheadPassed: true,
    };
  }

  if (hmmOverride && hmmOverride.length > 0) {
    const cutoff = agg1h.bars[agg1h.bars.length - 1].time;
    const filtered = hmmOverride.filter((pt) => pt.time <= cutoff);
    return {
      timeline: filtered,
      idxAtBase: agg1h.closedIndexAtBase,
      indistinguishableWarning: false,
      lookaheadPassed: true,
    };
  }

  if (agg1h.bars.length < 60) {
    return {
      timeline: [],
      idxAtBase: agg1h.closedIndexAtBase,
      indistinguishableWarning: false,
      lookaheadPassed: true,
    };
  }

  const hmmRes = runCausalHmmFilter(agg1h.bars, config.seed);
  return {
    timeline: hmmRes.timeline,
    idxAtBase: agg1h.closedIndexAtBase,
    indistinguishableWarning: hmmRes.indistinguishableStatesWarning,
    lookaheadPassed: skipLookaheadVerify ? true : verifyHmmNoLookahead(agg1h.bars, config.seed),
  };
}

// Check if final 6m holdout was previously evaluated for same strategy, market & overlapping period
function hasFinalHoldoutContamination(
  priorRuns: PriorRunHoldoutRef[] | undefined,
  config: BacktestRequestConfig,
  finalStartTs: number,
  finalEndTs: number
): boolean {
  if (!priorRuns || priorRuns.length === 0) return false;
  return priorRuns.some((r) => {
    if (r.syntheticData) return false;
    if (r.strategy !== config.strategy || r.market !== config.market) return false;
    if (r.runMode !== 'walk_forward' || r.finalTestExpectancyR === null) return false;
    if (r.startDate === config.startDate && r.endDate === config.endDate) return true;
    const priorEndTs = Math.floor(new Date(`${r.endDate}T23:59:59Z`).getTime() / 1000);
    const priorFinalStartTs = priorEndTs - 180 * 86400;
    return finalStartTs <= priorEndTs && priorFinalStartTs <= finalEndTs;
  });
}

export function evaluateStability3x3(
  evalBars: Candle[],
  sortedFunding: FundingPoint[],
  baseTimeframe: BaseTimeframe,
  ctVal: number,
  lotSize: number,
  config: BacktestRequestConfig,
  hmmTimeline1h: HmmTimelinePoint[],
  idx1hAtBase: number[],
  evalStartTime: number,
  evalEndTime: number
): {
  neighborHeatmap: StabilityCell[];
  neighborStabilityPositive: boolean;
  neighborGridSummary: NeighborGridSummary;
} {
  const def = config.customStrategy ?? STRATEGY_DEFINITIONS[config.strategy as BuiltInStrategyCode];
  const primarySchema = def?.params[0];
  const secondarySchema = def?.params[1];
  const neighborHeatmap: StabilityCell[] = [];

  if (!primarySchema) {
    return {
      neighborHeatmap: [],
      neighborStabilityPositive: false,
      neighborGridSummary: { expectedCells: 0, evaluatedCells: 0, atBoundary: false },
    };
  }

  const base0 = config.params[primarySchema.key] ?? primarySchema.defaultValue;
  const vals0 = Array.from(
    new Set([
      Number(Math.max(primarySchema.min, Math.min(primarySchema.max, base0 - primarySchema.step)).toFixed(4)),
      Number(Math.max(primarySchema.min, Math.min(primarySchema.max, base0)).toFixed(4)),
      Number(Math.max(primarySchema.min, Math.min(primarySchema.max, base0 + primarySchema.step)).toFixed(4)),
    ])
  );

  const base1 = secondarySchema
    ? (config.params[secondarySchema.key] ?? secondarySchema.defaultValue)
    : 0;
  const vals1 = secondarySchema
    ? Array.from(
        new Set([
          Number(Math.max(secondarySchema.min, Math.min(secondarySchema.max, base1 - secondarySchema.step)).toFixed(4)),
          Number(Math.max(secondarySchema.min, Math.min(secondarySchema.max, base1)).toFixed(4)),
          Number(Math.max(secondarySchema.min, Math.min(secondarySchema.max, base1 + secondarySchema.step)).toFixed(4)),
        ])
      )
    : [undefined];

  const base0Rounded = Number(Math.max(primarySchema.min, Math.min(primarySchema.max, base0)).toFixed(4));
  const base1Rounded = secondarySchema
    ? Number(Math.max(secondarySchema.min, Math.min(secondarySchema.max, base1)).toFixed(4))
    : undefined;

  for (const v0 of vals0) {
    for (const v1 of vals1) {
      const isCenter = v0 === base0Rounded && (v1 === undefined || v1 === base1Rounded);
      const testParams: Record<string, number> = { ...config.params, [primarySchema.key]: v0 };
      if (secondarySchema && v1 !== undefined) testParams[secondarySchema.key] = v1;

      const nSim = simulateSingleRun({
        bars: evalBars,
        funding: sortedFunding,
        baseTimeframe,
        ctVal,
        lotSize,
        strategy: config.strategy,
        params: testParams,
        config,
        hmmTimeline1h,
        idx1hAtBase,
        evalStartTime,
        evalEndTime,
        sampleLabel: 'prueba',
        skipEquityCurve: true,
      });

      const exp =
        nSim.trades.length > 0
          ? nSim.trades.reduce((s, t) => s + t.rMultiple, 0) / nSim.trades.length
          : 0;
      const net = nSim.trades.reduce((s, t) => s + t.netUsdt, 0);
      neighborHeatmap.push({
        param0Key: primarySchema.key,
        param0Val: v0,
        param1Key: secondarySchema?.key,
        param1Val: v1,
        trades: nSim.trades.length,
        expectancyR: exp,
        netUsdt: net,
        isCenter,
      });
    }
  }

  // Evaluate ALL non-center neighbor cells (all 8 for 2 params, or 2 for 1 param).
  // Any cell with 0 trades counts as a failure!
  const allNeighborCells = neighborHeatmap.filter((c) => !c.isCenter);
  const expectedCells = secondarySchema ? 9 : 3;
  const evaluatedCells = neighborHeatmap.length;
  const atBoundary = evaluatedCells < expectedCells;

  const neighborStabilityPositive =
    allNeighborCells.length > 0 &&
    allNeighborCells.every((c) => c.trades > 0 && c.expectancyR > 0);

  return {
    neighborHeatmap,
    neighborStabilityPositive,
    neighborGridSummary: {
      expectedCells,
      evaluatedCells,
      atBoundary,
    },
  };
}

export function executeBacktestPipeline(
  dataset: DatasetRecord,
  config: BacktestRequestConfig,
  attemptNumber: number,
  onProgress?: (pct: number, stage: string) => void,
  options?: ExecutePipelineOptions
): BacktestRun {
  const t0 = performance.now();

  if (isSyntheticOrContaminatedDataset(dataset)) {
    throw new Error(
      'No válido: datos sintéticos. NautiLab no ejecuta ni emite veredictos sobre conjuntos sintéticos o contaminados.'
    );
  }

  const tfCompat = checkTimeframeCompatibility(
    dataset.timeframe,
    config.strategy,
    config.customStrategy,
    config.costs.useHmmFilter
  );
  if (!tfCompat.ok) {
    throw new Error(tfCompat.reason);
  }

  const baseTimeframe = dataset.timeframe;
  const baseTfSec = timeframeToSeconds(baseTimeframe);

  const startTs = Math.floor(new Date(`${config.startDate}T00:00:00Z`).getTime() / 1000);
  const endTs = Math.floor(new Date(`${config.endDate}T23:59:59Z`).getTime() / 1000);
  const bars = dataset.candles.filter((c) => c.time >= startTs && c.time <= endTs);

  if (bars.length < 150) {
    throw new Error(
      `Datos insuficientes en el rango seleccionado (${bars.length} velas de ${baseTimeframe}). Se requieren al menos 150 velas cerradas.`
    );
  }

  // Evalúa el funding que falta exclusivamente en el periodo elegido para el backtest
  const sortedFunding = [...dataset.funding].sort((a, b) => a.time - b.time);
  const periodFundingAudit = auditFundingCoverage(bars, sortedFunding, startTs, endTs);
  if (periodFundingAudit.fundingBlocked) {
    throw new Error(
      periodFundingAudit.blockReason ||
        'Backtest bloqueado: falta funding en el periodo seleccionado; nunca se rellena con ceros.'
    );
  }

  const validatedSupports = validateSupportDatasets(
    dataset,
    config,
    options?.supportDatasets,
    startTs,
    endTs
  );

  onProgress?.(12, 'Preparando series causales y filtro HMM sobre todo el rango');

  const fullHmm = resolveHmmSeries(bars, baseTimeframe, config, options?.hmmTimelineOverride);
  const fullCtx = buildStrategyContext(
    bars,
    config.strategy,
    config.params,
    config.customStrategy,
    baseTimeframe
  );

  onProgress?.(28, 'Calculando referencia dentro de muestra (informativo)');

  const mainSim = simulateSingleRun({
    bars,
    funding: sortedFunding,
    baseTimeframe,
    ctVal: dataset.spec.ctVal,
    lotSize: dataset.spec.lotSize,
    strategy: config.strategy,
    params: config.params,
    config,
    hmmTimeline1h: fullHmm.timeline,
    idx1hAtBase: fullHmm.idxAtBase,
    precomputedCtx: fullCtx,
    sampleLabel: 'completo',
  });

  // With vs without HMM comparison (informational diagnostic on same full period)
  let hmmComparison: HmmComparisonSummary | undefined;
  if (config.costs.useHmmFilter) {
    onProgress?.(40, 'Comparando métricas con y sin filtro HMM');
    const noHmmSim = simulateSingleRun({
      bars,
      funding: sortedFunding,
      baseTimeframe,
      ctVal: dataset.spec.ctVal,
      lotSize: dataset.spec.lotSize,
      strategy: config.strategy,
      params: config.params,
      config,
      useHmmOverride: false,
      precomputedCtx: fullCtx,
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
        indistinguishableStatesWarning: fullHmm.indistinguishableWarning,
        lookaheadInvariantPassed: fullHmm.lookaheadPassed,
      },
    };
  }

  const totalSpanDays = (bars[bars.length - 1].time - bars[0].time) / 86400;
  const FINAL_TEST_SEC = 180 * 86400;
  const wfCutoffTime = bars[bars.length - 1].time - FINAL_TEST_SEC;

  const def = config.customStrategy ?? STRATEGY_DEFINITIONS[config.strategy as BuiltInStrategyCode];
  const primarySchema = def?.params[0];
  const secondarySchema = def?.params[1];

  // Build small parameter grid (<= 25 combinations)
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
  if (gridCombos.length === 0) {
    gridCombos.push({ ...config.params });
  }

  // Compute maximum pre-window history needed across user params and grid combos
  let maxWarmupSec = computeRequiredPreWindowHistorySec(
    config.strategy,
    config.customStrategy,
    config.params,
    config.costs.useHmmFilter
  ).sec;
  let warmupReason = computeRequiredPreWindowHistorySec(
    config.strategy,
    config.customStrategy,
    config.params,
    config.costs.useHmmFilter
  ).reason;
  for (const combo of gridCombos) {
    const w = computeRequiredPreWindowHistorySec(
      config.strategy,
      config.customStrategy,
      combo,
      config.costs.useHmmFilter
    );
    if (w.sec > maxWarmupSec) {
      maxWarmupSec = w.sec;
      warmupReason = w.reason;
    }
  }

  // Base in-sample metrics (always informational, never drives WF verdict)
  const baseRandomForInSample = runRandomBaselineBenchmark(
    bars,
    sortedFunding,
    mainSim.trades,
    [{ start: bars[0].time, end: bars[bars.length - 1].time + 1 }],
    config,
    dataset.spec.ctVal,
    dataset.spec.lotSize,
    config.seed,
    baseTfSec,
    50
  );
  const inSampleMetrics = computeMetricsFromSim(
    mainSim,
    bars,
    config,
    dataset.spec.ctVal,
    baseRandomForInSample,
    false,
    null,
    0
  );

  // ---------- MODE: SIMPLE (In-sample only -> Verdict ALWAYS Insuficiente) ----------
  if (config.runMode === 'simple') {
    onProgress?.(68, 'Evaluando deslizamiento, referencia aleatoria y estabilidad 3×3 (modo simple)');

    const slippageScenarios: SlippageScenario[] = [1, 2, 5].map((bps) => {
      const sc =
        bps === config.costs.slippageBps
          ? mainSim
          : simulateSingleRun({
              bars,
              funding: sortedFunding,
              baseTimeframe,
              ctVal: dataset.spec.ctVal,
              lotSize: dataset.spec.lotSize,
              strategy: config.strategy,
              params: config.params,
              config,
              slippageBpsOverride: bps,
              hmmTimeline1h: fullHmm.timeline,
              idx1hAtBase: fullHmm.idxAtBase,
              precomputedCtx: fullCtx,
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

    const randomBench = runRandomBaselineBenchmark(
      bars,
      sortedFunding,
      mainSim.trades,
      [{ start: bars[0].time, end: bars[bars.length - 1].time + 1 }],
      config,
      dataset.spec.ctVal,
      dataset.spec.lotSize,
      config.seed,
      baseTfSec,
      200
    );

    const stability = evaluateStability3x3(
      bars,
      sortedFunding,
      baseTimeframe,
      dataset.spec.ctVal,
      dataset.spec.lotSize,
      config,
      fullHmm.timeline,
      fullHmm.idxAtBase,
      bars[0].time + maxWarmupSec,
      bars[bars.length - 1].time + 1
    );

    const simpleMetrics = computeMetricsFromSim(
      mainSim,
      bars,
      config,
      dataset.spec.ctVal,
      randomBench,
      stability.neighborStabilityPositive,
      null,
      0
    );

    const slip2pb = slippageScenarios.find((s) => s.bps === 2);
    const th = config.thresholds;
    const criteria: CriterionEvaluation[] = [
      {
        id: 'min_trades',
        label: 'Operaciones fuera de muestra (WF)',
        thresholdText: `>= ${th.minOutOfSampleTrades}`,
        actualText: '0 (modo simple)',
        passed: false,
        insufficient: true,
      },
      {
        id: 'expectancy_ci',
        label: 'Esperanza e IC 95% (dentro de muestra)',
        thresholdText: `> ${th.minExpectancyR}R (IC inf > ${th.minCi95LowerR}R)`,
        actualText: `${simpleMetrics.expectancyR.toFixed(3)}R (IC inf ${simpleMetrics.ci95LowerR.toFixed(3)}R)`,
        passed: false,
        insufficient: true,
      },
      {
        id: 'profit_factor',
        label: 'Profit factor neto',
        thresholdText: `>= ${th.minProfitFactor.toFixed(2)}`,
        actualText: simpleMetrics.profitFactor.toFixed(2),
        passed: simpleMetrics.profitFactor >= th.minProfitFactor,
        insufficient: true,
      },
      {
        id: 'max_dd',
        label: 'Drawdown máximo marcado a mercado',
        thresholdText: `<= ${th.maxDrawdownPct}%`,
        actualText: `${simpleMetrics.maxDrawdownPct.toFixed(2)}%`,
        passed: simpleMetrics.maxDrawdownPct <= th.maxDrawdownPct,
        insufficient: true,
      },
      {
        id: 'slippage_2pb',
        label: 'Neto positivo con 2 pb por lado',
        thresholdText: '> 0 USDT',
        actualText: `${(slip2pb?.netUsdt ?? 0).toFixed(2)} USDT`,
        passed: (slip2pb?.netUsdt ?? 0) > 0,
        insufficient: true,
      },
      {
        id: 'walk_forward',
        label: 'Ventanas walk-forward positivas',
        thresholdText: `>= ${(th.minPositiveWfRatio * 100).toFixed(0)}%`,
        actualText: 'No ejecutado (modo simple)',
        passed: false,
        insufficient: true,
      },
      {
        id: 'random_baseline',
        label: 'Frente a referencia aleatoria (200x)',
        thresholdText: `> P${th.minRandomPercentile}`,
        actualText: `P${simpleMetrics.randomPercentile.toFixed(1)}`,
        passed: simpleMetrics.randomPercentile > th.minRandomPercentile,
        insufficient: true,
      },
      {
        id: 'stability',
        label: 'Estabilidad parámetros vecinos (3×3)',
        thresholdText: 'Todas las vecinas > 0R',
        actualText: stability.neighborStabilityPositive ? 'Positiva' : 'Negativa',
        passed: stability.neighborStabilityPositive,
        insufficient: true,
      },
      {
        id: 'final_test',
        label: 'Prueba final de 6 meses',
        thresholdText: 'Esperanza > 0R',
        actualText: 'No ejecutado (modo simple)',
        passed: false,
        insufficient: true,
      },
    ];

    return {
      id: `run_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
      attemptNumber,
      createdAt: new Date().toISOString(),
      engineVersion: CURRENT_ENGINE_VERSION,
      dataSource: dataset.quality.source,
      config,
      dataHash: dataset.quality.sha256,
      verdict: 'Insuficiente',
      verdictReason:
        'Modo simple (solo dentro de muestra): ejecuta el protocolo Walk-Forward (12m/3m) + Prueba final 6m para emitir un veredicto fuera de muestra.',
      criteria,
      metrics: simpleMetrics,
      inSampleMetrics: simpleMetrics,
      slippageScenarios,
      trades: mainSim.trades,
      equityCurve: mainSim.equityCurve,
      rejections: mainSim.rejections,
      walkForwardWindows: [],
      neighborHeatmap: stability.neighborHeatmap,
      neighborGridSummary: stability.neighborGridSummary,
      hmmComparison,
      hmmTimeline: fullHmm.timeline,
      breakdowns: buildBreakdowns(mainSim.trades),
      rejectionSummary: buildRejectionSummary([], mainSim.rejections),
      syntheticData: false,
      estimatedFundingInPeriod: periodFundingAudit.estimatedFundingPoints,
      estimatedFundingInOos: 0,
      selectionMode: 'single',
      durationMs: Math.round(performance.now() - t0),
    };
  }

  // ---------- MODE: WALK-FORWARD (Strict OOS separation, no holdout leak) ----------
  onProgress?.(52, 'Aislamiento previo al tramo final 6m y construcción de contextos WF');

  const isPooled = validatedSupports.length > 0;
  const wfBars = bars.filter((b) => b.time <= wfCutoffTime);
  const wfHmm =
    wfBars.length >= 60
      ? resolveHmmSeries(wfBars, baseTimeframe, config, options?.hmmTimelineOverride)
      : { timeline: [], idxAtBase: [], indistinguishableWarning: false, lookaheadPassed: true };

  // Build strategy contexts strictly on wfBars (ZERO bars after wfCutoffTime!)
  // In single-asset mode, preserve exact precomputed comboContexts array;
  // in pooled mode, build contexts lazily per asset & window to bound peak memory cleanly.
  const comboContexts = !isPooled
    ? gridCombos.map((combo) =>
        wfBars.length > 0
          ? buildStrategyContext(wfBars, config.strategy, combo, config.customStrategy, baseTimeframe)
          : fullCtx
      )
    : [];

  // Group grid combos by indicator signature so contexts without indicator changes are shared within one asset slice
  const signatureGroups: Array<{ sig: string; comboIndices: number[] }> = [];
  if (isPooled) {
    const groupMap = new Map<string, number[]>();
    for (let cIdx = 0; cIdx < gridCombos.length; cIdx++) {
      const sig = getIndicatorContextSignature(config.strategy, config.customStrategy, gridCombos[cIdx]);
      const arr = groupMap.get(sig);
      if (arr) arr.push(cIdx);
      else groupMap.set(sig, [cIdx]);
    }
    for (const [sig, comboIndices] of groupMap.entries()) {
      signatureGroups.push({ sig, comboIndices });
    }
  }

  interface PooledAssetState {
    datasetId: string;
    symbol: string;
    ctVal: number;
    lotSize: number;
    sortedFunding: FundingPoint[];
    wfBars: Candle[];
    wfHmm: {
      timeline: HmmTimelinePoint[];
      idxAtBase: number[];
    };
    isEvaluated: boolean;
  }

  const pooledSupportStates: PooledAssetState[] = [];
  if (isPooled) {
    for (let sIdx = 0; sIdx < validatedSupports.length; sIdx++) {
      const sup = validatedSupports[sIdx];
      onProgress?.(
        54 + Math.round(((sIdx + 1) / Math.max(1, validatedSupports.length)) * 7),
        `Preparando HMM causal para apoyo: ${sup.dataset.market} (${sIdx + 1}/${validatedSupports.length})`
      );
      const supWfBars = sup.periodBars.filter((b) => b.time <= wfCutoffTime);
      const supWfHmm =
        supWfBars.length >= 60
          ? resolveHmmSeries(supWfBars, baseTimeframe, config, undefined, true)
          : { timeline: [], idxAtBase: [], indistinguishableWarning: false, lookaheadPassed: true };
      pooledSupportStates.push({
        datasetId: sup.dataset.id,
        symbol: sup.dataset.market,
        ctVal: sup.dataset.spec.ctVal,
        lotSize: sup.dataset.spec.lotSize,
        sortedFunding: sup.sortedFunding,
        wfBars: supWfBars,
        wfHmm: {
          timeline: supWfHmm.timeline,
          idxAtBase: supWfHmm.idxAtBase,
        },
        isEvaluated: false,
      });
    }
  }

  const evaluatedPoolState: PooledAssetState = {
    datasetId: dataset.id,
    symbol: dataset.market,
    ctVal: dataset.spec.ctVal,
    lotSize: dataset.spec.lotSize,
    sortedFunding,
    wfBars,
    wfHmm: {
      timeline: wfHmm.timeline,
      idxAtBase: wfHmm.idxAtBase,
    },
    isEvaluated: true,
  };

  // Check 3x3 neighbor stability strictly on wfBars (no final 6m holdout!)
  onProgress?.(62, 'Evaluando estabilidad 3×3 sin los 6 meses finales');
  const stabilityStart =
    wfBars.length > 0 ? wfBars[0].time + maxWarmupSec : bars[0].time + maxWarmupSec;
  const stabilityEnd = wfCutoffTime + 1;
  const stability =
    wfBars.length >= 80 && stabilityStart < stabilityEnd
      ? evaluateStability3x3(
          wfBars,
          sortedFunding,
          baseTimeframe,
          dataset.spec.ctVal,
          dataset.spec.lotSize,
          config,
          wfHmm.timeline,
          wfHmm.idxAtBase,
          stabilityStart,
          stabilityEnd
        )
      : {
          neighborHeatmap: [],
          neighborStabilityPositive: false,
          neighborGridSummary: {
            expectedCells: primarySchema ? (secondarySchema ? 9 : 3) : 0,
            evaluatedCells: 0,
            atBoundary: false,
          },
        };

  onProgress?.(74, 'Walk-Forward (12m/3m con historia previa y HMM) y prueba final 6m');
  const walkForwardWindows: WalkForwardWindow[] = [];
  const trainSec = 365 * 86400;
  const testSec = 90 * 86400;

  let windowShiftWarning: string | undefined;
  let finalTestExpectancyR: number | null = null;
  let finalTestTrades = 0;
  let finalTestContaminated = false;
  let finalTestNoSelection = false;

  // Chained OOS run artifacts
  const oosTrades: TradeRecord[] = [];
  const oosEquityCurve: EquityPoint[] = [];
  const oosRejections: RejectionRecord[] = [];
  let oosAmbiguousBarsCount = 0;
  let oosTimeInMarketBars = 0;
  let oosEvaluatedBars = 0;
  let chainedBalance = config.costs.initialCapital;
  let chainedPeakEquity = config.costs.initialCapital;
  let oosFirstCloseRef: number | null = null;

  const selectedWindowPlans: Array<{
    tStart: number;
    tEnd: number;
    params: Record<string, number>;
    comboIdx: number;
    noSelection: boolean;
  }> = [];

  const runPooledSelectionOnWindow = (
    selStart: number,
    selEnd: number,
    stageLabel: string,
    progressPct: number
  ): {
    bestComboIdx: number;
    bestParams: Record<string, number>;
    bestTrainExp: number;
    bestTrainTrades: number;
    maxAnyComboTrades: number;
    poolContributions: WalkForwardWindow['poolContributions'];
  } => {
    const participating: PooledAssetState[] = [evaluatedPoolState];
    const excludedContributions: NonNullable<WalkForwardWindow['poolContributions']> = [];

    for (const sup of pooledSupportStates) {
      const elig = isSupportAssetEligibleForWindow(
        sup.wfBars,
        selStart,
        selEnd,
        maxWarmupSec,
        baseTfSec
      );
      if (elig.eligible) {
        participating.push(sup);
      } else {
        excludedContributions.push({
          datasetId: sup.datasetId,
          symbol: sup.symbol,
          trainTrades: 0,
          participated: false,
          exclusionReason: elig.reason,
        });
      }
    }

    const pooledTradesCount = new Array<number>(gridCombos.length).fill(0);
    const pooledSumR = new Array<number>(gridCombos.length).fill(0);
    const assetTradesByCombo = participating.map(() => new Array<number>(gridCombos.length).fill(0));

    for (let aIdx = 0; aIdx < participating.length; aIdx++) {
      const asset = participating[aIdx];
      onProgress?.(
        progressPct,
        `${stageLabel} · ${asset.symbol} (${aIdx + 1}/${participating.length})`
      );
      // Physically slice strictly <= selEnd so zero bars after trainEnd can ever exist in context
      const cutIdx = lowerBoundTime(asset.wfBars, selEnd);
      const assetSlice = asset.wfBars.slice(0, cutIdx);
      if (assetSlice.length < 120) continue;

      for (const grp of signatureGroups) {
        let assetCtx: PrecomputedStrategyContext | null = buildStrategyContext(
          assetSlice,
          config.strategy,
          gridCombos[grp.comboIndices[0]],
          config.customStrategy,
          baseTimeframe
        );
        for (const cIdx of grp.comboIndices) {
          const combo = gridCombos[cIdx];
          const trSim = simulateSingleRun({
            bars: assetSlice,
            funding: asset.sortedFunding,
            baseTimeframe,
            ctVal: asset.ctVal,
            lotSize: asset.lotSize,
            strategy: config.strategy,
            params: combo,
            config,
            useHmmOverride: config.costs.useHmmFilter,
            hmmTimeline1h: asset.wfHmm.timeline,
            idx1hAtBase: asset.wfHmm.idxAtBase,
            precomputedCtx: assetCtx,
            evalStartTime: selStart,
            evalEndTime: selEnd,
            sampleLabel: 'prueba',
            skipEquityCurve: true,
          });
          const cnt = trSim.trades.length;
          pooledTradesCount[cIdx] += cnt;
          assetTradesByCombo[aIdx][cIdx] = cnt;
          for (let tIdx = 0; tIdx < cnt; tIdx++) {
            pooledSumR[cIdx] += trSim.trades[tIdx].rMultiple;
          }
        }
        assetCtx = null;
      }
    }

    let bestParams = { ...config.params };
    let bestComboIdx = -1;
    let bestTrainExp = -Infinity;
    let bestTrainTrades = 0;
    let maxAnyComboTrades = 0;

    for (let cIdx = 0; cIdx < gridCombos.length; cIdx++) {
      const totalN = pooledTradesCount[cIdx];
      if (totalN > maxAnyComboTrades) {
        maxAnyComboTrades = totalN;
      }
      if (totalN >= 50) {
        const exp = pooledSumR[cIdx] / totalN;
        if (exp > bestTrainExp) {
          bestTrainExp = exp;
          bestTrainTrades = totalN;
          bestParams = gridCombos[cIdx];
          bestComboIdx = cIdx;
        }
      }
    }

    const poolContributions: NonNullable<WalkForwardWindow['poolContributions']> = [
      ...participating.map((asset, aIdx) => ({
        datasetId: asset.datasetId,
        symbol: asset.symbol,
        trainTrades:
          bestComboIdx !== -1
            ? assetTradesByCombo[aIdx][bestComboIdx]
            : Math.max(0, ...assetTradesByCombo[aIdx]),
        participated: true,
      })),
      ...excludedContributions,
    ];

    return {
      bestComboIdx,
      bestParams,
      bestTrainExp,
      bestTrainTrades,
      maxAnyComboTrades,
      poolContributions,
    };
  };

  if (totalSpanDays >= 420 && wfBars.length > 0) {
    // 3.1: Enforce causal pre-window warmup before WF #1 begins trading
    const rawFirstTrainStart = wfBars[0].time;
    const minValidTrainStart = wfBars[0].time + maxWarmupSec;
    let firstTrainStart = rawFirstTrainStart;
    if (firstTrainStart < minValidTrainStart) {
      firstTrainStart = minValidTrainStart;
      const shiftDays = (maxWarmupSec / 86400).toFixed(1);
      windowShiftWarning = `Inicio de WF #1 desplazado +${shiftDays} días para garantizar historia previa causal (${warmupReason}).`;
    }

    let cursor = firstTrainStart + trainSec;
    let winIdx = 1;

    while (cursor + testSec <= wfBars[wfBars.length - 1].time + 86400 && winIdx <= 16) {
      const trainStart = cursor - trainSec;
      const trainEnd = cursor;
      const tStart = cursor;
      const tEnd = cursor + testSec;

      const trainStartIdx = lowerBoundTime(wfBars, trainStart);
      const trainEndIdx = lowerBoundTime(wfBars, trainEnd);
      const testStartIdx = lowerBoundTime(wfBars, tStart);
      const testEndIdx = lowerBoundTime(wfBars, tEnd);

      if (testEndIdx - testStartIdx >= 40 && trainEndIdx - trainStartIdx >= 120) {
        let bestParams = { ...config.params };
        let bestComboIdx = -1;
        let bestTrainExp = -Infinity;
        let bestTrainTrades = 0;
        let maxAnyComboTrades = 0;
        let poolContributions: WalkForwardWindow['poolContributions'];

        if (isPooled) {
          const pooledRes = runPooledSelectionOnWindow(
            trainStart,
            trainEnd,
            `WF #${winIdx}`,
            Math.min(82, 74 + Math.round(winIdx * 0.7))
          );
          bestParams = pooledRes.bestParams;
          bestComboIdx = pooledRes.bestComboIdx;
          bestTrainExp = pooledRes.bestTrainExp;
          bestTrainTrades = pooledRes.bestTrainTrades;
          maxAnyComboTrades = pooledRes.maxAnyComboTrades;
          poolContributions = pooledRes.poolContributions;
        } else {
          for (let cIdx = 0; cIdx < gridCombos.length; cIdx++) {
            const combo = gridCombos[cIdx];
            const trSim = simulateSingleRun({
              bars: wfBars,
              funding: sortedFunding,
              baseTimeframe,
              ctVal: dataset.spec.ctVal,
              lotSize: dataset.spec.lotSize,
              strategy: config.strategy,
              params: combo,
              config,
              useHmmOverride: config.costs.useHmmFilter,
              hmmTimeline1h: wfHmm.timeline,
              idx1hAtBase: wfHmm.idxAtBase,
              precomputedCtx: comboContexts[cIdx],
              evalStartTime: trainStart,
              evalEndTime: trainEnd,
              sampleLabel: 'prueba',
              skipEquityCurve: true,
            });
            if (trSim.trades.length > maxAnyComboTrades) {
              maxAnyComboTrades = trSim.trades.length;
            }
            if (trSim.trades.length >= 50) {
              const exp = trSim.trades.reduce((s, t) => s + t.rMultiple, 0) / trSim.trades.length;
              if (exp > bestTrainExp) {
                bestTrainExp = exp;
                bestTrainTrades = trSim.trades.length;
                bestParams = combo;
                bestComboIdx = cIdx;
              }
            }
          }
        }

        if (bestComboIdx === -1) {
          // 3.2: No combination reached 50 training trades -> mark 'sin selección', positive = false
          const windowBars = wfBars.slice(testStartIdx, testEndIdx);
          for (const b of windowBars) {
            if (oosFirstCloseRef === null) oosFirstCloseRef = b.close || 1;
            const eq = Math.max(0, chainedBalance);
            if (eq > chainedPeakEquity) chainedPeakEquity = eq;
            const dd = chainedPeakEquity > 0 ? ((chainedPeakEquity - eq) / chainedPeakEquity) * 100 : 0;
            oosEquityCurve.push({
              time: b.time,
              balance: chainedBalance,
              equity: eq,
              drawdownPct: dd,
              buyHoldEquity: config.costs.initialCapital * (b.close / oosFirstCloseRef),
            });
            oosEvaluatedBars++;
          }

          selectedWindowPlans.push({
            tStart,
            tEnd,
            params: bestParams,
            comboIdx: -1,
            noSelection: true,
          });

          walkForwardWindows.push({
            windowIndex: winIdx,
            trainStart,
            trainEnd,
            testStart: tStart,
            testEnd: tEnd,
            selectedParams: bestParams,
            trainTrades: maxAnyComboTrades,
            trainExpectancyR: 0,
            testTrades: 0,
            testExpectancyR: 0,
            testNetUsdt: 0,
            positive: false,
            noSelection: true,
            ...(poolContributions ? { poolContributions } : {}),
          });
        } else {
          // Run OOS test window EXCLUSIVELY on the evaluated asset using the SAME HMM config & chained capital!
          const evalTestCtx = isPooled
            ? buildStrategyContext(
                wfBars,
                config.strategy,
                bestParams,
                config.customStrategy,
                baseTimeframe
              )
            : comboContexts[bestComboIdx];

          const wSim = simulateSingleRun({
            bars: wfBars,
            funding: sortedFunding,
            baseTimeframe,
            ctVal: dataset.spec.ctVal,
            lotSize: dataset.spec.lotSize,
            strategy: config.strategy,
            params: bestParams,
            config,
            useHmmOverride: config.costs.useHmmFilter,
            hmmTimeline1h: wfHmm.timeline,
            idx1hAtBase: wfHmm.idxAtBase,
            precomputedCtx: evalTestCtx,
            evalStartTime: tStart,
            evalEndTime: tEnd,
            initialBalance: chainedBalance,
            sampleLabel: 'prueba',
          });

          chainedBalance = wSim.finalBalance;
          oosAmbiguousBarsCount += wSim.ambiguousBarsCount;
          oosTimeInMarketBars += wSim.timeInMarketBars;
          oosEvaluatedBars += wSim.evaluatedBars;

          for (const tr of wSim.trades) {
            oosTrades.push({
              ...tr,
              id: oosTrades.length + 1,
            });
          }
          for (const rej of wSim.rejections) {
            oosRejections.push(rej);
          }
          wSim.equityCurve.forEach((pt, ptIdx) => {
            const matchedBar = wfBars[testStartIdx + ptIdx];
            const barClose =
              matchedBar && matchedBar.time === pt.time ? matchedBar.close : wfBars[testStartIdx]?.close || 1;
            if (oosFirstCloseRef === null) oosFirstCloseRef = barClose || 1;
            if (pt.equity > chainedPeakEquity) chainedPeakEquity = pt.equity;
            const dd =
              chainedPeakEquity > 0 ? ((chainedPeakEquity - pt.equity) / chainedPeakEquity) * 100 : 0;
            oosEquityCurve.push({
              time: pt.time,
              balance: pt.balance,
              equity: pt.equity,
              drawdownPct: dd,
              buyHoldEquity: config.costs.initialCapital * (barClose / oosFirstCloseRef),
            });
          });

          selectedWindowPlans.push({
            tStart,
            tEnd,
            params: bestParams,
            comboIdx: bestComboIdx,
            noSelection: false,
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
            noSelection: false,
            ...(poolContributions ? { poolContributions } : {}),
          });
        }
        winIdx++;
      }
      cursor += testSec;
    }

    if (walkForwardWindows.length === 0 && windowShiftWarning) {
      windowShiftWarning +=
        ' Con ese desplazamiento de historia previa no queda rango suficiente para completar ninguna ventana WF (12m/3m) antes de los 6 meses finales.';
    }

    // 3.2: Final 6-month holdout test using params selected strictly from the 12 months PRIOR to wfCutoffTime
    const finalStartIdx = lowerBoundTime(bars, wfCutoffTime + 1);
    const finalBarsCount = bars.length - finalStartIdx;
    if (finalBarsCount >= 60) {
      const prior12mStart = Math.max(wfBars[0].time + maxWarmupSec, wfCutoffTime - trainSec);
      const prior12mEnd = wfCutoffTime + 1;

      finalTestContaminated = hasFinalHoldoutContamination(
        options?.priorRuns,
        config,
        bars[finalStartIdx].time,
        bars[bars.length - 1].time
      );

      let finalBestComboIdx = -1;
      let finalBestExp = -Infinity;
      let finalSelectedParams = { ...config.params };

      if (prior12mEnd - prior12mStart >= 120 * 86400) {
        if (isPooled) {
          const priorRes = runPooledSelectionOnWindow(
            prior12mStart,
            prior12mEnd,
            'Selección previa prueba final 6m',
            84
          );
          finalBestComboIdx = priorRes.bestComboIdx;
          finalBestExp = priorRes.bestTrainExp;
          finalSelectedParams = priorRes.bestParams;
        } else {
          for (let cIdx = 0; cIdx < gridCombos.length; cIdx++) {
            const combo = gridCombos[cIdx];
            const pSim = simulateSingleRun({
              bars: wfBars,
              funding: sortedFunding,
              baseTimeframe,
              ctVal: dataset.spec.ctVal,
              lotSize: dataset.spec.lotSize,
              strategy: config.strategy,
              params: combo,
              config,
              useHmmOverride: config.costs.useHmmFilter,
              hmmTimeline1h: wfHmm.timeline,
              idx1hAtBase: wfHmm.idxAtBase,
              precomputedCtx: comboContexts[cIdx],
              evalStartTime: prior12mStart,
              evalEndTime: prior12mEnd,
              sampleLabel: 'prueba',
              skipEquityCurve: true,
            });
            if (pSim.trades.length >= 50) {
              const exp = pSim.trades.reduce((s, t) => s + t.rMultiple, 0) / pSim.trades.length;
              if (exp > finalBestExp) {
                finalBestExp = exp;
                finalBestComboIdx = cIdx;
                finalSelectedParams = combo;
              }
            }
          }
        }
      }

      if (finalBestComboIdx === -1) {
        finalTestNoSelection = true;
        finalTestTrades = 0;
        finalTestExpectancyR = null;
      } else {
        const finalCtx = buildStrategyContext(
          bars,
          config.strategy,
          finalSelectedParams,
          config.customStrategy,
          baseTimeframe
        );
        const finalSim = simulateSingleRun({
          bars,
          funding: sortedFunding,
          baseTimeframe,
          ctVal: dataset.spec.ctVal,
          lotSize: dataset.spec.lotSize,
          strategy: config.strategy,
          params: finalSelectedParams,
          config,
          useHmmOverride: config.costs.useHmmFilter,
          hmmTimeline1h: fullHmm.timeline,
          idx1hAtBase: fullHmm.idxAtBase,
          precomputedCtx: finalCtx,
          evalStartTime: wfCutoffTime + 1,
          sampleLabel: 'final',
        });
        finalTestTrades = finalSim.trades.length;
        finalTestExpectancyR =
          finalTestTrades > 0
            ? finalSim.trades.reduce((s, t) => s + t.rMultiple, 0) / finalTestTrades
            : 0;
      }
    }
  } else if (totalSpanDays >= 210) {
    // Span between 7 and 14 months: not enough for 12m/3m WF + 6m holdout
    const finalStartIdx = lowerBoundTime(bars, wfCutoffTime + 1);
    if (bars.length - finalStartIdx >= 60) {
      finalTestNoSelection = true;
      finalTestTrades = 0;
      finalTestExpectancyR = null;
    }
  }

  onProgress?.(86, 'Calculando escenarios de deslizamiento y referencia aleatoria fuera de muestra');

  const oosSim: SimOutput = {
    trades: oosTrades,
    equityCurve: oosEquityCurve,
    rejections: oosRejections,
    ambiguousBarsCount: oosAmbiguousBarsCount,
    timeInMarketBars: oosTimeInMarketBars,
    evaluatedBars: oosEvaluatedBars,
    finalBalance: chainedBalance,
  };

  // Lazy cache for pooled mode so slippage scenarios reuse only actually selected contexts on evaluated asset
  const pooledPlanCtxCache = isPooled ? new Map<string, PrecomputedStrategyContext>() : null;

  // Exact OOS slippage sensitivity over chained WF test windows
  const slippageScenarios: SlippageScenario[] = [1, 2, 5].map((bps) => {
    if (selectedWindowPlans.length === 0) {
      return { bps, netUsdt: 0, profitFactor: 0, expectancyR: 0 };
    }
    if (bps === config.costs.slippageBps) {
      const wins = oosSim.trades.filter((t) => t.netUsdt > 0).reduce((s, t) => s + t.netUsdt, 0);
      const losses = Math.abs(oosSim.trades.filter((t) => t.netUsdt <= 0).reduce((s, t) => s + t.netUsdt, 0));
      const netUsdt = oosSim.trades.reduce((s, t) => s + t.netUsdt, 0);
      const expR =
        oosSim.trades.length > 0
          ? oosSim.trades.reduce((s, t) => s + t.rMultiple, 0) / oosSim.trades.length
          : 0;
      return {
        bps,
        netUsdt,
        profitFactor: losses > 0 ? wins / losses : wins > 0 ? 9.99 : 0,
        expectancyR: expR,
      };
    }

    let b = config.costs.initialCapital;
    const scTrades: TradeRecord[] = [];
    for (const plan of selectedWindowPlans) {
      if (plan.noSelection || plan.comboIdx < 0) continue;
      let planCtx: PrecomputedStrategyContext;
      if (isPooled && pooledPlanCtxCache) {
        const sig = getIndicatorContextSignature(config.strategy, config.customStrategy, plan.params);
        const existingCtx = pooledPlanCtxCache.get(sig);
        if (existingCtx) {
          planCtx = existingCtx;
        } else {
          planCtx = buildStrategyContext(
            wfBars,
            config.strategy,
            plan.params,
            config.customStrategy,
            baseTimeframe
          );
          pooledPlanCtxCache.set(sig, planCtx);
        }
      } else {
        planCtx = comboContexts[plan.comboIdx];
      }
      const wSc = simulateSingleRun({
        bars: wfBars,
        funding: sortedFunding,
        baseTimeframe,
        ctVal: dataset.spec.ctVal,
        lotSize: dataset.spec.lotSize,
        strategy: config.strategy,
        params: plan.params,
        config,
        slippageBpsOverride: bps,
        useHmmOverride: config.costs.useHmmFilter,
        hmmTimeline1h: wfHmm.timeline,
        idx1hAtBase: wfHmm.idxAtBase,
        precomputedCtx: planCtx,
        evalStartTime: plan.tStart,
        evalEndTime: plan.tEnd,
        initialBalance: b,
        sampleLabel: 'prueba',
      });
      b = wSc.finalBalance;
      scTrades.push(...wSc.trades);
    }
    const wins = scTrades.filter((t) => t.netUsdt > 0).reduce((s, t) => s + t.netUsdt, 0);
    const losses = Math.abs(scTrades.filter((t) => t.netUsdt <= 0).reduce((s, t) => s + t.netUsdt, 0));
    const netUsdt = scTrades.reduce((s, t) => s + t.netUsdt, 0);
    const expR = scTrades.length > 0 ? scTrades.reduce((s, t) => s + t.rMultiple, 0) / scTrades.length : 0;
    return {
      bps,
      netUsdt,
      profitFactor: losses > 0 ? wins / losses : wins > 0 ? 9.99 : 0,
      expectancyR: expR,
    };
  });

  const oosIntervals = walkForwardWindows.map((w) => ({
    start: w.testStart,
    end: w.testEnd,
  }));

  const randomBench = runRandomBaselineBenchmark(
    wfBars,
    sortedFunding,
    oosSim.trades,
    oosIntervals,
    config,
    dataset.spec.ctVal,
    dataset.spec.lotSize,
    config.seed,
    baseTfSec,
    200
  );

  const oosContextBars =
    walkForwardWindows.length > 0
      ? wfBars.filter(
          (b) =>
            b.time >= walkForwardWindows[0].testStart &&
            b.time < walkForwardWindows[walkForwardWindows.length - 1].testEnd
        )
      : wfBars;

  onProgress?.(95, 'Evaluando los 9 criterios exclusivamente fuera de muestra');
  const oosMetrics = computeMetricsFromSim(
    oosSim,
    oosContextBars.length > 0 ? oosContextBars : wfBars,
    config,
    dataset.spec.ctVal,
    randomBench,
    stability.neighborStabilityPositive,
    finalTestExpectancyR,
    finalTestTrades
  );

  // Count estimated funding points specifically inside out-of-sample intervals (WF tests + 6m holdout)
  const allOosFundingIntervals: Array<{ start: number; end: number }> = [
    ...oosIntervals,
    ...(finalTestExpectancyR !== null
      ? [{ start: wfCutoffTime, end: bars[bars.length - 1].time }]
      : []),
  ];
  let estimatedFundingInOos = 0;
  if (allOosFundingIntervals.length > 0) {
    for (const fp of sortedFunding) {
      if (!fp.estimated) continue;
      if (allOosFundingIntervals.some((iv) => fp.time > iv.start && fp.time <= iv.end)) {
        estimatedFundingInOos++;
      }
    }
  }

  const hasWfWindows = walkForwardWindows.length > 0;
  const th = config.thresholds;
  const slip2pb = slippageScenarios.find((s) => s.bps === 2);
  const wfPositiveRatio = hasWfWindows
    ? walkForwardWindows.filter((w) => w.positive).length / walkForwardWindows.length
    : 0;

  const finalTestCriterion: CriterionEvaluation = finalTestContaminated
    ? {
        id: 'final_test',
        label: 'Prueba final de 6 meses',
        thresholdText: 'Sin contaminar y > 0R',
        actualText:
          finalTestExpectancyR !== null
            ? `${finalTestExpectancyR.toFixed(3)}R · Prueba final contaminada`
            : 'Prueba final contaminada',
        passed: false,
        insufficient: false,
      }
    : finalTestNoSelection
      ? {
          id: 'final_test',
          label: 'Prueba final de 6 meses',
          thresholdText: 'Esperanza > 0R',
          actualText: 'Sin selección (< 50 ops en 12m previos)',
          passed: false,
          insufficient: true,
        }
      : {
          id: 'final_test',
          label: 'Prueba final de 6 meses',
          thresholdText: 'Esperanza > 0R',
          actualText:
            finalTestExpectancyR !== null
              ? `${finalTestExpectancyR.toFixed(3)}R (${finalTestTrades} ops)`
              : 'Historia insuficiente',
          passed: finalTestExpectancyR !== null && finalTestExpectancyR > 0,
          insufficient: finalTestExpectancyR === null,
        };

  const criteria: CriterionEvaluation[] = [
    {
      id: 'min_trades',
      label: 'Operaciones fuera de muestra',
      thresholdText: `>= ${th.minOutOfSampleTrades}`,
      actualText: `${oosMetrics.totalTrades}`,
      passed: oosMetrics.totalTrades >= th.minOutOfSampleTrades,
      insufficient: oosMetrics.totalTrades < th.minOutOfSampleTrades,
    },
    {
      id: 'expectancy_ci',
      label: 'Esperanza e IC 95% (OOS bootstrap 10k)',
      thresholdText: `> ${th.minExpectancyR}R (IC inf > ${th.minCi95LowerR}R)`,
      actualText: hasWfWindows
        ? `${oosMetrics.expectancyR.toFixed(3)}R (IC inf ${oosMetrics.ci95LowerR.toFixed(3)}R)`
        : 'Sin ventanas WF',
      passed:
        hasWfWindows &&
        oosMetrics.totalTrades > 0 &&
        oosMetrics.expectancyR > th.minExpectancyR &&
        oosMetrics.ci95LowerR > th.minCi95LowerR,
      insufficient: !hasWfWindows,
    },
    {
      id: 'profit_factor',
      label: 'Profit factor neto (OOS)',
      thresholdText: `>= ${th.minProfitFactor.toFixed(2)}`,
      actualText: hasWfWindows ? oosMetrics.profitFactor.toFixed(2) : 'Sin ventanas WF',
      passed: hasWfWindows && oosMetrics.totalTrades > 0 && oosMetrics.profitFactor >= th.minProfitFactor,
      insufficient: !hasWfWindows,
    },
    {
      id: 'max_dd',
      label: 'Drawdown máximo MTM (OOS)',
      thresholdText: `<= ${th.maxDrawdownPct}%`,
      actualText: hasWfWindows ? `${oosMetrics.maxDrawdownPct.toFixed(2)}%` : 'Sin ventanas WF',
      passed: hasWfWindows && oosMetrics.maxDrawdownPct <= th.maxDrawdownPct,
      insufficient: !hasWfWindows,
    },
    {
      id: 'slippage_2pb',
      label: 'Neto OOS positivo con 2 pb por lado',
      thresholdText: '> 0 USDT',
      actualText: hasWfWindows ? `${(slip2pb?.netUsdt ?? 0).toFixed(2)} USDT` : 'Sin ventanas WF',
      passed: hasWfWindows && (slip2pb?.netUsdt ?? 0) > 0,
      insufficient: !hasWfWindows,
    },
    {
      id: 'walk_forward',
      label: 'Ventanas walk-forward positivas',
      thresholdText: `>= ${(th.minPositiveWfRatio * 100).toFixed(0)}%`,
      actualText: hasWfWindows
        ? `${(wfPositiveRatio * 100).toFixed(0)}% (${walkForwardWindows.filter((w) => w.positive).length}/${walkForwardWindows.length})`
        : 'Sin ventanas WF',
      passed: hasWfWindows && wfPositiveRatio >= th.minPositiveWfRatio,
      insufficient: !hasWfWindows,
    },
    {
      id: 'random_baseline',
      label: 'Frente a referencia aleatoria OOS (200x en R)',
      thresholdText: `> P${th.minRandomPercentile}`,
      actualText: hasWfWindows ? `P${oosMetrics.randomPercentile.toFixed(1)}` : 'Sin ventanas WF',
      passed: hasWfWindows && oosMetrics.totalTrades > 0 && oosMetrics.randomPercentile > th.minRandomPercentile,
      insufficient: !hasWfWindows,
    },
    {
      id: 'stability',
      label: 'Estabilidad parámetros vecinos (3×3 pre-holdout)',
      thresholdText: 'Todas las vecinas > 0R y > 0 ops',
      actualText:
        stability.neighborHeatmap.length === 0
          ? 'Sin datos pre-holdout'
          : oosMetrics.neighborStabilityPositive
            ? 'Positiva'
            : 'Negativa',
      passed: oosMetrics.neighborStabilityPositive,
      insufficient: stability.neighborHeatmap.length === 0,
    },
    finalTestCriterion,
  ];

  let verdict: VerdictStatus = 'Candidata a demo';
  let verdictReason = 'Supera los 9 criterios cuantitativos fuera de muestra.';

  const hasInsufficient = criteria.some((c) => c.insufficient);
  const failedNonInsufficient = criteria.filter((c) => !c.passed && !c.insufficient);

  if (failedNonInsufficient.length > 0) {
    verdict = 'Descartada';
    if (finalTestContaminated) {
      verdictReason =
        'Prueba final contaminada: el tramo final de 6 meses ya fue evaluado previamente para esta estrategia, mercado y periodo (no puede ser Candidata a demo).';
    } else {
      verdictReason = `Incumple ${failedNonInsufficient.length} criterio(s) fuera de muestra: ${failedNonInsufficient
        .map((c) => c.label)
        .slice(0, 3)
        .join(', ')}.`;
    }
  } else if (hasInsufficient) {
    verdict = 'Insuficiente';
    verdictReason =
      'Faltan operaciones fuera de muestra (>= 100), selección >= 50 ops o ventanas walk-forward/prueba final de 6 meses.';
  } else if (estimatedFundingInOos > 0) {
    // 3.3: Maximum verdict when estimated funding exists in out-of-sample period is Insuficiente
    verdict = 'Insuficiente';
    verdictReason = `El periodo fuera de muestra incluye ${estimatedFundingInOos} registros de funding estimado: veredicto máximo permitido «Insuficiente».`;
  }

  const runDataHash = isPooled
    ? sha256HexSync(
        JSON.stringify({
          primary: dataset.quality.sha256,
          supports: validatedSupports
            .map((s) => ({ id: s.dataset.id, sha256: s.dataset.quality.sha256 }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        })
      )
    : dataset.quality.sha256;

  return {
    id: `run_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    attemptNumber,
    createdAt: new Date().toISOString(),
    engineVersion: CURRENT_ENGINE_VERSION,
    dataSource: dataset.quality.source,
    config,
    dataHash: runDataHash,
    verdict,
    verdictReason,
    criteria,
    metrics: oosMetrics,
    inSampleMetrics,
    slippageScenarios,
    trades: oosSim.trades,
    equityCurve: hasWfWindows ? oosSim.equityCurve : mainSim.equityCurve,
    rejections: oosSim.rejections,
    walkForwardWindows,
    neighborHeatmap: stability.neighborHeatmap,
    neighborGridSummary: stability.neighborGridSummary,
    hmmComparison,
    hmmTimeline: wfBars.length > 0 ? wfHmm.timeline : fullHmm.timeline,
    breakdowns: buildBreakdowns(oosSim.trades),
    rejectionSummary: buildRejectionSummary(oosSim.rejections, mainSim.rejections),
    syntheticData: false,
    estimatedFundingInPeriod: periodFundingAudit.estimatedFundingPoints,
    estimatedFundingInOos,
    windowShiftWarning,
    finalTestContaminated,
    selectionMode: isPooled ? 'pooled' : 'single',
    ...(isPooled
      ? {
          supportAssets: validatedSupports.map((s) => ({
            datasetId: s.dataset.id,
            market: s.dataset.market,
            sha256: s.dataset.quality.sha256,
            timeframe: s.dataset.timeframe,
          })),
        }
      : {}),
    durationMs: Math.round(performance.now() - t0),
  };
}
