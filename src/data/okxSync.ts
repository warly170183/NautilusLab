import JSZip from 'jszip';
import type { BaseTimeframe, Candle, DatasetRecord, FundingPoint, InstrumentSpec } from '../types/nautilab';
import { auditDataQuality, parseFundingCsv } from './csvParser';
import {
  computeDatasetSha256,
  isSyntheticOrContaminatedDataset,
  timeframeToSeconds,
} from './dataIntegrity';
import { getInstrumentSpec, OKX_MARKETS } from './markets';

export function normalizeSwapSymbol(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  if (!cleaned) return 'BTC-USDT-SWAP';
  if (cleaned.endsWith('-SWAP')) return cleaned;
  if (cleaned.endsWith('-USDT') || cleaned.endsWith('-USDC') || cleaned.endsWith('-USD')) {
    return `${cleaned}-SWAP`;
  }
  if (!cleaned.includes('-')) return `${cleaned}-USDT-SWAP`;
  return cleaned;
}

export async function fetchOkxSwapMarkets(
  domain: 'www.okx.com' | 'my.okx.com'
): Promise<InstrumentSpec[]> {
  try {
    const res = await fetch(`/api/okx/swap-markets?domain=${encodeURIComponent(domain)}`);
    if (!res.ok) return OKX_MARKETS;
    const json = (await res.json()) as { markets?: InstrumentSpec[] };
    return Array.isArray(json.markets) && json.markets.length > 0 ? json.markets : OKX_MARKETS;
  } catch {
    return OKX_MARKETS;
  }
}

export interface LocalSavedFileInfo {
  filename: string;
  relativePath: string;
  sizeBytes: number;
  updatedAt: string;
  id: string;
  market: string;
  label: string;
  timeframe: '1m' | '15m' | '1h' | '4h';
  totalBars: number;
  fundingPoints: number;
  fundingBlocked: boolean;
  startTime: number;
  endTime: number;
  sha256: string;
}

export interface FiveYearProgress {
  phase: 'init' | 'candles' | 'funding' | 'saving' | 'loading';
  pct: number;
  bars: number;
  fundingPoints: number;
  oldestIso?: string;
  message: string;
}

export interface FiveYearDownloadSummary {
  totalBars: number;
  fundingPoints: number;
  fundingBlocked: boolean;
  missingFundingIntervals: number;
  backfilledFundingPoints: number;
  startTime: number;
  endTime: number;
  timeframe: '15m' | '1h' | '4h';
}

export async function listLocalSavedFiles(): Promise<LocalSavedFileInfo[]> {
  const res = await fetch('/api/local-data/files');
  if (!res.ok) {
    throw new Error('No se pudo leer la carpeta local de archivos.');
  }
  const json = (await res.json()) as { files?: LocalSavedFileInfo[] };
  return json.files ?? [];
}

export async function saveDatasetToLocalFile(
  dataset: DatasetRecord,
  filename?: string
): Promise<LocalSavedFileInfo> {
  const res = await fetch('/api/local-data/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename, dataset }),
  });
  if (!res.ok) {
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'No se pudo guardar el archivo local en la app.');
  }
  const json = (await res.json()) as { file: LocalSavedFileInfo };
  return json.file;
}

export async function loadLocalSavedFile(filename: string): Promise<DatasetRecord> {
  const res = await fetch(`/api/local-data/file/${encodeURIComponent(filename)}`);
  if (!res.ok) {
    throw new Error(`No se pudo cargar el archivo local ${filename}.`);
  }
  return (await res.json()) as DatasetRecord;
}

export async function deleteLocalSavedFile(filename: string): Promise<void> {
  const res = await fetch(`/api/local-data/file/${encodeURIComponent(filename)}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    throw new Error(`No se pudo eliminar ${filename}.`);
  }
}

export async function downloadFiveYearHistory(opts: {
  marketId: string;
  bar: '15m' | '1H' | '4H';
  years?: number;
  domain: 'www.okx.com' | 'my.okx.com';
  fillMissingFunding: boolean;
  signal?: AbortSignal;
  onProgress?: (p: FiveYearProgress) => void;
}): Promise<{
  dataset: DatasetRecord;
  file: LocalSavedFileInfo;
  summary: FiveYearDownloadSummary;
}> {
  const years = opts.years ?? 5;
  const normalizedMarket = normalizeSwapSymbol(opts.marketId);
  const params = new URLSearchParams({
    instId: normalizedMarket,
    bar: opts.bar,
    years: String(years),
    domain: opts.domain,
    fillMissingFunding: String(opts.fillMissingFunding),
  });

  const response = await fetch(`/api/okx/download-5y?${params.toString()}`, {
    signal: opts.signal,
  });
  if (!response.ok || !response.body) {
    throw new Error('No se pudo iniciar la descarga histórica de 5 años desde OKX.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let doneEvent: {
    file: LocalSavedFileInfo;
    summary: FiveYearDownloadSummary;
  } | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const evt = JSON.parse(trimmed) as {
        type: 'progress' | 'done' | 'error';
        phase?: FiveYearProgress['phase'];
        pct?: number;
        bars?: number;
        fundingPoints?: number;
        oldestIso?: string;
        message?: string;
        file?: LocalSavedFileInfo;
        summary?: FiveYearDownloadSummary;
        error?: string;
      };
      if (evt.type === 'error') {
        throw new Error(evt.error || 'Error en descarga de histórico.');
      }
      if (evt.type === 'progress') {
        opts.onProgress?.({
          phase: evt.phase ?? 'candles',
          pct: evt.pct ?? 0,
          bars: evt.bars ?? 0,
          fundingPoints: evt.fundingPoints ?? 0,
          oldestIso: evt.oldestIso,
          message: evt.message ?? 'Descargando...',
        });
      }
      if (evt.type === 'done' && evt.file && evt.summary) {
        doneEvent = { file: evt.file, summary: evt.summary };
      }
    }
  }

  if (!doneEvent) {
    throw new Error('La descarga finalizó sin confirmación del archivo guardado.');
  }

  opts.onProgress?.({
    phase: 'loading',
    pct: 99,
    bars: doneEvent.summary.totalBars,
    fundingPoints: doneEvent.summary.fundingPoints,
    message: `Cargando ${doneEvent.file.relativePath} en el catálogo local...`,
  });

  const dataset = await loadLocalSavedFile(doneEvent.file.filename);
  return {
    dataset,
    file: doneEvent.file,
    summary: doneEvent.summary,
  };
}

export function prepareOkxSyncMerge(opts: {
  existing: DatasetRecord;
  marketId: string;
  timeframe: BaseTimeframe;
  spec: InstrumentSpec;
  fetchedCandles: Candle[];
  fetchedFunding: FundingPoint[];
}): {
  mergedCandles: Candle[];
  mergedFunding: FundingPoint[];
  duplicatesRemoved: number;
} {
  const { existing, marketId, timeframe, fetchedCandles, fetchedFunding } = opts;

  if (isSyntheticOrContaminatedDataset(existing)) {
    throw new Error(
      `Actualización rechazada: "${existing.label}" contiene datos sintéticos o contaminados. Elimínalo y usa «Descargar 5 años» para obtener datos reales de OKX.`
    );
  }
  if (existing.quality.source !== 'OKX API Pública') {
    throw new Error(
      `Actualización rechazada: el conjunto "${existing.label}" es de origen "${existing.quality.source}". Para evitar mezclar fuentes, usa «Descargar 5 años» o importa un archivo nuevo.`
    );
  }
  if (existing.market !== marketId || existing.timeframe !== timeframe) {
    throw new Error(
      `Actualización rechazada: el instrumento o temporalidad (${existing.market} ${existing.timeframe}) no coincide con la descarga (${marketId} ${timeframe}).`
    );
  }
  if (fetchedCandles.length === 0) {
    throw new Error('OKX no devolvió velas cerradas para este instrumento y temporalidad.');
  }

  const candleMap = new Map<number, Candle>();
  for (const c of existing.candles) {
    candleMap.set(c.time, c);
  }
  let duplicatesRemoved = 0;
  for (const c of fetchedCandles) {
    if (candleMap.has(c.time)) duplicatesRemoved++;
    candleMap.set(c.time, c);
  }
  const mergedCandles = Array.from(candleMap.values()).sort((a, b) => a.time - b.time);

  if (
    mergedCandles.length < existing.candles.length ||
    (existing.candles.length > 0 && mergedCandles[0].time > existing.candles[0].time)
  ) {
    throw new Error(
      `Actualización abortada sin guardar: el resultado tendría menos velas (${mergedCandles.length} < ${existing.candles.length}) o un inicio posterior al del conjunto actual.`
    );
  }

  const fundingMap = new Map<number, FundingPoint>();
  for (const f of existing.funding) {
    fundingMap.set(f.time, f.estimated ? { time: f.time, rate: f.rate, estimated: true } : { time: f.time, rate: f.rate });
  }
  for (const f of fetchedFunding) {
    // Real fetched OKX funding overrides any prior estimated point
    fundingMap.set(f.time, { time: f.time, rate: f.rate });
  }
  const mergedFunding = Array.from(fundingMap.values()).sort((a, b) => a.time - b.time);

  return { mergedCandles, mergedFunding, duplicatesRemoved };
}

export function buildMergedOkxDataset(opts: {
  existing: DatasetRecord;
  spec: InstrumentSpec;
  mergedCandles: Candle[];
  mergedFunding: FundingPoint[];
  duplicatesRemoved: number;
  sha256: string;
}): DatasetRecord {
  const { existing, spec, mergedCandles, mergedFunding, duplicatesRemoved, sha256 } = opts;
  const quality = auditDataQuality(
    mergedCandles,
    mergedFunding,
    existing.timeframe,
    'OKX API Pública',
    sha256,
    duplicatesRemoved,
    0,
    { syntheticOrContaminated: false, timestampConvention: 'close_v2' }
  );

  return {
    ...existing,
    id: existing.id,
    market: existing.market,
    label: existing.label,
    timeframe: existing.timeframe,
    spec,
    candles: mergedCandles,
    funding: mergedFunding,
    quality,
    startTime: mergedCandles[0].time,
    endTime: mergedCandles[mergedCandles.length - 1].time,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Incremental public OKX data sync targeted by specific DatasetRecord row (`existing.id`):
 * - Uses existing dataset's exact timeframe (1m, 15m, 1h, 4h) and close timestamp = open + tfSec
 * - Refuses to update synthetic or CSV-imported datasets
 * - Never truncates history or shifts start date forward
 */
export async function syncMarketFromOkx(
  existing: DatasetRecord,
  domain: 'www.okx.com' | 'my.okx.com',
  onProgress?: (msg: string) => void
): Promise<DatasetRecord> {
  if (isSyntheticOrContaminatedDataset(existing)) {
    throw new Error(
      `No se puede actualizar "${existing.label}" desde OKX porque es un conjunto sintético o contaminado. Elimínalo y descarga históricos reales.`
    );
  }
  if (existing.quality.source !== 'OKX API Pública') {
    throw new Error(
      `No se puede actualizar "${existing.label}" desde OKX porque su origen es "${existing.quality.source}". Para evitar mezclar fuentes, crea un nuevo conjunto con «Descargar 5 años».`
    );
  }

  const marketId = existing.market;
  const timeframe = existing.timeframe;
  const tfSec = timeframeToSeconds(timeframe);
  const okxBar = timeframe === '1h' ? '1H' : timeframe === '4h' ? '4H' : timeframe;

  onProgress?.(`Consultando ficha de ${marketId} (${timeframe}) en ${domain}...`);
  const instRes = await fetch(
    `/api/okx/instruments?domain=${encodeURIComponent(domain)}&instId=${encodeURIComponent(marketId)}`
  );
  if (!instRes.ok) {
    throw new Error(`No se pudo conectar con ${domain}. Verifica tu conexión a internet.`);
  }
  const instJson = (await instRes.json()) as { data?: Array<Record<string, string>> };
  const rawInst = instJson.data?.[0];
  const baseSpec = getInstrumentSpec(marketId);
  const spec: InstrumentSpec = rawInst
    ? {
        ...baseSpec,
        ctVal: Number(rawInst.ctVal) || baseSpec.ctVal,
        tickSize: Number(rawInst.tickSz) || baseSpec.tickSize,
        lotSize: Number(rawInst.lotSz) || baseSpec.lotSize,
        fetchedAt: new Date().toISOString().slice(0, 10),
      }
    : existing.spec || baseSpec;

  onProgress?.(`Descargando velas cerradas (${timeframe}) de ${marketId}...`);
  const collectedCandles: Candle[] = [];
  let afterCursor = '';
  const targetOverlapSec = existing.endTime - tfSec * 5;
  const maxPages = 40;

  for (let page = 0; page < maxPages; page++) {
    const url = `/api/okx/candles?domain=${encodeURIComponent(domain)}&instId=${encodeURIComponent(
      marketId
    )}&bar=${encodeURIComponent(okxBar)}&limit=300${afterCursor ? `&after=${afterCursor}` : ''}`;
    const cRes = await fetch(url);
    if (!cRes.ok) break;
    const cJson = (await cRes.json()) as { data?: string[][] };
    const rows = cJson.data || [];
    if (rows.length === 0) break;
    let oldestCloseInPage = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      const openMs = Number(row[0]);
      if (!Number.isFinite(openMs)) continue;
      const closeSec = Math.floor(openMs / 1000) + tfSec;
      if (closeSec < oldestCloseInPage) oldestCloseInPage = closeSec;
      collectedCandles.push({
        time: closeSec,
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5]),
        confirm: true,
      });
    }
    afterCursor = rows[rows.length - 1][0];
    onProgress?.(`Descargadas ${collectedCandles.length} velas públicas (${timeframe}) de OKX...`);
    if (oldestCloseInPage <= targetOverlapSec) break;
  }

  // Monthly ZIP funding archive (module=3) + recent funding API
  const collectedFunding: FundingPoint[] = [];
  onProgress?.(`Consultando archivos mensuales ZIP de funding para ${marketId}...`);
  try {
    const endMs = Date.now();
    const beginMs = Math.max(existing.startTime * 1000, endMs - 240 * 86400 * 1000);
    const histRes = await fetch(
      `/api/okx/market-data-history?domain=${encodeURIComponent(domain)}&instId=${encodeURIComponent(
        marketId
      )}&begin=${Math.floor(beginMs)}&end=${endMs}`
    );
    if (histRes.ok) {
      const histJson = (await histRes.json()) as {
        data?: Array<{ details?: Array<{ groupDetails?: Array<{ url?: string }> }> }>;
      };
      const urls: string[] = [];
      for (const item of histJson.data || []) {
        for (const d of item.details || []) {
          for (const g of d.groupDetails || []) {
            if (g.url) urls.push(g.url);
          }
        }
      }
      for (const zipUrl of urls.slice(0, 8)) {
        const zRes = await fetch(`/api/okx/proxy-zip?url=${encodeURIComponent(zipUrl)}`);
        if (!zRes.ok) continue;
        const zipBuf = await zRes.arrayBuffer();
        const zip = await JSZip.loadAsync(zipBuf);
        for (const file of Object.values(zip.files)) {
          if (file.dir || !file.name.toLowerCase().endsWith('.csv')) continue;
          const csvText = await file.async('string');
          try {
            collectedFunding.push(...parseFundingCsv(csvText, marketId));
          } catch {
            // ignore unexpected csv layout
          }
        }
      }
    }
  } catch {
    // fallback gracefully to recent funding endpoint below
  }

  onProgress?.(`Descargando liquidaciones recientes de funding de ${marketId}...`);
  const fRes = await fetch(
    `/api/okx/funding?domain=${encodeURIComponent(domain)}&instId=${encodeURIComponent(marketId)}&limit=100`
  );
  if (fRes.ok) {
    const fJson = (await fRes.json()) as {
      data?: Array<{ fundingTime: string; fundingRate: string }>;
    };
    for (const row of fJson.data || []) {
      const t = Math.floor(Number(row.fundingTime) / 1000);
      const r = Number(row.fundingRate);
      if (Number.isFinite(t) && Number.isFinite(r)) {
        collectedFunding.push({ time: t, rate: r });
      }
    }
  }

  const { mergedCandles, mergedFunding, duplicatesRemoved } = prepareOkxSyncMerge({
    existing,
    marketId,
    timeframe,
    spec,
    fetchedCandles: collectedCandles,
    fetchedFunding: collectedFunding,
  });

  const sha = await computeDatasetSha256(mergedCandles, mergedFunding);
  return buildMergedOkxDataset({
    existing,
    spec,
    mergedCandles,
    mergedFunding,
    duplicatesRemoved,
    sha256: sha,
  });
}
