import type {
  BacktestRun,
  BaseTimeframe,
  Candle,
  DataQualityReport,
  DatasetRecord,
  FundingPoint,
} from '../types/nautilab';

export function timeframeToSeconds(tf: BaseTimeframe): number {
  if (tf === '1m') return 60;
  if (tf === '15m') return 900;
  if (tf === '1h') return 3600;
  return 14400;
}

export function isSyntheticOrContaminatedDataset(
  ds: DatasetRecord | undefined | null
): boolean {
  if (!ds) return false;
  if (ds.id.startsWith('seed_')) return true;
  if (ds.quality?.source === 'Archivo Local Semilla') return true;
  if (Boolean(ds.quality?.syntheticOrContaminated)) return true;
  if (typeof ds.quality?.sha256 === 'string' && ds.quality.sha256.startsWith('seed_')) {
    return true;
  }
  return false;
}

export function isSyntheticOrContaminatedRun(
  run: BacktestRun | undefined | null,
  datasets?: DatasetRecord[]
): boolean {
  if (!run) return false;
  if (run.syntheticData) return true;
  if (run.config?.datasetId?.startsWith('seed_')) return true;
  if (typeof run.dataHash === 'string' && run.dataHash.startsWith('seed_')) return true;
  if (datasets && datasets.length > 0) {
    const matched = datasets.find((d) => d.id === run.config.datasetId);
    if (matched && isSyntheticOrContaminatedDataset(matched)) return true;
  }
  return false;
}

export function isLegacyOpenTimestampImport(
  ds: DatasetRecord | undefined | null
): boolean {
  if (!ds) return false;
  return (
    ds.quality?.source === 'CSV/JSON Importado' &&
    ds.quality?.timestampConvention !== 'close_v2'
  );
}

/**
 * Pure TypeScript FIPS 180-4 SHA-256 implementation.
 * Matches Node `crypto.createHash('sha256')` and WebCrypto `crypto.subtle.digest('SHA-256')` bit-for-bit.
 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

export function serializeDatasetForHash(
  candles: Pick<Candle, 'time' | 'open' | 'high' | 'low' | 'close' | 'volume'>[],
  funding: Pick<FundingPoint, 'time' | 'rate' | 'estimated'>[]
): string {
  const parts: string[] = [
    `NautiLab-Dataset-SHA256-v2`,
    `C:${candles.length}`,
  ];
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    parts.push(`${c.time},${c.open},${c.high},${c.low},${c.close},${c.volume}`);
  }
  parts.push(`F:${funding.length}`);
  for (let i = 0; i < funding.length; i++) {
    const f = funding[i];
    parts.push(`${f.time},${f.rate},${f.estimated ? 1 : 0}`);
  }
  return parts.join('\n');
}

export function computeDatasetSha256Sync(
  candles: Pick<Candle, 'time' | 'open' | 'high' | 'low' | 'close' | 'volume'>[],
  funding: Pick<FundingPoint, 'time' | 'rate' | 'estimated'>[]
): string {
  return sha256HexSync(serializeDatasetForHash(candles, funding));
}

export async function computeDatasetSha256(
  candles: Pick<Candle, 'time' | 'open' | 'high' | 'low' | 'close' | 'volume'>[],
  funding: Pick<FundingPoint, 'time' | 'rate' | 'estimated'>[]
): Promise<string> {
  const serialized = serializeDatasetForHash(candles, funding);
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const encoded = new TextEncoder().encode(serialized);
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return sha256HexSync(serialized);
}

/**
 * Deduces the dominant positive cadence (rounded to nearest 60s) within a window of funding diffs.
 * Ties prefer the smaller positive diff so gaps (multiples of cadence) never mask true cadence.
 */
function dominantIntervalFromDiffs(diffs: number[]): number | null {
  if (diffs.length === 0) return null;
  const counts = new Map<number, number>();
  for (const raw of diffs) {
    if (raw <= 0) continue;
    const quantized = Math.max(60, Math.round(raw / 60) * 60);
    counts.set(quantized, (counts.get(quantized) ?? 0) + 1);
  }
  if (counts.size === 0) return null;
  let bestVal = 0;
  let bestCount = -1;
  for (const [val, count] of counts.entries()) {
    if (count > bestCount || (count === bestCount && val < bestVal)) {
      bestVal = val;
      bestCount = count;
    }
  }
  return bestVal > 0 ? bestVal : null;
}

/**
 * Returns [leftCadenceSec, rightCadenceSec] deduced dynamically from local funding intervals around `gapIndex`
 * (where gapIndex corresponds to transition funding[gapIndex - 1] -> funding[gapIndex]).
 */
export function deduceLocalFundingCadences(
  funding: Pick<FundingPoint, 'time'>[],
  gapIndex: number
): { left: number | null; right: number | null } {
  const leftDiffs: number[] = [];
  for (let k = Math.max(1, gapIndex - 6); k < gapIndex; k++) {
    const d = funding[k].time - funding[k - 1].time;
    if (d > 0) leftDiffs.push(d);
  }
  const rightDiffs: number[] = [];
  for (let k = gapIndex + 1; k <= Math.min(funding.length - 1, gapIndex + 6); k++) {
    const d = funding[k].time - funding[k - 1].time;
    if (d > 0) rightDiffs.push(d);
  }
  let left = dominantIntervalFromDiffs(leftDiffs);
  let right = dominantIntervalFromDiffs(rightDiffs);

  if (left === null && right === null) {
    const allDiffs: number[] = [];
    for (let k = 1; k < funding.length; k++) {
      const d = funding[k].time - funding[k - 1].time;
      if (d > 0) allDiffs.push(d);
    }
    const globalMode = dominantIntervalFromDiffs(allDiffs);
    left = globalMode;
    right = globalMode;
  }

  return { left, right };
}

export function deduceDatasetFundingCadences(
  funding: Pick<FundingPoint, 'time'>[]
): { startCadence: number | null; endCadence: number | null } {
  if (funding.length < 2) return { startCadence: null, endCadence: null };
  const headDiffs: number[] = [];
  for (let i = 1; i < Math.min(funding.length, 10); i++) {
    const d = funding[i].time - funding[i - 1].time;
    if (d > 0) headDiffs.push(d);
  }
  const tailDiffs: number[] = [];
  for (let i = Math.max(1, funding.length - 9); i < funding.length; i++) {
    const d = funding[i].time - funding[i - 1].time;
    if (d > 0) tailDiffs.push(d);
  }
  return {
    startCadence: dominantIntervalFromDiffs(headDiffs),
    endCadence: dominantIntervalFromDiffs(tailDiffs),
  };
}

export interface FundingCoverageAudit {
  fundingPointsInPeriod: number;
  estimatedFundingPoints: number;
  missingFundingIntervals: number;
  fundingBlocked: boolean;
  blockReason?: string;
}

/**
 * Evaluates funding completeness strictly within [periodCandles[0].time, periodCandles[last].time]
 * using dynamically inferred cadences (supports 8h, 4h, 2h, 1h and regime transitions over time).
 */
export function auditFundingCoverage(
  periodCandles: Pick<Candle, 'time'>[],
  allFundingSorted: FundingPoint[],
  periodStartOverride?: number,
  periodEndOverride?: number
): FundingCoverageAudit {
  if (periodCandles.length < 2) {
    return {
      fundingPointsInPeriod: 0,
      estimatedFundingPoints: 0,
      missingFundingIntervals: 0,
      fundingBlocked: true,
      blockReason: 'No hay suficientes velas en el periodo para auditar el funding.',
    };
  }

  const start = periodStartOverride ?? periodCandles[0].time;
  const end = periodEndOverride ?? periodCandles[periodCandles.length - 1].time;

  let firstInIdx = -1;
  let lastInIdx = -1;
  let estimatedFundingPoints = 0;
  let fundingPointsInPeriod = 0;

  for (let i = 0; i < allFundingSorted.length; i++) {
    const f = allFundingSorted[i];
    if (f.time >= start && f.time <= end) {
      if (firstInIdx === -1) firstInIdx = i;
      lastInIdx = i;
      fundingPointsInPeriod++;
      if (f.estimated) estimatedFundingPoints++;
    }
  }

  if (fundingPointsInPeriod === 0) {
    return {
      fundingPointsInPeriod: 0,
      estimatedFundingPoints: 0,
      missingFundingIntervals: periodCandles.length,
      fundingBlocked: true,
      blockReason: 'Faltan datos de funding histórico en el periodo seleccionado (nunca se rellena con ceros).',
    };
  }

  let missingFundingIntervals = 0;

  // Check leading edge before first point in period
  const prevAnchor = firstInIdx > 0 ? allFundingSorted[firstInIdx - 1] : null;
  const firstInPeriod = allFundingSorted[firstInIdx];
  const leadingCadences = deduceLocalFundingCadences(allFundingSorted, firstInIdx);
  const startCadence = leadingCadences.right ?? leadingCadences.left;

  if (startCadence && startCadence > 0) {
    if (prevAnchor) {
      const span = firstInPeriod.time - prevAnchor.time;
      const matchesEither =
        (leadingCadences.left && span <= leadingCadences.left * 1.35) ||
        span <= startCadence * 1.35;
      if (!matchesEither && span > startCadence * 1.5) {
        // Count how many missing slots fall inside [start, firstInPeriod.time)
        let missingAtStart = 0;
        for (
          let slot = firstInPeriod.time - startCadence;
          slot > prevAnchor.time + startCadence * 0.4;
          slot -= startCadence
        ) {
          if (slot >= start) missingAtStart++;
        }
        missingFundingIntervals += missingAtStart;
      }
    } else if (firstInPeriod.time - start > startCadence * 1.5) {
      missingFundingIntervals += Math.max(
        1,
        Math.floor((firstInPeriod.time - start - startCadence * 0.5) / startCadence)
      );
    }
  }

  // Check interior intervals inside [firstInIdx + 1 .. lastInIdx]
  for (let i = firstInIdx + 1; i <= lastInIdx; i++) {
    const d = allFundingSorted[i].time - allFundingSorted[i - 1].time;
    const { left, right } = deduceLocalFundingCadences(allFundingSorted, i);
    const localRef = right ?? left;
    if (!localRef || localRef <= 0) continue;

    // Clean cadence change transition (e.g. 8h -> 4h): neither side treats transition step as gap
    if (
      left &&
      right &&
      (Math.abs(d - left) <= left * 0.25 || Math.abs(d - right) <= right * 0.25)
    ) {
      continue;
    }

    if (d > localRef * 1.5) {
      missingFundingIntervals += Math.max(1, Math.round(d / localRef) - 1);
    }
  }

  // Check trailing edge after last point in period
  const nextAnchor =
    lastInIdx + 1 < allFundingSorted.length ? allFundingSorted[lastInIdx + 1] : null;
  const lastInPeriod = allFundingSorted[lastInIdx];
  const trailingCadences = deduceLocalFundingCadences(
    allFundingSorted,
    Math.max(0, lastInIdx)
  );
  const endCadence = trailingCadences.left ?? trailingCadences.right;

  if (endCadence && endCadence > 0) {
    if (nextAnchor) {
      const span = nextAnchor.time - lastInPeriod.time;
      const matchesEither =
        (trailingCadences.right && span <= trailingCadences.right * 1.35) ||
        span <= endCadence * 1.35;
      if (!matchesEither && span > endCadence * 1.5) {
        let missingAtEnd = 0;
        for (
          let slot = lastInPeriod.time + endCadence;
          slot < nextAnchor.time - endCadence * 0.4;
          slot += endCadence
        ) {
          if (slot <= end) missingAtEnd++;
        }
        missingFundingIntervals += missingAtEnd;
      }
    } else if (end - lastInPeriod.time > endCadence * 1.5) {
      missingFundingIntervals += Math.max(
        1,
        Math.floor((end - lastInPeriod.time - endCadence * 0.5) / endCadence)
      );
    }
  }

  const fundingBlocked = missingFundingIntervals > 3;
  const blockReason = fundingBlocked
    ? `Faltan ${missingFundingIntervals} liquidaciones de funding en el periodo seleccionado.`
    : undefined;

  return {
    fundingPointsInPeriod,
    estimatedFundingPoints,
    missingFundingIntervals,
    fundingBlocked,
    blockReason,
  };
}

/**
 * Fills missing funding gaps over [candles[0].time, candles[last].time] with `rate = 0.0001`
 * and `estimated: true`, deducing local funding cadence dynamically from existing records.
 */
export function fillMissingFundingSlots(
  candles: Pick<Candle, 'time'>[],
  existingFunding: FundingPoint[],
  explicitIntervalSec?: number
): { funding: FundingPoint[]; addedCount: number } {
  if (candles.length === 0) {
    return { funding: [...existingFunding], addedCount: 0 };
  }

  const sortedExisting = [...existingFunding]
    .map((f) => ({ ...f }))
    .sort((a, b) => a.time - b.time);

  const map = new Map<number, FundingPoint>();
  for (const f of sortedExisting) {
    map.set(f.time, f);
  }

  const start = candles[0].time;
  const end = candles[candles.length - 1].time;
  let addedCount = 0;

  if (sortedExisting.length === 0) {
    if (!explicitIntervalSec || explicitIntervalSec <= 0) {
      throw new Error(
        'No hay registros previos de funding para deducir su intervalo. Indica manualmente el intervalo o adjunta un CSV.'
      );
    }
    const startSlot = Math.ceil(start / explicitIntervalSec) * explicitIntervalSec;
    for (let slot = startSlot; slot <= end; slot += explicitIntervalSec) {
      if (!map.has(slot)) {
        map.set(slot, { time: slot, rate: 0.0001, estimated: true });
        addedCount++;
      }
    }
  } else if (sortedExisting.length === 1) {
    const anchor = sortedExisting[0].time;
    const step = explicitIntervalSec && explicitIntervalSec > 0 ? explicitIntervalSec : null;
    if (!step) {
      throw new Error(
        'Solo existe 1 registro de funding y no se puede deducir la cadencia real automáticamente. Indica el intervalo o adjunta más registros.'
      );
    }
    for (let slot = anchor - step; slot >= start; slot -= step) {
      if (!map.has(slot)) {
        map.set(slot, { time: slot, rate: 0.0001, estimated: true });
        addedCount++;
      }
    }
    for (let slot = anchor + step; slot <= end; slot += step) {
      if (!map.has(slot)) {
        map.set(slot, { time: slot, rate: 0.0001, estimated: true });
        addedCount++;
      }
    }
  } else {
    const { startCadence, endCadence } = deduceDatasetFundingCadences(sortedExisting);
    const sStep = startCadence ?? explicitIntervalSec ?? null;
    const eStep = endCadence ?? explicitIntervalSec ?? null;

    if (sStep && sStep > 0) {
      for (let slot = sortedExisting[0].time - sStep; slot >= start; slot -= sStep) {
        if (!map.has(slot)) {
          map.set(slot, { time: slot, rate: 0.0001, estimated: true });
          addedCount++;
        }
      }
    }

    for (let i = 1; i < sortedExisting.length; i++) {
      const prevT = sortedExisting[i - 1].time;
      const currT = sortedExisting[i].time;
      const { left, right } = deduceLocalFundingCadences(sortedExisting, i);
      const step = right ?? left ?? explicitIntervalSec;
      if (!step || step <= 0) continue;
      if (
        left &&
        right &&
        (Math.abs(currT - prevT - left) <= left * 0.25 ||
          Math.abs(currT - prevT - right) <= right * 0.25)
      ) {
        continue;
      }
      if (currT - prevT > step * 1.5) {
        for (let slot = prevT + step; slot < currT - step * 0.4; slot += step) {
          if (!map.has(slot)) {
            map.set(slot, { time: slot, rate: 0.0001, estimated: true });
            addedCount++;
          }
        }
      }
    }

    if (eStep && eStep > 0) {
      for (
        let slot = sortedExisting[sortedExisting.length - 1].time + eStep;
        slot <= end;
        slot += eStep
      ) {
        if (!map.has(slot)) {
          map.set(slot, { time: slot, rate: 0.0001, estimated: true });
          addedCount++;
        }
      }
    }
  }

  const funding = Array.from(map.values()).sort((a, b) => a.time - b.time);
  return { funding, addedCount };
}

export function buildAuditQualityReport(opts: {
  candles: Candle[];
  funding: FundingPoint[];
  timeframe: BaseTimeframe;
  source: DataQualityReport['source'];
  sha256: string;
  duplicatesRemoved?: number;
  incoherentBars?: number;
  syntheticOrContaminated?: boolean;
  timestampConvention?: 'close_v2';
  importedTimestampType?: 'open' | 'close';
}): DataQualityReport {
  const {
    candles,
    funding,
    timeframe,
    source,
    sha256,
    duplicatesRemoved = 0,
    incoherentBars = 0,
    syntheticOrContaminated = source === 'Archivo Local Semilla',
    timestampConvention = 'close_v2',
    importedTimestampType,
  } = opts;

  const tfSec = timeframeToSeconds(timeframe);
  let gaps = 0;
  for (let i = 1; i < candles.length; i++) {
    const delta = candles[i].time - candles[i - 1].time;
    if (delta > tfSec * 1.5) {
      gaps += Math.max(1, Math.round(delta / tfSec) - 1);
    }
  }

  const sortedFunding = [...funding].sort((a, b) => a.time - b.time);
  const fAudit = auditFundingCoverage(candles, sortedFunding);

  return {
    totalBars: candles.length,
    gaps,
    duplicatesRemoved,
    incoherentBars,
    fundingPoints: sortedFunding.length,
    estimatedFundingPoints: fAudit.estimatedFundingPoints,
    missingFundingIntervals: fAudit.missingFundingIntervals,
    fundingBlocked: fAudit.fundingBlocked,
    blockReason: fAudit.blockReason,
    sha256,
    source,
    syntheticOrContaminated,
    timestampConvention,
    importedTimestampType,
    importedAt: new Date().toISOString(),
  };
}
