import type { BaseTimeframe, Candle } from '../types/nautilab';
import { timeframeToSeconds } from '../data/dataIntegrity';

export function computeEMA(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length < period || period <= 0) return out;
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += values[i];
  }
  let prev = sum / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function computeSMA(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length < period || period <= 0) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function computeATR(candles: Candle[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(candles.length).fill(null);
  if (candles.length < period + 1) return out;
  const tr: number[] = new Array(candles.length).fill(0);
  tr[0] = candles[0].high - candles[0].low;
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high;
    const l = candles[i].low;
    const pc = candles[i - 1].close;
    tr[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }
  let sum = 0;
  for (let i = 1; i <= period; i++) {
    sum += tr[i];
  }
  let atr = sum / period;
  out[period] = atr;
  for (let i = period + 1; i < candles.length; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
    out[i] = atr;
  }
  return out;
}

export function computeRSI(closes: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  if (closes.length < period + 1) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export interface MacdPoint {
  macd: number | null;
  signal: number | null;
  histogram: number | null;
}

export function computeMACD(
  closes: number[],
  fast = 12,
  slow = 26,
  signalPeriod = 9
): MacdPoint[] {
  const emaFast = computeEMA(closes, fast);
  const emaSlow = computeEMA(closes, slow);
  const macdLine: (number | null)[] = closes.map((_, i) => {
    const f = emaFast[i];
    const s = emaSlow[i];
    return f !== null && s !== null ? f - s : null;
  });

  const validStart = macdLine.findIndex((v) => v !== null);
  const out: MacdPoint[] = closes.map(() => ({ macd: null, signal: null, histogram: null }));
  if (validStart === -1) return out;

  const macdSlice = macdLine.slice(validStart) as number[];
  const signalSlice = computeEMA(macdSlice, signalPeriod);
  for (let i = 0; i < macdSlice.length; i++) {
    const idx = validStart + i;
    const m = macdSlice[i];
    const sig = signalSlice[i];
    out[idx] = {
      macd: m,
      signal: sig,
      histogram: sig !== null ? m - sig : null,
    };
  }
  return out;
}

export interface StochasticPoint {
  k: number | null;
  d: number | null;
}

export function computeStochastic(
  candles: Candle[],
  kPeriod = 14,
  smoothK = 3,
  dPeriod = 3
): StochasticPoint[] {
  const rawK: (number | null)[] = new Array(candles.length).fill(null);
  for (let i = kPeriod - 1; i < candles.length; i++) {
    let lowest = Infinity;
    let highest = -Infinity;
    for (let j = i - kPeriod + 1; j <= i; j++) {
      if (candles[j].low < lowest) lowest = candles[j].low;
      if (candles[j].high > highest) highest = candles[j].high;
    }
    const denom = highest - lowest;
    rawK[i] = denom === 0 ? 50 : ((candles[i].close - lowest) / denom) * 100;
  }

  const sma = (arr: (number | null)[], period: number): (number | null)[] => {
    const res: (number | null)[] = new Array(arr.length).fill(null);
    for (let i = 0; i < arr.length; i++) {
      if (i < period - 1) continue;
      let sum = 0;
      let valid = true;
      for (let j = i - period + 1; j <= i; j++) {
        const v = arr[j];
        if (v === null) {
          valid = false;
          break;
        }
        sum += v;
      }
      if (valid) res[i] = sum / period;
    }
    return res;
  };

  const kSmoothed = sma(rawK, smoothK);
  const dSmoothed = sma(kSmoothed, dPeriod);
  return candles.map((_, i) => ({ k: kSmoothed[i], d: dSmoothed[i] }));
}

export interface SupertrendPoint {
  line: number | null;
  direction: 1 | -1 | 0; // 1 bullish, -1 bearish
}

export function computeSupertrend(
  candles: Candle[],
  period = 10,
  multiplier = 3
): SupertrendPoint[] {
  const atr = computeATR(candles, period);
  const out: SupertrendPoint[] = candles.map(() => ({ line: null, direction: 0 }));
  let prevFinalUpper = 0;
  let prevFinalLower = 0;
  let prevDir: 1 | -1 = 1;
  let initialized = false;

  for (let i = 0; i < candles.length; i++) {
    const a = atr[i];
    if (a === null) continue;
    const hl2 = (candles[i].high + candles[i].low) / 2;
    const basicUpper = hl2 + multiplier * a;
    const basicLower = hl2 - multiplier * a;

    if (!initialized) {
      prevFinalUpper = basicUpper;
      prevFinalLower = basicLower;
      prevDir = candles[i].close >= hl2 ? 1 : -1;
      initialized = true;
      out[i] = {
        line: prevDir === 1 ? prevFinalLower : prevFinalUpper,
        direction: prevDir,
      };
      continue;
    }

    const prevClose = candles[i - 1].close;
    const finalUpper =
      basicUpper < prevFinalUpper || prevClose > prevFinalUpper ? basicUpper : prevFinalUpper;
    const finalLower =
      basicLower > prevFinalLower || prevClose < prevFinalLower ? basicLower : prevFinalLower;

    let dir: 1 | -1 = prevDir;
    if (prevDir === -1 && candles[i].close > finalUpper) {
      dir = 1;
    } else if (prevDir === 1 && candles[i].close < finalLower) {
      dir = -1;
    }

    prevFinalUpper = finalUpper;
    prevFinalLower = finalLower;
    prevDir = dir;

    out[i] = {
      line: dir === 1 ? finalLower : finalUpper,
      direction: dir,
    };
  }
  return out;
}

export interface KeltnerPoint {
  middle: number | null;
  upper: number | null;
  lower: number | null;
}

export function computeKeltner(
  candles: Candle[],
  emaPeriod = 20,
  atrPeriod = 10,
  multiplier = 2
): KeltnerPoint[] {
  const closes = candles.map((c) => c.close);
  const ema = computeEMA(closes, emaPeriod);
  const atr = computeATR(candles, atrPeriod);
  return candles.map((_, i) => {
    const m = ema[i];
    const a = atr[i];
    if (m === null || a === null) return { middle: null, upper: null, lower: null };
    return {
      middle: m,
      upper: m + multiplier * a,
      lower: m - multiplier * a,
    };
  });
}

export interface BollingerPoint {
  middle: number | null;
  upper: number | null;
  lower: number | null;
}

export function computeBollinger(
  closes: number[],
  period = 20,
  stdDevMult = 2
): BollingerPoint[] {
  const out: BollingerPoint[] = closes.map(() => ({ middle: null, upper: null, lower: null }));
  for (let i = period - 1; i < closes.length; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += closes[j];
    const mean = sum / period;
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const d = closes[j] - mean;
      sq += d * d;
    }
    const std = Math.sqrt(sq / period);
    out[i] = {
      middle: mean,
      upper: mean + stdDevMult * std,
      lower: mean - stdDevMult * std,
    };
  }
  return out;
}

export function computeADX(candles: Candle[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(candles.length).fill(null);
  if (candles.length < period * 2 + 1) return out;

  const tr: number[] = new Array(candles.length).fill(0);
  const plusDM: number[] = new Array(candles.length).fill(0);
  const minusDM: number[] = new Array(candles.length).fill(0);

  for (let i = 1; i < candles.length; i++) {
    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    plusDM[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDM[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    tr[i] = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low - candles[i - 1].close)
    );
  }

  let smTR = 0;
  let smPlus = 0;
  let smMinus = 0;
  for (let i = 1; i <= period; i++) {
    smTR += tr[i];
    smPlus += plusDM[i];
    smMinus += minusDM[i];
  }

  const dx: number[] = new Array(candles.length).fill(0);
  for (let i = period; i < candles.length; i++) {
    if (i > period) {
      smTR = smTR - smTR / period + tr[i];
      smPlus = smPlus - smPlus / period + plusDM[i];
      smMinus = smMinus - smMinus / period + minusDM[i];
    }
    const pdi = smTR === 0 ? 0 : (100 * smPlus) / smTR;
    const mdi = smTR === 0 ? 0 : (100 * smMinus) / smTR;
    const denom = pdi + mdi;
    dx[i] = denom === 0 ? 0 : (100 * Math.abs(pdi - mdi)) / denom;
  }

  let adxSum = 0;
  for (let i = period; i < period * 2; i++) {
    adxSum += dx[i];
  }
  let adx = adxSum / period;
  out[period * 2 - 1] = adx;
  for (let i = period * 2; i < candles.length; i++) {
    adx = (adx * (period - 1) + dx[i]) / period;
    out[i] = adx;
  }
  return out;
}

export interface SmcStateAtBar {
  lastPivotHigh: { price: number; barIndex: number } | null;
  lastPivotLow: { price: number; barIndex: number } | null;
  bullishFvgMid: { mid: number; createdAt: number } | null;
  bearishFvgMid: { mid: number; createdAt: number } | null;
}

/**
 * Causal SMC pivots: a pivot at bar p is ONLY known at bar p + 2 (two closed bars after).
 * Zero lookahead guaranteed.
 */
export function computeSMCPivotsCausal(candles: Candle[]): SmcStateAtBar[] {
  const out: SmcStateAtBar[] = new Array(candles.length);
  let lastPivotHigh: { price: number; barIndex: number } | null = null;
  let lastPivotLow: { price: number; barIndex: number } | null = null;
  let bullishFvgMid: { mid: number; createdAt: number } | null = null;
  let bearishFvgMid: { mid: number; createdAt: number } | null = null;

  for (let i = 0; i < candles.length; i++) {
    // Confirm fractal at p = i - 2 when bar i closes
    const p = i - 2;
    if (p >= 2) {
      const h = candles[p].high;
      if (
        h > candles[p - 1].high &&
        h > candles[p - 2].high &&
        h >= candles[p + 1].high &&
        h >= candles[p + 2].high
      ) {
        lastPivotHigh = { price: h, barIndex: p };
      }

      const l = candles[p].low;
      if (
        l < candles[p - 1].low &&
        l < candles[p - 2].low &&
        l <= candles[p + 1].low &&
        l <= candles[p + 2].low
      ) {
        lastPivotLow = { price: l, barIndex: p };
      }
    }

    // FVG confirmed on close of bar i
    if (i >= 2) {
      if (candles[i].low > candles[i - 2].high) {
        bullishFvgMid = {
          mid: (candles[i].low + candles[i - 2].high) / 2,
          createdAt: i,
        };
      }
      if (candles[i].high < candles[i - 2].low) {
        bearishFvgMid = {
          mid: (candles[i].high + candles[i - 2].low) / 2,
          createdAt: i,
        };
      }
    }

    out[i] = {
      lastPivotHigh,
      lastPivotLow,
      bullishFvgMid,
      bearishFvgMid,
    };
  }

  return out;
}

export interface AggregatedSeries {
  bars: Candle[];
  // For each base bar index i, gives the index of the latest CLOSED higher-TF bar (or -1)
  closedIndexAtBase: number[];
}

/**
 * Aggregates lower-timeframe closed bars into a higher timeframe (e.g. 60m, 240m, 1440m)
 * strictly causal: a higher-TF bar becomes visible ONLY on the base bar where it closes.
 */
export function aggregateTimeframeCausal(baseBars: Candle[], tfSeconds: number): AggregatedSeries {
  if (baseBars.length === 0) return { bars: [], closedIndexAtBase: [] };

  const bars: Candle[] = [];
  const closedIndexAtBase: number[] = new Array(baseBars.length).fill(-1);

  let currentBucket = -1;
  let open = 0;
  let high = -Infinity;
  let low = Infinity;
  let close = 0;
  let volume = 0;

  for (let i = 0; i < baseBars.length; i++) {
    const b = baseBars[i];
    // Close timestamp mapped to bucket ending
    const bucket = Math.floor((b.time - 1) / tfSeconds);
    if (currentBucket !== -1 && bucket !== currentBucket) {
      bars.push({
        time: (currentBucket + 1) * tfSeconds,
        open,
        high,
        low,
        close,
        volume,
        confirm: true,
      });
      open = b.open;
      high = b.high;
      low = b.low;
      close = b.close;
      volume = b.volume;
      currentBucket = bucket;
    } else if (currentBucket === -1) {
      currentBucket = bucket;
      open = b.open;
      high = b.high;
      low = b.low;
      close = b.close;
      volume = b.volume;
    } else {
      if (b.high > high) high = b.high;
      if (b.low < low) low = b.low;
      close = b.close;
      volume += b.volume;
    }

    // If next bar belongs to a new bucket, this higher-TF bar closes right on bar i
    const nextBucket = i + 1 < baseBars.length ? Math.floor((baseBars[i + 1].time - 1) / tfSeconds) : bucket;
    if (i + 1 < baseBars.length && nextBucket !== bucket) {
      bars.push({
        time: (currentBucket + 1) * tfSeconds,
        open,
        high,
        low,
        close,
        volume,
        confirm: true,
      });
      currentBucket = -1;
      closedIndexAtBase[i] = bars.length - 1;
    } else if (i === baseBars.length - 1 && (b.time % tfSeconds === 0)) {
      bars.push({
        time: (currentBucket + 1) * tfSeconds,
        open,
        high,
        low,
        close,
        volume,
        confirm: true,
      });
      currentBucket = -1;
      closedIndexAtBase[i] = bars.length - 1;
    } else {
      closedIndexAtBase[i] = bars.length - 1;
    }
  }

  return { bars, closedIndexAtBase };
}

/**
 * Resolves a target timeframe series strictly from `baseBars` whose resolution is `baseTimeframe`.
 * Never synthesizes a finer timeframe from coarser candles.
 */
export function resolveCausalSeriesForTf(
  baseBars: Candle[],
  baseTimeframe: BaseTimeframe,
  targetTfSeconds: number
): AggregatedSeries {
  const baseTfSec = timeframeToSeconds(baseTimeframe);
  if (targetTfSeconds < baseTfSec) {
    return {
      bars: [],
      closedIndexAtBase: new Array(baseBars.length).fill(-1),
    };
  }
  if (targetTfSeconds === baseTfSec) {
    return {
      bars: baseBars,
      closedIndexAtBase: baseBars.map((_, i) => i),
    };
  }
  return aggregateTimeframeCausal(baseBars, targetTfSeconds);
}
