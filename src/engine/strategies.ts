import type {
  BaseTimeframe,
  BuiltInStrategyCode,
  Candle,
  CustomStrategyDefinition,
  StrategyCode,
  StrategyDefinition,
} from '../types/nautilab';
import { timeframeToSeconds } from '../data/dataIntegrity';
import {
  buildCustomEvalCache,
  evaluateCustomStrategyAtBar,
  getCustomStrategyMinTimeframe,
  manageCustomOpenPosition,
  type CustomEvalCache,
} from './customStrategyEngine';
import {
  computeADX,
  computeATR,
  computeBollinger,
  computeEMA,
  computeKeltner,
  computeMACD,
  computeRSI,
  computeSMCPivotsCausal,
  computeStochastic,
  computeSupertrend,
  resolveCausalSeriesForTf,
} from './indicators';

export const STRATEGY_DEFINITIONS: Record<BuiltInStrategyCode, StrategyDefinition> = {
  TSSMC: {
    code: 'TSSMC',
    name: 'Triple Screen + SMC',
    category: 'Tendencia + SMC',
    timeframes: ['4h', '1h', '15m'],
    minDatasetTimeframe: '15m',
    exitSummary: 'Stop (barrido - 0,25 ATR), objetivo 2R o 48 velas de 15m',
    rulesSummary: [
      'Marea (4h): histograma MACD(12,26,9) sube vs vela previa y cierre > EMA(26).',
      'Ola (1h): Estocástico %K(14,3,3) < 30 en alguna de las últimas 6 velas.',
      'Barrido (15m): vela perfora último pivote mínimo (2 velas por lado) y cierra encima en últimas 12 velas.',
      'ChoCH (15m): primer cierre que supera último pivote máximo previo al barrido.',
      'Cortos espejo exacto; salida por stop, 2R o límite de 48 velas de 15m.',
    ],
    params: [
      { key: 'stochOversold', label: 'Umbral Estocástico 1h', min: 20, max: 40, step: 5, defaultValue: 30 },
      { key: 'targetR', label: 'Objetivo (R)', min: 1.5, max: 3.0, step: 0.5, defaultValue: 2.0, unit: 'R' },
      { key: 'maxBars', label: 'Límite velas 15m', min: 24, max: 72, step: 12, defaultValue: 48 },
    ],
  },
  EMA: {
    code: 'EMA',
    name: 'Cruce de EMAs (Control)',
    category: 'Tendencia (Control)',
    timeframes: ['15m'],
    minDatasetTimeframe: '15m',
    exitSummary: 'Stop 1,5 ATR, objetivo 3 ATR o 32 velas de 15m',
    rulesSummary: [
      'Largo cuando EMA rápida (20) cruza al alza sobre EMA lenta (50) en cierre 15m.',
      'Corto espejo cuando EMA rápida cruza a la baja bajo EMA lenta.',
      'Stop inicial a 1,5 ATR(14), objetivo a 3,0 ATR(14) o cierre por tiempo a 32 velas de 15m.',
    ],
    params: [
      { key: 'emaFast', label: 'EMA rápida', min: 10, max: 30, step: 5, defaultValue: 20 },
      { key: 'emaSlow', label: 'EMA lenta', min: 40, max: 80, step: 10, defaultValue: 50 },
      { key: 'stopAtr', label: 'Stop (ATR)', min: 1.0, max: 2.5, step: 0.5, defaultValue: 1.5, unit: 'ATR' },
    ],
  },
  ST: {
    code: 'ST',
    name: 'Supertrend + filtro diario',
    category: 'Tendencia',
    timeframes: ['4h', '1D'],
    minDatasetTimeframe: '4h',
    exitSummary: 'Cambio de Supertrend, stop móvil en su línea o 5 días (480×15m)',
    rulesSummary: [
      'Supertrend(10,3) en 4h gira a alcista y último cierre diario cerrado > EMA(50) diaria.',
      'Stop móvil en la línea de Supertrend: nunca retrocede en contra.',
      'Cortos espejo bajo EMA(50) diaria.',
    ],
    params: [
      { key: 'atrPeriod', label: 'Periodo ATR Supertrend', min: 7, max: 14, step: 1, defaultValue: 10 },
      { key: 'multiplier', label: 'Multiplicador', min: 2.0, max: 4.0, step: 0.5, defaultValue: 3.0 },
      { key: 'dailyEma', label: 'EMA filtro diario', min: 30, max: 70, step: 10, defaultValue: 50 },
    ],
  },
  KC: {
    code: 'KC',
    name: 'Ruptura de Keltner',
    category: 'Tendencia',
    timeframes: ['4h', '1D'],
    minDatasetTimeframe: '4h',
    exitSummary: 'Cierre bajo EMA(20) 4h, stop 2 ATR o 5 días (480×15m)',
    rulesSummary: [
      'Cierre 4h > EMA(20) + 2,0 ATR(10) con ADX(14) diario > 20.',
      'Stop inicial a 2,0 ATR(10); salida si un cierre 4h cae bajo EMA(20).',
      'Cortos espejo cuando cierre 4h < banda inferior y ADX diario > 20.',
    ],
    params: [
      { key: 'keltnerMult', label: 'Banda Keltner (ATR)', min: 1.5, max: 3.0, step: 0.5, defaultValue: 2.0 },
      { key: 'adxMin', label: 'ADX diario mínimo', min: 15, max: 30, step: 5, defaultValue: 20 },
      { key: 'stopAtr', label: 'Stop inicial (ATR)', min: 1.5, max: 3.0, step: 0.5, defaultValue: 2.0, unit: 'ATR' },
    ],
  },
  BBR: {
    code: 'BBR',
    name: 'Reversión Bollinger + RSI',
    category: 'Reversión a la media',
    timeframes: ['15m', '1h'],
    minDatasetTimeframe: '15m',
    exitSummary: 'Banda media vigente, stop 1,5 ATR o 24 velas de 15m',
    rulesSummary: [
      'Vela 15m cierra bajo BB inferior(20,2) con RSI(14) < 30.',
      'Entra largo si una de las 3 velas siguientes cierra dentro de la banda y ADX(14) 1h < 25.',
      'Objetivo dinámico en banda media vigente; stop 1,5 ATR o límite de 24 velas de 15m.',
    ],
    params: [
      { key: 'rsiExtreme', label: 'Umbral RSI(14)', min: 20, max: 35, step: 5, defaultValue: 30 },
      { key: 'adxMax', label: 'ADX 1h máximo', min: 20, max: 35, step: 5, defaultValue: 25 },
      { key: 'stopAtr', label: 'Stop (ATR)', min: 1.0, max: 2.5, step: 0.5, defaultValue: 1.5, unit: 'ATR' },
    ],
  },
};

export function getStrategyMinTimeframe(
  strategy: StrategyCode,
  customStrategy?: CustomStrategyDefinition
): BaseTimeframe {
  if (customStrategy) return getCustomStrategyMinTimeframe(customStrategy);
  return STRATEGY_DEFINITIONS[strategy as BuiltInStrategyCode]?.minDatasetTimeframe ?? '15m';
}

export function checkTimeframeCompatibility(
  datasetTimeframe: BaseTimeframe,
  strategy: StrategyCode,
  customStrategy: CustomStrategyDefinition | undefined,
  useHmmFilter: boolean
): { ok: boolean; minRequiredTf: BaseTimeframe; reason?: string } {
  const dsSec = timeframeToSeconds(datasetTimeframe);
  const stratMinTf = getStrategyMinTimeframe(strategy, customStrategy);
  const stratMinSec = timeframeToSeconds(stratMinTf);

  if (dsSec > stratMinSec) {
    const label = customStrategy?.code || strategy;
    const downloadSuggestion = stratMinTf === '15m' ? '15m (recomendado)' : `${stratMinTf} o 15m`;
    return {
      ok: false,
      minRequiredTf: stratMinTf,
      reason: `La estrategia ${label} necesita datos de ${stratMinTf} o menor, pero el histórico seleccionado está en ${datasetTimeframe}. Ve a Datos y descarga o importa velas en ${downloadSuggestion}.`,
    };
  }

  if (useHmmFilter && dsSec > 3600) {
    return {
      ok: false,
      minRequiredTf: stratMinSec < 3600 ? stratMinTf : '1h',
      reason: `El filtro de régimen HMM necesita datos de 1h o menor (15m o 1h), pero el histórico seleccionado está en ${datasetTimeframe}. Ve a Datos y descarga históricos en 15m o 1h, o desactiva el filtro HMM.`,
    };
  }

  return { ok: true, minRequiredTf: stratMinTf };
}

export interface StrategySignalPlan {
  side: 'long' | 'short';
  stopPrice: number;
  targetPrice: number;
  maxHoldBars: number;
  maxHoldDurationSec: number;
  label: string;
  limitEntryPrice?: number;
  limitValidBars?: number;
  limitValidDurationSec?: number;
}

export interface StrategyPositionManageAction {
  newStopPrice?: number;
  newTargetPrice?: number;
  closeNow?: boolean;
  exitReason?: 'Señal' | 'Trailing';
}

export interface PrecomputedStrategyContext {
  baseBars: Candle[];
  bars15m: Candle[];
  bars1h: Candle[];
  bars4h: Candle[];
  bars1d: Candle[];
  idx15mAtBase: number[];
  idx1hAtBase: number[];
  idx4hAtBase: number[];
  idx1dAtBase: number[];
  // Precomputed per-TF indicator arrays
  atr15m: (number | null)[];
  atr4h: (number | null)[];
  emaFast15m: (number | null)[];
  emaSlow15m: (number | null)[];
  rsi15m: (number | null)[];
  bb15m: ReturnType<typeof computeBollinger>;
  smc15m: ReturnType<typeof computeSMCPivotsCausal>;
  stoch1h: ReturnType<typeof computeStochastic>;
  adx1h: (number | null)[];
  macd4h: ReturnType<typeof computeMACD>;
  ema26_4h: (number | null)[];
  st4h: ReturnType<typeof computeSupertrend>;
  keltner4h: ReturnType<typeof computeKeltner>;
  emaDaily: (number | null)[];
  adxDaily: (number | null)[];
  customDef?: CustomStrategyDefinition;
  customCache?: CustomEvalCache;
}

export function buildStrategyContext(
  baseBars: Candle[],
  strategy: StrategyCode,
  params: Record<string, number>,
  customStrategy?: CustomStrategyDefinition,
  baseTimeframe: BaseTimeframe = '15m'
): PrecomputedStrategyContext {
  if (customStrategy) {
    return {
      baseBars,
      bars15m: [],
      bars1h: [],
      bars4h: [],
      bars1d: [],
      idx15mAtBase: [],
      idx1hAtBase: [],
      idx4hAtBase: [],
      idx1dAtBase: [],
      atr15m: [],
      atr4h: [],
      emaFast15m: [],
      emaSlow15m: [],
      rsi15m: [],
      bb15m: [],
      smc15m: [],
      stoch1h: [],
      adx1h: [],
      macd4h: [],
      ema26_4h: [],
      st4h: [],
      keltner4h: [],
      emaDaily: [],
      adxDaily: [],
      customDef: customStrategy,
      customCache: buildCustomEvalCache(baseBars, customStrategy, baseTimeframe),
    };
  }

  const compat = checkTimeframeCompatibility(baseTimeframe, strategy, undefined, false);
  if (!compat.ok) {
    throw new Error(compat.reason);
  }

  const agg15m = resolveCausalSeriesForTf(baseBars, baseTimeframe, 900);
  const agg1h = resolveCausalSeriesForTf(baseBars, baseTimeframe, 3600);
  const agg4h = resolveCausalSeriesForTf(baseBars, baseTimeframe, 14400);
  const agg1d = resolveCausalSeriesForTf(baseBars, baseTimeframe, 86400);

  const closes15m = agg15m.bars.map((c) => c.close);
  const closes4h = agg4h.bars.map((c) => c.close);
  const closes1d = agg1d.bars.map((c) => c.close);

  const emaFastPeriod = Math.round(params.emaFast ?? 20);
  const emaSlowPeriod = Math.round(params.emaSlow ?? 50);
  const stAtrPeriod = Math.round(params.atrPeriod ?? 10);
  const stMult = params.multiplier ?? 3.0;
  const dailyEmaPeriod = Math.round(params.dailyEma ?? 50);
  const keltnerMult = params.keltnerMult ?? 2.0;

  return {
    baseBars,
    bars15m: agg15m.bars,
    bars1h: agg1h.bars,
    bars4h: agg4h.bars,
    bars1d: agg1d.bars,
    idx15mAtBase: agg15m.closedIndexAtBase,
    idx1hAtBase: agg1h.closedIndexAtBase,
    idx4hAtBase: agg4h.closedIndexAtBase,
    idx1dAtBase: agg1d.closedIndexAtBase,
    atr15m: computeATR(agg15m.bars, 14),
    atr4h: computeATR(agg4h.bars, 10),
    emaFast15m: computeEMA(closes15m, emaFastPeriod),
    emaSlow15m: computeEMA(closes15m, emaSlowPeriod),
    rsi15m: strategy === 'BBR' ? computeRSI(closes15m, 14) : [],
    bb15m: strategy === 'BBR' ? computeBollinger(closes15m, 20, 2) : [],
    smc15m: strategy === 'TSSMC' ? computeSMCPivotsCausal(agg15m.bars) : [],
    stoch1h: strategy === 'TSSMC' ? computeStochastic(agg1h.bars, 14, 3, 3) : [],
    adx1h: strategy === 'BBR' ? computeADX(agg1h.bars, 14) : [],
    macd4h: strategy === 'TSSMC' ? computeMACD(closes4h, 12, 26, 9) : [],
    ema26_4h: strategy === 'TSSMC' ? computeEMA(closes4h, 26) : [],
    st4h: strategy === 'ST' ? computeSupertrend(agg4h.bars, stAtrPeriod, stMult) : [],
    keltner4h: strategy === 'KC' ? computeKeltner(agg4h.bars, 20, 10, keltnerMult) : [],
    emaDaily: strategy === 'ST' ? computeEMA(closes1d, dailyEmaPeriod) : [],
    adxDaily: strategy === 'KC' ? computeADX(agg1d.bars, 14) : [],
  };
}

export function evaluateStrategySignalAtBar(
  ctx: PrecomputedStrategyContext,
  baseIdx: number,
  strategy: StrategyCode,
  params: Record<string, number>,
  allowFvgLimitVariant = false
): StrategySignalPlan | null {
  if (ctx.customDef && ctx.customCache) {
    return evaluateCustomStrategyAtBar(ctx.customCache, ctx.baseBars, baseIdx, ctx.customDef, params);
  }
  if (baseIdx < 2) return null;

  const i15 = ctx.idx15mAtBase[baseIdx];
  const prevI15 = ctx.idx15mAtBase[baseIdx - 1];
  const i1h = ctx.idx1hAtBase[baseIdx];
  const i4h = ctx.idx4hAtBase[baseIdx];
  const prevI4h = ctx.idx4hAtBase[baseIdx - 1];
  const i1d = ctx.idx1dAtBase[baseIdx];

  if (strategy === 'EMA') {
    // Trigger strictly on 15m bar close transition
    if (i15 <= 0 || i15 === prevI15) return null;
    const fCurr = ctx.emaFast15m[i15];
    const fPrev = ctx.emaFast15m[i15 - 1];
    const sCurr = ctx.emaSlow15m[i15];
    const sPrev = ctx.emaSlow15m[i15 - 1];
    const atr = ctx.atr15m[i15];
    if (fCurr === null || fPrev === null || sCurr === null || sPrev === null || atr === null || atr <= 0) {
      return null;
    }
    const close = ctx.bars15m[i15].close;
    const stopMult = params.stopAtr ?? 1.5;

    if (fPrev <= sPrev && fCurr > sCurr) {
      return {
        side: 'long',
        stopPrice: close - stopMult * atr,
        targetPrice: close + 3.0 * atr,
        maxHoldBars: 32,
        maxHoldDurationSec: 32 * 900,
        label: 'EMA Cruce Alcista',
      };
    }
    if (fPrev >= sPrev && fCurr < sCurr) {
      return {
        side: 'short',
        stopPrice: close + stopMult * atr,
        targetPrice: close - 3.0 * atr,
        maxHoldBars: 32,
        maxHoldDurationSec: 32 * 900,
        label: 'EMA Cruce Bajista',
      };
    }
    return null;
  }

  if (strategy === 'ST') {
    if (i4h <= 0 || i4h === prevI4h || i1d < 0) return null;
    const currSt = ctx.st4h[i4h];
    const prevSt = ctx.st4h[i4h - 1];
    const emaD = ctx.emaDaily[i1d];
    const closeD = ctx.bars1d[i1d].close;
    if (currSt.line === null || prevSt.direction === 0 || emaD === null) return null;
    const close4h = ctx.bars4h[i4h].close;

    if (prevSt.direction === -1 && currSt.direction === 1 && closeD > emaD && close4h > currSt.line) {
      const riskDist = Math.max(close4h * 0.005, close4h - currSt.line);
      return {
        side: 'long',
        stopPrice: currSt.line,
        targetPrice: close4h + 6 * riskDist,
        maxHoldBars: 480,
        maxHoldDurationSec: 480 * 900,
        label: 'Supertrend 4h + Filtro 1D',
      };
    }
    if (prevSt.direction === 1 && currSt.direction === -1 && closeD < emaD && close4h < currSt.line) {
      const riskDist = Math.max(close4h * 0.005, currSt.line - close4h);
      return {
        side: 'short',
        stopPrice: currSt.line,
        targetPrice: close4h - 6 * riskDist,
        maxHoldBars: 480,
        maxHoldDurationSec: 480 * 900,
        label: 'Supertrend 4h Corto + Filtro 1D',
      };
    }
    return null;
  }

  if (strategy === 'KC') {
    if (i4h <= 0 || i4h === prevI4h || i1d < 0) return null;
    const kc = ctx.keltner4h[i4h];
    const kcPrev = ctx.keltner4h[i4h - 1];
    const atr = ctx.atr4h[i4h];
    const adxD = ctx.adxDaily[i1d];
    const adxMin = params.adxMin ?? 20;
    const stopAtr = params.stopAtr ?? 2.0;
    if (
      kc.upper === null ||
      kc.lower === null ||
      kc.middle === null ||
      kcPrev.upper === null ||
      kcPrev.lower === null ||
      atr === null ||
      adxD === null
    ) {
      return null;
    }
    if (adxD <= adxMin) return null;

    const close4h = ctx.bars4h[i4h].close;
    const prevClose4h = ctx.bars4h[i4h - 1].close;

    if (prevClose4h <= kcPrev.upper && close4h > kc.upper) {
      return {
        side: 'long',
        stopPrice: close4h - stopAtr * atr,
        targetPrice: close4h + 8 * atr,
        maxHoldBars: 480,
        maxHoldDurationSec: 480 * 900,
        label: 'Ruptura Keltner 4h',
      };
    }
    if (prevClose4h >= kcPrev.lower && close4h < kc.lower) {
      return {
        side: 'short',
        stopPrice: close4h + stopAtr * atr,
        targetPrice: close4h - 8 * atr,
        maxHoldBars: 480,
        maxHoldDurationSec: 480 * 900,
        label: 'Ruptura Keltner 4h Corto',
      };
    }
    return null;
  }

  if (strategy === 'BBR') {
    if (i15 < 4 || i15 === prevI15 || i1h < 0) return null;
    const adx1h = ctx.adx1h[i1h];
    const adxMax = params.adxMax ?? 25;
    const rsiExtreme = params.rsiExtreme ?? 30;
    const stopAtr = params.stopAtr ?? 1.5;
    if (adx1h === null || adx1h >= adxMax) return null;

    const bbCurr = ctx.bb15m[i15];
    const atr = ctx.atr15m[i15];
    if (bbCurr.middle === null || bbCurr.lower === null || bbCurr.upper === null || atr === null || atr <= 0) {
      return null;
    }

    const close = ctx.bars15m[i15].close;
    // Long setup: one of last 3 bars closed below lower BB with RSI < rsiExtreme, and current bar closes inside
    if (close > bbCurr.lower && close < bbCurr.middle) {
      let hadSetup = false;
      for (let look = 1; look <= 3; look++) {
        const j = i15 - look;
        const bbj = ctx.bb15m[j];
        const rsij = ctx.rsi15m[j];
        if (bbj?.lower !== null && rsij !== null && ctx.bars15m[j].close < bbj.lower && rsij < rsiExtreme) {
          hadSetup = true;
          break;
        }
      }
      if (hadSetup) {
        return {
          side: 'long',
          stopPrice: close - stopAtr * atr,
          targetPrice: bbCurr.middle,
          maxHoldBars: 24,
          maxHoldDurationSec: 24 * 900,
          label: 'Reversión Bollinger + RSI',
        };
      }
    }

    // Short mirror: one of last 3 bars closed above upper BB with RSI > 100 - rsiExtreme, current bar closes inside
    if (close < bbCurr.upper && close > bbCurr.middle) {
      let hadSetup = false;
      for (let look = 1; look <= 3; look++) {
        const j = i15 - look;
        const bbj = ctx.bb15m[j];
        const rsij = ctx.rsi15m[j];
        if (bbj?.upper !== null && rsij !== null && ctx.bars15m[j].close > bbj.upper && rsij > 100 - rsiExtreme) {
          hadSetup = true;
          break;
        }
      }
      if (hadSetup) {
        return {
          side: 'short',
          stopPrice: close + stopAtr * atr,
          targetPrice: bbCurr.middle,
          maxHoldBars: 24,
          maxHoldDurationSec: 24 * 900,
          label: 'Reversión Bollinger Corto + RSI',
        };
      }
    }
    return null;
  }

  if (strategy === 'TSSMC') {
    if (i15 < 16 || i15 === prevI15 || i1h < 6 || i4h < 1) return null;
    const macdCurr = ctx.macd4h[i4h]?.histogram;
    const macdPrev = ctx.macd4h[i4h - 1]?.histogram;
    const ema26 = ctx.ema26_4h[i4h];
    const atr = ctx.atr15m[i15];
    if (macdCurr === null || macdPrev === null || ema26 === null || atr === null || atr <= 0) return null;

    const close4h = ctx.bars4h[i4h].close;
    const close15m = ctx.bars15m[i15].close;
    const stochOversold = params.stochOversold ?? 30;
    const targetR = params.targetR ?? 2.0;
    const maxHoldBars = Math.round(params.maxBars ?? 48);
    const maxHoldDurationSec = maxHoldBars * 900;
    const smcCurr = ctx.smc15m[i15];

    // 1. Marea 4h bullish
    const tideLong = macdCurr > macdPrev && close4h > ema26;
    if (tideLong) {
      // 2. Ola 1h: Stochastic %K < threshold in last 6 1h bars
      let waveOk = false;
      for (let k = 0; k < 6; k++) {
        const st = ctx.stoch1h[i1h - k];
        if (st && st.k !== null && st.k < stochOversold) {
          waveOk = true;
          break;
        }
      }
      if (waveOk) {
        // 3. Barrido (15m) in last 12 bars + 4. First close above pre-sweep pivot high (ChoCH)
        let sweepLow: number | null = null;
        for (let look = 1; look <= 12; look++) {
          const j = i15 - look;
          if (j < 1) break;
          const prevSmc = ctx.smc15m[j - 1];
          const sweepBar = ctx.bars15m[j];
          const refHigh = prevSmc?.lastPivotHigh;
          if (
            prevSmc?.lastPivotLow &&
            refHigh &&
            sweepBar.low < prevSmc.lastPivotLow.price &&
            sweepBar.close > prevSmc.lastPivotLow.price &&
            close15m > refHigh.price
          ) {
            let alreadyBroken = false;
            for (let m = j; m < i15; m++) {
              if (ctx.bars15m[m].close > refHigh.price) {
                alreadyBroken = true;
                break;
              }
            }
            if (!alreadyBroken) {
              sweepLow = sweepLow === null ? sweepBar.low : Math.min(sweepLow, sweepBar.low);
            }
          }
        }
        if (sweepLow !== null) {
          const stopPrice = sweepLow - 0.25 * atr;
          const risk = close15m - stopPrice;
          if (risk > 0) {
            return {
              side: 'long',
              stopPrice,
              targetPrice: close15m + targetR * risk,
              maxHoldBars,
              maxHoldDurationSec,
              label: 'TSSMC Largo (Marea+Ola+Barrido+ChoCH)',
              limitEntryPrice:
                allowFvgLimitVariant && smcCurr.bullishFvgMid && i15 - smcCurr.bullishFvgMid.createdAt <= 4
                  ? smcCurr.bullishFvgMid.mid
                  : undefined,
              limitValidBars: 8,
              limitValidDurationSec: 8 * 900,
            };
          }
        }
      }
    }

    // Short mirror
    const tideShort = macdCurr < macdPrev && close4h < ema26;
    if (tideShort) {
      let waveOk = false;
      for (let k = 0; k < 6; k++) {
        const st = ctx.stoch1h[i1h - k];
        if (st && st.k !== null && st.k > 100 - stochOversold) {
          waveOk = true;
          break;
        }
      }
      if (waveOk) {
        let sweepHigh: number | null = null;
        for (let look = 1; look <= 12; look++) {
          const j = i15 - look;
          if (j < 1) break;
          const prevSmc = ctx.smc15m[j - 1];
          const sweepBar = ctx.bars15m[j];
          const refLow = prevSmc?.lastPivotLow;
          if (
            prevSmc?.lastPivotHigh &&
            refLow &&
            sweepBar.high > prevSmc.lastPivotHigh.price &&
            sweepBar.close < prevSmc.lastPivotHigh.price &&
            close15m < refLow.price
          ) {
            let alreadyBroken = false;
            for (let m = j; m < i15; m++) {
              if (ctx.bars15m[m].close < refLow.price) {
                alreadyBroken = true;
                break;
              }
            }
            if (!alreadyBroken) {
              sweepHigh = sweepHigh === null ? sweepBar.high : Math.max(sweepHigh, sweepBar.high);
            }
          }
        }
        if (sweepHigh !== null) {
          const stopPrice = sweepHigh + 0.25 * atr;
          const risk = stopPrice - close15m;
          if (risk > 0) {
            return {
              side: 'short',
              stopPrice,
              targetPrice: close15m - targetR * risk,
              maxHoldBars,
              maxHoldDurationSec,
              label: 'TSSMC Corto (Marea+Ola+Barrido+ChoCH)',
              limitEntryPrice:
                allowFvgLimitVariant && smcCurr.bearishFvgMid && i15 - smcCurr.bearishFvgMid.createdAt <= 4
                  ? smcCurr.bearishFvgMid.mid
                  : undefined,
              limitValidBars: 8,
              limitValidDurationSec: 8 * 900,
            };
          }
        }
      }
    }
  }

  return null;
}

export function manageOpenPosition(
  ctx: PrecomputedStrategyContext,
  baseIdx: number,
  strategy: StrategyCode,
  side: 'long' | 'short',
  currentStop: number
): StrategyPositionManageAction | null {
  if (ctx.customDef && ctx.customCache) {
    return manageCustomOpenPosition(ctx.customCache, ctx.baseBars, baseIdx, ctx.customDef, side, currentStop);
  }
  if (baseIdx < 1) return null;

  if (strategy === 'ST') {
    const i4h = ctx.idx4hAtBase[baseIdx];
    const prevI4h = ctx.idx4hAtBase[baseIdx - 1];
    if (i4h > 0 && i4h !== prevI4h) {
      const st = ctx.st4h[i4h];
      if (st.line !== null) {
        if (side === 'long') {
          if (st.direction === -1) return { closeNow: true, exitReason: 'Señal' };
          if (st.line > currentStop) return { newStopPrice: st.line };
        } else {
          if (st.direction === 1) return { closeNow: true, exitReason: 'Señal' };
          if (st.line < currentStop) return { newStopPrice: st.line };
        }
      }
    }
  }

  if (strategy === 'KC') {
    const i4h = ctx.idx4hAtBase[baseIdx];
    const prevI4h = ctx.idx4hAtBase[baseIdx - 1];
    if (i4h > 0 && i4h !== prevI4h) {
      const kc = ctx.keltner4h[i4h];
      const close4h = ctx.bars4h[i4h].close;
      if (kc.middle !== null) {
        if (side === 'long' && close4h < kc.middle) return { closeNow: true, exitReason: 'Señal' };
        if (side === 'short' && close4h > kc.middle) return { closeNow: true, exitReason: 'Señal' };
      }
    }
  }

  if (strategy === 'BBR') {
    const i15 = ctx.idx15mAtBase[baseIdx];
    const prevI15 = ctx.idx15mAtBase[baseIdx - 1];
    if (i15 > 0 && i15 !== prevI15) {
      const mid = ctx.bb15m[i15]?.middle;
      if (mid !== null) return { newTargetPrice: mid };
    }
  }

  return null;
}
