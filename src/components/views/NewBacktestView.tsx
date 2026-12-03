import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Play, Square } from 'lucide-react';
import { Plus } from 'lucide-react';
import { checkTimeframeCompatibility, STRATEGY_DEFINITIONS } from '../../engine/strategies';
import {
  auditFundingCoverage,
  isLegacyOpenTimestampImport,
  isSyntheticOrContaminatedDataset,
  isSyntheticOrContaminatedRun,
} from '../../data/dataIntegrity';
import type {
  BacktestRequestConfig,
  BacktestRun,
  BuiltInStrategyCode,
  CustomStrategyDefinition,
  DatasetRecord,
  StrategyCode,
} from '../../types/nautilab';

interface Props {
  datasets: DatasetRecord[];
  runs: BacktestRun[];
  customStrategies: CustomStrategyDefinition[];
  initialDatasetId?: string;
  initialStrategyCode?: string;
  initialMarket?: string;
  isRunning: boolean;
  progressPct: number;
  progressStage: string;
  errorMsg: string | null;
  onStartBacktest: (config: BacktestRequestConfig) => void;
  onCancelBacktest: () => void;
  onOpenStrategiesBuilder: (subTab?: 'builder' | 'titan') => void;
}

const STRATEGY_CODES: BuiltInStrategyCode[] = ['TSSMC', 'EMA', 'ST', 'KC', 'BBR'];

export function NewBacktestView({
  datasets,
  runs,
  customStrategies,
  initialDatasetId,
  initialStrategyCode,
  initialMarket,
  isRunning,
  progressPct,
  progressStage,
  errorMsg,
  onStartBacktest,
  onCancelBacktest,
  onOpenStrategiesBuilder,
}: Props) {
  const [datasetId, setDatasetId] = useState<string>(
    initialDatasetId || datasets[0]?.id || ''
  );
  const selectedDataset = useMemo(
    () => datasets.find((d) => d.id === datasetId) ?? datasets[0],
    [datasets, datasetId]
  );

  const [strategy, setStrategy] = useState<StrategyCode>(() => initialStrategyCode || 'TSSMC');
  const [strategyVersion, setStrategyVersion] = useState<string>('v1');

  const resolveStrategyDef = (code: StrategyCode) =>
    customStrategies.find((s) => s.code === code || s.id === code) ??
    STRATEGY_DEFINITIONS[code as BuiltInStrategyCode] ??
    STRATEGY_DEFINITIONS.TSSMC;

  const selectedCustomStrategy = useMemo(
    () => customStrategies.find((s) => s.code === strategy || s.id === strategy),
    [customStrategies, strategy]
  );

  const stratDef = resolveStrategyDef(strategy);

  const [params, setParams] = useState<Record<string, number>>(() => {
    const def = resolveStrategyDef(initialStrategyCode || 'TSSMC');
    const init: Record<string, number> = {};
    for (const p of def.params) init[p.key] = p.defaultValue;
    return init;
  });

  const handleSelectStrategy = (code: StrategyCode) => {
    setStrategy(code);
    const def = resolveStrategyDef(code);
    const next: Record<string, number> = {};
    for (const p of def.params) next[p.key] = p.defaultValue;
    setParams(next);
  };

  useEffect(() => {
    if (initialDatasetId) {
      setDatasetId(initialDatasetId);
    } else if (initialMarket) {
      const match = datasets.find((d) => d.market === initialMarket);
      if (match) setDatasetId(match.id);
    }
  }, [initialDatasetId, initialMarket, datasets]);

  useEffect(() => {
    if (!initialStrategyCode) return;
    const def =
      customStrategies.find((s) => s.code === initialStrategyCode || s.id === initialStrategyCode) ??
      STRATEGY_DEFINITIONS[initialStrategyCode as BuiltInStrategyCode];
    if (!def) return;
    setStrategy(def.code);
    const next: Record<string, number> = {};
    for (const p of def.params) next[p.key] = p.defaultValue;
    setParams(next);
  }, [initialStrategyCode, customStrategies]);

  const [startDate, setStartDate] = useState<string>('2025-02-01');
  const [endDate, setEndDate] = useState<string>('2026-11-26');
  const [runMode, setRunMode] = useState<'simple' | 'walk_forward'>('walk_forward');
  const [seed, setSeed] = useState<number>(42);
  const [supportDatasetIds, setSupportDatasetIds] = useState<string[]>([]);

  // Holdout contamination check across ALL versions for the same (strategy, market, overlapping final 6m tail)
  const finalHoldoutContaminatedPreview = useMemo(() => {
    if (!selectedDataset || runMode !== 'walk_forward') return false;
    const endTs = Math.floor(new Date(`${endDate}T23:59:59Z`).getTime() / 1000);
    const finalStartTs = endTs - 180 * 86400;
    return runs.some((r) => {
      if (isSyntheticOrContaminatedRun(r, datasets)) return false;
      if (r.config.strategy !== strategy || r.config.market !== selectedDataset.market) return false;
      if (r.config.runMode !== 'walk_forward' || r.metrics.finalTestExpectancyR === null) return false;
      if (r.config.startDate === startDate && r.config.endDate === endDate) return true;
      const priorEndTs = Math.floor(new Date(`${r.config.endDate}T23:59:59Z`).getTime() / 1000);
      const priorFinalStartTs = priorEndTs - 180 * 86400;
      return finalStartTs <= priorEndTs && priorFinalStartTs <= endTs;
    });
  }, [runs, datasets, strategy, selectedDataset, runMode, startDate, endDate]);

  const bumpNextVersion = () => {
    const match = strategyVersion.match(/^v(\d+)$/i);
    const nextNum = match ? Number(match[1]) + 1 : 2;
    setStrategyVersion(`v${nextNum}`);
  };

  useEffect(() => {
    if (selectedDataset) {
      setStartDate(new Date(selectedDataset.startTime * 1000).toISOString().slice(0, 10));
      setEndDate(new Date(selectedDataset.endTime * 1000).toISOString().slice(0, 10));
    }
  }, [selectedDataset?.id]);

  // Cost & risk rules (from spec pages 4-5)
  const [initialCapital, setInitialCapital] = useState<number>(10000);
  const [riskPct, setRiskPct] = useState<number>(1.0);
  const [makerFeePct, setMakerFeePct] = useState<number>(0.02);
  const [takerFeePct, setTakerFeePct] = useState<number>(0.05);
  const [slippageBps, setSlippageBps] = useState<number>(2);
  const [useCostFilter, setUseCostFilter] = useState<boolean>(true);
  const [useHmmFilter, setUseHmmFilter] = useState<boolean>(true);
  const [allowFvgLimitVariant, setAllowFvgLimitVariant] = useState<boolean>(false);
  const [maxDailyLossPct, setMaxDailyLossPct] = useState<number>(0);
  const [maxConsecutiveLosses, setMaxConsecutiveLosses] = useState<number>(0);

  // Verdict thresholds (editable only before executing)
  const [minOutOfSampleTrades, setMinOutOfSampleTrades] = useState<number>(100);
  const [minProfitFactor, setMinProfitFactor] = useState<number>(1.2);
  const [maxDrawdownPct, setMaxDrawdownPct] = useState<number>(20);
  const [minPositiveWfRatio, setMinPositiveWfRatio] = useState<number>(0.6);

  const isSelectedSynthetic = isSyntheticOrContaminatedDataset(selectedDataset);
  const isSelectedLegacyTs = isLegacyOpenTimestampImport(selectedDataset);

  const tfCompat = useMemo(() => {
    if (!selectedDataset) {
      return { ok: true, minRequiredTf: '15m' as const };
    }
    return checkTimeframeCompatibility(
      selectedDataset.timeframe,
      strategy,
      selectedCustomStrategy,
      useHmmFilter
    );
  }, [selectedDataset, strategy, selectedCustomStrategy, useHmmFilter]);

  const periodFundingAudit = useMemo(() => {
    if (!selectedDataset) {
      return {
        fundingPointsInPeriod: 0,
        estimatedFundingPoints: 0,
        missingFundingIntervals: 0,
        fundingBlocked: true,
        blockReason: 'No hay ningún conjunto histórico seleccionado.',
      };
    }
    const startTs = Math.floor(new Date(`${startDate}T00:00:00Z`).getTime() / 1000);
    const endTs = Math.floor(new Date(`${endDate}T23:59:59Z`).getTime() / 1000);
    const sliced = selectedDataset.candles.filter((c) => c.time >= startTs && c.time <= endTs);
    if (sliced.length < 2) {
      return {
        fundingPointsInPeriod: 0,
        estimatedFundingPoints: 0,
        missingFundingIntervals: 0,
        fundingBlocked: false,
      };
    }
    const sortedFunding = [...selectedDataset.funding].sort((a, b) => a.time - b.time);
    return auditFundingCoverage(sliced, sortedFunding, startTs, endTs);
  }, [selectedDataset, startDate, endDate]);

  const supportCandidates = useMemo(() => {
    if (!selectedDataset) return [];
    const startTs = Math.floor(new Date(`${startDate}T00:00:00Z`).getTime() / 1000);
    const endTs = Math.floor(new Date(`${endDate}T23:59:59Z`).getTime() / 1000);
    const evalOrigin = selectedDataset.quality?.source;
    const evalTsConv = selectedDataset.quality?.timestampConvention ?? 'close_v2';

    return datasets
      .filter((d) => d.id !== selectedDataset.id)
      .map((d) => {
        const rangeLabel = `${new Date(d.startTime * 1000).toISOString().slice(0, 10)} → ${new Date(d.endTime * 1000).toISOString().slice(0, 10)}`;
        const isSynthetic = isSyntheticOrContaminatedDataset(d);
        let ineligibleReason: string | undefined;
        let fundingStatusLabel = 'Funding real completo';

        if (isSynthetic) {
          ineligibleReason = 'Sintético o contaminado';
          fundingStatusLabel = 'Sintético';
        } else if (d.timeframe !== selectedDataset.timeframe) {
          ineligibleReason = `Distinto timeframe (${d.timeframe} ≠ ${selectedDataset.timeframe})`;
        } else if (d.quality?.source !== evalOrigin) {
          ineligibleReason = `Origen distinto (${d.quality?.source ?? 'desconocido'})`;
        } else if (
          isLegacyOpenTimestampImport(d) ||
          (d.quality?.timestampConvention ?? null) !== evalTsConv
        ) {
          ineligibleReason = 'Marcas de tiempo heredadas sin hora de cierre UTC';
        } else if ((d.quality?.incoherentBars ?? 0) > 0) {
          ineligibleReason = `${d.quality.incoherentBars} velas incoherentes`;
        } else if (d.candles.length < 2) {
          ineligibleReason = 'Sin velas cerradas suficientes';
        } else if (d.quality?.fundingBlocked) {
          ineligibleReason = d.quality.blockReason || 'Funding incompleto o bloqueado';
          fundingStatusLabel = 'Funding bloqueado';
        } else {
          const sortedF = [...d.funding].sort((a, b) => a.time - b.time);
          let hasBarsInPeriod = false;
          for (let i = 0; i < d.candles.length; i++) {
            const t = d.candles[i].time;
            if (t >= startTs && t <= endTs) {
              hasBarsInPeriod = true;
              break;
            }
          }
          const periodBars = hasBarsInPeriod
            ? d.candles.filter((c) => c.time >= startTs && c.time <= endTs)
            : d.candles;
          const fAudit =
            periodBars.length >= 2
              ? auditFundingCoverage(periodBars, sortedF)
              : {
                  fundingPointsInPeriod: 0,
                  estimatedFundingPoints: 0,
                  missingFundingIntervals: 0,
                  fundingBlocked: true,
                  blockReason: 'Sin velas suficientes en el rango para auditar funding.',
                };
          if (fAudit.fundingBlocked) {
            ineligibleReason = fAudit.blockReason || 'Funding incompleto (nunca se degrada a estimado)';
            fundingStatusLabel = 'Funding bloqueado';
          } else if ((d.quality?.estimatedFundingPoints ?? 0) > 0 || fAudit.estimatedFundingPoints > 0) {
            const est = Math.max(d.quality?.estimatedFundingPoints ?? 0, fAudit.estimatedFundingPoints);
            fundingStatusLabel = `Funding con ${est} estimados`;
          }
        }

        return {
          dataset: d,
          eligible: !ineligibleReason,
          ineligibleReason,
          fundingStatusLabel,
          rangeLabel,
        };
      });
  }, [datasets, selectedDataset, startDate, endDate]);

  const validSupportIdSet = useMemo(() => {
    const s = new Set<string>();
    for (const c of supportCandidates) {
      if (c.eligible) s.add(c.dataset.id);
    }
    return s;
  }, [supportCandidates]);

  useEffect(() => {
    setSupportDatasetIds((prev) => {
      const next = prev.filter((id) => validSupportIdSet.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [validSupportIdSet]);

  const activeSupportIds = useMemo(
    () => (runMode === 'walk_forward' ? supportDatasetIds.filter((id) => validSupportIdSet.has(id)) : []),
    [runMode, supportDatasetIds, validSupportIdSet]
  );

  const toggleSupportAsset = (id: string) => {
    if (!validSupportIdSet.has(id)) return;
    setSupportDatasetIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const estimatedRuntime = useMemo(() => {
    if (!selectedDataset) return null;
    const startTs = Math.floor(new Date(`${startDate}T00:00:00Z`).getTime() / 1000);
    const endTs = Math.floor(new Date(`${endDate}T23:59:59Z`).getTime() / 1000);
    let evalBarsCount = 0;
    for (let i = 0; i < selectedDataset.candles.length; i++) {
      const t = selectedDataset.candles[i].time;
      if (t >= startTs && t <= endTs) evalBarsCount++;
    }
    if (evalBarsCount < 2) evalBarsCount = selectedDataset.candles.length;

    const supportBarsSum = activeSupportIds.reduce((acc, id) => {
      const sup = datasets.find((d) => d.id === id);
      if (!sup) return acc;
      let cnt = 0;
      for (let i = 0; i < sup.candles.length; i++) {
        const t = sup.candles[i].time;
        if (t >= startTs && t <= endTs) cnt++;
      }
      return acc + (cnt >= 2 ? cnt : sup.candles.length);
    }, 0);

    const tfScale =
      selectedDataset.timeframe === '1m'
        ? 1.4
        : selectedDataset.timeframe === '15m'
          ? 1.0
          : selectedDataset.timeframe === '1h'
            ? 0.9
            : 0.6;
    const eval175Ratio = evalBarsCount / 175200;
    const sup175Ratio = supportBarsSum / 175200;
    let estSec = 1.5;
    if (runMode === 'simple') {
      estSec = (useHmmFilter ? 24 * eval175Ratio : 1.5 * eval175Ratio) * tfScale;
    } else {
      const hmmEvalSec = useHmmFilter ? 34 * eval175Ratio : 0;
      const hmmSupSec = useHmmFilter ? 14 * sup175Ratio : 0;
      const wfGridSec = (6 * eval175Ratio + 3.5 * sup175Ratio) * tfScale;
      estSec = hmmEvalSec + hmmSupSec + wfGridSec;
    }
    const lowSec = Math.max(2, Math.round(estSec * 0.75));
    const highSec = Math.max(lowSec + 2, Math.round(estSec * 1.35));
    const fmt = (sec: number) =>
      sec >= 60 ? `${(sec / 60).toFixed(1)} min` : `${sec} s`;
    return {
      evalBarsCount,
      totalAssets: 1 + activeSupportIds.length,
      label: `${fmt(lowSec)} – ${fmt(highSec)}`,
      isHeavy: highSec >= 45,
    };
  }, [selectedDataset, datasets, activeSupportIds, startDate, endDate, runMode, useHmmFilter]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDataset || isSelectedSynthetic || !tfCompat.ok || periodFundingAudit.fundingBlocked) return;
    onStartBacktest({
      datasetId: selectedDataset.id,
      market: selectedDataset.market,
      supportDatasetIds: activeSupportIds.length > 0 ? activeSupportIds : undefined,
      strategy,
      strategyVersion: strategyVersion.trim() || 'v1',
      customStrategy: selectedCustomStrategy,
      titanProposalId: selectedCustomStrategy?.titanProposalId,
      params,
      startDate,
      endDate,
      runMode,
      seed,
      costs: {
        initialCapital,
        riskPct,
        maxLeverage: 5,
        makerFeePct,
        takerFeePct,
        slippageBps,
        useCostFilter,
        costFilterMaxR: 0.2,
        useHmmFilter,
        maxDailyLossPct,
        maxConsecutiveLosses,
        allowFvgLimitVariant,
      },
      thresholds: {
        minOutOfSampleTrades,
        minExpectancyR: 0,
        minCi95LowerR: 0,
        minProfitFactor,
        maxDrawdownPct,
        minPositiveWfRatio,
        minRandomPercentile: 95,
      },
    });
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-8">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Configurar nuevo backtest
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Ejecución local aislada en Web Worker · Tope de apalancamiento 5x · Sin claves de API ni envío de órdenes.
          </p>
        </div>

        <div className="flex items-center gap-3">
          {isRunning ? (
            <button
              type="button"
              onClick={onCancelBacktest}
              className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-red-700 whitespace-nowrap shrink-0"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              Cancelar ejecución
            </button>
          ) : (
            <button
              type="submit"
              disabled={
                !selectedDataset ||
                isSelectedSynthetic ||
                !tfCompat.ok ||
                periodFundingAudit.fundingBlocked
              }
              className="inline-flex items-center gap-2 rounded-lg bg-teal-700 px-5 py-2.5 text-xs font-semibold text-white transition hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              Lanzar backtest
            </button>
          )}
        </div>
      </div>

      {finalHoldoutContaminatedPreview && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
          <span>
            Aviso: la prueba final de 6 meses ya fue evaluada anteriormente para <strong>{strategy}</strong> en <strong>{selectedDataset?.market}</strong> en este periodo (o un tramo final solapado). Si lanzas esta ejecución —incluso cambiando de versión ({strategyVersion})—, quedará marcada como <strong>Prueba final contaminada</strong> y no podrá recibir «Candidata a demo».
          </span>
        </div>
      )}

      {/* Progress / Error Banner */}
      {isRunning && (
        <div className="rounded-xl border border-teal-200 bg-white p-4 dark:border-teal-900 dark:bg-slate-900">
          <div className="flex items-center justify-between text-xs font-medium text-slate-700 dark:text-slate-200">
            <span>{progressStage || 'Procesando simulación en hilo aislado...'}</span>
            <span className="font-mono">{progressPct}%</span>
          </div>
          <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
            <div
              className="h-full bg-teal-600 transition-all duration-150"
              style={{ width: `${Math.max(4, progressPct)}%` }}
            />
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {isSelectedSynthetic && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span className="rounded border border-red-300 bg-red-100 px-1.5 py-0.5 text-[10px] font-bold uppercase text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-300">
            SINTÉTICO O CONTAMINADO
          </span>
          <span>
            No válido: datos sintéticos. Elimina este conjunto en la pestaña Datos y descarga o importa datos reales.
          </span>
        </div>
      )}

      {isSelectedLegacyTs && (
        <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            Este archivo CSV/JSON fue importado antes de unificar el formato interno a hora de cierre UTC. Reimpórtalo en Datos indicando si su columna temporal era de apertura o cierre.
          </span>
        </div>
      )}

      {selectedDataset && !isSelectedSynthetic && !tfCompat.ok && (
        <div className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{tfCompat.reason}</span>
        </div>
      )}

      {!isSelectedSynthetic && periodFundingAudit.fundingBlocked && (
        <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            Este periodo ({startDate} → {endDate}) está bloqueado para backtest: {periodFundingAudit.blockReason} Selecciona otro rango o adjunta un CSV de funding en Datos.
          </span>
        </div>
      )}

      {!isSelectedSynthetic && !periodFundingAudit.fundingBlocked && periodFundingAudit.estimatedFundingPoints > 0 && (
        <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            Atención: el periodo seleccionado incluye {periodFundingAudit.estimatedFundingPoints.toLocaleString('es-ES')} registros de funding estimados al 0,01% (veredicto máximo permitido: «Insuficiente» si afectan al tramo fuera de muestra).
          </span>
        </div>
      )}

      {estimatedRuntime && !isRunning && !isSelectedSynthetic && tfCompat.ok && !periodFundingAudit.fundingBlocked && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-2.5 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-900/70 dark:text-slate-300">
          <span>
            Tiempo estimado en Web Worker ({estimatedRuntime.totalAssets}{' '}
            {estimatedRuntime.totalAssets === 1 ? 'activo' : 'activos'} ·{' '}
            {useHmmFilter ? 'con filtro HMM causal' : 'sin filtro HMM'}):{' '}
            <strong className="font-mono text-slate-900 dark:text-slate-100">
              ~{estimatedRuntime.label}
            </strong>
            . La interfaz seguirá operativa durante la ejecución.
          </span>
          {activeSupportIds.length > 0 && (
            <span className="font-mono text-[11px] text-teal-800 dark:text-teal-300">
              Selección conjunta ({1 + activeSupportIds.length} activos) · Veredicto exclusivo de{' '}
              {selectedDataset?.market}
            </span>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
        {/* Left Column: Strategy + Market + Parameters */}
        <div className="space-y-6 lg:col-span-7">
          <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                1. Estrategia a evaluar
              </h2>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => onOpenStrategiesBuilder('titan')}
                  className="rounded-md border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  Bandeja Titan
                </button>
                <button
                  type="button"
                  onClick={() => onOpenStrategiesBuilder('builder')}
                  className="inline-flex items-center gap-1 rounded-md border border-teal-200 bg-teal-50/70 px-2.5 py-1 text-[11px] font-semibold text-teal-800 hover:bg-teal-100 dark:border-teal-800 dark:bg-teal-950/40 dark:text-teal-300 whitespace-nowrap"
                >
                  <Plus className="h-3 w-3" />
                  Añadir estrategia
                </button>
              </div>
            </div>

            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
              {STRATEGY_CODES.map((code) => {
                const def = STRATEGY_DEFINITIONS[code];
                const active = strategy === code && !selectedCustomStrategy;
                return (
                  <button
                    key={code}
                    type="button"
                    onClick={() => handleSelectStrategy(code)}
                    className={`rounded-lg border p-3 text-left transition ${
                      active
                        ? 'border-teal-700 bg-teal-50/60 dark:border-teal-500 dark:bg-teal-950/30'
                        : 'border-slate-200 hover:border-slate-300 dark:border-slate-800 dark:hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {def.code} · {def.name}
                      </span>
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      {def.category} · {def.timeframes.join(' / ')}
                    </div>
                  </button>
                );
              })}

              {customStrategies.map((cs) => {
                const active = strategy === cs.code || strategy === cs.id;
                return (
                  <button
                    key={cs.id}
                    type="button"
                    onClick={() => handleSelectStrategy(cs.code)}
                    className={`rounded-lg border p-3 text-left transition ${
                      active
                        ? 'border-teal-700 bg-teal-50/60 dark:border-teal-500 dark:bg-teal-950/30'
                        : 'border-slate-200 hover:border-slate-300 dark:border-slate-800 dark:hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {cs.code} · {cs.name}
                      </span>
                      <span className="text-[10px] font-mono uppercase text-teal-700 dark:text-teal-400">
                        {cs.origin === 'titan' ? 'Titan' : 'Propia'}
                      </span>
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      {cs.category} · {cs.timeframes.join(' / ')}
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="mt-4 border-t border-slate-100 pt-4 dark:border-slate-800">
              <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Reglas de señal y salida ({stratDef.code})
              </div>
              <ul className="mt-2 space-y-1 text-xs text-slate-600 dark:text-slate-400 list-disc pl-4">
                {stratDef.rulesSummary.map((r, idx) => (
                  <li key={idx}>{r}</li>
                ))}
              </ul>
            </div>

            {/* Strategy Parameters */}
            <div className="mt-5 grid grid-cols-1 gap-4 border-t border-slate-100 pt-4 sm:grid-cols-3 dark:border-slate-800">
              {stratDef.params.map((p) => (
                <div key={p.key}>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    {p.label}
                  </label>
                  <input
                    type="number"
                    min={p.min}
                    max={p.max}
                    step={p.step}
                    value={params[p.key] ?? p.defaultValue}
                    onChange={(e) =>
                      setParams((prev) => ({ ...prev, [p.key]: Number(e.target.value) }))
                    }
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                  <span className="mt-0.5 block text-[11px] text-slate-400 font-mono">
                    Rango: {p.min} – {p.max} {p.unit ?? ''}
                  </span>
                </div>
              ))}
            </div>

            {strategy === 'TSSMC' && (
              <label className="mt-4 flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={allowFvgLimitVariant}
                  onChange={(e) => setAllowFvgLimitVariant(e.target.checked)}
                  className="rounded border-slate-300 accent-teal-700"
                />
                <span>Variante TSSMC: entrada límite al 50% del hueco de valor (FVG, válida 8 velas)</span>
              </label>
            )}
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              2. Mercado, periodo y validación
            </h2>
            <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Conjunto histórico local
                </label>
                <select
                  value={selectedDataset?.id ?? ''}
                  onChange={(e) => setDatasetId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-mono text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  {datasets.length === 0 ? (
                    <option value="">Catálogo vacío — descarga o importa históricos en Datos</option>
                  ) : (
                    datasets.map((ds) => (
                      <option key={ds.id} value={ds.id}>
                        {isSyntheticOrContaminatedDataset(ds) ? '[SINTÉTICO O CONTAMINADO] ' : ''}
                        {ds.label} · {ds.candles.length.toLocaleString('es-ES')} velas ({ds.timeframe})
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div className="sm:col-span-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-950/60">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-800 dark:text-slate-200">
                    Activos de apoyo (opcional)
                  </span>
                  <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {activeSupportIds.length > 0
                      ? `${activeSupportIds.length} seleccionado(s) + ${selectedDataset?.market ?? 'evaluado'}`
                      : 'Solo activo evaluado'}
                  </span>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                  En Walk-Forward, las operaciones de entrenamiento se agrupan entre el activo evaluado y los activos de apoyo para elegir parámetros (mín. 50 ops conjuntas). El veredicto, OOS y prueba final siguen siendo exclusivos de{' '}
                  <strong>{selectedDataset?.market ?? 'este activo'}</strong>.
                </p>

                {runMode !== 'walk_forward' ? (
                  <p className="mt-2 rounded border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
                    Disponible solo en protocolo Walk-Forward (12m/3m). En ejecución directa no hay selección de ventanas.
                  </p>
                ) : supportCandidates.length === 0 ? (
                  <p className="mt-2 text-[11px] text-slate-500 dark:text-slate-400">
                    No hay otros conjuntos históricos cargados. Descarga otros pares compatibles en Datos (mismo timeframe y origen).
                  </p>
                ) : (
                  <div className="mt-2.5 max-h-52 space-y-1.5 overflow-y-auto pr-1">
                    {supportCandidates.map(({ dataset: cand, eligible, ineligibleReason, fundingStatusLabel, rangeLabel }) => {
                      const checked = supportDatasetIds.includes(cand.id) && eligible;
                      return (
                        <label
                          key={cand.id}
                          className={`flex items-start gap-2.5 rounded-md border px-2.5 py-2 text-xs transition ${
                            !eligible
                              ? 'cursor-not-allowed border-slate-200/70 bg-slate-100/70 opacity-65 dark:border-slate-800/70 dark:bg-slate-900/40'
                              : checked
                                ? 'cursor-pointer border-teal-600 bg-teal-50/70 dark:border-teal-600 dark:bg-teal-950/30'
                                : 'cursor-pointer border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
                          }`}
                        >
                          <input
                            type="checkbox"
                            disabled={!eligible}
                            checked={checked}
                            onChange={() => toggleSupportAsset(cand.id)}
                            className="mt-0.5 rounded border-slate-300 accent-teal-700 disabled:cursor-not-allowed"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                                {cand.market}
                                <span className="ml-1.5 font-normal text-[11px] text-slate-500 dark:text-slate-400">
                                  ({cand.timeframe} · {cand.candles.length.toLocaleString('es-ES')} velas)
                                </span>
                              </span>
                              <span
                                className={`font-mono text-[10px] ${
                                  eligible
                                    ? 'text-teal-700 dark:text-teal-300'
                                    : 'text-red-700 dark:text-red-400'
                                }`}
                              >
                                {eligible ? fundingStatusLabel : ineligibleReason}
                              </span>
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                              <span>{rangeLabel}</span>
                              {cand.label !== cand.market && <span>{cand.label}</span>}
                              {eligible && <span>{cand.quality?.source}</span>}
                            </div>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Fecha inicio (UTC)
                </label>
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Fecha fin (UTC)
                </label>
                <input
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Protocolo de evaluación
                </label>
                <select
                  value={runMode}
                  onChange={(e) => setRunMode(e.target.value as 'simple' | 'walk_forward')}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  <option value="walk_forward">Walk-Forward (12m/3m) + Prueba final 6m</option>
                  <option value="simple">Ejecución directa sobre todo el rango</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Versión de estrategia
                </label>
                <div className="mt-1 flex items-center gap-1.5">
                  <input
                    type="text"
                    value={strategyVersion}
                    onChange={(e) => setStrategyVersion(e.target.value)}
                    placeholder="v1"
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                  <button
                    type="button"
                    onClick={bumpNextVersion}
                    title="Incrementar versión para habilitar nueva prueba final 6m"
                    className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-[11px] font-mono font-medium text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 whitespace-nowrap"
                  >
                    +1
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Semilla reproducible
                </label>
                <input
                  type="number"
                  min={1}
                  max={999999}
                  value={seed}
                  onChange={(e) => setSeed(Number(e.target.value) || 42)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
              </div>
            </div>
          </section>
        </div>

        {/* Right Column: Costs, Risk, HMM Filter & Pre-run Verdict Thresholds */}
        <div className="space-y-6 lg:col-span-5">
          <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              3. Costes, riesgo y filtro HMM
            </h2>

            <div className="mt-3 grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Capital inicial (USDT)
                </label>
                <input
                  type="number"
                  min={500}
                  step={500}
                  value={initialCapital}
                  onChange={(e) => setInitialCapital(Number(e.target.value) || 10000)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Riesgo por operación (%)
                </label>
                <input
                  type="number"
                  min={0.25}
                  max={3}
                  step={0.25}
                  value={riskPct}
                  onChange={(e) => setRiskPct(Number(e.target.value) || 1)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Comisión Maker (%)
                </label>
                <input
                  type="number"
                  min={0}
                  max={0.2}
                  step={0.01}
                  value={makerFeePct}
                  onChange={(e) => setMakerFeePct(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Comisión Taker (%)
                </label>
                <input
                  type="number"
                  min={0}
                  max={0.2}
                  step={0.01}
                  value={takerFeePct}
                  onChange={(e) => setTakerFeePct(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Deslizamiento base (pb/lado)
                </label>
                <select
                  value={slippageBps}
                  onChange={(e) => setSlippageBps(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
                >
                  <option value={1}>1 pb</option>
                  <option value={2}>2 pb</option>
                  <option value={5}>5 pb</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Tope apalancamiento
                </label>
                <input
                  type="text"
                  readOnly
                  value="5x (fijo)"
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-100 px-3 py-1.5 text-xs font-mono text-slate-500 dark:border-slate-800 dark:bg-slate-950"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Pérdida diaria máx % (0=off)
                </label>
                <input
                  type="number"
                  min={0}
                  max={20}
                  step={0.5}
                  value={maxDailyLossPct}
                  onChange={(e) => setMaxDailyLossPct(Number(e.target.value) || 0)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Racha máx pérdidas (0=off)
                </label>
                <input
                  type="number"
                  min={0}
                  max={20}
                  step={1}
                  value={maxConsecutiveLosses}
                  onChange={(e) => setMaxConsecutiveLosses(Number(e.target.value) || 0)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
                />
                <span className="mt-0.5 block text-[11px] text-slate-500 dark:text-slate-400">
                  Se reinicia al empezar cada día UTC (00:00) o tras una operación ganadora.
                </span>
              </div>
            </div>

            <div className="mt-4 space-y-2.5 border-t border-slate-100 pt-4 dark:border-slate-800">
              <label className="flex items-start gap-2.5 text-xs text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={useCostFilter}
                  onChange={(e) => setUseCostFilter(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 accent-teal-700"
                />
                <span>
                  <strong>Filtro de coste (0,20R):</strong> rechazar entradas donde las comisiones de ida y vuelta superen 0,20R.
                </span>
              </label>

              <label className="flex items-start gap-2.5 text-xs text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={useHmmFilter}
                  onChange={(e) => setUseHmmFilter(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 accent-teal-700"
                />
                <span>
                  <strong>Filtro de régimen HMM (5 estados):</strong> inferencia causal hacia delante en 1h (180d móvil / reentreno 30d). Compara automáticamente con y sin filtro.
                </span>
              </label>
            </div>
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              4. Umbrales de veredicto (bloqueados al ejecutar)
            </h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Editables antes de lanzar la prueba; no modificables sobre resultados generados.
            </p>
            <div className="mt-3 grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-600 dark:text-slate-400">
                  Mín. operaciones
                </label>
                <input
                  type="number"
                  min={20}
                  max={500}
                  value={minOutOfSampleTrades}
                  onChange={(e) => setMinOutOfSampleTrades(Number(e.target.value) || 100)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-600 dark:text-slate-400">
                  Profit factor neto mín.
                </label>
                <input
                  type="number"
                  min={1.0}
                  max={3.0}
                  step={0.05}
                  value={minProfitFactor}
                  onChange={(e) => setMinProfitFactor(Number(e.target.value) || 1.2)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-600 dark:text-slate-400">
                  Drawdown máx. (%)
                </label>
                <input
                  type="number"
                  min={5}
                  max={50}
                  step={1}
                  value={maxDrawdownPct}
                  onChange={(e) => setMaxDrawdownPct(Number(e.target.value) || 20)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-600 dark:text-slate-400">
                  Ventanas WF positivas
                </label>
                <input
                  type="number"
                  min={0.3}
                  max={1}
                  step={0.05}
                  value={minPositiveWfRatio}
                  onChange={(e) => setMinPositiveWfRatio(Number(e.target.value) || 0.6)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
            </div>
          </section>
        </div>
      </div>
    </form>
  );
}
