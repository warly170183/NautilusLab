import { isSyntheticOrContaminatedRun } from '../data/dataIntegrity';
import { CURRENT_ENGINE_VERSION, isLegacyEngineRun } from '../engine/backtestEngine';
import { buildCustomStrategyMeta } from '../engine/customStrategyEngine';
import type {
  BacktestRun,
  CustomStrategyDefinition,
  DatasetRecord,
  TitanBacktestResultPayload,
  TitanBridgeConfig,
  TitanOutboxEvent,
  TitanProposal,
} from '../types/nautilab';

export const TITAN_BROADCAST_CHANNEL = 'titan-ecosystem-bus';

export interface TitanProposalInput {
  id?: string;
  title: string;
  symbol: string;
  timeframe: '15m' | '1h' | '4h';
  analysisSummary: string;
  confidencePct?: number;
  strategy: CustomStrategyDefinition;
}

export async function fetchTitanInbox(): Promise<TitanProposal[]> {
  try {
    const res = await fetch('/api/titan/inbox');
    if (!res.ok) return [];
    const data = (await res.json()) as { proposals?: TitanProposal[] };
    return (data.proposals ?? []).map((p) => ({
      ...p,
      strategy: buildCustomStrategyMeta(p.strategy),
    }));
  } catch {
    return [];
  }
}

export async function submitTitanProposal(input: TitanProposalInput): Promise<TitanProposal> {
  const normalizedStrategy = buildCustomStrategyMeta({
    ...input.strategy,
    origin: 'titan',
    isCustom: true,
  });
  const res = await fetch('/api/titan/proposals', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...input,
      strategy: normalizedStrategy,
    }),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || 'No se pudo registrar la opción de Titan.');
  }
  const json = (await res.json()) as { proposal: TitanProposal };
  const proposal = {
    ...json.proposal,
    strategy: buildCustomStrategyMeta(json.proposal.strategy),
  };

  broadcastTitanMessage({
    type: 'TITAN_PROPOSAL_QUEUED',
    proposal,
  });

  return proposal;
}

export async function deleteTitanProposal(id: string): Promise<void> {
  const res = await fetch(`/api/titan/proposals/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    throw new Error('No se pudo eliminar la propuesta de Titan.');
  }
}

export async function fetchTitanResults(): Promise<TitanBacktestResultPayload[]> {
  try {
    const res = await fetch('/api/titan/results');
    if (!res.ok) return [];
    const data = (await res.json()) as { results?: TitanBacktestResultPayload[] };
    return data.results ?? [];
  } catch {
    return [];
  }
}

export async function fetchTitanConfig(): Promise<TitanBridgeConfig> {
  try {
    const res = await fetch('/api/titan/config');
    if (!res.ok) {
      return {
        titanHostUrl: '',
        mode: 'hybrid',
        autoPushResults: true,
        autoPushStrategies: true,
        autoPushCatalog: false,
        updatedAt: new Date().toISOString(),
      };
    }
    const data = (await res.json()) as { config: TitanBridgeConfig };
    return data.config;
  } catch {
    return {
      titanHostUrl: '',
      mode: 'hybrid',
      autoPushResults: true,
      autoPushStrategies: true,
      autoPushCatalog: false,
      updatedAt: new Date().toISOString(),
    };
  }
}

export async function saveTitanConfig(
  patch: Partial<TitanBridgeConfig>
): Promise<TitanBridgeConfig> {
  const res = await fetch('/api/titan/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || 'No se pudo guardar la configuración de Titán.');
  }
  const json = (await res.json()) as { config: TitanBridgeConfig };
  broadcastTitanMessage({ type: 'NAUTILAB_CONFIG_UPDATED', config: json.config });
  return json.config;
}

export async function fetchTitanOutbox(): Promise<TitanOutboxEvent[]> {
  try {
    const res = await fetch('/api/titan/outbox');
    if (!res.ok) return [];
    const json = (await res.json()) as { events?: TitanOutboxEvent[] };
    return json.events ?? [];
  } catch {
    return [];
  }
}

export async function clearTitanOutbox(): Promise<void> {
  await fetch('/api/titan/outbox', { method: 'DELETE' });
}

export async function flushTitanOutbox(): Promise<{
  sentCount: number;
  events: TitanOutboxEvent[];
}> {
  const res = await fetch('/api/titan/outbox/flush', { method: 'POST' });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || 'No se pudo reintentar la bandeja de salida hacia Titán.');
  }
  return (await res.json()) as { sentCount: number; events: TitanOutboxEvent[] };
}

export async function runTitanHandshake(
  titanHostUrl?: string
): Promise<{ ok: boolean; status: string; detail: string; httpStatus?: number }> {
  const res = await fetch('/api/titan/handshake', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ titanHostUrl }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    status?: string;
    detail?: string;
    httpStatus?: number;
    error?: string;
  };
  if (!res.ok && !json.detail) {
    throw new Error(json.error || 'Error probando conexión con Titán.');
  }
  return {
    ok: Boolean(json.ok),
    status: json.status || (json.ok ? 'sent' : 'queued'),
    detail: json.detail || json.error || 'Sin respuesta del receptor local Titán.',
    httpStatus: json.httpStatus,
  };
}

export async function dispatchTitanEvent(
  eventType: TitanOutboxEvent['eventType'],
  payload: Record<string, unknown>
): Promise<TitanOutboxEvent | null> {
  broadcastTitanMessage({
    type: eventType,
    payload,
  });
  try {
    const res = await fetch('/api/titan/dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventType, payload }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { event?: TitanOutboxEvent };
    return json.event ?? null;
  } catch {
    return null;
  }
}

export async function syncStrategyToTitan(
  strategy: CustomStrategyDefinition
): Promise<TitanOutboxEvent | null> {
  return dispatchTitanEvent('NAUTILAB_STRATEGY_SYNC', {
    strategyId: strategy.id,
    code: strategy.code,
    name: strategy.name,
    category: strategy.category,
    baseTimeframe: strategy.baseTimeframe,
    timeframes: strategy.timeframes,
    rulesSummary: strategy.rulesSummary,
    exitSummary: strategy.exitSummary,
    origin: strategy.origin,
    updatedAt: strategy.updatedAt,
  });
}

export async function syncCatalogToTitan(
  datasets: DatasetRecord[],
  customStrategies: CustomStrategyDefinition[],
  runs: BacktestRun[]
): Promise<TitanOutboxEvent | null> {
  return dispatchTitanEvent('NAUTILAB_CATALOG_SYNC', {
    datasetsCount: datasets.length,
    datasets: datasets.map((d) => ({
      id: d.id,
      market: d.market,
      timeframe: d.timeframe,
      bars: d.candles.length,
      startTime: d.startTime,
      endTime: d.endTime,
      fundingBlocked: d.quality.fundingBlocked,
      sha256: d.quality.sha256,
    })),
    customStrategiesCount: customStrategies.length,
    customStrategies: customStrategies.map((s) => ({
      id: s.id,
      code: s.code,
      name: s.name,
      baseTimeframe: s.baseTimeframe,
      origin: s.origin,
    })),
    recentRunsCount: runs.length,
    syncedAt: new Date().toISOString(),
  });
}

export async function fetchTitanBundleJson(): Promise<Record<string, unknown>> {
  const res = await fetch('/api/titan/export-bundle');
  if (!res.ok) {
    throw new Error('No se pudo generar el paquete de sincronización con Titán.');
  }
  return (await res.json()) as Record<string, unknown>;
}

function downsampleEquity(
  curve: BacktestRun['equityCurve'],
  maxPoints = 40
): Array<{ time: number; equity: number; drawdownPct: number }> {
  if (!curve || curve.length === 0) return [];
  if (curve.length <= maxPoints) {
    return curve.map((p) => ({
      time: p.time,
      equity: Number(p.equity.toFixed(2)),
      drawdownPct: Number(p.drawdownPct.toFixed(2)),
    }));
  }
  const out: Array<{ time: number; equity: number; drawdownPct: number }> = [];
  const step = (curve.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    const p = curve[Math.round(i * step)];
    out.push({
      time: p.time,
      equity: Number(p.equity.toFixed(2)),
      drawdownPct: Number(p.drawdownPct.toFixed(2)),
    });
  }
  return out;
}

export function buildTitanBacktestPayload(
  run: BacktestRun,
  strategyName: string,
  timeframe: string,
  dataSource?: string
): TitanBacktestResultPayload | null {
  const resolvedSource = dataSource ?? run.dataSource;
  if (
    isLegacyEngineRun(run) ||
    isSyntheticOrContaminatedRun(run) ||
    resolvedSource === 'Archivo Local Semilla'
  ) {
    return null;
  }

  const heatmap = run.neighborHeatmap ?? [];
  const stabilityPositives = heatmap.filter((c) => c.expectancyR > 0).length;
  const stabilityRatio = heatmap.length > 0 ? stabilityPositives / heatmap.length : undefined;

  const wfWindows = run.walkForwardWindows ?? [];
  const positiveWfRatio =
    wfWindows.length > 0
      ? wfWindows.filter((w) => w.positive).length / wfWindows.length
      : undefined;

  const passedCount = run.criteria.filter((c) => c.passed).length;
  const estimatedPoints = run.estimatedFundingInOos ?? run.estimatedFundingInPeriod ?? 0;
  const hasEstimatedFunding = estimatedPoints > 0;

  let verdict = run.verdict;
  let verdictReason = run.verdictReason;
  if (verdict === 'Candidata a demo' && run.finalTestContaminated) {
    verdict = 'Descartada';
    verdictReason = 'Prueba final contaminada: bloqueada para Titán.';
  } else if (verdict === 'Candidata a demo' && hasEstimatedFunding) {
    verdict = 'Insuficiente';
    verdictReason = 'Contiene funding estimado en el periodo evaluado.';
  }

  return {
    id: `tres_${Date.now()}`,
    proposalId: run.config.titanProposalId ?? run.config.customStrategy?.titanProposalId,
    runId: run.id,
    strategyCode: String(run.config.strategy),
    strategyName,
    market: run.config.market,
    timeframe,
    verdict,
    verdictReason,
    expectancyR: Number(run.metrics.expectancyR.toFixed(4)),
    ci95LowerR: Number(run.metrics.ci95LowerR.toFixed(4)),
    profitFactor: Number(run.metrics.profitFactor.toFixed(3)),
    maxDrawdownPct: Number(run.metrics.maxDrawdownPct.toFixed(2)),
    netUsdt: Number(run.metrics.netUsdt.toFixed(2)),
    totalTrades: run.metrics.totalTrades,
    winRatePct: Number(run.metrics.winRatePct.toFixed(2)),
    randomPercentile: Number(run.metrics.randomPercentile.toFixed(1)),
    positiveWfRatio:
      positiveWfRatio !== undefined ? Number(positiveWfRatio.toFixed(3)) : undefined,
    stabilityPassRatio:
      stabilityRatio !== undefined ? Number(stabilityRatio.toFixed(3)) : undefined,
    criteriaPassedCount: passedCount,
    equitySummary: downsampleEquity(run.equityCurve, 40),
    selectionMode: run.selectionMode ?? ((run.supportAssets?.length ?? 0) > 0 ? 'pooled' : 'single'),
    ...(run.supportAssets && run.supportAssets.length > 0 ? { supportAssets: run.supportAssets } : {}),
    dataHash: run.dataHash,
    dataSource: resolvedSource,
    engineVersion: run.engineVersion ?? CURRENT_ENGINE_VERSION,
    hasEstimatedFunding,
    estimatedFundingPoints: estimatedPoints,
    completedAt: run.createdAt,
  };
}

export async function publishBacktestResultToTitan(
  run: BacktestRun,
  strategyName: string,
  timeframe: string,
  dataSource?: string
): Promise<TitanBacktestResultPayload | null> {
  const payload = buildTitanBacktestPayload(run, strategyName, timeframe, dataSource);
  if (!payload) {
    return null;
  }

  broadcastTitanMessage({
    type: 'NAUTILAB_BACKTEST_COMPLETED',
    result: payload,
  });

  try {
    const res = await fetch('/api/titan/results', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        syntheticData: run.syntheticData,
        finalTestContaminated: run.finalTestContaminated,
      }),
    });
    if (!res.ok) return payload;
    const json = (await res.json()) as { result?: TitanBacktestResultPayload };
    return json.result ?? payload;
  } catch {
    return payload;
  }
}

export function broadcastTitanMessage(message: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(TITAN_BROADCAST_CHANNEL);
      ch.postMessage({ source: 'nautilab', ...message });
      ch.close();
    }
  } catch {
    // ignore BroadcastChannel failures in restricted environments
  }
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ source: 'nautilab', ...message }, '*');
    }
    if (window.opener) {
      window.opener.postMessage({ source: 'nautilab', ...message }, '*');
    }
  } catch {
    // ignore cross-frame postMessage errors
  }
}

export function attachTitanBrowserListeners(opts: {
  onProposalReceived: (proposal: TitanProposal) => void;
  onSyncRequested?: () => void;
}): () => void {
  if (typeof window === 'undefined') return () => {};

  const handleIncomingRaw = (data: unknown) => {
    if (!data || typeof data !== 'object') return;
    const msg = data as Record<string, unknown>;
    if (msg.type === 'TITAN_PING') {
      broadcastTitanMessage({
        type: 'NAUTILAB_READY',
        protocol: 'titan-bridge-v1',
        hostApp: 'Titan',
      });
      return;
    }
    if (msg.type === 'TITAN_REQUEST_SYNC') {
      opts.onSyncRequested?.();
      return;
    }
    if (msg.type === 'TITAN_PROPOSE_STRATEGY' && msg.payload && typeof msg.payload === 'object') {
      const raw = msg.payload as TitanProposalInput;
      if (raw.strategy && Array.isArray(raw.strategy.longConditions)) {
        void submitTitanProposal(raw).then((saved) => {
          opts.onProposalReceived(saved);
        });
      }
    }
  };

  const onWindowMessage = (event: MessageEvent) => {
    handleIncomingRaw(event.data);
  };

  window.addEventListener('message', onWindowMessage);

  let channel: BroadcastChannel | null = null;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(TITAN_BROADCAST_CHANNEL);
      channel.onmessage = (event) => handleIncomingRaw(event.data);
    }
  } catch {
    channel = null;
  }

  // Announce readiness to any embedding Titan shell
  broadcastTitanMessage({
    type: 'NAUTILAB_READY',
    protocol: 'titan-bridge-v1',
    hostApp: 'Titan',
  });

  return () => {
    window.removeEventListener('message', onWindowMessage);
    channel?.close();
  };
}
