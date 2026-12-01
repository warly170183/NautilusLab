import { useEffect, useMemo, useState } from 'react';
import { ArrowUpDown } from 'lucide-react';
import { isLegacyEngineRun } from '../../engine/backtestEngine';
import { isSyntheticOrContaminatedRun } from '../../data/dataIntegrity';
import type { BacktestRun, DatasetRecord } from '../../types/nautilab';
import { MultiEquityChart } from '../charts/MultiEquityChart';

interface Props {
  runs: BacktestRun[];
  datasets?: DatasetRecord[];
  dark: boolean;
  onOpenReport: (runId: string) => void;
}

type SortKey = 'netUsdt' | 'expectancyR' | 'profitFactor' | 'maxDrawdownPct' | 'sharpe' | 'totalTrades';

export function ComparatorView({ runs, datasets, dark, onOpenReport }: Props) {
  const [sortBy, setSortBy] = useState<SortKey>('expectancyR');
  const [sortDesc, setSortDesc] = useState(true);

  // Spec rule (p. 9): compare runs side-by-side ONLY if they share the same period & costs
  const groups = useMemo(() => {
    const map = new Map<string, BacktestRun[]>();
    for (const r of runs) {
      const c = r.config.costs;
      const key = `${r.config.market} | ${r.config.startDate}→${r.config.endDate} | cap:${c.initialCapital} | risk:${c.riskPct}% | fees:${c.makerFeePct}/${c.takerFeePct}% | slip:${c.slippageBps}pb`;
      const arr = map.get(key);
      if (arr) arr.push(r);
      else map.set(key, [r]);
    }
    return Array.from(map.entries());
  }, [runs]);

  const [selectedGroupKey, setSelectedGroupKey] = useState<string>(groups[0]?.[0] ?? '');

  const resolvedGroupKey = useMemo(() => {
    if (groups.some(([k]) => k === selectedGroupKey)) return selectedGroupKey;
    return groups[0]?.[0] ?? '';
  }, [groups, selectedGroupKey]);

  const activeGroup = useMemo(() => {
    const found = groups.find(([k]) => k === resolvedGroupKey) ?? groups[0];
    if (!found) return [];
    const list = [...found[1]];
    list.sort((a, b) => {
      const va = a.metrics[sortBy];
      const vb = b.metrics[sortBy];
      return sortDesc ? vb - va : va - vb;
    });
    return list;
  }, [groups, resolvedGroupKey, sortBy, sortDesc]);

  const [selectedRunIds, setSelectedRunIds] = useState<string[]>([]);

  // When switching homogeneous group, auto-select up to 4 runs from that group
  useEffect(() => {
    const groupIds = activeGroup.map((r) => r.id);
    setSelectedRunIds((prev) => {
      const stillValid = prev.filter((id) => groupIds.includes(id));
      if (stillValid.length > 0) return stillValid;
      return groupIds.slice(0, 4);
    });
  }, [resolvedGroupKey, activeGroup.length]);

  const selectedRuns = useMemo(
    () => activeGroup.filter((r) => selectedRunIds.includes(r.id)),
    [activeGroup, selectedRunIds]
  );

  const toggleRunSelection = (id: string) => {
    setSelectedRunIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const toggleSort = (key: SortKey) => {
    if (sortBy === key) setSortDesc((d) => !d);
    else {
      setSortBy(key);
      setSortDesc(key !== 'maxDrawdownPct');
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
          Comparador de ejecuciones
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Por rigor estadístico, solo se comparan lado a lado ejecuciones que comparten exactamente el mismo mercado, periodo, capital, riesgo y costes. Marca las casillas para superponer sus curvas de equidad.
        </p>
      </div>

      {runs.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900">
          Ejecuta al menos dos estrategias sobre el mismo mercado, periodo y costes para compararlas aquí.
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <label htmlFor="group-sel" className="text-xs font-medium text-slate-600 dark:text-slate-400">
                Grupo homogéneo (periodo y costes):
              </label>
              <select
                id="group-sel"
                value={resolvedGroupKey}
                onChange={(e) => setSelectedGroupKey(e.target.value)}
                className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-mono text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              >
                {groups.map(([key, arr]) => (
                  <option key={key} value={key}>
                    ({arr.length} ejec.) {key}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-mono text-slate-500 dark:text-slate-400">
                {selectedRuns.length}/{activeGroup.length} seleccionadas
              </span>
              <button
                type="button"
                onClick={() => setSelectedRunIds(activeGroup.slice(0, 8).map((r) => r.id))}
                className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
              >
                Seleccionar todas
              </button>
              <button
                type="button"
                onClick={() => setSelectedRunIds(activeGroup.slice(0, 3).map((r) => r.id))}
                className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
              >
                Top 3
              </button>
              <button
                type="button"
                onClick={() => setSelectedRunIds([])}
                className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400"
              >
                Limpiar
              </button>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <MultiEquityChart runs={selectedRuns} dark={dark} />
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
                    <th className="px-4 py-3 font-medium">Gráfico</th>
                    <th className="px-4 py-3 font-medium">Estrategia / Intento</th>
                    <th className="px-4 py-3 font-medium">HMM</th>
                    <th className="px-4 py-3 font-medium">Veredicto</th>
                    {(
                      [
                        ['totalTrades', 'Ops'],
                        ['expectancyR', 'Esperanza R'],
                        ['profitFactor', 'Profit Factor'],
                        ['netUsdt', 'Neto USDT'],
                        ['maxDrawdownPct', 'DD máx %'],
                        ['sharpe', 'Sharpe'],
                      ] as Array<[SortKey, string]>
                    ).map(([k, lbl]) => (
                      <th key={k} className="px-4 py-3 text-right font-medium">
                        <button
                          type="button"
                          onClick={() => toggleSort(k)}
                          className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-100"
                        >
                          <span>{lbl}</span>
                          <ArrowUpDown className="h-3 w-3" />
                        </button>
                      </th>
                    ))}
                    <th className="px-4 py-3 text-right font-medium">Informe</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-mono">
                  {activeGroup.map((r) => {
                    const checked = selectedRunIds.includes(r.id);
                    const isSynth = isSyntheticOrContaminatedRun(r, datasets);
                    const isLegacy = isLegacyEngineRun(r);
                    return (
                      <tr
                        key={r.id}
                        className={`hover:bg-slate-50/70 dark:hover:bg-slate-800/40 ${
                          checked ? 'bg-teal-50/30 dark:bg-teal-950/15' : ''
                        }`}
                      >
                        <td className="px-4 py-3">
                          <input
                            type="checkbox"
                            aria-label={`Superponer ${r.config.strategy} intento ${r.attemptNumber}`}
                            checked={checked}
                            onChange={() => toggleRunSelection(r.id)}
                            className="h-4 w-4 rounded border-slate-300 accent-teal-700 cursor-pointer"
                          />
                        </td>
                        <td className="px-4 py-3 font-sans">
                          <div className="font-semibold text-slate-900 dark:text-slate-100">
                            {r.config.strategy} {r.config.strategyVersion || 'v1'} · Intento #{r.attemptNumber}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {r.config.runMode === 'walk_forward' ? 'Walk-Forward' : 'Directo'} · sem. {r.config.seed}
                          </div>
                        </td>
                        <td className="px-4 py-3 font-sans text-slate-600 dark:text-slate-300">
                          {r.config.costs.useHmmFilter ? 'Activo' : 'Desactivado'}
                        </td>
                        <td className="px-4 py-3 font-sans font-medium">
                          {isSynth ? (
                            <div className="space-y-0.5">
                              <span className="inline-block rounded border border-red-300 bg-red-100 px-1 py-0.5 text-[9px] font-bold uppercase text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-300">
                                SINTÉTICO O CONTAMINADO
                              </span>
                              <div className="text-[11px] text-red-600 dark:text-red-400">
                                No válido: datos sintéticos
                              </div>
                            </div>
                          ) : isLegacy ? (
                            <div className="space-y-0.5">
                              <span className="inline-block rounded border border-red-300 bg-red-100 px-1 py-0.5 text-[9px] font-bold uppercase text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-300">
                                MOTOR ANTIGUO
                              </span>
                              <div className="text-[11px] text-red-600 dark:text-red-400">
                                Motor antiguo: veredicto no válido
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-0.5">
                              <span
                                className={
                                  r.verdict === 'Candidata a demo'
                                    ? 'text-emerald-700 dark:text-emerald-400'
                                    : r.verdict === 'Insuficiente'
                                      ? 'text-amber-600 dark:text-amber-400'
                                      : 'text-red-600 dark:text-red-400'
                                }
                              >
                                {r.verdict}
                              </span>
                              {r.finalTestContaminated && (
                                <div className="text-[10px] font-semibold uppercase text-red-600 dark:text-red-400">
                                  Prueba final contaminada
                                </div>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">{r.metrics.totalTrades}</td>
                        <td className="px-4 py-3 text-right">{r.metrics.expectancyR.toFixed(3)}R</td>
                        <td className="px-4 py-3 text-right">{r.metrics.profitFactor.toFixed(2)}</td>
                        <td
                          className={`px-4 py-3 text-right font-semibold ${
                            r.metrics.netUsdt >= 0
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-red-600 dark:text-red-400'
                          }`}
                        >
                          {r.metrics.netUsdt >= 0 ? '+' : ''}
                          {r.metrics.netUsdt.toFixed(2)}
                        </td>
                        <td className="px-4 py-3 text-right">{r.metrics.maxDrawdownPct.toFixed(2)}%</td>
                        <td className="px-4 py-3 text-right">{r.metrics.sharpe.toFixed(2)}</td>
                        <td className="px-4 py-3 text-right font-sans">
                          <button
                            type="button"
                            onClick={() => onOpenReport(r.id)}
                            className="text-xs font-medium text-teal-700 hover:underline dark:text-teal-400"
                          >
                            Abrir
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
