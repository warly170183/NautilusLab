import JSZip from 'jszip';
import type { Candle, DatasetRecord, FundingPoint, InstrumentSpec } from '../types/nautilab';
import { auditDataQuality, computeSha256Hex, parseFundingCsv } from './csvParser';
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

/**
 * Incremental public OKX data sync (zero API keys):
 * - Instrument specs (/api/v5/public/instruments)
 * - Closed candles (/api/v5/market/history-candles, confirm === '1')
 * - Monthly ZIP funding history (/api/v5/public/market-data-history?module=3) + recent funding fallback
 */
export async function syncMarketFromOkx(
  existing: DatasetRecord | undefined,
  marketId: string,
  domain: 'www.okx.com' | 'my.okx.com',
  onProgress?: (msg: string) => void
): Promise<DatasetRecord> {
  onProgress?.(`Consultando ficha de ${marketId} en ${domain}...`);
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
    : baseSpec;

  onProgress?.(`Descargando velas cerradas (15m) de ${marketId}...`);
  const collectedCandles: Candle[] = [];
  let afterCursor = '';
  for (let page = 0; page < 8; page++) {
    const url = `/api/okx/candles?domain=${encodeURIComponent(domain)}&instId=${encodeURIComponent(
      marketId
    )}&bar=15m&limit=300${afterCursor ? `&after=${afterCursor}` : ''}`;
    const cRes = await fetch(url);
    if (!cRes.ok) break;
    const cJson = (await cRes.json()) as { data?: string[][] };
    const rows = cJson.data || [];
    if (rows.length === 0) break;
    for (const row of rows) {
      const openMs = Number(row[0]);
      if (!Number.isFinite(openMs)) continue;
      const closeSec = Math.floor(openMs / 1000) + 900;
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
    onProgress?.(`Descargadas ${collectedCandles.length} velas públicas de OKX...`);
  }

  // Try monthly ZIP funding archive (module=3) in <=8-month chunks, then merge recent funding API
  const collectedFunding: FundingPoint[] = [];
  onProgress?.(`Consultando archivos mensuales ZIP de funding para ${marketId}...`);
  try {
    const endMs = Date.now();
    const beginMs = endMs - 240 * 86400 * 1000;
    const histRes = await fetch(
      `/api/okx/market-data-history?domain=${encodeURIComponent(domain)}&instId=${encodeURIComponent(
        marketId
      )}&begin=${beginMs}&end=${endMs}`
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
      for (const zipUrl of urls.slice(0, 6)) {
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

  if (collectedCandles.length === 0) {
    throw new Error('OKX no devolvió velas cerradas para este instrumento.');
  }

  const candleMap = new Map<number, Candle>();
  if (existing && existing.market === marketId && existing.timeframe === '15m') {
    for (const c of existing.candles) candleMap.set(c.time, c);
  }
  let duplicatesRemoved = 0;
  for (const c of collectedCandles) {
    if (candleMap.has(c.time)) duplicatesRemoved++;
    candleMap.set(c.time, c);
  }
  const mergedCandles = Array.from(candleMap.values()).sort((a, b) => a.time - b.time);

  const fundingMap = new Map<number, number>();
  if (existing && existing.market === marketId) {
    for (const f of existing.funding) fundingMap.set(f.time, f.rate);
  }
  for (const f of collectedFunding) {
    fundingMap.set(f.time, f.rate);
  }
  const mergedFunding = Array.from(fundingMap.entries())
    .map(([time, rate]) => ({ time, rate }))
    .sort((a, b) => a.time - b.time);

  const sha = await computeSha256Hex(
    `${marketId}:${mergedCandles.length}:${mergedCandles[0].time}:${mergedCandles[mergedCandles.length - 1].time}`
  );
  const quality = auditDataQuality(
    mergedCandles,
    mergedFunding,
    '15m',
    'OKX API Pública',
    sha,
    duplicatesRemoved,
    0
  );

  return {
    id: existing?.id || `okx_${marketId}`,
    market: marketId,
    label: `${marketId} · OKX Sincronizado`,
    timeframe: '15m',
    spec,
    candles: mergedCandles,
    funding: mergedFunding,
    quality,
    startTime: mergedCandles[0].time,
    endTime: mergedCandles[mergedCandles.length - 1].time,
    updatedAt: new Date().toISOString(),
  };
}
