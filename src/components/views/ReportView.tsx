import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Crosshair,
  Download,
  Info,
  Trash2,
  XCircle,
} from 'lucide-react';
import { STRATEGY_DEFINITIONS } from '../../engine/strategies';
import { CURRENT_ENGINE_VERSION, isLegacyEngineRun } from '../../engine/backtestEngine';
import { isSyntheticOrContaminatedRun } from '../../data/dataIntegrity';
import type { BacktestRun, BuiltInStrategyCode, DatasetRecord, TradeRecord } from '../../types/nautilab';
import { EquityDrawdownChart } from '../charts/EquityDrawdownChart';
import { RealtimeIndicatorSimulator } from '../charts/RealtimeIndicatorSimulator';

interface Props {
  runs: BacktestRun[];
  selectedRunId: string | null;
  datasets: DatasetRecord[];
  dark: boolean;
  onSelectRun: (id: string) => void;
  onDeleteRun: (id: string) => Promise<void>;
  onGoToNewBacktest: () => void;
}

type ReportTab = 'veredicto' | 'grafico' | 'desgloses' | 'operaciones';

export function ReportView({
  runs,
  selectedRunId,
  datasets,
  dark,
  onSelectRun,
  onDeleteRun,
  onGoToNewBacktest,
}: Props) {
  const [tab, setTab] = useState<ReportTab>('veredicto');
  const [tradeFilter, setTradeFilter] = useState<'all' | 'long' | 'short'>('all');
  const [focusedTrade, setFocusedTrade] = useState<TradeRecord | null>(null);

  const run = useMemo(
    () => runs.find((r) => r.id === selectedRunId) ?? runs[0] ?? null,
    [runs, selectedRunId]
  );

  useEffect(() => {
    setFocusedTrade(null);
  }, [run?.id]);

  const dataset = useMemo(
    () => (run ? datasets.find((d) => d.id === run.config.datasetId) ?? datasets.find((d) => d.market === run.config.market) : undefined),
    [run, datasets]
  );

  const chartCandles = useMemo(() => {
    if (!run || !dataset) return [];
    const s = Math.floor(new Date(`${run.config.startDate}T00:00:00Z`).getTime() / 1000);
    const e = Math.floor(new Date(`${run.config.endDate}T23:59:59Z`).getTime() / 1000);
    return dataset.candles.filter((c) => c.time >= s && c.time <= e);
  }, [run, dataset]);

  if (!run) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
        <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
          Todavía no hay ejecuciones guardadas
        </h1>
        <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
          Configura y lanza tu primer backtest en local para generar el veredicto, curvas de equity, operaciones y desgloses.
        </p>
        <button
          type="button"
          onClick={onGoToNewBacktest}
          className="mt-5 rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800"
        >
          Ir a Nuevo backtest
        </button>
      </div>
    );
  }

  const m = run.metrics;
  const isSyntheticRun = isSyntheticOrContaminatedRun(run, datasets);
  const isLegacyRun = isLegacyEngineRun(run);
  const stratName =
    run.config.customStrategy?.name ??
    STRATEGY_DEFINITIONS[run.config.strategy as BuiltInStrategyCode]?.name ??
    run.config.strategy;

  const wfTotalCount = run.walkForwardWindows.length;
  const wfNoSelectionCount = run.walkForwardWindows.filter((w) => w.noSelection).length;
  const wfNoSelectionRatio = wfTotalCount > 0 ? wfNoSelectionCount / wfTotalCount : 0;
  const showNoSelectionWarning = wfTotalCount > 0 && wfNoSelectionRatio > 0.5;
  const wfMaxTrainTrades = run.walkForwardWindows.reduce(
    (mx, w) => Math.max(mx, w.trainTrades),
    0
  );

  const vetoStats = (() => {
    if (run.rejectionSummary) return run.rejectionSummary;
    let oosHmmVetoes = 0;
    let oosCostVetoes = 0;
    let oosOtherVetoes = 0;
    for (const r of run.rejections) {
      if (r.reason.startsWith('HMM vetó')) oosHmmVetoes++;
      else if (r.reason.startsWith('Filtro de coste')) oosCostVetoes++;
      else oosOtherVetoes++;
    }
    return {
      oosHmmVetoes,
      oosCostVetoes,
      oosOtherVetoes,
      fullRangeHmmVetoes: run.hmmComparison?.withFilter.vetoedSignals ?? 0,
      fullRangeCostVetoes: 0,
    };
  })();

  const csvEscape = (v: unknown): string => {
    const s = v === null || v === undefined ? '' : String(v);
    if (s.includes(',') || s.includes('"') || s.includes('\n')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };

  const exportResultsCsv = () => {
    const lines: string[] = [];

    lines.push('SECCION,CLAVE,VALOR,DETALLE');
    const summaryRows: Array<[string, unknown, string]> = [
      ['intento', run.attemptNumber, 'Número de intento'],
      [
        'motor_version',
        run.engineVersion || 'antiguo',
        isLegacyRun ? 'Motor antiguo: veredicto no válido' : `Motor v${CURRENT_ENGINE_VERSION}`,
      ],
      ['origen_datos', run.dataSource || dataset?.quality.source || 'Desconocido', 'Fuente histórica'],
      ['funding_estimado_oos', run.estimatedFundingInOos ?? 0, 'Puntos de funding estimado en OOS'],
      ['prueba_final_contaminada', run.finalTestContaminated ? 'Sí' : 'No', 'Contaminación del holdout final 6m'],
      ['vetos_hmm_oos', vetoStats.oosHmmVetoes, `Rango completo: ${vetoStats.fullRangeHmmVetoes}`],
      ['vetos_coste_oos', vetoStats.oosCostVetoes, `Rango completo: ${vetoStats.fullRangeCostVetoes}`],
      ['estrategia', `${run.config.strategy} (${stratName})`, run.config.strategyVersion || 'v1'],
      ['mercado', run.config.market, `${run.config.startDate} -> ${run.config.endDate}`],
      ['protocolo', run.config.runMode, `Semilla ${run.config.seed}`],
      [
        'modo_seleccion',
        run.selectionMode === 'pooled' ? 'pooled' : 'single',
        run.selectionMode === 'pooled'
          ? 'Parámetros elegidos conjuntamente; veredicto exclusivo del activo evaluado'
          : 'Solo activo evaluado',
      ],
      [
        'activos_apoyo',
        (run.supportAssets ?? []).map((s) => `${s.market} (${s.sha256.slice(0, 8)})`).join('; ') || 'Ninguno',
        'Activos usados solo en ajuste WF (0 ops en OOS/prueba final)',
      ],
      ['hash_datos_sha256', run.dataHash, 'Integridad del histórico'],
      ['veredicto', isSyntheticRun ? 'No válido: datos sintéticos' : isLegacyRun ? 'Motor antiguo: veredicto no válido' : run.verdict, run.verdictReason],
      ['neto_usdt', m.netUsdt.toFixed(4), 'Resultado neto OOS en USDT'],
      ['bruto_usdt', m.grossUsdt.toFixed(4), 'Resultado bruto OOS en USDT'],
      ['comisiones_usdt', (-m.feesUsdt).toFixed(4), 'Comisiones totales en USDT'],
      ['funding_usdt', m.fundingUsdt.toFixed(4), 'Funding acumulado en USDT'],
      ['coste_medio_R', m.avgCostR.toFixed(4), 'Coste medio por operación en R'],
      ['operaciones_totales', m.totalTrades, `${m.tradesPerMonth.toFixed(2)} ops/mes`],
      ['tasa_acierto_pct', m.winRatePct.toFixed(2), 'Porcentaje de operaciones ganadoras'],
      ['esperanza_R', m.expectancyR.toFixed(4), `IC95 [${m.ci95LowerR.toFixed(4)}, ${m.ci95UpperR.toFixed(4)}]`],
      ['profit_factor_neto', m.profitFactor.toFixed(4), 'Beneficio bruto neto / Pérdida bruta neta'],
      ['ganancia_media_R', m.avgWinR.toFixed(4), 'Media operaciones ganadoras'],
      ['perdida_media_R', m.avgLossR.toFixed(4), 'Media operaciones perdedoras'],
      ['drawdown_max_mtm_pct', m.maxDrawdownPct.toFixed(4), `Peor racha ${m.worstStreakDays.toFixed(2)} días`],
      ['sharpe', m.sharpe.toFixed(4), 'Ratio Sharpe anualizado'],
      ['sortino', m.sortino.toFixed(4), 'Ratio Sortino anualizado'],
      ['tiempo_en_mercado_pct', m.timeInMarketPct.toFixed(2), `Velas ambiguas ${m.ambiguousBarsCount}`],
      ['comprar_y_mantener_pct', m.buyHoldReturnPct.toFixed(2), `DD máx ${m.buyHoldMaxDrawdownPct.toFixed(2)}%`],
      ['percentil_aleatorio', m.randomPercentile.toFixed(2), `Mediana 200x ${(m.randomMedianExpectancyR ?? 0).toFixed(3)}R / ${m.randomMedianNetUsdt.toFixed(2)} USDT`],
      ['estabilidad_vecinos_3x3', m.neighborStabilityPositive ? 'Positiva' : 'No', 'Meseta de parámetros pre-holdout'],
      [
        'prueba_final_6m_R',
        m.finalTestExpectancyR !== null ? m.finalTestExpectancyR.toFixed(4) : 'N/A',
        `${m.finalTestTrades} operaciones`,
      ],
      ...(run.inSampleMetrics
        ? ([
            ['dentro_de_muestra_neto_usdt', run.inSampleMetrics.netUsdt.toFixed(4), 'Referencia informativa dentro de muestra'],
            ['dentro_de_muestra_esperanza_R', run.inSampleMetrics.expectancyR.toFixed(4), `${run.inSampleMetrics.totalTrades} ops dentro de muestra`],
          ] as Array<[string, unknown, string]>)
        : []),
    ];

    for (const [k, v, d] of summaryRows) {
      lines.push(['METRICAS_CLAVE', k, v, d].map(csvEscape).join(','));
    }

    for (const c of run.criteria) {
      lines.push(
        ['CRITERIOS_VEREDICTO', c.label, c.actualText, `Umbral ${c.thresholdText} | ${c.passed ? 'Cumple' : c.insufficient ? 'Insuficiente' : 'Falla'}`]
          .map(csvEscape)
          .join(',')
      );
    }

    for (const s of run.slippageScenarios) {
      lines.push(
        ['ESCENARIOS_DESLIZAMIENTO', `${s.bps}_pb`, s.netUsdt.toFixed(4), `PF ${s.profitFactor.toFixed(2)} | Esp ${s.expectancyR.toFixed(3)}R`]
          .map(csvEscape)
          .join(',')
      );
    }

    for (const w of run.walkForwardWindows) {
      const contribStr =
        w.poolContributions && w.poolContributions.length > 0
          ? ` | Pool: ${w.poolContributions
              .map((c) =>
                c.participated === false
                  ? `${c.symbol.replace('-USDT-SWAP', '')}:excl`
                  : `${c.symbol.replace('-USDT-SWAP', '')}:${c.trainTrades}`
              )
              .join(' ')}`
          : '';
      lines.push(
        [
          'VENTANAS_WALK_FORWARD',
          `WF_${w.windowIndex}`,
          w.testExpectancyR.toFixed(4),
          `${new Date(w.testStart * 1000).toISOString().slice(0, 10)}->${new Date(w.testEnd * 1000).toISOString().slice(0, 10)} | Ops ${w.testTrades} | Neto ${w.testNetUsdt.toFixed(2)} USDT | Ajuste ${w.trainTrades} ops (${w.trainExpectancyR.toFixed(3)}R)${contribStr}`,
        ]
          .map(csvEscape)
          .join(',')
      );
    }

    lines.push('');
    lines.push(
      [
        'SERIES_TEMPORALES_UTC',
        'epoch_seg',
        'balance_usdt',
        'equity_usdt',
        'drawdown_pct',
        'comprar_y_mantener_usdt',
        'regimen_hmm',
        'prob_strong_down',
        'prob_down',
        'prob_sideways',
        'prob_up',
        'prob_strong_up',
      ].join(',')
    );

    const hmmSorted = [...run.hmmTimeline].sort((a, b) => a.time - b.time);
    let hmmPtr = 0;

    for (const pt of run.equityCurve) {
      while (hmmPtr + 1 < hmmSorted.length && hmmSorted[hmmPtr + 1].time <= pt.time) {
        hmmPtr++;
      }
      const hmm = hmmSorted.length > 0 && hmmSorted[hmmPtr].time <= pt.time ? hmmSorted[hmmPtr] : null;
      lines.push(
        [
          new Date(pt.time * 1000).toISOString(),
          pt.time,
          pt.balance.toFixed(4),
          pt.equity.toFixed(4),
          pt.drawdownPct.toFixed(4),
          pt.buyHoldEquity.toFixed(4),
          hmm ? hmm.state : 'sin_filtro',
          hmm ? hmm.probabilities.strong_down.toFixed(4) : '',
          hmm ? hmm.probabilities.down.toFixed(4) : '',
          hmm ? hmm.probabilities.sideways.toFixed(4) : '',
          hmm ? hmm.probabilities.up.toFixed(4) : '',
          hmm ? hmm.probabilities.strong_up.toFixed(4) : '',
        ]
          .map(csvEscape)
          .join(',')
      );
    }

    const csvContent = `\uFEFF${lines.join('\n')}`;
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `nautilab_${run.config.strategy}_${run.config.strategyVersion || 'v1'}_${run.config.market}_resultados.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const exportTradesCsv = () => {
    const header = [
      'id',
      'entrada_utc',
      'salida_utc',
      'lado',
      'contratos',
      'precio_entrada',
      'precio_salida',
      'stop',
      'objetivo',
      'motivo',
      'bruto_usdt',
      'comisiones_usdt',
      'funding_usdt',
      'neto_usdt',
      'R',
      'regimen_hmm',
      'vela_ambigua',
    ].join(',');
    const rows = run.trades.map((t) =>
      [
        t.id,
        new Date(t.entryTime * 1000).toISOString(),
        new Date(t.exitTime * 1000).toISOString(),
        t.side,
        t.contracts,
        t.entryPrice,
        t.exitPrice,
        t.stopPrice,
        t.targetPrice,
        t.exitReason,
        t.grossUsdt.toFixed(4),
        t.feesUsdt.toFixed(4),
        t.fundingUsdt.toFixed(4),
        t.netUsdt.toFixed(4),
        t.rMultiple.toFixed(4),
        t.regimeAtEntry,
        t.ambiguousBar ? '1' : '0',
      ].join(',')
    );
    const blob = new Blob([`\uFEFF${[header, ...rows].join('\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `nautilab_${run.config.strategy}_${run.config.market}_operaciones.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const verdictColor =
    isSyntheticRun || isLegacyRun
      ? 'border-red-300 bg-red-50/80 text-red-950 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-200'
      : run.verdict === 'Candidata a demo'
        ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-200'
        : run.verdict === 'Insuficiente'
          ? 'border-amber-200 bg-amber-50/70 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200'
          : 'border-red-200 bg-red-50/70 text-red-900 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200';

  const filteredTrades = run.trades.filter((t) =>
    tradeFilter === 'all' ? true : t.side === tradeFilter
  );

  return (
    <div className="space-y-6">
      {/* Execution selector & Export */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-3">
          <select
            aria-label="Seleccionar ejecución"
            value={run.id}
            onChange={(e) => onSelectRun(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-mono text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          >
            {runs.map((r) => {
              const rSynth = isSyntheticOrContaminatedRun(r, datasets);
              const rLeg = isLegacyEngineRun(r);
              return (
                <option key={r.id} value={r.id}>
                  {rSynth ? '[SINTÉTICO] ' : rLeg ? '[MOTOR ANTIGUO] ' : ''}Intento #{r.attemptNumber} ·{' '}
                  {r.config.strategy} · {r.config.market} ·{' '}
                  {rSynth
                    ? 'No válido: datos sintéticos'
                    : rLeg
                      ? 'Motor antiguo: veredicto no válido'
                      : r.verdict}{' '}
                  ({r.metrics.netUsdt >= 0 ? '+' : ''}
                  {r.metrics.netUsdt.toFixed(0)} USDT)
                </option>
              );
            })}
          </select>
          <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">
            {run.config.startDate} → {run.config.endDate} · Hash {run.dataHash.slice(0, 8)} ·{' '}
            {run.durationMs} ms
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={exportResultsCsv}
            className="inline-flex items-center gap-1.5 rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 whitespace-nowrap"
          >
            <Download className="h-3.5 w-3.5" />
            Exportar resultados y series (.csv)
          </button>
          <button
            type="button"
            onClick={exportTradesCsv}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 whitespace-nowrap"
          >
            <Download className="h-3.5 w-3.5" />
            Exportar operaciones.csv
          </button>
          <button
            type="button"
            onClick={() => void onDeleteRun(run.id)}
            title="Eliminar ejecución"
            className="rounded-lg border border-slate-200 bg-white p-1.5 text-red-600 hover:bg-red-50 dark:border-slate-700 dark:bg-slate-900 dark:hover:bg-red-950/30"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Verdict Banner + Mandatory Disclaimer */}
      <div className={`rounded-xl border p-5 ${verdictColor}`}>
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-start gap-3">
            {isSyntheticRun || isLegacyRun ? (
              <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-600 dark:text-red-400" />
            ) : (
              <>
                {run.verdict === 'Candidata a demo' && <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0" />}
                {run.verdict === 'Insuficiente' && <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />}
                {run.verdict === 'Descartada' && <XCircle className="mt-0.5 h-5 w-5 shrink-0" />}
              </>
            )}
            <div>
              <div className="flex flex-wrap items-baseline gap-2.5">
                {isSyntheticRun && (
                  <span className="rounded border border-red-400 bg-red-100 px-1.5 py-0.5 text-[10px] font-bold uppercase text-red-800 dark:border-red-700 dark:bg-red-950 dark:text-red-300">
                    SINTÉTICO O CONTAMINADO
                  </span>
                )}
                {!isSyntheticRun && isLegacyRun && (
                  <span className="rounded border border-red-400 bg-red-100 px-1.5 py-0.5 text-[10px] font-bold uppercase text-red-800 dark:border-red-700 dark:bg-red-950 dark:text-red-300">
                    MOTOR ANTIGUO
                  </span>
                )}
                {run.finalTestContaminated && (
                  <span className="rounded border border-red-400 bg-red-100 px-1.5 py-0.5 text-[10px] font-bold uppercase text-red-800 dark:border-red-700 dark:bg-red-950 dark:text-red-300">
                    PRUEBA FINAL CONTAMINADA
                  </span>
                )}
                <h1 className="text-lg font-semibold">
                  Veredicto:{' '}
                  {isSyntheticRun
                    ? 'No válido: datos sintéticos'
                    : isLegacyRun
                      ? 'Motor antiguo: veredicto no válido'
                      : run.verdict}
                </h1>
                <span className="text-xs font-mono opacity-80">
                  Intento #{run.attemptNumber} · {run.config.strategy} {run.config.strategyVersion || 'v1'} ({stratName}) ·{' '}
                  {run.config.market}
                </span>
              </div>
              <p className="mt-1 text-xs opacity-90">
                {isSyntheticRun
                  ? 'Ejecución realizada sobre datos sintéticos o contaminados (sin validez estadística; ningún veredicto aplicable).'
                  : isLegacyRun
                    ? `Ejecución generada con una versión anterior del motor (${run.engineVersion || 'sin versión'}). Reejecuta el backtest para obtener una evaluación estricta fuera de muestra.`
                    : run.verdictReason}
              </p>
            </div>
          </div>

          <div className="text-xs opacity-85 lg:text-right">
            <div className="font-medium">
              Un resultado positivo en backtest no demuestra rentabilidad futura.
            </div>
            <div className="mt-0.5 text-[11px] opacity-80">
              Funding real por liquidación · Tope 5x apalancamiento · Motor v{run.engineVersion || 'antiguo'} · Semilla {run.config.seed}
            </div>
          </div>
        </div>
      </div>

      {run.selectionMode === 'pooled' && (run.supportAssets?.length ?? 0) > 0 && (
        <div className="flex items-start gap-2.5 rounded-xl border border-teal-300 bg-teal-50/80 px-4 py-3 text-xs text-teal-950 dark:border-teal-800/70 dark:bg-teal-950/35 dark:text-teal-200">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-teal-700 dark:text-teal-400" />
          <span>
            <strong>Walk-Forward con activos de apoyo:</strong> los parámetros se eligieron con{' '}
            <strong>{1 + (run.supportAssets?.length ?? 0)} activos</strong> (
            {[run.config.market, ...(run.supportAssets?.map((s) => s.market) ?? [])].join(', ')}). El veredicto,
            métricas OOS, bootstrap, referencia aleatoria y prueba final son{' '}
            <strong>solo de {run.config.market}</strong>.
          </span>
        </div>
      )}

      {run.windowShiftWarning && (
        <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-2.5 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/20 dark:text-amber-300">
          <Info className="h-4 w-4 shrink-0" />
          <span>{run.windowShiftWarning}</span>
        </div>
      )}

      {showNoSelectionWarning && (
        <div className="rounded-xl border border-amber-300 bg-amber-50/80 px-4 py-3 text-xs text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/30 dark:text-amber-200">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" />
            <div className="space-y-1">
              <div className="font-semibold">
                Ventanas Walk-Forward sin selección ({wfNoSelectionCount} de {wfTotalCount} · máximo{' '}
                {wfMaxTrainTrades} ops de ajuste / mínimo exigido: 50)
              </div>
              <p className="leading-relaxed opacity-90">
                Esta estrategia no genera operaciones suficientes en 12 meses de ajuste para validarse en este
                timeframe. No es evidencia a favor ni en contra. Prueba un timeframe mayor o una estrategia de más
                frecuencia.
              </p>
              {m.totalTrades === 0 && (
                <div className="pt-0.5 font-mono text-[11px] opacity-85">
                  Señales vetadas — OOS: HMM {vetoStats.oosHmmVetoes} · Costes {vetoStats.oosCostVetoes} | Rango
                  completo (referencia): HMM {vetoStats.fullRangeHmmVetoes} · Costes {vetoStats.fullRangeCostVetoes}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Key Metrics Grid (Single elevation hairline cells, tabular figures) */}
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 sm:grid-cols-4 lg:grid-cols-6 dark:border-slate-800 dark:bg-slate-800">
        {[
          {
            label: 'Neto (USDT)',
            val: `${m.netUsdt >= 0 ? '+' : ''}${m.netUsdt.toFixed(2)}`,
            sub: `Bruto ${m.grossUsdt.toFixed(2)}`,
          },
          {
            label: 'Esperanza (R)',
            val: `${m.expectancyR >= 0 ? '+' : ''}${m.expectancyR.toFixed(3)}R`,
            sub: `IC95 [${m.ci95LowerR.toFixed(2)}, ${m.ci95UpperR.toFixed(2)}]`,
          },
          {
            label: 'Profit factor neto',
            val: m.profitFactor.toFixed(2),
            sub: `${m.totalTrades} ops · ${m.winRatePct.toFixed(1)}% gan.`,
          },
          {
            label: 'Drawdown máx. MTM',
            val: `${m.maxDrawdownPct.toFixed(2)}%`,
            sub: `Peor racha ${m.worstStreakDays.toFixed(1)} días`,
          },
          {
            label: 'Comisiones / Funding',
            val: `-${m.feesUsdt.toFixed(1)} / ${m.fundingUsdt >= 0 ? '+' : ''}${m.fundingUsdt.toFixed(1)}`,
            sub: `Coste medio ${m.avgCostR.toFixed(2)}R`,
          },
          {
            label: 'Sharpe / Sortino',
            val: `${m.sharpe.toFixed(2)} / ${m.sortino.toFixed(2)}`,
            sub: `Mercado ${m.timeInMarketPct.toFixed(1)}% · Ambiguas ${m.ambiguousBarsCount}`,
          },
        ].map((k) => (
          <div key={k.label} className="bg-white p-3.5 dark:bg-slate-900">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">{k.label}</div>
            <div className="mt-1 font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">
              {k.val}
            </div>
            <div className="mt-0.5 font-mono text-[11px] text-slate-400">{k.sub}</div>
          </div>
        ))}
      </div>

      {run.config.runMode === 'walk_forward' && run.inSampleMetrics && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/80 px-4 py-2.5 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-300">
          <span className="font-medium text-slate-700 dark:text-slate-200">
            Dentro de muestra (informativo, no decide el veredicto):
          </span>
          <span className="font-mono">
            {run.inSampleMetrics.totalTrades} ops · Neto {run.inSampleMetrics.netUsdt >= 0 ? '+' : ''}
            {run.inSampleMetrics.netUsdt.toFixed(2)} USDT · Esperanza{' '}
            {run.inSampleMetrics.expectancyR.toFixed(3)}R · PF {run.inSampleMetrics.profitFactor.toFixed(2)} · DD{' '}
            {run.inSampleMetrics.maxDrawdownPct.toFixed(1)}%
          </span>
        </div>
      )}

      {/* Sub-navigation Tabs */}
      <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 w-fit dark:bg-slate-900">
        {(
          [
            ['veredicto', 'Curva, criterios y HMM'],
            ['grafico', 'Gráfico y simulador en tiempo real'],
            ['desgloses', 'Desgloses'],
            ['operaciones', `Operaciones (${run.trades.length}) y vetos (${run.rejections.length})`],
          ] as Array<[ReportTab, string]>
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition whitespace-nowrap ${
              tab === id
                ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* TAB 1: Equity + Verdict Criteria + Slippage + HMM Comparison + Walk-Forward */}
      {tab === 'veredicto' && (
        <div className="space-y-6">
          <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <EquityDrawdownChart equityCurve={run.equityCurve} dark={dark} />
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* 9 Criteria Table */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 lg:col-span-7 dark:border-slate-800 dark:bg-slate-900">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Evaluación de los 9 criterios fijos
              </h2>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400">
                      <th className="py-2 pr-3 font-medium">Criterio</th>
                      <th className="py-2 pr-3 font-medium">Umbral</th>
                      <th className="py-2 pr-3 font-medium">Resultado</th>
                      <th className="py-2 text-right font-medium">Estado</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {run.criteria.map((c) => (
                      <tr key={c.id}>
                        <td className="py-2.5 pr-3 text-slate-800 dark:text-slate-200">{c.label}</td>
                        <td className="py-2.5 pr-3 font-mono text-slate-500 dark:text-slate-400">
                          {c.thresholdText}
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-slate-900 dark:text-slate-100">
                          {c.actualText}
                        </td>
                        <td className="py-2.5 text-right font-medium">
                          {c.passed ? (
                            <span className="text-emerald-700 dark:text-emerald-400">Cumple</span>
                          ) : c.insufficient ? (
                            <span className="text-amber-600 dark:text-amber-400">Insuficiente</span>
                          ) : (
                            <span className="text-red-600 dark:text-red-400">Falla</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Slippage Scenarios + Context + HMM Comparison */}
            <div className="space-y-6 lg:col-span-5">
              <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Escenarios de deslizamiento y contexto
                </h2>
                <table className="mt-3 w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                      <th className="py-1.5 font-medium">Deslizamiento</th>
                      <th className="py-1.5 text-right font-medium">Neto (USDT)</th>
                      <th className="py-1.5 text-right font-medium">PF</th>
                      <th className="py-1.5 text-right font-medium">Esperanza</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-mono">
                    {run.slippageScenarios.map((s) => (
                      <tr key={s.bps}>
                        <td className="py-2">{s.bps} pb / lado</td>
                        <td className="py-2 text-right">{s.netUsdt.toFixed(2)}</td>
                        <td className="py-2 text-right">{s.profitFactor.toFixed(2)}</td>
                        <td className="py-2 text-right">{s.expectancyR.toFixed(3)}R</td>
                      </tr>
                    ))}
                  </tbody>
                </table>

                <div className="mt-4 space-y-1 border-t border-slate-100 pt-3 text-xs text-slate-600 dark:border-slate-800 dark:text-slate-400 font-mono">
                  <div className="flex justify-between">
                    <span>Comprar y mantener (contexto):</span>
                    <span>
                      {m.buyHoldReturnPct >= 0 ? '+' : ''}
                      {m.buyHoldReturnPct.toFixed(2)}% (DD {m.buyHoldMaxDrawdownPct.toFixed(1)}%)
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>Referencia aleatoria (200x):</span>
                    <span>
                      Percentil {m.randomPercentile.toFixed(1)} (Mediana {m.randomMedianNetUsdt.toFixed(1)} USDT)
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>Ganancia / Pérdida media:</span>
                    <span>
                      +{m.avgWinR.toFixed(2)}R / {m.avgLossR.toFixed(2)}R
                    </span>
                  </div>
                </div>
              </div>

              {run.hmmComparison && (
                <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Comparación con y sin filtro HMM (5 estados)
                  </h2>
                  <table className="mt-3 w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                        <th className="py-1.5 font-medium">Modo</th>
                        <th className="py-1.5 text-right font-medium">Ops</th>
                        <th className="py-1.5 text-right font-medium">Esperanza</th>
                        <th className="py-1.5 text-right font-medium">DD máx</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-mono">
                      <tr>
                        <td className="py-2 font-sans">Sin filtro HMM</td>
                        <td className="py-2 text-right">{run.hmmComparison.withoutFilter.trades}</td>
                        <td className="py-2 text-right">
                          {run.hmmComparison.withoutFilter.expectancyR.toFixed(3)}R
                        </td>
                        <td className="py-2 text-right">
                          {run.hmmComparison.withoutFilter.maxDrawdownPct.toFixed(2)}%
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 font-sans font-medium text-teal-700 dark:text-teal-400">
                          Con filtro HMM
                        </td>
                        <td className="py-2 text-right">{run.hmmComparison.withFilter.trades}</td>
                        <td className="py-2 text-right">
                          {run.hmmComparison.withFilter.expectancyR.toFixed(3)}R
                        </td>
                        <td className="py-2 text-right">
                          {run.hmmComparison.withFilter.maxDrawdownPct.toFixed(2)}%
                        </td>
                      </tr>
                    </tbody>
                  </table>
                  <div className="mt-3 space-y-1 text-[11px] text-slate-600 dark:text-slate-400">
                    <div>
                      Señales vetadas por régimen HMM: <strong className="font-mono">{run.hmmComparison.withFilter.vetoedSignals}</strong>
                    </div>
                    <div>
                      Prueba obligatoria sin mirar al futuro:{' '}
                      <span className="font-medium text-emerald-700 dark:text-emerald-400">
                        {run.hmmComparison.withFilter.lookaheadInvariantPassed
                          ? 'Aprobada (datos futuros no alteran probabilidades pasadas)'
                          : 'Alerta de variación'}
                      </span>
                    </div>
                    {run.hmmComparison.withFilter.indistinguishableStatesWarning && (
                      <div className="flex items-center gap-1 text-amber-600 dark:text-amber-400">
                        <Info className="h-3.5 w-3.5 shrink-0" />
                        <span>Aviso: dos estados HMM presentan retornos medios cercanos.</span>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {run.walkForwardWindows.length > 0 && (() => {
            const hasPoolContrib = run.walkForwardWindows.some(
              (w) => w.poolContributions && w.poolContributions.length > 0
            );
            return (
            <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Ventanas Walk-Forward fuera de muestra (12m ajuste / 3m prueba)
              </h2>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs font-mono">
                  <thead>
                    <tr className="border-b border-slate-200 font-sans text-slate-500 dark:border-slate-800">
                      <th className="py-2 pr-3 font-medium">Ventana</th>
                      <th className="py-2 pr-3 font-medium">Periodo prueba</th>
                      <th className="py-2 pr-3 font-medium">Parámetros ajustados</th>
                      {hasPoolContrib && (
                        <th className="py-2 pr-3 font-medium">Aportación de ajuste</th>
                      )}
                      <th className="py-2 pr-3 text-right font-medium">Ajuste (Ops / Esp.)</th>
                      <th className="py-2 pr-3 text-right font-medium">Ops prueba</th>
                      <th className="py-2 pr-3 text-right font-medium">Esperanza prueba</th>
                      <th className="py-2 pr-3 text-right font-medium">Neto (USDT)</th>
                      <th className="py-2 text-right font-medium">Resultado</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {run.walkForwardWindows.map((w) => (
                      <tr key={w.windowIndex}>
                        <td className="py-2 pr-3">WF #{w.windowIndex}</td>
                        <td className="py-2 pr-3">
                          {new Date(w.testStart * 1000).toISOString().slice(0, 10)} →{' '}
                          {new Date(w.testEnd * 1000).toISOString().slice(0, 10)}
                        </td>
                        <td className="py-2 pr-3 text-[11px] text-slate-500 dark:text-slate-400">
                          {Object.entries(w.selectedParams)
                            .map(([k, v]) => `${k}=${v}`)
                            .join(', ')}
                        </td>
                        {hasPoolContrib && (
                          <td className="py-2 pr-3 text-[11px] text-slate-600 dark:text-slate-300">
                            {w.poolContributions && w.poolContributions.length > 0 ? (
                              <div className="flex flex-wrap gap-x-2 gap-y-0.5">
                                {w.poolContributions.map((c) => {
                                  const shortSym = c.symbol.replace('-USDT-SWAP', '');
                                  return c.participated === false ? (
                                    <span
                                      key={c.datasetId}
                                      title={c.exclusionReason || 'Excluido de esta ventana por historia insuficiente'}
                                      className="text-slate-400 dark:text-slate-500"
                                    >
                                      {shortSym}: excl.
                                    </span>
                                  ) : (
                                    <span key={c.datasetId}>
                                      {shortSym}: {c.trainTrades}
                                    </span>
                                  );
                                })}
                              </div>
                            ) : (
                              '—'
                            )}
                          </td>
                        )}
                        <td className="py-2 pr-3 text-right text-slate-500">
                          {w.trainTrades} / {w.trainExpectancyR.toFixed(3)}R
                        </td>
                        <td className="py-2 pr-3 text-right">{w.testTrades}</td>
                        <td className="py-2 pr-3 text-right">{w.testExpectancyR.toFixed(3)}R</td>
                        <td className="py-2 pr-3 text-right">{w.testNetUsdt.toFixed(2)}</td>
                        <td className="py-2 text-right font-sans">
                          {w.noSelection ? (
                            <span className="text-amber-600 dark:text-amber-400">
                              Sin selección (&lt;50 ops)
                            </span>
                          ) : (
                            <span className={w.positive ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}>
                              {w.positive ? 'Positiva' : 'Negativa'}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            );
          })()}

          {run.neighborHeatmap && run.neighborHeatmap.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Mapa de estabilidad de parámetros vecinos (3×3 pre-holdout)
                </h2>
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  Todas las celdas vecinas deben superar 0R con &gt;0 operaciones (sin incluir los 6m finales)
                </span>
              </div>
              {run.neighborGridSummary?.atBoundary && (
                <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-1.5 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/20 dark:text-amber-300">
                  Rejilla recortada ({run.neighborGridSummary.evaluatedCells}/{run.neighborGridSummary.expectedCells} celdas): algún parámetro está en su límite mínimo o máximo.
                </div>
              )}
              <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-3">
                {run.neighborHeatmap.map((cell, idx) => {
                  const hasTrades = cell.trades > 0;
                  const tone = !hasTrades
                    ? 'border-red-300 bg-red-50/80 text-red-900 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-200'
                    : cell.expectancyR > 0.05
                      ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-200'
                      : cell.expectancyR > 0
                        ? 'border-teal-200 bg-teal-50/60 text-teal-900 dark:border-teal-900/60 dark:bg-teal-950/30 dark:text-teal-200'
                        : 'border-red-200 bg-red-50/60 text-red-900 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200';
                  return (
                    <div
                      key={idx}
                      className={`rounded-lg border p-3 ${tone} ${
                        cell.isCenter ? 'ring-2 ring-teal-600 dark:ring-teal-400' : ''
                      }`}
                    >
                      <div className="flex items-center justify-between text-[11px] font-mono opacity-80">
                        <span>
                          {cell.param0Key}={cell.param0Val}
                          {cell.param1Key !== undefined ? ` · ${cell.param1Key}=${cell.param1Val}` : ''}
                        </span>
                        {cell.isCenter && (
                          <span className="font-sans font-semibold text-teal-700 dark:text-teal-300">
                            Base
                          </span>
                        )}
                      </div>
                      <div className="mt-1.5 flex items-baseline justify-between font-mono">
                        <span className="text-sm font-semibold">
                          {hasTrades
                            ? `${cell.expectancyR >= 0 ? '+' : ''}${cell.expectancyR.toFixed(3)}R`
                            : '0 ops · falla'}
                        </span>
                        <span className="text-xs opacity-80">
                          {cell.trades} ops · {cell.netUsdt >= 0 ? '+' : ''}
                          {cell.netUsdt.toFixed(0)} USDT
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: Candlestick Chart + Entries/Exits + Real-time Indicator Replay */}
      {tab === 'grafico' && (
        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          {chartCandles.length > 0 ? (
            <RealtimeIndicatorSimulator
              candles={chartCandles}
              trades={run.trades}
              hmmTimeline={run.hmmTimeline}
              focusedTrade={focusedTrade}
              onClearFocusedTrade={() => setFocusedTrade(null)}
              dark={dark}
            />
          ) : (
            <p className="text-xs text-slate-500">
              No se encontró el conjunto de velas original en local para dibujar las operaciones.
            </p>
          )}
        </div>
      )}

      {/* TAB 3: Breakdowns */}
      {tab === 'desgloses' && (
        <div className="space-y-6">
          {m.totalTrades === 0 && (
            <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-5 dark:border-amber-900/60 dark:bg-amber-950/25">
              <h2 className="text-sm font-semibold text-amber-950 dark:text-amber-200">
                Desglose de vetos y bloqueos (0 operaciones OOS)
              </h2>
              <p className="mt-1 text-xs text-amber-900/90 dark:text-amber-300/90">
                No se ejecutaron operaciones fuera de muestra. Recuento de señales bloqueadas por los filtros del motor:
              </p>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3 font-mono text-xs">
                <div className="rounded-lg border border-amber-200/80 bg-white/80 p-3 dark:border-amber-900/50 dark:bg-slate-900/70">
                  <div className="font-sans text-[11px] text-slate-500 dark:text-slate-400">
                    Señales vetadas por HMM
                  </div>
                  <div className="mt-1 text-base font-semibold text-slate-900 dark:text-slate-100">
                    {vetoStats.oosHmmVetoes} OOS
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500">
                    Rango completo: {vetoStats.fullRangeHmmVetoes}
                  </div>
                </div>
                <div className="rounded-lg border border-amber-200/80 bg-white/80 p-3 dark:border-amber-900/50 dark:bg-slate-900/70">
                  <div className="font-sans text-[11px] text-slate-500 dark:text-slate-400">
                    Señales vetadas por filtro de costes
                  </div>
                  <div className="mt-1 text-base font-semibold text-slate-900 dark:text-slate-100">
                    {vetoStats.oosCostVetoes} OOS
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500">
                    Rango completo: {vetoStats.fullRangeCostVetoes}
                  </div>
                </div>
                <div className="rounded-lg border border-amber-200/80 bg-white/80 p-3 dark:border-amber-900/50 dark:bg-slate-900/70">
                  <div className="font-sans text-[11px] text-slate-500 dark:text-slate-400">
                    Otros rechazos / Sin selección WF
                  </div>
                  <div className="mt-1 text-base font-semibold text-slate-900 dark:text-slate-100">
                    {vetoStats.oosOtherVetoes} OOS
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500">
                    {wfTotalCount > 0
                      ? `Sin selección: ${wfNoSelectionCount}/${wfTotalCount} (máx ${wfMaxTrainTrades}/50 ops)`
                      : 'Modo sin ventanas WF'}
                  </div>
                </div>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          {[
            ['Desglose por año', run.breakdowns.byYear],
            ['Desglose por lado', run.breakdowns.bySide],
            ['Desglose por motivo de salida', run.breakdowns.byExitReason],
            ['Desglose por régimen HMM', run.breakdowns.byRegime],
            ['Desglose mensual', run.breakdowns.byMonth],
          ].map(([title, rows]) => (
            <div
              key={title as string}
              className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
            >
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {title as string}
              </h2>
              <div className="mt-3 max-h-64 overflow-y-auto">
                <table className="w-full border-collapse text-left text-xs font-mono">
                  <thead>
                    <tr className="border-b border-slate-200 font-sans text-slate-500 dark:border-slate-800">
                      <th className="py-1.5 font-medium">Segmento</th>
                      <th className="py-1.5 text-right font-medium">Ops</th>
                      <th className="py-1.5 text-right font-medium">Gan %</th>
                      <th className="py-1.5 text-right font-medium">Esp. R</th>
                      <th className="py-1.5 text-right font-medium">Neto</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {(rows as typeof run.breakdowns.byYear).map((b) => (
                      <tr key={b.key}>
                        <td className="py-1.5 font-sans">{b.key}</td>
                        <td className="py-1.5 text-right">{b.trades}</td>
                        <td className="py-1.5 text-right">{b.winRatePct.toFixed(1)}%</td>
                        <td className="py-1.5 text-right">{b.expectancyR.toFixed(3)}R</td>
                        <td
                          className={`py-1.5 text-right ${
                            b.netUsdt >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                          }`}
                        >
                          {b.netUsdt.toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
          </div>
        </div>
      )}

      {/* TAB 4: Trades & Rejections */}
      {tab === 'operaciones' && (
        <div className="space-y-6">
          <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Registro de operaciones ({filteredTrades.length})
              </h2>
              <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 text-xs dark:bg-slate-800">
                {(['all', 'long', 'short'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setTradeFilter(f)}
                    className={`rounded px-2.5 py-1 font-medium ${
                      tradeFilter === f
                        ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                        : 'text-slate-500'
                    }`}
                  >
                    {f === 'all' ? 'Todas' : f === 'long' ? 'Largos' : 'Cortos'}
                  </button>
                ))}
              </div>
            </div>

            <div className="max-h-96 overflow-auto">
              <table className="w-full border-collapse text-left text-xs font-mono">
                <thead>
                  <tr className="border-b border-slate-200 font-sans text-slate-500 dark:border-slate-800">
                    <th className="py-2 pr-3 font-medium">#</th>
                    <th className="py-2 pr-3 font-medium">Entrada UTC</th>
                    <th className="py-2 pr-3 font-medium">Lado</th>
                    <th className="py-2 pr-3 text-right font-medium">Contratos</th>
                    <th className="py-2 pr-3 text-right font-medium">Entrada / Salida</th>
                    <th className="py-2 pr-3 font-medium">Motivo</th>
                    <th className="py-2 pr-3 text-right font-medium">Comis. / Fund.</th>
                    <th className="py-2 pr-3 text-right font-medium">Neto USDT</th>
                    <th className="py-2 pr-3 text-right font-medium">R</th>
                    <th className="py-2 text-right font-medium">Gráfico</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredTrades.slice(0, 300).map((t) => (
                    <tr key={t.id}>
                      <td className="py-2 pr-3 text-slate-400">{t.id}</td>
                      <td className="py-2 pr-3">
                        {new Date(t.entryTime * 1000).toISOString().replace('T', ' ').slice(0, 16)}
                      </td>
                      <td className="py-2 pr-3 font-sans">
                        <span className={t.side === 'long' ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}>
                          {t.side === 'long' ? 'Largo' : 'Corto'}
                        </span>
                      </td>
                      <td className="py-2 pr-3 text-right">{t.contracts}</td>
                      <td className="py-2 pr-3 text-right">
                        {t.entryPrice.toFixed(2)} → {t.exitPrice.toFixed(2)}
                      </td>
                      <td className="py-2 pr-3 font-sans">
                        {t.exitReason}
                        {t.ambiguousBar ? ' (ambigua)' : ''}
                      </td>
                      <td className="py-2 pr-3 text-right text-slate-500">
                        -{t.feesUsdt.toFixed(2)} / {t.fundingUsdt.toFixed(2)}
                      </td>
                      <td
                        className={`py-2 pr-3 text-right font-semibold ${
                          t.netUsdt >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                        }`}
                      >
                        {t.netUsdt >= 0 ? '+' : ''}
                        {t.netUsdt.toFixed(2)}
                      </td>
                      <td className="py-2 pr-3 text-right">{t.rMultiple.toFixed(2)}R</td>
                      <td className="py-2 text-right font-sans">
                        <button
                          type="button"
                          onClick={() => {
                            setFocusedTrade(t);
                            setTab('grafico');
                          }}
                          className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:underline dark:text-teal-400"
                        >
                          <Crosshair className="h-3 w-3" />
                          Ver
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Señales rechazadas por filtros de coste, riesgo o HMM ({run.rejections.length})
            </h2>
            <div className="mt-3 max-h-64 overflow-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                    <th className="py-1.5 pr-3 font-medium">Fecha UTC</th>
                    <th className="py-1.5 pr-3 font-medium">Señal</th>
                    <th className="py-1.5 pr-3 font-medium">Régimen</th>
                    <th className="py-1.5 font-medium">Motivo del veto</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {run.rejections.slice(0, 200).map((rej, idx) => (
                    <tr key={idx}>
                      <td className="py-1.5 pr-3 font-mono text-slate-500">
                        {new Date(rej.time * 1000).toISOString().replace('T', ' ').slice(0, 16)}
                      </td>
                      <td className="py-1.5 pr-3">{rej.signalLabel}</td>
                      <td className="py-1.5 pr-3 font-mono">{rej.regime}</td>
                      <td className="py-1.5 text-slate-700 dark:text-slate-300">{rej.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
