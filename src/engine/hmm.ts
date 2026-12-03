import type { Candle, HmmStateLabel, HmmTimelinePoint } from '../types/nautilab';

const ORDERED_LABELS: HmmStateLabel[] = ['strong_down', 'down', 'sideways', 'up', 'strong_up'];
const NUM_STATES = 5;
const NUM_FEATURES = 3; // [logReturn, vol24h, logVolume]

interface FeatureStats {
  means: number[];
  stds: number[];
}

interface TrainedGaussianHmm {
  pi: number[];
  trans: number[][];
  means: number[][]; // [state][feature]
  vars: number[][]; // diagonal variance [state][feature]
  stats: FeatureStats;
  stateOrderToLabel: HmmStateLabel[]; // maps internal state k -> sorted HmmStateLabel
  logLikelihood: number;
  indistinguishableWarning: boolean;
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

/**
 * Extracts causal 1h features: [logReturn, volatility24h, logVolume].
 * Zero lookahead: bar t uses only bars <= t.
 */
export function extractHmmFeatures(candles1h: Candle[]): number[][] {
  const n = candles1h.length;
  const logRet: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const prev = Math.max(1e-9, candles1h[i - 1].close);
    const curr = Math.max(1e-9, candles1h[i].close);
    logRet[i] = Math.log(curr / prev);
  }

  const features: number[][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const winStart = Math.max(1, i - 23);
    const len = Math.max(1, i - winStart + 1);
    let mean = 0;
    for (let j = winStart; j <= i; j++) mean += logRet[j];
    mean /= len;
    let sq = 0;
    for (let j = winStart; j <= i; j++) {
      const d = logRet[j] - mean;
      sq += d * d;
    }
    const vol24h = Math.sqrt(sq / len);
    const logVol = Math.log1p(Math.max(0, candles1h[i].volume));
    features[i] = [logRet[i], vol24h, logVol];
  }
  return features;
}

function computeStats(rows: number[][]): FeatureStats {
  const means = new Array(NUM_FEATURES).fill(0);
  const stds = new Array(NUM_FEATURES).fill(1);
  if (rows.length === 0) return { means, stds };

  for (const r of rows) {
    for (let f = 0; f < NUM_FEATURES; f++) means[f] += r[f];
  }
  for (let f = 0; f < NUM_FEATURES; f++) means[f] /= rows.length;

  for (const r of rows) {
    for (let f = 0; f < NUM_FEATURES; f++) {
      const d = r[f] - means[f];
      stds[f] += d * d;
    }
  }
  for (let f = 0; f < NUM_FEATURES; f++) {
    stds[f] = Math.max(1e-6, Math.sqrt(stds[f] / rows.length));
  }
  return { means, stds };
}

function standardizeRow(row: number[], stats: FeatureStats): number[] {
  return [
    (row[0] - stats.means[0]) / stats.stds[0],
    (row[1] - stats.means[1]) / stats.stds[1],
    (row[2] - stats.means[2]) / stats.stds[2],
  ];
}

function gaussianDiagLikelihood(x: number[], mean: number[], variance: number[]): number {
  let logP = 0;
  for (let f = 0; f < NUM_FEATURES; f++) {
    const v = Math.max(1e-4, variance[f]);
    const diff = x[f] - mean[f];
    logP += -0.5 * (Math.log(2 * Math.PI * v) + (diff * diff) / v);
  }
  return Math.exp(Math.max(-45, logP));
}

function trainSingleSeedHmm(scaledRows: number[][], seed: number, maxIter = 18): TrainedGaussianHmm {
  const rng = mulberry32(seed);
  const T = scaledRows.length;

  const pi = new Array(NUM_STATES).fill(1 / NUM_STATES);
  const trans: number[][] = Array.from({ length: NUM_STATES }, (_, i) => {
    const row = new Array(NUM_STATES).fill(0.05);
    row[i] = 0.8;
    const sum = row.reduce((a, b) => a + b, 0);
    return row.map((v) => v / sum);
  });

  // Initialize means spread across return quantiles + small jitter
  const sortedByRet = [...scaledRows].sort((a, b) => a[0] - b[0]);
  const means: number[][] = Array.from({ length: NUM_STATES }, (_, k) => {
    const qIdx = Math.min(
      sortedByRet.length - 1,
      Math.floor(((k + 0.5) / NUM_STATES) * sortedByRet.length)
    );
    return sortedByRet[qIdx].map((val) => val + (rng() - 0.5) * 0.15);
  });
  const vars: number[][] = Array.from({ length: NUM_STATES }, () => [0.6, 0.8, 0.8]);

  let lastLogLik = -Infinity;

  // Preallocate flat typed buffers reused across EM iterations (zero per-bar heap allocations)
  const alpha = new Float64Array(T * NUM_STATES);
  const beta = new Float64Array(T * NUM_STATES);
  const emit = new Float64Array(T * NUM_STATES);
  const scale = new Float64Array(T);
  const gammaSum = new Float64Array(NUM_STATES);
  const newMeanNum = new Float64Array(NUM_STATES * NUM_FEATURES);
  const newVarNum = new Float64Array(NUM_STATES * NUM_FEATURES);
  const transNum = new Float64Array(NUM_STATES * NUM_STATES);
  const transDen = new Float64Array(NUM_STATES);
  const g = new Float64Array(NUM_STATES);
  const xi = new Float64Array(NUM_STATES * NUM_STATES);
  const safeVar = new Float64Array(NUM_STATES * NUM_FEATURES);
  const logTwoPiVar = new Float64Array(NUM_STATES * NUM_FEATURES);
  const flatTrans = new Float64Array(NUM_STATES * NUM_STATES);

  for (let iter = 0; iter < maxIter; iter++) {
    for (let k = 0; k < NUM_STATES; k++) {
      const kBaseF = k * NUM_FEATURES;
      const vk = vars[k];
      for (let f = 0; f < NUM_FEATURES; f++) {
        const v = Math.max(1e-4, vk[f]);
        safeVar[kBaseF + f] = v;
        logTwoPiVar[kBaseF + f] = Math.log(2 * Math.PI * v);
      }
      const kBaseS = k * NUM_STATES;
      const tk = trans[k];
      for (let j = 0; j < NUM_STATES; j++) {
        flatTrans[kBaseS + j] = tk[j];
      }
    }

    for (let t = 0; t < T; t++) {
      const row = scaledRows[t];
      const tBase = t * NUM_STATES;
      for (let k = 0; k < NUM_STATES; k++) {
        const mk = means[k];
        const kBaseF = k * NUM_FEATURES;
        let logP = 0;
        for (let f = 0; f < NUM_FEATURES; f++) {
          const v = safeVar[kBaseF + f];
          const diff = row[f] - mk[f];
          logP += -0.5 * (logTwoPiVar[kBaseF + f] + (diff * diff) / v);
        }
        emit[tBase + k] = Math.max(1e-18, Math.exp(Math.max(-45, logP)));
      }
    }

    let c0 = 0;
    for (let k = 0; k < NUM_STATES; k++) {
      const a = pi[k] * emit[k];
      alpha[k] = a;
      c0 += a;
    }
    const s0 = c0 > 0 ? 1 / c0 : 1;
    scale[0] = s0;
    for (let k = 0; k < NUM_STATES; k++) alpha[k] *= s0;

    for (let t = 1; t < T; t++) {
      const prevBase = (t - 1) * NUM_STATES;
      const curBase = t * NUM_STATES;
      let ct = 0;
      for (let j = 0; j < NUM_STATES; j++) {
        let sum = 0;
        for (let i = 0; i < NUM_STATES; i++) {
          sum += alpha[prevBase + i] * flatTrans[i * NUM_STATES + j];
        }
        const a = sum * emit[curBase + j];
        alpha[curBase + j] = a;
        ct += a;
      }
      const st = ct > 0 ? 1 / ct : 1;
      scale[t] = st;
      for (let j = 0; j < NUM_STATES; j++) alpha[curBase + j] *= st;
    }

    let logLik = 0;
    for (let t = 0; t < T; t++) {
      logLik -= Math.log(Math.max(1e-18, scale[t]));
    }

    // Backward pass (ONLY inside historical training window!)
    const lastBase = (T - 1) * NUM_STATES;
    const lastScale = scale[T - 1];
    for (let k = 0; k < NUM_STATES; k++) beta[lastBase + k] = lastScale;
    for (let t = T - 2; t >= 0; t--) {
      const curBase = t * NUM_STATES;
      const nextBase = (t + 1) * NUM_STATES;
      const st = scale[t];
      for (let i = 0; i < NUM_STATES; i++) {
        const iBase = i * NUM_STATES;
        let sum = 0;
        for (let j = 0; j < NUM_STATES; j++) {
          sum += flatTrans[iBase + j] * emit[nextBase + j] * beta[nextBase + j];
        }
        beta[curBase + i] = sum * st;
      }
    }

    // Gamma & Xi accumulation
    gammaSum.fill(0);
    newMeanNum.fill(0);
    newVarNum.fill(0);
    transNum.fill(0);
    transDen.fill(0);

    for (let t = 0; t < T; t++) {
      const curBase = t * NUM_STATES;
      const row = scaledRows[t];
      let norm = 0;
      for (let k = 0; k < NUM_STATES; k++) {
        const gk = alpha[curBase + k] * beta[curBase + k];
        g[k] = gk;
        norm += gk;
      }
      if (norm <= 0) norm = 1;
      for (let k = 0; k < NUM_STATES; k++) {
        const gk = g[k] / norm;
        if (t === 0) pi[k] = Math.max(1e-4, gk);
        gammaSum[k] += gk;
        const kBaseF = k * NUM_FEATURES;
        for (let f = 0; f < NUM_FEATURES; f++) {
          newMeanNum[kBaseF + f] += gk * row[f];
        }
      }

      if (t < T - 1) {
        const nextBase = (t + 1) * NUM_STATES;
        let xiNorm = 0;
        for (let i = 0; i < NUM_STATES; i++) {
          const iBase = i * NUM_STATES;
          const ai = alpha[curBase + i];
          for (let j = 0; j < NUM_STATES; j++) {
            const v = ai * flatTrans[iBase + j] * emit[nextBase + j] * beta[nextBase + j];
            xi[iBase + j] = v;
            xiNorm += v;
          }
        }
        if (xiNorm > 0) {
          for (let i = 0; i < NUM_STATES; i++) {
            const iBase = i * NUM_STATES;
            for (let j = 0; j < NUM_STATES; j++) {
              const val = xi[iBase + j] / xiNorm;
              transNum[iBase + j] += val;
              transDen[i] += val;
            }
          }
        }
      }
    }

    const piSum = pi.reduce((a, b) => a + b, 0);
    for (let k = 0; k < NUM_STATES; k++) pi[k] /= piSum;

    for (let k = 0; k < NUM_STATES; k++) {
      const denom = Math.max(1e-6, gammaSum[k]);
      const kBaseF = k * NUM_FEATURES;
      for (let f = 0; f < NUM_FEATURES; f++) {
        means[k][f] = newMeanNum[kBaseF + f] / denom;
      }
    }

    // Recompute variances
    for (let t = 0; t < T; t++) {
      const curBase = t * NUM_STATES;
      const row = scaledRows[t];
      let norm = 0;
      for (let k = 0; k < NUM_STATES; k++) {
        const gk = alpha[curBase + k] * beta[curBase + k];
        g[k] = gk;
        norm += gk;
      }
      if (norm <= 0) norm = 1;
      for (let k = 0; k < NUM_STATES; k++) {
        const gk = g[k] / norm;
        const mk = means[k];
        const kBaseF = k * NUM_FEATURES;
        for (let f = 0; f < NUM_FEATURES; f++) {
          const d = row[f] - mk[f];
          newVarNum[kBaseF + f] += gk * d * d;
        }
      }
    }

    for (let k = 0; k < NUM_STATES; k++) {
      const denom = Math.max(1e-6, gammaSum[k]);
      const kBaseF = k * NUM_FEATURES;
      for (let f = 0; f < NUM_FEATURES; f++) {
        vars[k][f] = Math.max(0.05, newVarNum[kBaseF + f] / denom);
      }
      const td = Math.max(1e-6, transDen[k]);
      const kBaseS = k * NUM_STATES;
      for (let j = 0; j < NUM_STATES; j++) {
        trans[k][j] = Math.max(1e-4, transNum[kBaseS + j] / td);
      }
      const rowSum = trans[k].reduce((a, b) => a + b, 0);
      for (let j = 0; j < NUM_STATES; j++) trans[k][j] /= rowSum;
    }

    if (Math.abs(logLik - lastLogLik) < 1e-2) {
      lastLogLik = logLik;
      break;
    }
    lastLogLik = logLik;
  }

  // Sort internal states by mean logReturn (feature 0)
  const indices = [0, 1, 2, 3, 4].sort((a, b) => means[a][0] - means[b][0]);
  const stateOrderToLabel: HmmStateLabel[] = new Array(NUM_STATES);
  let indistinguishableWarning = false;
  for (let rank = 0; rank < NUM_STATES; rank++) {
    stateOrderToLabel[indices[rank]] = ORDERED_LABELS[rank];
    if (rank > 0) {
      const diff = Math.abs(means[indices[rank]][0] - means[indices[rank - 1]][0]);
      if (diff < 0.03) indistinguishableWarning = true;
    }
  }

  return {
    pi,
    trans,
    means,
    vars,
    stats: { means: [0, 0, 0], stds: [1, 1, 1] },
    stateOrderToLabel,
    logLikelihood: lastLogLik,
    indistinguishableWarning,
  };
}

function fitBestHmmOnWindow(rawWindow: number[][], baseSeed: number): TrainedGaussianHmm {
  const stats = computeStats(rawWindow);
  const scaled = rawWindow.map((r) => standardizeRow(r, stats));
  const seeds = [baseSeed, baseSeed + 101, baseSeed + 307];
  let best: TrainedGaussianHmm | null = null;
  for (const s of seeds) {
    const candidate = trainSingleSeedHmm(scaled, s);
    if (!best || candidate.logLikelihood > best.logLikelihood) {
      best = candidate;
    }
  }
  best!.stats = stats;
  return best!;
}

export interface HmmRunResult {
  timeline: HmmTimelinePoint[];
  indistinguishableStatesWarning: boolean;
}

export const HMM_MIN_WARMUP_HOURS = 240;

/**
 * Strictly causal rolling forward HMM filter:
 * - Trains on rolling 180-day window (4320 1h bars, or min 240 bars when history starts),
 * - Retrains every 30 days (720 1h bars),
 * - Computes pure forward-filtered probabilities alpha_t one bar at a time (NO future bars!).
 */
export function runCausalHmmFilter(candles1h: Candle[], seed = 42): HmmRunResult {
  const n = candles1h.length;
  const features = extractHmmFeatures(candles1h);
  const timeline: HmmTimelinePoint[] = new Array(n);

  const TRAIN_WINDOW = 180 * 24; // 4320 hours
  const RETRAIN_STEP = 30 * 24; // 720 hours
  const MIN_WARMUP = HMM_MIN_WARMUP_HOURS; // Fixed warmup independent of future series length

  let currentModel: TrainedGaussianHmm | null = null;
  let nextRetrainBar = MIN_WARMUP;
  let alpha = new Array(NUM_STATES).fill(1 / NUM_STATES);
  let indistinguishableWarning = false;

  for (let t = 0; t < n; t++) {
    if (t < MIN_WARMUP) {
      timeline[t] = {
        time: candles1h[t].time,
        state: 'sideways',
        probabilities: {
          strong_down: 0.1,
          down: 0.2,
          sideways: 0.4,
          up: 0.2,
          strong_up: 0.1,
        },
      };
      continue;
    }

    if (!currentModel || t >= nextRetrainBar) {
      const winStart = Math.max(0, t - TRAIN_WINDOW);
      const rawWin = features.slice(winStart, t); // strictly < t (closed history!)
      currentModel = fitBestHmmOnWindow(rawWin, seed + t);
      if (currentModel.indistinguishableWarning) indistinguishableWarning = true;
      nextRetrainBar = t + RETRAIN_STEP;
      alpha = [...currentModel.pi];
    }

    // One-step pure forward recursion alpha_t
    const x = standardizeRow(features[t], currentModel.stats);
    const nextAlpha = new Array(NUM_STATES).fill(0);
    let norm = 0;
    for (let j = 0; j < NUM_STATES; j++) {
      let transSum = 0;
      for (let i = 0; i < NUM_STATES; i++) {
        transSum += alpha[i] * currentModel.trans[i][j];
      }
      const emit = Math.max(1e-18, gaussianDiagLikelihood(x, currentModel.means[j], currentModel.vars[j]));
      nextAlpha[j] = transSum * emit;
      norm += nextAlpha[j];
    }
    if (norm <= 0) {
      alpha = [...currentModel.pi];
    } else {
      for (let j = 0; j < NUM_STATES; j++) alpha[j] = nextAlpha[j] / norm;
    }

    const probs: Record<HmmStateLabel, number> = {
      strong_down: 0,
      down: 0,
      sideways: 0,
      up: 0,
      strong_up: 0,
    };
    for (let k = 0; k < NUM_STATES; k++) {
      probs[currentModel.stateOrderToLabel[k]] += alpha[k];
    }

    let bestLabel: HmmStateLabel = 'sideways';
    let bestP = -1;
    for (const lbl of ORDERED_LABELS) {
      if (probs[lbl] > bestP) {
        bestP = probs[lbl];
        bestLabel = lbl;
      }
    }

    timeline[t] = {
      time: candles1h[t].time,
      state: bestLabel,
      probabilities: probs,
    };
  }

  return {
    timeline,
    indistinguishableStatesWarning: indistinguishableWarning,
  };
}

/**
 * Mandatory non-anticipation test from spec page 7:
 * Adding future bars must not alter ANY past filtered probability.
 */
export function verifyHmmNoLookahead(candles1h: Candle[], seed = 42): boolean {
  if (candles1h.length < 120) return true;
  const split = Math.floor(candles1h.length * 0.6);
  const prefixRes = runCausalHmmFilter(candles1h.slice(0, split), seed);
  const fullRes = runCausalHmmFilter(candles1h, seed);

  for (let i = 0; i < split; i++) {
    for (const lbl of ORDERED_LABELS) {
      const diff = Math.abs(
        prefixRes.timeline[i].probabilities[lbl] - fullRes.timeline[i].probabilities[lbl]
      );
      if (diff > 1e-11) return false;
    }
  }
  return true;
}
