import JSZip from 'jszip';
import type {
  BaseTimeframe,
  Candle,
  DataQualityReport,
  DatasetRecord,
  FundingPoint,
} from '../types/nautilab';
import { getInstrumentSpec } from './markets';

export async function computeSha256Hex(text: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const encoded = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .slice(0, 16);
  }
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function parseTimestampSec(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const num = Number(s);
    if (!Number.isFinite(num)) return null;
    return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
  }
  const parsed = Date.parse(s);
  if (Number.isNaN(parsed)) return null;
  return Math.floor(parsed / 1000);
}

export function inferTimeframe(candles: Candle[]): BaseTimeframe {
  if (candles.length < 3) return '15m';
  const diffs: number[] = [];
  for (let i = 1; i < Math.min(25, candles.length); i++) {
    const d = candles[i].time - candles[i - 1].time;
    if (d > 0) diffs.push(d);
  }
  diffs.sort((a, b) => a - b);
  const med = diffs[Math.floor(diffs.length / 2)] || 900;
  if (med <= 120) return '1m';
  if (med <= 1800) return '15m';
  if (med <= 7200) return '1h';
  return '4h';
}

export function auditDataQuality(
  candles: Candle[],
  funding: FundingPoint[],
  timeframe: BaseTimeframe,
  source: DataQualityReport['source'],
  sha256: string,
  duplicatesRemoved = 0,
  incoherentBars = 0
): DataQualityReport {
  const tfSec = timeframe === '1m' ? 60 : timeframe === '15m' ? 900 : timeframe === '1h' ? 3600 : 14400;
  let gaps = 0;
  for (let i = 1; i < candles.length; i++) {
    const delta = candles[i].time - candles[i - 1].time;
    if (delta > tfSec * 1.5) {
      gaps += Math.max(1, Math.round(delta / tfSec) - 1);
    }
  }

  let missingFundingIntervals = 0;
  if (candles.length >= 2) {
    const start = candles[0].time;
    const end = candles[candles.length - 1].time;
    const expectedSlots = Math.max(1, Math.floor((end - start) / 28800));
    if (funding.length === 0) {
      missingFundingIntervals = expectedSlots;
    } else {
      const firstF = funding[0].time;
      const lastF = funding[funding.length - 1].time;
      if (firstF > start + 28800 * 2) {
        missingFundingIntervals += Math.floor((firstF - start) / 28800);
      }
      if (lastF < end - 28800 * 2) {
        missingFundingIntervals += Math.floor((end - lastF) / 28800);
      }
      for (let i = 1; i < funding.length; i++) {
        const d = funding[i].time - funding[i - 1].time;
        if (d > 28800 * 1.5) {
          missingFundingIntervals += Math.floor(d / 28800) - 1;
        }
      }
    }
  }

  const fundingBlocked = missingFundingIntervals > 3 || funding.length === 0;
  const blockReason = fundingBlocked
    ? funding.length === 0
      ? 'Faltan datos de funding histórico en el periodo (nunca se rellena con ceros).'
      : `Faltan ${missingFundingIntervals} liquidaciones de funding (8h) en el periodo seleccionado.`
    : undefined;

  return {
    totalBars: candles.length,
    gaps,
    duplicatesRemoved,
    incoherentBars,
    fundingPoints: funding.length,
    missingFundingIntervals,
    fundingBlocked,
    blockReason,
    sha256,
    source,
    importedAt: new Date().toISOString(),
  };
}

export function parseFundingCsv(content: string, filterInstrument?: string): FundingPoint[] {
  const lines = content.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) throw new Error('Archivo de funding vacío.');
  const sep = lines[0].includes(';') ? ';' : ',';
  const headers = lines[0].split(sep).map((h) => h.trim().toLowerCase().replace(/['"]/g, ''));
  const idxInst = headers.findIndex((h) => h.includes('instrument') || h === 'instid' || h === 'symbol');
  const idxTime = headers.findIndex((h) => h.includes('time') || h.includes('ts') || h.includes('date'));
  const idxRate = headers.findIndex((h) => h.includes('rate') || h.includes('funding'));
  if (idxTime === -1 || idxRate === -1) {
    throw new Error('El CSV de funding necesita columnas `funding_time` y `funding_rate`.');
  }
  const targetInst = filterInstrument?.trim().toUpperCase();
  const map = new Map<number, number>();
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(sep).map((c) => c.trim().replace(/['"]/g, ''));
    if (idxInst !== -1 && targetInst) {
      const rowInst = (cols[idxInst] ?? '').toUpperCase();
      if (rowInst && rowInst !== targetInst) continue;
    }
    const t = parseTimestampSec(cols[idxTime] ?? '');
    const r = Number(cols[idxRate]);
    if (t !== null && Number.isFinite(r)) map.set(t, r);
  }
  return Array.from(map.entries())
    .map(([time, rate]) => ({ time, rate }))
    .sort((a, b) => a.time - b.time);
}

export async function parseHistoricalCsvOrJson(
  fileName: string,
  content: string,
  marketId: string,
  generateNeutralFundingIfAbsent = false,
  extraFunding: FundingPoint[] = []
): Promise<DatasetRecord> {
  const trimmed = content.trim();
  const rawCandles: Candle[] = [];
  const rawFunding: FundingPoint[] = [...extraFunding];

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    const arr = Array.isArray(parsed) ? parsed : parsed.candles || parsed.data || [];
    if (!Array.isArray(parsed) && Array.isArray(parsed.funding)) {
      for (const fp of parsed.funding) {
        const ft = parseTimestampSec(String(fp.time ?? fp.fundingTime ?? ''));
        const fr = Number(fp.rate ?? fp.fundingRate);
        if (ft !== null && Number.isFinite(fr)) rawFunding.push({ time: ft, rate: fr });
      }
    }
    for (const row of arr) {
      if (Array.isArray(row)) {
        const t = parseTimestampSec(String(row[0]));
        const o = Number(row[1]);
        const h = Number(row[2]);
        const l = Number(row[3]);
        const c = Number(row[4]);
        const v = Number(row[5] ?? 0);
        const confirm = row[8] === undefined ? true : String(row[8]) === '1' || row[8] === true;
        if (t !== null && confirm) {
          rawCandles.push({ time: t, open: o, high: h, low: l, close: c, volume: v, confirm: true });
        }
      } else if (row && typeof row === 'object') {
        const t = parseTimestampSec(
          String(row.time ?? row.timestamp ?? row.date ?? row.open_time ?? row.ts ?? '')
        );
        const o = Number(row.open ?? row.o);
        const h = Number(row.high ?? row.h);
        const l = Number(row.low ?? row.l);
        const c = Number(row.close ?? row.c);
        const v = Number(row.volume ?? row.vol ?? row.v ?? 0);
        if (t !== null) {
          rawCandles.push({ time: t, open: o, high: h, low: l, close: c, volume: v, confirm: true });
        }
        if (row.funding_rate !== undefined && t !== null) {
          const fr = Number(row.funding_rate);
          if (Number.isFinite(fr)) rawFunding.push({ time: t, rate: fr });
        }
      }
    }
  } else {
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) {
      throw new Error('El archivo CSV debe incluir cabecera y al menos una fila de datos.');
    }
    const sep = lines[0].includes(';') ? ';' : ',';
    const headers = lines[0].split(sep).map((h) => h.trim().toLowerCase().replace(/['"]/g, ''));

    const findCol = (names: string[]) => headers.findIndex((h) => names.some((n) => h === n || h.includes(n)));
    const idxTime = findCol(['time', 'timestamp', 'ts', 'date', 'fecha', 'open_time', 'funding_time']);
    const idxOpen = findCol(['open', 'apertura', 'o']);
    const idxHigh = findCol(['high', 'max', 'h']);
    const idxLow = findCol(['low', 'min', 'l']);
    const idxClose = findCol(['close', 'cierre', 'c']);
    const idxVol = findCol(['volume', 'vol', 'v', 'volumen']);
    const idxConfirm = findCol(['confirm']);
    const idxFunding = findCol(['funding_rate', 'funding', 'rate']);

    if (idxTime === -1) {
      throw new Error('No se encontró columna de tiempo (`timestamp`, `time`, `date` o `ts`).');
    }

    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(sep).map((c) => c.trim().replace(/['"]/g, ''));
      const t = parseTimestampSec(cols[idxTime] ?? '');
      if (t === null) continue;

      if (idxConfirm !== -1 && cols[idxConfirm] !== '1' && cols[idxConfirm]?.toLowerCase() !== 'true') {
        continue;
      }

      if (idxOpen !== -1 && idxHigh !== -1 && idxLow !== -1 && idxClose !== -1) {
        const o = Number(cols[idxOpen]);
        const h = Number(cols[idxHigh]);
        const l = Number(cols[idxLow]);
        const c = Number(cols[idxClose]);
        const v = idxVol !== -1 ? Number(cols[idxVol]) : 0;
        rawCandles.push({ time: t, open: o, high: h, low: l, close: c, volume: Number.isFinite(v) ? v : 0, confirm: true });
      }

      if (idxFunding !== -1 && cols[idxFunding] !== undefined && cols[idxFunding] !== '') {
        const fr = Number(cols[idxFunding]);
        if (Number.isFinite(fr)) {
          rawFunding.push({ time: t, rate: fr });
        }
      }
    }
  }

  let duplicatesRemoved = 0;
  let incoherentBars = 0;
  const byTime = new Map<number, Candle>();

  for (const c of rawCandles) {
    const valid =
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close) &&
      c.open > 0 &&
      c.high >= c.low &&
      c.high >= Math.max(c.open, c.close) &&
      c.low <= Math.min(c.open, c.close);
    if (!valid) {
      incoherentBars++;
      continue;
    }
    if (byTime.has(c.time)) duplicatesRemoved++;
    byTime.set(c.time, c);
  }

  const candles = Array.from(byTime.values()).sort((a, b) => a.time - b.time);
  if (candles.length === 0) {
    throw new Error('No se encontraron velas OHLCV válidas en el archivo.');
  }

  const fundingMap = new Map<number, number>();
  for (const f of rawFunding) fundingMap.set(f.time, f.rate);
  if (fundingMap.size === 0 && generateNeutralFundingIfAbsent) {
    const startSlot = Math.ceil(candles[0].time / 28800) * 28800;
    const endSlot = candles[candles.length - 1].time;
    for (let ts = startSlot; ts <= endSlot; ts += 28800) {
      fundingMap.set(ts, 0.0001);
    }
  }
  const funding = Array.from(fundingMap.entries())
    .map(([time, rate]) => ({ time, rate }))
    .sort((a, b) => a.time - b.time);

  const timeframe = inferTimeframe(candles);
  const sha = await computeSha256Hex(`${marketId}:${candles.length}:${candles[0].time}:${candles[candles.length - 1].time}`);
  const quality = auditDataQuality(
    candles,
    funding,
    timeframe,
    'CSV/JSON Importado',
    sha,
    duplicatesRemoved,
    incoherentBars
  );

  return {
    id: `ds_${marketId}_${Date.now()}`,
    market: marketId,
    label: `${marketId} (${fileName})`,
    timeframe,
    spec: getInstrumentSpec(marketId),
    candles,
    funding,
    quality,
    startTime: candles[0].time,
    endTime: candles[candles.length - 1].time,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Supports .csv, .json, .gz, and .zip (including OKX/Binance ZIPs containing candle CSV + funding CSV).
 */
export async function parseHistoricalFile(
  file: File,
  marketId: string,
  generateNeutralFundingIfAbsent = false
): Promise<DatasetRecord> {
  const lower = file.name.toLowerCase();

  if (lower.endsWith('.gz')) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('Este navegador no soporta DecompressionStream para archivos .gz.');
    }
    const stream = file.stream().pipeThrough(new DecompressionStream('gzip'));
    const text = await new Response(stream).text();
    return parseHistoricalCsvOrJson(file.name, text, marketId, generateNeutralFundingIfAbsent);
  }

  if (lower.endsWith('.zip')) {
    const buf = await file.arrayBuffer();
    const zip = await JSZip.loadAsync(buf);
    const entries = Object.values(zip.files).filter((f) => !f.dir && /\.(csv|json|txt)$/i.test(f.name));
    if (entries.length === 0) {
      throw new Error('El archivo ZIP no contiene ningún CSV o JSON legible.');
    }

    const fundingPoints: FundingPoint[] = [];
    const candleChunks: string[] = [];

    for (const entry of entries) {
      const content = await entry.async('string');
      const firstLine = content.trim().split(/\r?\n/)[0]?.toLowerCase() ?? '';
      if (firstLine.includes('funding_rate') && !firstLine.includes('open')) {
        try {
          fundingPoints.push(...parseFundingCsv(content, marketId));
        } catch {
          // ignore non-funding CSV
        }
      } else {
        candleChunks.push(content);
      }
    }

    if (candleChunks.length === 0) {
      throw new Error('El archivo ZIP solo contiene funding o no tiene columnas OHLCV.');
    }

    // If multiple candle CSVs inside ZIP, merge lines keeping first header
    let mergedContent = candleChunks[0];
    if (candleChunks.length > 1 && !candleChunks[0].trim().startsWith('{') && !candleChunks[0].trim().startsWith('[')) {
      const baseLines = candleChunks[0].trim().split(/\r?\n/);
      for (let i = 1; i < candleChunks.length; i++) {
        const extraLines = candleChunks[i].trim().split(/\r?\n/).slice(1);
        baseLines.push(...extraLines);
      }
      mergedContent = baseLines.join('\n');
    }

    return parseHistoricalCsvOrJson(
      file.name,
      mergedContent,
      marketId,
      generateNeutralFundingIfAbsent,
      fundingPoints
    );
  }

  const text = await file.text();
  return parseHistoricalCsvOrJson(file.name, text, marketId, generateNeutralFundingIfAbsent);
}
