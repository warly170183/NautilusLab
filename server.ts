import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import JSZip from 'jszip';
import path from 'path';
import { fileURLToPath } from 'url';
import zlib from 'zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LOCAL_DATA_DIR = process.env.NAUTILAB_DATA_DIR
  ? path.resolve(process.env.NAUTILAB_DATA_DIR, 'local-data')
  : path.resolve(__dirname, 'local-data');

const ALLOWED_OKX_HOSTS = new Set(['www.okx.com', 'my.okx.com', 'aws.okx.com']);
const ALLOWED_ZIP_HOSTS = new Set(['static.okx.com', 'www.okx.com', 'my.okx.com', 'aws.okx.com']);

interface ServerCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  confirm: boolean;
}

interface ServerFundingPoint {
  time: number;
  rate: number;
}

interface LocalFileMeta {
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

function sanitizeOkxHost(rawHost: unknown): string {
  const host = typeof rawHost === 'string' ? rawHost.trim().toLowerCase() : 'www.okx.com';
  return ALLOWED_OKX_HOSTS.has(host) ? host : 'www.okx.com';
}

function sanitizeFilename(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const base = path.basename(raw.trim());
  if (!base || base.includes('..') || !/^[a-zA-Z0-9._-]+$/.test(base)) {
    return null;
  }
  return base;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchJsonWithRetry(url: string, retries = 5, signal?: AbortSignal): Promise<unknown> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < retries; attempt++) {
    if (signal?.aborted) throw new Error('Descarga cancelada por el usuario.');
    try {
      const response = await fetch(url, {
        signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'NautiLab/1.0',
        },
      });
      if (response.status === 429 || response.status >= 500) {
        await sleep(550 * (attempt + 1), signal);
        continue;
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const json = (await response.json()) as { code?: string; msg?: string };
      // OKX frequently returns HTTP 200 with code "50011" when rate-limited
      if (json && typeof json === 'object' && json.code === '50011') {
        lastErr = new Error(json.msg || 'OKX rate limit (50011)');
        await sleep(650 * (attempt + 1), signal);
        continue;
      }
      return json;
    } catch (err) {
      if (signal?.aborted) throw new Error('Descarga cancelada por el usuario.');
      lastErr = err;
      await sleep(450 * (attempt + 1), signal);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('OKX request failed');
}

const swapMarketsCache = new Map<string, { fetchedAt: number; markets: Array<Record<string, unknown>> }>();

function normalizeOkxSwapInstId(raw: unknown): string {
  const cleaned = typeof raw === 'string' ? raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '') : '';
  if (!cleaned) return 'BTC-USDT-SWAP';
  if (cleaned.endsWith('-SWAP')) return cleaned;
  if (cleaned.endsWith('-USDT') || cleaned.endsWith('-USDC') || cleaned.endsWith('-USD')) {
    return `${cleaned}-SWAP`;
  }
  if (!cleaned.includes('-')) return `${cleaned}-USDT-SWAP`;
  return cleaned;
}

async function fetchBufferWithRetry(url: string, retries = 3, signal?: AbortSignal): Promise<Buffer> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < retries; attempt++) {
    if (signal?.aborted) throw new Error('Descarga cancelada por el usuario.');
    try {
      const response = await fetch(url, {
        signal,
        headers: { 'User-Agent': 'NautiLab/1.0' },
      });
      if (response.status === 429 || response.status >= 500) {
        await sleep(450 * (attempt + 1), signal);
        continue;
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const arr = await response.arrayBuffer();
      return Buffer.from(arr);
    } catch (err) {
      if (signal?.aborted) throw new Error('Descarga cancelada por el usuario.');
      lastErr = err;
      await sleep(350 * (attempt + 1), signal);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('ZIP download failed');
}

function parseFundingCsvServer(content: string, filterInstrument: string): ServerFundingPoint[] {
  const lines = content.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const sep = lines[0].includes(';') ? ';' : ',';
  const headers = lines[0].split(sep).map((h) => h.trim().toLowerCase().replace(/['"]/g, ''));
  const idxInst = headers.findIndex((h) => h.includes('instrument') || h === 'instid' || h === 'symbol');
  const idxTime = headers.findIndex((h) => h.includes('time') || h.includes('ts') || h.includes('date'));
  const idxRate = headers.findIndex((h) => h.includes('rate') || h.includes('funding'));
  if (idxTime === -1 || idxRate === -1) return [];

  const targetInst = filterInstrument.trim().toUpperCase();
  const points: ServerFundingPoint[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(sep).map((c) => c.trim().replace(/['"]/g, ''));
    if (idxInst !== -1) {
      const rowInst = (cols[idxInst] ?? '').toUpperCase();
      if (rowInst && rowInst !== targetInst) continue;
    }
    const rawT = cols[idxTime] ?? '';
    let tSec: number | null = null;
    if (/^\d+(\.\d+)?$/.test(rawT)) {
      const n = Number(rawT);
      if (Number.isFinite(n)) tSec = n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
    } else {
      const parsed = Date.parse(rawT);
      if (!Number.isNaN(parsed)) tSec = Math.floor(parsed / 1000);
    }
    const r = Number(cols[idxRate]);
    if (tSec !== null && Number.isFinite(r)) {
      points.push({ time: tSec, rate: r });
    }
  }
  return points;
}

function auditQualityServer(
  candles: ServerCandle[],
  funding: ServerFundingPoint[],
  timeframe: '1m' | '15m' | '1h' | '4h',
  source: 'OKX API Pública' | 'CSV/JSON Importado' | 'Archivo Local Semilla',
  sha256: string
) {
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
    duplicatesRemoved: 0,
    incoherentBars: 0,
    fundingPoints: funding.length,
    missingFundingIntervals,
    fundingBlocked,
    blockReason,
    sha256,
    source,
    importedAt: new Date().toISOString(),
  };
}

function buildMetaFromDataset(
  filename: string,
  sizeBytes: number,
  dataset: Record<string, unknown>
): LocalFileMeta {
  const candles = Array.isArray(dataset.candles) ? dataset.candles : [];
  const funding = Array.isArray(dataset.funding) ? dataset.funding : [];
  const quality = (dataset.quality as Record<string, unknown>) || {};
  return {
    filename,
    relativePath: `local-data/${filename}`,
    sizeBytes,
    updatedAt: typeof dataset.updatedAt === 'string' ? dataset.updatedAt : new Date().toISOString(),
    id: typeof dataset.id === 'string' ? dataset.id : filename,
    market: typeof dataset.market === 'string' ? dataset.market : 'UNKNOWN',
    label: typeof dataset.label === 'string' ? dataset.label : filename,
    timeframe:
      dataset.timeframe === '1m' ||
      dataset.timeframe === '15m' ||
      dataset.timeframe === '1h' ||
      dataset.timeframe === '4h'
        ? dataset.timeframe
        : '1h',
    totalBars: typeof quality.totalBars === 'number' ? quality.totalBars : candles.length,
    fundingPoints: typeof quality.fundingPoints === 'number' ? quality.fundingPoints : funding.length,
    fundingBlocked: Boolean(quality.fundingBlocked),
    startTime: typeof dataset.startTime === 'number' ? dataset.startTime : 0,
    endTime: typeof dataset.endTime === 'number' ? dataset.endTime : 0,
    sha256: typeof quality.sha256 === 'string' ? quality.sha256 : '',
  };
}

function writeDatasetToLocalDir(dataset: Record<string, unknown>, requestedFilename?: string): LocalFileMeta {
  fs.mkdirSync(LOCAL_DATA_DIR, { recursive: true });
  const rawMarket = typeof dataset.market === 'string' ? dataset.market : 'DATASET';
  const rawTf = typeof dataset.timeframe === 'string' ? dataset.timeframe : '1h';
  const defaultName = `${rawMarket.replace(/[^a-zA-Z0-9._-]/g, '_')}_${rawTf}.nautilab.json.gz`;
  let safeName = sanitizeFilename(requestedFilename || defaultName) || defaultName;
  if (!safeName.endsWith('.json.gz')) {
    safeName = safeName.replace(/(\.nautilab)?(\.json)?$/i, '') + '.nautilab.json.gz';
  }
  const gzPath = path.join(LOCAL_DATA_DIR, safeName);
  const metaPath = path.join(LOCAL_DATA_DIR, `${safeName}.meta.json`);
  const payloadBuf = zlib.gzipSync(Buffer.from(JSON.stringify(dataset), 'utf8'), { level: 6 });
  fs.writeFileSync(gzPath, payloadBuf);
  const meta = buildMetaFromDataset(safeName, payloadBuf.length, dataset);
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
  return meta;
}

function readTitanJsonList<T>(filename: string): T[] {
  const filePath = path.resolve(LOCAL_DATA_DIR, filename);
  if (!filePath.startsWith(LOCAL_DATA_DIR + path.sep) || !fs.existsSync(filePath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function writeTitanJsonList<T>(filename: string, items: T[]): void {
  fs.mkdirSync(LOCAL_DATA_DIR, { recursive: true });
  const filePath = path.resolve(LOCAL_DATA_DIR, filename);
  if (!filePath.startsWith(LOCAL_DATA_DIR + path.sep)) {
    throw new Error('Ruta de Titan fuera del directorio local permitido.');
  }
  fs.writeFileSync(filePath, JSON.stringify(items.slice(0, 200), null, 2), 'utf8');
}

interface TitanServerConfig {
  titanHostUrl: string;
  mode: 'embedded' | 'standalone' | 'hybrid';
  autoPushResults: boolean;
  autoPushStrategies: boolean;
  autoPushCatalog: boolean;
  updatedAt: string;
}

interface TitanServerOutboxEvent {
  id: string;
  eventType: string;
  targetUrl?: string;
  status: 'sent' | 'queued' | 'failed';
  httpStatus?: number;
  detail: string;
  payload: Record<string, unknown>;
  createdAt: string;
  lastAttemptAt?: string;
}

const DEFAULT_TITAN_CONFIG: TitanServerConfig = {
  titanHostUrl: '',
  mode: 'hybrid',
  autoPushResults: true,
  autoPushStrategies: true,
  autoPushCatalog: false,
  updatedAt: new Date().toISOString(),
};

function validateTitanLoopbackUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('La URL de Titán debe usar protocolo http:// o https://');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
    throw new Error(
      'Por seguridad, el enlace directo solo permite direcciones locales en este equipo (localhost o 127.0.0.1).'
    );
  }
  return parsed.toString();
}

function readTitanConfig(): TitanServerConfig {
  const filePath = path.resolve(LOCAL_DATA_DIR, 'titan-config.json');
  if (!filePath.startsWith(LOCAL_DATA_DIR + path.sep) || !fs.existsSync(filePath)) {
    return { ...DEFAULT_TITAN_CONFIG };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<TitanServerConfig>;
    return {
      titanHostUrl: typeof raw.titanHostUrl === 'string' ? raw.titanHostUrl : '',
      mode: raw.mode === 'embedded' || raw.mode === 'standalone' ? raw.mode : 'hybrid',
      autoPushResults: raw.autoPushResults !== false,
      autoPushStrategies: raw.autoPushStrategies !== false,
      autoPushCatalog: Boolean(raw.autoPushCatalog),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    return { ...DEFAULT_TITAN_CONFIG };
  }
}

function writeTitanConfig(cfg: TitanServerConfig): void {
  fs.mkdirSync(LOCAL_DATA_DIR, { recursive: true });
  const filePath = path.resolve(LOCAL_DATA_DIR, 'titan-config.json');
  if (!filePath.startsWith(LOCAL_DATA_DIR + path.sep)) {
    throw new Error('Ruta de configuración fuera de local-data.');
  }
  fs.writeFileSync(filePath, JSON.stringify(cfg, null, 2), 'utf8');
}

function listLocalDatasetMetas(): LocalFileMeta[] {
  if (!fs.existsSync(LOCAL_DATA_DIR)) return [];
  const entries = fs.readdirSync(LOCAL_DATA_DIR);
  const dataFiles = entries.filter(
    (name) => name.endsWith('.nautilab.json.gz') || (name.endsWith('.json') && !name.endsWith('.meta.json'))
  );
  const files: LocalFileMeta[] = [];
  for (const filename of dataFiles) {
    const filePath = path.join(LOCAL_DATA_DIR, filename);
    const stat = fs.statSync(filePath);
    const metaPath = path.join(LOCAL_DATA_DIR, `${filename}.meta.json`);
    if (fs.existsSync(metaPath)) {
      try {
        const parsedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as LocalFileMeta;
        files.push({ ...parsedMeta, sizeBytes: stat.size });
        continue;
      } catch {
        // fallback below
      }
    }
    try {
      const rawBuf = fs.readFileSync(filePath);
      const jsonStr = filename.endsWith('.gz') ? zlib.gunzipSync(rawBuf).toString('utf8') : rawBuf.toString('utf8');
      const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
      const meta = buildMetaFromDataset(filename, stat.size, parsed);
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
      files.push(meta);
    } catch {
      // skip unreadable file
    }
  }
  files.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return files;
}

async function deliverEventToTitanHost(
  targetUrl: string,
  eventType: string,
  payload: Record<string, unknown>
): Promise<{ status: 'sent' | 'queued' | 'failed'; httpStatus?: number; detail: string }> {
  let safeUrl = '';
  try {
    safeUrl = validateTitanLoopbackUrl(targetUrl);
  } catch (err) {
    return {
      status: 'failed',
      detail: err instanceof Error ? err.message : 'URL de destino no permitida.',
    };
  }
  if (!safeUrl) {
    return {
      status: 'queued',
      detail: 'En cola local: configura la URL local de Titán o consúmelo desde /api/titan/export-bundle.',
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const resp = await fetch(safeUrl, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-NautiLab-Source': 'nautilab',
        'X-Titan-Protocol': 'titan-bridge-v1',
      },
      body: JSON.stringify({
        source: 'nautilab',
        protocol: 'titan-bridge-v1',
        eventType,
        sentAt: new Date().toISOString(),
        payload,
      }),
    });
    clearTimeout(timer);
    if (resp.ok) {
      return {
        status: 'sent',
        httpStatus: resp.status,
        detail: `Entregado a Titán (HTTP ${resp.status}).`,
      };
    }
    return {
      status: 'failed',
      httpStatus: resp.status,
      detail: `Titán respondió HTTP ${resp.status}; conservado en bandeja de salida para reintento.`,
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      status: 'queued',
      detail:
        err instanceof Error && err.name === 'AbortError'
          ? 'Tiempo de espera agotado conectando con Titán; evento en cola local.'
          : 'Titán no está escuchando aún en ese puerto local; evento en cola para reintento.',
    };
  }
}

async function recordAndDispatchTitanEvent(
  eventType: string,
  payload: Record<string, unknown>
): Promise<TitanServerOutboxEvent> {
  const cfg = readTitanConfig();
  const now = new Date().toISOString();
  const delivery = await deliverEventToTitanHost(cfg.titanHostUrl, eventType, payload);
  const entry: TitanServerOutboxEvent = {
    id: `out_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
    eventType,
    targetUrl: cfg.titanHostUrl || undefined,
    status: delivery.status,
    httpStatus: delivery.httpStatus,
    detail: delivery.detail,
    payload,
    createdAt: now,
    lastAttemptAt: now,
  };
  const outbox = readTitanJsonList<TitanServerOutboxEvent>('titan-outbox.json');
  outbox.unshift(entry);
  writeTitanJsonList('titan-outbox.json', outbox);
  return entry;
}

function normalizeTitanProposalPayload(body: Record<string, unknown>) {
  const title =
    typeof body.title === 'string' && body.title.trim().length > 0
      ? body.title.trim().slice(0, 140)
      : 'Opción técnica de Titan';
  const symbolRaw = typeof body.symbol === 'string' ? body.symbol.trim().toUpperCase() : 'BTC-USDT-SWAP';
  const symbol = /^[A-Z0-9-]{4,32}$/.test(symbolRaw) ? symbolRaw : 'BTC-USDT-SWAP';
  const tfRaw = typeof body.timeframe === 'string' ? body.timeframe.trim().toLowerCase() : '15m';
  const timeframe: '15m' | '1h' | '4h' = tfRaw === '4h' ? '4h' : tfRaw === '1h' ? '1h' : '15m';
  const analysisSummary =
    typeof body.analysisSummary === 'string' && body.analysisSummary.trim().length > 0
      ? body.analysisSummary.trim().slice(0, 600)
      : 'Setup técnico enviado desde el motor de análisis técnico de Titan.';
  const confidencePct =
    typeof body.confidencePct === 'number' && Number.isFinite(body.confidencePct)
      ? Math.max(0, Math.min(100, Math.round(body.confidencePct)))
      : undefined;

  const rawStrat =
    body.strategy && typeof body.strategy === 'object'
      ? (body.strategy as Record<string, unknown>)
      : body;

  const rawConditions = Array.isArray(rawStrat.longConditions) ? rawStrat.longConditions : [];
  if (rawConditions.length === 0) {
    throw new Error('La propuesta de Titan debe incluir al menos una regla en `longConditions`.');
  }

  const now = new Date().toISOString();
  const proposalId =
    typeof body.id === 'string' && /^[a-zA-Z0-9_-]{3,64}$/.test(body.id)
      ? body.id
      : `titan_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

  const rawCode =
    typeof rawStrat.code === 'string' && rawStrat.code.trim()
      ? rawStrat.code.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 24)
      : `TITAN_${symbol.split('-')[0] || 'SIG'}`;

  const rawRisk =
    rawStrat.riskPlan && typeof rawStrat.riskPlan === 'object'
      ? (rawStrat.riskPlan as Record<string, unknown>)
      : {};

  const stopType = rawRisk.stopType === 'pct' ? 'pct' : 'atr';
  const stopValue =
    typeof rawRisk.stopValue === 'number' && Number.isFinite(rawRisk.stopValue)
      ? Math.max(0.2, Math.min(10, rawRisk.stopValue))
      : 1.5;
  const targetMode =
    rawRisk.targetMode === 'atr' || rawRisk.targetMode === 'pct' ? rawRisk.targetMode : 'r_multiple';
  const targetValue =
    typeof rawRisk.targetValue === 'number' && Number.isFinite(rawRisk.targetValue)
      ? Math.max(0.5, Math.min(20, rawRisk.targetValue))
      : 2.0;
  const maxHoldBars =
    typeof rawRisk.maxHoldBars === 'number' && Number.isFinite(rawRisk.maxHoldBars)
      ? Math.max(4, Math.min(500, Math.round(rawRisk.maxHoldBars)))
      : 48;
  const trailingAtrMult =
    typeof rawRisk.trailingAtrMult === 'number' && Number.isFinite(rawRisk.trailingAtrMult)
      ? Math.max(0.5, Math.min(8, rawRisk.trailingAtrMult))
      : undefined;

  const strategy = {
    id: typeof rawStrat.id === 'string' && rawStrat.id.trim() ? rawStrat.id.trim().slice(0, 64) : `strat_${proposalId}`,
    code: rawCode || 'TITAN_SIG',
    name: typeof rawStrat.name === 'string' && rawStrat.name.trim() ? rawStrat.name.trim().slice(0, 120) : title,
    isCustom: true,
    origin: 'titan',
    titanProposalId: proposalId,
    category: 'Análisis Técnico Titan',
    description: analysisSummary,
    baseTimeframe: timeframe,
    timeframes: Array.isArray(rawStrat.timeframes) ? rawStrat.timeframes : [timeframe],
    directionMode:
      rawStrat.directionMode === 'long_only' || rawStrat.directionMode === 'short_only'
        ? rawStrat.directionMode
        : 'both',
    mirrorShorts: rawStrat.mirrorShorts !== false,
    longLogic: rawStrat.longLogic === 'OR' ? 'OR' : 'AND',
    longConditions: rawConditions.slice(0, 12),
    shortLogic: rawStrat.shortLogic === 'OR' ? 'OR' : 'AND',
    shortConditions: Array.isArray(rawStrat.shortConditions) ? rawStrat.shortConditions.slice(0, 12) : [],
    riskPlan: {
      stopType,
      stopValue,
      targetMode,
      targetValue,
      maxHoldBars,
      trailingAtrMult,
    },
    exitSummary:
      typeof rawStrat.exitSummary === 'string' && rawStrat.exitSummary
        ? rawStrat.exitSummary
        : `Stop ${stopValue} ${stopType === 'atr' ? 'ATR' : '%'}, objetivo ${targetValue}${
            targetMode === 'r_multiple' ? 'R' : targetMode === 'atr' ? ' ATR' : '%'
          } o ${maxHoldBars} velas`,
    rulesSummary: Array.isArray(rawStrat.rulesSummary) ? rawStrat.rulesSummary : [analysisSummary],
    params: Array.isArray(rawStrat.params) ? rawStrat.params : [],
    createdAt: now,
    updatedAt: now,
  };

  return {
    id: proposalId,
    sourceApp: 'Titan',
    title,
    symbol,
    timeframe,
    analysisSummary,
    confidencePct,
    createdAt: now,
    status: 'pending',
    strategy,
  };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '100mb' }));

  // Loopback-only CORS on /api/titan/* so sibling apps inside Titan suite on this PC can communicate safely
  app.use('/api/titan', (req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      try {
        const parsed = new URL(origin);
        if (
          parsed.hostname === 'localhost' ||
          parsed.hostname === '127.0.0.1' ||
          parsed.hostname === '::1'
        ) {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Vary', 'Origin');
          res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        }
      } catch {
        // ignore invalid origin
      }
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, localOnly: true, hostSuite: 'Titan', module: 'NautiLab' });
  });

  // Titan suite module discovery manifest
  app.get('/api/titan/manifest', (_req, res) => {
    res.json({
      protocol: 'titan-bridge-v1',
      appId: 'nautilab',
      name: 'NautiLab',
      hostApp: 'Titan',
      role: 'backtesting-cuantitativo',
      localOnly: true,
      supportedTimeframes: ['15m', '1h', '4h', '1d'],
      supportedOperators: ['gt', 'lt', 'gte', 'lte', 'crosses_above', 'crosses_below', 'rising', 'falling'],
      supportedIndicators: [
        'close', 'open', 'high', 'low', 'ema', 'sma', 'rsi',
        'macd_hist', 'macd_line', 'macd_signal', 'stoch_k', 'stoch_d',
        'adx', 'bb_upper', 'bb_middle', 'bb_lower',
        'kc_upper', 'kc_middle', 'kc_lower', 'supertrend_line', 'supertrend_dir', 'atr',
      ],
      endpoints: {
        manifest: 'GET /api/titan/manifest',
        config: 'GET|PUT /api/titan/config',
        inbox: 'GET /api/titan/inbox',
        propose: 'POST /api/titan/proposals',
        updateProposal: 'PATCH /api/titan/proposals/:id',
        deleteProposal: 'DELETE /api/titan/proposals/:id',
        results: 'GET /api/titan/results',
        publishResult: 'POST /api/titan/results',
        outbox: 'GET|DELETE /api/titan/outbox',
        flushOutbox: 'POST /api/titan/outbox/flush',
        dispatch: 'POST /api/titan/dispatch',
        handshake: 'POST /api/titan/handshake',
        exportBundle: 'GET /api/titan/export-bundle',
      },
      browserBus: {
        broadcastChannel: 'titan-ecosystem-bus',
        inboundMessageType: 'TITAN_PROPOSE_STRATEGY',
        outboundMessageType: 'NAUTILAB_BACKTEST_COMPLETED',
      },
    });
  });

  app.get('/api/titan/config', (_req, res) => {
    res.json({ config: readTitanConfig() });
  });

  app.put('/api/titan/config', (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const safeUrl = validateTitanLoopbackUrl(body.titanHostUrl ?? '');
      const prev = readTitanConfig();
      const next: TitanServerConfig = {
        titanHostUrl: safeUrl,
        mode: body.mode === 'embedded' || body.mode === 'standalone' ? body.mode : 'hybrid',
        autoPushResults:
          typeof body.autoPushResults === 'boolean' ? body.autoPushResults : prev.autoPushResults,
        autoPushStrategies:
          typeof body.autoPushStrategies === 'boolean'
            ? body.autoPushStrategies
            : prev.autoPushStrategies,
        autoPushCatalog:
          typeof body.autoPushCatalog === 'boolean' ? body.autoPushCatalog : prev.autoPushCatalog,
        updatedAt: new Date().toISOString(),
      };
      writeTitanConfig(next);
      res.json({ ok: true, config: next });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Configuración de enlace Titán no válida.',
      });
    }
  });

  app.get('/api/titan/outbox', (_req, res) => {
    const events = readTitanJsonList<TitanServerOutboxEvent>('titan-outbox.json');
    res.json({ events });
  });

  app.delete('/api/titan/outbox', (_req, res) => {
    writeTitanJsonList('titan-outbox.json', []);
    res.json({ ok: true });
  });

  app.post('/api/titan/dispatch', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const eventType = typeof body.eventType === 'string' ? body.eventType.trim() : '';
      const payload =
        body.payload && typeof body.payload === 'object'
          ? (body.payload as Record<string, unknown>)
          : {};
      const allowedEvents = new Set([
        'NAUTILAB_BACKTEST_COMPLETED',
        'NAUTILAB_STRATEGY_SYNC',
        'NAUTILAB_CATALOG_SYNC',
        'NAUTILAB_HANDSHAKE',
      ]);
      if (!allowedEvents.has(eventType)) {
        res.status(400).json({ error: 'Tipo de evento saliente hacia Titán no válido.' });
        return;
      }
      const event = await recordAndDispatchTitanEvent(eventType, payload);
      res.status(201).json({ ok: true, event });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Error enviando evento saliente hacia Titán.',
      });
    }
  });

  app.post('/api/titan/outbox/flush', async (_req, res) => {
    try {
      const cfg = readTitanConfig();
      if (!cfg.titanHostUrl) {
        res.status(400).json({
          error: 'Configura primero la URL local del receptor Titán (p.ej. http://127.0.0.1:4000/api/nautilab/webhook).',
        });
        return;
      }
      const outbox = readTitanJsonList<TitanServerOutboxEvent>('titan-outbox.json');
      let sentCount = 0;
      const now = new Date().toISOString();
      for (let i = 0; i < outbox.length; i++) {
        if (outbox[i].status === 'sent') continue;
        const delivery = await deliverEventToTitanHost(
          cfg.titanHostUrl,
          outbox[i].eventType,
          outbox[i].payload
        );
        outbox[i] = {
          ...outbox[i],
          targetUrl: cfg.titanHostUrl,
          status: delivery.status,
          httpStatus: delivery.httpStatus,
          detail: delivery.detail,
          lastAttemptAt: now,
        };
        if (delivery.status === 'sent') sentCount++;
      }
      writeTitanJsonList('titan-outbox.json', outbox);
      res.json({ ok: true, sentCount, events: outbox });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'No se pudo reintentar la bandeja de salida.',
      });
    }
  });

  app.post('/api/titan/handshake', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const cfg = readTitanConfig();
      const candidate = typeof body.titanHostUrl === 'string' ? body.titanHostUrl : cfg.titanHostUrl;
      const safeUrl = validateTitanLoopbackUrl(candidate);
      if (!safeUrl) {
        res.status(400).json({ error: 'Introduce la URL local donde escuchará Titán para probar el enlace.' });
        return;
      }
      const delivery = await deliverEventToTitanHost(safeUrl, 'NAUTILAB_HANDSHAKE', {
        appId: 'nautilab',
        role: 'backtesting-cuantitativo',
        protocol: 'titan-bridge-v1',
        localDatasets: listLocalDatasetMetas().length,
      });
      res.json({ ok: delivery.status === 'sent', ...delivery });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'No se pudo completar el handshake con Titán.',
      });
    }
  });

  app.get('/api/titan/export-bundle', (_req, res) => {
    res.json({
      protocol: 'titan-bridge-v1',
      exportedAt: new Date().toISOString(),
      module: 'NautiLab',
      hostSuite: 'Titan',
      config: readTitanConfig(),
      datasetsCatalog: listLocalDatasetMetas(),
      proposalsInbox: readTitanJsonList<Record<string, unknown>>('titan-inbox.json'),
      publishedResults: readTitanJsonList<Record<string, unknown>>('titan-results.json'),
      outboxQueue: readTitanJsonList<TitanServerOutboxEvent>('titan-outbox.json'),
    });
  });

  app.get('/api/titan/inbox', (_req, res) => {
    const proposals = readTitanJsonList<Record<string, unknown>>('titan-inbox.json');
    res.json({ proposals });
  });

  app.post('/api/titan/proposals', (req, res) => {
    try {
      const body = req.body as Record<string, unknown>;
      if (!body || typeof body !== 'object') {
        res.status(400).json({ error: 'Cuerpo JSON requerido.' });
        return;
      }
      const proposal = normalizeTitanProposalPayload(body);
      const list = readTitanJsonList<Record<string, unknown>>('titan-inbox.json').filter(
        (p) => p.id !== proposal.id
      );
      list.unshift(proposal);
      writeTitanJsonList('titan-inbox.json', list);
      res.status(201).json({ ok: true, proposal });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Propuesta de Titan inválida.',
      });
    }
  });

  app.patch('/api/titan/proposals/:id', (req, res) => {
    const id = sanitizeFilename(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID de propuesta inválido.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const list = readTitanJsonList<Record<string, unknown>>('titan-inbox.json');
    const idx = list.findIndex((p) => p.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Propuesta no encontrada.' });
      return;
    }
    list[idx] = {
      ...list[idx],
      status: body.status === 'pending' ? 'pending' : 'tested',
      lastRunVerdict: typeof body.lastRunVerdict === 'string' ? body.lastRunVerdict : list[idx].lastRunVerdict,
      lastRunId: typeof body.lastRunId === 'string' ? body.lastRunId : list[idx].lastRunId,
    };
    writeTitanJsonList('titan-inbox.json', list);
    res.json({ ok: true, proposal: list[idx] });
  });

  app.delete('/api/titan/proposals/:id', (req, res) => {
    const id = sanitizeFilename(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'ID inválido.' });
      return;
    }
    const list = readTitanJsonList<Record<string, unknown>>('titan-inbox.json').filter(
      (p) => p.id !== id
    );
    writeTitanJsonList('titan-inbox.json', list);
    res.json({ ok: true });
  });

  app.get('/api/titan/results', (_req, res) => {
    const results = readTitanJsonList<Record<string, unknown>>('titan-results.json');
    res.json({ results });
  });

  app.post('/api/titan/results', async (req, res) => {
    try {
      const body = req.body as Record<string, unknown>;
      if (!body || typeof body.runId !== 'string' || typeof body.verdict !== 'string') {
        res.status(400).json({ error: 'Payload de resultado Titan incompleto.' });
        return;
      }
      const entry = {
        id: typeof body.id === 'string' ? body.id : `res_${Date.now()}`,
        proposalId: typeof body.proposalId === 'string' ? body.proposalId : undefined,
        runId: body.runId,
        strategyCode: String(body.strategyCode || ''),
        strategyName: String(body.strategyName || ''),
        market: String(body.market || ''),
        timeframe: String(body.timeframe || '15m'),
        verdict: body.verdict,
        verdictReason: String(body.verdictReason || ''),
        expectancyR: Number(body.expectancyR || 0),
        ci95LowerR: typeof body.ci95LowerR === 'number' ? body.ci95LowerR : undefined,
        profitFactor: Number(body.profitFactor || 0),
        maxDrawdownPct: Number(body.maxDrawdownPct || 0),
        netUsdt: Number(body.netUsdt || 0),
        totalTrades: Number(body.totalTrades || 0),
        winRatePct: Number(body.winRatePct || 0),
        randomPercentile:
          typeof body.randomPercentile === 'number' ? body.randomPercentile : undefined,
        positiveWfRatio:
          typeof body.positiveWfRatio === 'number' ? body.positiveWfRatio : undefined,
        stabilityPassRatio:
          typeof body.stabilityPassRatio === 'number' ? body.stabilityPassRatio : undefined,
        criteriaPassedCount:
          typeof body.criteriaPassedCount === 'number' ? body.criteriaPassedCount : undefined,
        equitySummary: Array.isArray(body.equitySummary) ? body.equitySummary.slice(0, 60) : undefined,
        dataHash: String(body.dataHash || ''),
        completedAt: typeof body.completedAt === 'string' ? body.completedAt : new Date().toISOString(),
      };
      const results = readTitanJsonList<Record<string, unknown>>('titan-results.json').filter(
        (r) => r.runId !== entry.runId
      );
      results.unshift(entry);
      writeTitanJsonList('titan-results.json', results);

      if (entry.proposalId) {
        const inbox = readTitanJsonList<Record<string, unknown>>('titan-inbox.json');
        const idx = inbox.findIndex((p) => p.id === entry.proposalId);
        if (idx >= 0) {
          inbox[idx] = {
            ...inbox[idx],
            status: 'tested',
            lastRunVerdict: entry.verdict,
            lastRunId: entry.runId,
          };
          writeTitanJsonList('titan-inbox.json', inbox);
        }
      }

      const cfg = readTitanConfig();
      if (cfg.autoPushResults) {
        await recordAndDispatchTitanEvent('NAUTILAB_BACKTEST_COMPLETED', entry);
      }

      res.status(201).json({ ok: true, result: entry });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Error guardando resultado para Titan.',
      });
    }
  });

  // List datasets saved locally inside ./local-data
  app.get('/api/local-data/files', (_req, res) => {
    try {
      res.json({ directory: 'local-data', files: listLocalDatasetMetas() });
    } catch (err) {
      res.status(500).json({
        error: 'No se pudo listar la carpeta local-data',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Save a DatasetRecord into ./local-data as compressed .nautilab.json.gz + .meta.json
  app.post('/api/local-data/save', (req, res) => {
    try {
      const body = req.body as { filename?: string; dataset?: Record<string, unknown> };
      if (!body || !body.dataset || !Array.isArray(body.dataset.candles)) {
        res.status(400).json({ error: 'Payload de dataset inválido.' });
        return;
      }
      const meta = writeDatasetToLocalDir(body.dataset, body.filename);
      res.json({ ok: true, file: meta });
    } catch (err) {
      res.status(500).json({
        error: 'No se pudo guardar el archivo local',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Read or download a saved dataset file from ./local-data
  app.get('/api/local-data/file/:filename', (req, res) => {
    try {
      const filename = sanitizeFilename(req.params.filename);
      if (!filename) {
        res.status(400).json({ error: 'Nombre de archivo no válido.' });
        return;
      }
      const filePath = path.join(LOCAL_DATA_DIR, filename);
      if (!fs.existsSync(filePath)) {
        res.status(404).json({ error: 'Archivo no encontrado en local-data.' });
        return;
      }
      const rawBuf = fs.readFileSync(filePath);
      if (req.query.raw === '1') {
        res.setHeader('Content-Type', filename.endsWith('.gz') ? 'application/gzip' : 'application/json');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(rawBuf);
        return;
      }
      const jsonStr = filename.endsWith('.gz') ? zlib.gunzipSync(rawBuf).toString('utf8') : rawBuf.toString('utf8');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.send(jsonStr);
    } catch (err) {
      res.status(500).json({
        error: 'No se pudo leer el archivo local',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Delete a saved dataset file from ./local-data
  app.delete('/api/local-data/file/:filename', (req, res) => {
    try {
      const filename = sanitizeFilename(req.params.filename);
      if (!filename) {
        res.status(400).json({ error: 'Nombre de archivo no válido.' });
        return;
      }
      const filePath = path.join(LOCAL_DATA_DIR, filename);
      const metaPath = path.join(LOCAL_DATA_DIR, `${filename}.meta.json`);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({
        error: 'No se pudo eliminar el archivo local',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Streamed 5-year historical download (candles + funding) persisted directly to ./local-data
  app.get('/api/okx/download-5y', async (req, res) => {
    const abortController = new AbortController();
    let streamFinished = false;
    res.on('close', () => {
      if (!streamFinished) {
        abortController.abort();
      }
    });

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');

    const sendEvent = (payload: Record<string, unknown>) => {
      if (!abortController.signal.aborted && !res.writableEnded) {
        res.write(JSON.stringify(payload) + '\n');
      }
    };

    try {
      const host = sanitizeOkxHost(req.query.domain);
      const instId = normalizeOkxSwapInstId(req.query.instId);
      const rawBar = typeof req.query.bar === 'string' ? req.query.bar.trim() : '1H';
      const okxBar =
        rawBar === '15m' ? '15m' : rawBar === '4h' || rawBar === '4H' ? '4H' : '1H';
      const nautilabTf: '15m' | '1h' | '4h' =
        okxBar === '15m' ? '15m' : okxBar === '4H' ? '4h' : '1h';
      const barSec = okxBar === '15m' ? 900 : okxBar === '4H' ? 14400 : 3600;
      const years = Math.max(1, Math.min(5, Number(req.query.years) || 5));
      const fillMissingFunding = req.query.fillMissingFunding === 'true';

      sendEvent({
        type: 'progress',
        phase: 'init',
        pct: 2,
        bars: 0,
        fundingPoints: 0,
        message: `Consultando especificaciones de ${instId} en ${host}...`,
      });

      const instUrl = `https://${host}/api/v5/public/instruments?instType=SWAP&instId=${encodeURIComponent(instId)}`;
      const instJson = (await fetchJsonWithRetry(instUrl, 4, abortController.signal)) as {
        code?: string;
        msg?: string;
        data?: Array<Record<string, string>>;
      };
      const rawSpec = instJson.data?.[0];
      if (!rawSpec) {
        throw new Error(
          `El contrato perpetuo "${instId}" no está disponible en OKX (${host}). Usa un símbolo válido como BTC-USDT-SWAP, ETH-USDT-SWAP o ADA-USDT-SWAP.`
        );
      }
      const listTimeMs = rawSpec.listTime ? Number(rawSpec.listTime) : 0;
      const instFamily = rawSpec.instFamily || instId.replace(/-SWAP$/, '');
      const spec = {
        instId,
        baseSymbol: instId.split('-')[0] || instId,
        ctVal: Number(rawSpec.ctVal) || 0.01,
        tickSize: Number(rawSpec.tickSz) || 0.1,
        lotSize: Number(rawSpec.lotSz) || 1,
        listingDate: listTimeMs > 0 ? new Date(listTimeMs).toISOString().slice(0, 10) : '2019-11-12',
        fetchedAt: new Date().toISOString().slice(0, 10),
      };

      const nowMs = Date.now();
      const targetStartMs = Math.floor(nowMs - years * 365.25 * 86400 * 1000);
      const effectiveTargetMs = listTimeMs > 0 ? Math.max(targetStartMs, listTimeMs) : targetStartMs;
      const totalSpanMs = Math.max(barSec * 1000, nowMs - effectiveTargetMs);

      const candleMap = new Map<number, ServerCandle>();
      let afterCursor = '';
      let page = 0;
      const maxPages = okxBar === '15m' ? 800 : okxBar === '1H' ? 250 : 100;

      while (page < maxPages && !abortController.signal.aborted) {
        const afterParam = afterCursor ? `&after=${encodeURIComponent(afterCursor)}` : '';
        const url = `https://${host}/api/v5/market/history-candles?instId=${encodeURIComponent(
          instId
        )}&bar=${encodeURIComponent(okxBar)}&limit=300${afterParam}`;
        const payload = (await fetchJsonWithRetry(url, 4, abortController.signal)) as {
          code?: string;
          msg?: string;
          data?: string[][];
        };
        if (payload.code && payload.code !== '0') {
          throw new Error(`OKX (${payload.code}): ${payload.msg || 'Error en history-candles'}`);
        }
        const rows = payload.data || [];
        if (rows.length === 0) break;

        let oldestMsInPage = Number.POSITIVE_INFINITY;
        for (const row of rows) {
          if (!Array.isArray(row) || row[8] !== '1') continue;
          const openMs = Number(row[0]);
          if (!Number.isFinite(openMs)) continue;
          if (openMs < oldestMsInPage) oldestMsInPage = openMs;
          if (openMs < targetStartMs) continue;
          const open = Number(row[1]);
          const high = Number(row[2]);
          const low = Number(row[3]);
          const close = Number(row[4]);
          const volume = Number(row[5] ?? 0);
          if (
            Number.isFinite(open) &&
            Number.isFinite(high) &&
            Number.isFinite(low) &&
            Number.isFinite(close) &&
            open > 0
          ) {
            candleMap.set(Math.floor(openMs / 1000) + barSec, {
              time: Math.floor(openMs / 1000) + barSec,
              open,
              high,
              low,
              close,
              volume: Number.isFinite(volume) ? volume : 0,
              confirm: true,
            });
          }
        }

        const rawLastTs = rows[rows.length - 1]?.[0];
        if (!rawLastTs || rawLastTs === afterCursor) break;
        afterCursor = rawLastTs;
        page++;

        const reachedMs = Math.max(effectiveTargetMs, Math.min(nowMs, Number(rawLastTs)));
        const spanPct = Math.min(1, Math.max(0, (nowMs - reachedMs) / totalSpanMs));
        const pct = Math.round(5 + spanPct * 70);
        const oldestIso = new Date(Number(rawLastTs)).toISOString().slice(0, 10);

        if (page === 1 || page % 2 === 0 || Number(rawLastTs) <= effectiveTargetMs) {
          sendEvent({
            type: 'progress',
            phase: 'candles',
            pct,
            bars: candleMap.size,
            fundingPoints: 0,
            oldestIso,
            message: `Velas ${okxBar}: ${candleMap.size.toLocaleString('es-ES')} descargadas (hasta ${oldestIso})...`,
          });
        }

        if (Number(rawLastTs) <= targetStartMs) break;
        await sleep(110, abortController.signal);
      }

      if (abortController.signal.aborted) {
        streamFinished = true;
        res.end();
        return;
      }

      const candles = Array.from(candleMap.values()).sort((a, b) => a.time - b.time);
      if (candles.length === 0) {
        throw new Error(`OKX no devolvió velas cerradas para ${instId} (${okxBar}).`);
      }

      // Download funding rates: recent history API + monthly module=3 ZIP archives in <=8-month chunks
      const fundingMap = new Map<number, number>();
      sendEvent({
        type: 'progress',
        phase: 'funding',
        pct: 77,
        bars: candles.length,
        fundingPoints: 0,
        oldestIso: new Date(candles[0].time * 1000).toISOString().slice(0, 10),
        message: `Descargando liquidaciones recientes de funding (${instId})...`,
      });

      let fundingAfter = '';
      for (let fPage = 0; fPage < 6 && !abortController.signal.aborted; fPage++) {
        const fUrl = `https://${host}/api/v5/public/funding-rate-history?instId=${encodeURIComponent(
          instId
        )}&limit=100${fundingAfter ? `&after=${encodeURIComponent(fundingAfter)}` : ''}`;
        const fJson = (await fetchJsonWithRetry(fUrl, 3, abortController.signal)) as {
          data?: Array<{ fundingTime: string; fundingRate: string }>;
        };
        const rows = fJson.data || [];
        if (rows.length === 0) break;
        for (const r of rows) {
          const t = Math.floor(Number(r.fundingTime) / 1000);
          const rate = Number(r.fundingRate);
          if (Number.isFinite(t) && Number.isFinite(rate)) fundingMap.set(t, rate);
        }
        const nextAfter = rows[rows.length - 1]?.fundingTime;
        if (!nextAfter || nextAfter === fundingAfter) break;
        fundingAfter = nextAfter;
        await sleep(110, abortController.signal);
      }

      // Collect monthly ZIP URLs in 8-month windows (OKX requires instFamilyList and rejects spans >10 months with 50077)
      const zipUrls = new Set<string>();
      const eightMonthsMs = 240 * 86400 * 1000;
      const fundingBeginMs = candles[0].time * 1000;
      const totalChunks = Math.max(1, Math.ceil((nowMs - fundingBeginMs) / eightMonthsMs));
      let chunkIdx = 0;
      for (let chunkEnd = nowMs; chunkEnd > fundingBeginMs && !abortController.signal.aborted; chunkEnd -= eightMonthsMs) {
        const chunkBegin = Math.max(fundingBeginMs, chunkEnd - eightMonthsMs);
        chunkIdx++;
        const histUrl = `https://${host}/api/v5/public/market-data-history?module=3&instType=SWAP&instFamilyList=${encodeURIComponent(
          instFamily
        )}&dateAggrType=monthly&begin=${Math.floor(chunkBegin)}&end=${Math.floor(chunkEnd)}`;
        try {
          const histJson = (await fetchJsonWithRetry(histUrl, 5, abortController.signal)) as {
            data?: Array<{ details?: Array<{ groupDetails?: Array<{ url?: string }> }> }>;
          };
          for (const item of histJson.data || []) {
            for (const d of item.details || []) {
              for (const g of d.groupDetails || []) {
                if (g.url) zipUrls.add(g.url);
              }
            }
          }
        } catch {
          // continue other chunks gracefully
        }
        sendEvent({
          type: 'progress',
          phase: 'funding',
          pct: Math.min(82, Math.round(77 + (chunkIdx / totalChunks) * 5)),
          bars: candles.length,
          fundingPoints: fundingMap.size,
          oldestIso: new Date(candles[0].time * 1000).toISOString().slice(0, 10),
          message: `Indexando archivos mensuales ZIP de funding (${chunkIdx}/${totalChunks}): ${zipUrls.size} meses encontrados...`,
        });
        await sleep(480, abortController.signal);
      }

      const zipList = Array.from(zipUrls);
      for (let idx = 0; idx < zipList.length && !abortController.signal.aborted; idx++) {
        const zipUrl = zipList[idx];
        try {
          const parsedZipUrl = new URL(zipUrl);
          if (parsedZipUrl.protocol !== 'https:' || !ALLOWED_ZIP_HOSTS.has(parsedZipUrl.hostname.toLowerCase())) {
            continue;
          }
          const zipBuf = await fetchBufferWithRetry(zipUrl, 3, abortController.signal);
          const zip = await JSZip.loadAsync(zipBuf);
          for (const entry of Object.values(zip.files)) {
            if (entry.dir || !entry.name.toLowerCase().endsWith('.csv')) continue;
            const csvText = await entry.async('string');
            const pts = parseFundingCsvServer(csvText, instId);
            for (const p of pts) {
              if (p.time >= candles[0].time - 28800 && p.time <= candles[candles.length - 1].time + 28800) {
                fundingMap.set(p.time, p.rate);
              }
            }
          }
        } catch {
          // skip failed monthly zip while preserving audit status
        }
        const pct = Math.round(80 + ((idx + 1) / Math.max(1, zipList.length)) * 14);
        sendEvent({
          type: 'progress',
          phase: 'funding',
          pct,
          bars: candles.length,
          fundingPoints: fundingMap.size,
          oldestIso: new Date(candles[0].time * 1000).toISOString().slice(0, 10),
          message: `Archivos mensuales ZIP de funding (${idx + 1}/${zipList.length}): ${fundingMap.size.toLocaleString('es-ES')} registros...`,
        });
      }

      if (abortController.signal.aborted) {
        streamFinished = true;
        res.end();
        return;
      }

      let backfilledFundingPoints = 0;
      if (fillMissingFunding) {
        const startSlot = Math.ceil(candles[0].time / 28800) * 28800;
        const endSlot = candles[candles.length - 1].time;
        const existingTimes = Array.from(fundingMap.keys()).sort((a, b) => a - b);
        let ptr = 0;
        for (let slot = startSlot; slot <= endSlot; slot += 28800) {
          while (ptr < existingTimes.length && existingTimes[ptr] < slot - 14400) ptr++;
          const hasMatch =
            ptr < existingTimes.length && Math.abs(existingTimes[ptr] - slot) <= 14400;
          if (!hasMatch) {
            fundingMap.set(slot, 0.0001);
            backfilledFundingPoints++;
          }
        }
      }

      const funding = Array.from(fundingMap.entries())
        .map(([time, rate]) => ({ time, rate }))
        .sort((a, b) => a.time - b.time);

      const sha256 = crypto
        .createHash('sha256')
        .update(`${instId}:${candles.length}:${candles[0].time}:${candles[candles.length - 1].time}`)
        .digest('hex')
        .slice(0, 16);

      const quality = auditQualityServer(candles, funding, nautilabTf, 'OKX API Pública', sha256);

      const dataset: Record<string, unknown> = {
        id: `okx5y_${instId}_${nautilabTf}`,
        market: instId,
        label: `${instId} · Histórico ${years}A (${nautilabTf})`,
        timeframe: nautilabTf,
        spec,
        candles,
        funding,
        quality,
        startTime: candles[0].time,
        endTime: candles[candles.length - 1].time,
        updatedAt: new Date().toISOString(),
      };

      sendEvent({
        type: 'progress',
        phase: 'saving',
        pct: 97,
        bars: candles.length,
        fundingPoints: funding.length,
        oldestIso: new Date(candles[0].time * 1000).toISOString().slice(0, 10),
        message: 'Comprimiendo y guardando archivo local en local-data/...',
      });

      const filename = `${instId}_${nautilabTf}_${years}y.nautilab.json.gz`;
      const meta = writeDatasetToLocalDir(dataset, filename);

      sendEvent({
        type: 'done',
        file: meta,
        summary: {
          totalBars: candles.length,
          fundingPoints: funding.length,
          fundingBlocked: quality.fundingBlocked,
          missingFundingIntervals: quality.missingFundingIntervals,
          backfilledFundingPoints,
          startTime: candles[0].time,
          endTime: candles[candles.length - 1].time,
          timeframe: nautilabTf,
        },
      });
    } catch (err) {
      if (!abortController.signal.aborted) {
        sendEvent({
          type: 'error',
          error: err instanceof Error ? err.message : 'Error descargando histórico de 5 años desde OKX.',
        });
      }
    } finally {
      streamFinished = true;
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Public OKX instrument specification proxy (no API keys required)
  app.get('/api/okx/instruments', async (req, res) => {
    try {
      const host = sanitizeOkxHost(req.query.domain);
      const instId = typeof req.query.instId === 'string' ? req.query.instId : 'BTC-USDT-SWAP';
      const url = `https://${host}/api/v5/public/instruments?instType=SWAP&instId=${encodeURIComponent(instId)}`;
      const data = await fetchJsonWithRetry(url);
      res.json(data);
    } catch (err) {
      res.status(502).json({
        error: 'No se pudo consultar la API pública de OKX',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Public OKX historical closed candles proxy (confirm === '1')
  app.get('/api/okx/candles', async (req, res) => {
    try {
      const host = sanitizeOkxHost(req.query.domain);
      const instId = typeof req.query.instId === 'string' ? req.query.instId : 'BTC-USDT-SWAP';
      const rawBar = typeof req.query.bar === 'string' ? req.query.bar : '15m';
      const bar = rawBar === '1h' ? '1H' : rawBar === '4h' ? '4H' : rawBar;
      const after = typeof req.query.after === 'string' ? `&after=${encodeURIComponent(req.query.after)}` : '';
      const before = typeof req.query.before === 'string' ? `&before=${encodeURIComponent(req.query.before)}` : '';
      const limit = typeof req.query.limit === 'string' ? req.query.limit : '100';
      const url = `https://${host}/api/v5/market/history-candles?instId=${encodeURIComponent(instId)}&bar=${encodeURIComponent(bar)}&limit=${encodeURIComponent(limit)}${after}${before}`;
      const payload = (await fetchJsonWithRetry(url)) as { code?: string; msg?: string; data?: string[][] };
      if (payload && Array.isArray(payload.data)) {
        // Filter strictly closed candles (confirm === '1')
        payload.data = payload.data.filter((row) => Array.isArray(row) && row[8] === '1');
      }
      res.json(payload);
    } catch (err) {
      res.status(502).json({
        error: 'No se pudo descargar velas públicas de OKX',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Public OKX funding rate history proxy
  app.get('/api/okx/funding', async (req, res) => {
    try {
      const host = sanitizeOkxHost(req.query.domain);
      const instId = typeof req.query.instId === 'string' ? req.query.instId : 'BTC-USDT-SWAP';
      const after = typeof req.query.after === 'string' ? `&after=${encodeURIComponent(req.query.after)}` : '';
      const limit = typeof req.query.limit === 'string' ? req.query.limit : '100';
      const url = `https://${host}/api/v5/public/funding-rate-history?instId=${encodeURIComponent(instId)}&limit=${encodeURIComponent(limit)}${after}`;
      const data = await fetchJsonWithRetry(url);
      res.json(data);
    } catch (err) {
      res.status(502).json({
        error: 'No se pudo descargar funding histórico de OKX',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // List all live OKX USDT perpetual swap instruments (cached 10 minutes)
  app.get('/api/okx/swap-markets', async (req, res) => {
    try {
      const host = sanitizeOkxHost(req.query.domain);
      const cached = swapMarketsCache.get(host);
      if (cached && Date.now() - cached.fetchedAt < 10 * 60 * 1000) {
        res.json({ markets: cached.markets });
        return;
      }
      const url = `https://${host}/api/v5/public/instruments?instType=SWAP`;
      const payload = (await fetchJsonWithRetry(url, 4)) as {
        data?: Array<Record<string, string>>;
      };
      const priority = new Map<string, number>([
        ['BTC-USDT-SWAP', 0],
        ['ETH-USDT-SWAP', 1],
        ['SOL-USDT-SWAP', 2],
        ['XRP-USDT-SWAP', 3],
        ['DOGE-USDT-SWAP', 4],
        ['ADA-USDT-SWAP', 5],
        ['AVAX-USDT-SWAP', 6],
        ['SUI-USDT-SWAP', 7],
        ['LINK-USDT-SWAP', 8],
        ['ONDO-USDT-SWAP', 9],
        ['TRX-USDT-SWAP', 10],
      ]);
      const todayIso = new Date().toISOString().slice(0, 10);
      const markets = (payload.data || [])
        .filter((x) => x.settleCcy === 'USDT' && x.state === 'live' && typeof x.instId === 'string')
        .map((x) => {
          const listMs = x.listTime ? Number(x.listTime) : 0;
          return {
            instId: x.instId,
            baseSymbol: x.ctValCcy || x.instId.split('-')[0] || x.instId,
            ctVal: Number(x.ctVal) || 1,
            tickSize: Number(x.tickSz) || 0.01,
            lotSize: Number(x.lotSz) || 1,
            listingDate: listMs > 0 ? new Date(listMs).toISOString().slice(0, 10) : '2020-01-01',
            fetchedAt: todayIso,
          };
        })
        .sort((a, b) => {
          const pa = priority.get(a.instId) ?? 9999;
          const pb = priority.get(b.instId) ?? 9999;
          if (pa !== pb) return pa - pb;
          return a.instId.localeCompare(b.instId);
        });
      swapMarketsCache.set(host, { fetchedAt: Date.now(), markets });
      res.json({ markets });
    } catch (err) {
      res.status(502).json({
        error: 'No se pudo listar contratos SWAP de OKX',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Public OKX monthly archive index (module=3 -> monthly funding ZIPs since 2022)
  app.get('/api/okx/market-data-history', async (req, res) => {
    try {
      const host = sanitizeOkxHost(req.query.domain);
      const instId = normalizeOkxSwapInstId(req.query.instId);
      const instFamily = instId.replace(/-SWAP$/, '');
      const begin = typeof req.query.begin === 'string' ? req.query.begin : String(Date.now() - 240 * 86400 * 1000);
      const end = typeof req.query.end === 'string' ? req.query.end : String(Date.now());
      const url = `https://${host}/api/v5/public/market-data-history?module=3&instType=SWAP&instFamilyList=${encodeURIComponent(instFamily)}&dateAggrType=monthly&begin=${encodeURIComponent(begin)}&end=${encodeURIComponent(end)}`;
      const data = await fetchJsonWithRetry(url, 5);
      res.json(data);
    } catch (err) {
      res.status(502).json({
        error: 'No se pudo consultar el archivo histórico mensual de OKX',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Proxy monthly OKX ZIP binary strictly from official OKX CDN hosts
  app.get('/api/okx/proxy-zip', async (req, res) => {
    try {
      const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' || !ALLOWED_ZIP_HOSTS.has(parsed.hostname.toLowerCase())) {
        res.status(400).json({ error: 'URL de archivo ZIP no permitida.' });
        return;
      }
      const resp = await fetch(parsed.toString(), {
        headers: { 'User-Agent': 'NautiLab/1.0' },
      });
      if (!resp.ok) {
        res.status(resp.status).json({ error: `OKX CDN respondió HTTP ${resp.status}` });
        return;
      }
      const arrBuf = await resp.arrayBuffer();
      res.setHeader('Content-Type', 'application/zip');
      res.send(Buffer.from(arrBuf));
    } catch (err) {
      res.status(502).json({
        error: 'Error al descargar archivo ZIP de OKX',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });

  const httpServer = http.createServer(app);

  const distPath = path.resolve(__dirname, 'dist');
  const isProd = process.env.NODE_ENV === 'production' && fs.existsSync(distPath);

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });

    // HMR is disabled in this environment; serve /@vite/client with a safe no-op transport
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result) return next();
        const noopTransport =
          'const transport = { async connect() {}, async disconnect() {}, async send() {}, async invoke() { return undefined; } };';
        const patched = result.code.replace(
          /const transport = normalizeModuleRunnerTransport\(\(\(\) => \{[\s\S]*?\}\)\(\)\);/,
          noopTransport
        );
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(patched);
      } catch {
        next();
      }
    });

    app.use(vite.middlewares);
  } else {
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  httpServer.listen(port, host, () => {
    console.log(`NautiLab local server listening on http://${host}:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start NautiLab server:', err);
  process.exit(1);
});
