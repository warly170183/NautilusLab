import { useMemo, useState } from 'react';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { BacktestRun } from '../../types/nautilab';

interface Props {
  runs: BacktestRun[];
  dark: boolean;
}

type ChartMetricMode = 'returnPct' | 'equity' | 'drawdownPct';

const PALETTE = [
  '#0f766e',
  '#0284c7',
  '#d97706',
  '#7c3aed',
  '#dc2626',
  '#16a34a',
  '#db2777',
  '#0891b2',
];

function formatShortDate(epochSec: number): string {
  const iso = new Date(epochSec * 1000).toISOString();
  return `${iso.slice(2, 10)}`;
}

function formatFullUtc(epochSec: number): string {
  return new Date(epochSec * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

export function MultiEquityChart({ runs, dark }: Props) {
  const [metricMode, setMetricMode] = useState<ChartMetricMode>('returnPct');
  const [showBuyHold, setShowBuyHold] = useState<boolean>(false);

  const visibleRuns = useMemo(() => runs.slice(0, 8), [runs]);

  const { chartData, seriesMeta } = useMemo(() => {
    if (visibleRuns.length === 0) {
      return { chartData: [], seriesMeta: [] as Array<{ key: string; label: string; color: string }> };
    }

    let minT = Infinity;
    let maxT = -Infinity;
    for (const r of visibleRuns) {
      if (r.equityCurve.length > 0) {
        minT = Math.min(minT, r.equityCurve[0].time);
        maxT = Math.max(maxT, r.equityCurve[r.equityCurve.length - 1].time);
      }
    }

    if (!Number.isFinite(minT) || !Number.isFinite(maxT) || maxT <= minT) {
      return { chartData: [], seriesMeta: [] as Array<{ key: string; label: string; color: string }> };
    }

    const SAMPLES = 240;
    const stepSec = (maxT - minT) / SAMPLES;
    const gridTimes: number[] = [];
    for (let s = 0; s <= SAMPLES; s++) {
      gridTimes.push(Math.round(minT + s * stepSec));
    }

    const meta = visibleRuns.map((r, idx) => ({
      key: `run_${r.id}`,
      label: `${r.config.strategy} #${r.attemptNumber} (${r.config.costs.useHmmFilter ? 'HMM' : 'sin HMM'})`,
      color: PALETTE[idx % PALETTE.length],
    }));

    const pointers = visibleRuns.map(() => 0);
    let bhPeak = 0;

    const rows = gridTimes.map((t) => {
      const row: Record<string, number | string> = {
        time: t,
        dateLabel: formatShortDate(t),
      };

      visibleRuns.forEach((r, idx) => {
        const curve = r.equityCurve;
        if (curve.length === 0) return;

        let ptr = pointers[idx];
        while (ptr + 1 < curve.length && curve[ptr + 1].time <= t) {
          ptr++;
        }
        pointers[idx] = ptr;

        const pt = curve[ptr];
        if (!pt || pt.time > t) return;

        const cap = r.config.costs.initialCapital || 10000;
        let val: number;
        if (metricMode === 'returnPct') {
          val = ((pt.equity - cap) / cap) * 100;
        } else if (metricMode === 'equity') {
          val = pt.equity;
        } else {
          val = -Math.abs(pt.drawdownPct);
        }
        row[meta[idx].key] = Number(val.toFixed(2));

        if (idx === 0 && showBuyHold) {
          if (pt.buyHoldEquity > bhPeak) bhPeak = pt.buyHoldEquity;
          let bhVal: number;
          if (metricMode === 'returnPct') {
            bhVal = ((pt.buyHoldEquity - cap) / cap) * 100;
          } else if (metricMode === 'equity') {
            bhVal = pt.buyHoldEquity;
          } else {
            const bhDd = bhPeak > 0 ? ((bhPeak - pt.buyHoldEquity) / bhPeak) * 100 : 0;
            bhVal = -Math.abs(bhDd);
          }
          row.buyHold = Number(bhVal.toFixed(2));
        }
      });

      return row;
    });

    return { chartData: rows, seriesMeta: meta };
  }, [visibleRuns, metricMode, showBuyHold]);

  if (runs.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-slate-200 px-4 py-10 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
        Selecciona al menos una ejecución en la tabla inferior para superponer su curva de equidad.
      </div>
    );
  }

  const axisColor = dark ? '#94a3b8' : '#64748b';
  const gridColor = dark ? '#1e293b' : '#e2e8f0';
  const refLineValue = metricMode === 'equity' ? visibleRuns[0]?.config.costs.initialCapital || 10000 : 0;

  const formatYAxis = (v: number) => {
    if (metricMode === 'equity') return `${Math.round(v).toLocaleString('es-ES')}`;
    return `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Superposición de curvas de equidad ({visibleRuns.length} seleccionadas)
          </h2>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Visualización sincronizada temporalmente con Recharts · Máximo 8 series simultáneas.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
            <input
              type="checkbox"
              checked={showBuyHold}
              onChange={(e) => setShowBuyHold(e.target.checked)}
              className="rounded border-slate-300 accent-teal-700"
            />
            <span>Comprar y mantener</span>
          </label>

          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 text-xs dark:bg-slate-950">
            {(
              [
                ['returnPct', 'Rendimiento %'],
                ['equity', 'Equidad USDT'],
                ['drawdownPct', 'Drawdown %'],
              ] as Array<[ChartMetricMode, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setMetricMode(id)}
                className={`rounded-md px-2.5 py-1 font-medium transition-colors whitespace-nowrap ${
                  metricMode === id
                    ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="h-[340px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={chartData} margin={{ top: 10, right: 16, left: 6, bottom: 8 }}>
            <CartesianGrid stroke={gridColor} strokeDasharray="3 3" vertical={false} />
            <XAxis
              dataKey="dateLabel"
              stroke={axisColor}
              tick={{ fontSize: 11, fontFamily: 'JetBrains Mono, monospace' }}
              minTickGap={36}
            />
            <YAxis
              stroke={axisColor}
              tick={{ fontSize: 11, fontFamily: 'JetBrains Mono, monospace' }}
              tickFormatter={formatYAxis}
              width={68}
              domain={['auto', 'auto']}
            />
            <ReferenceLine
              y={refLineValue}
              stroke={dark ? '#475569' : '#94a3b8'}
              strokeDasharray="4 4"
            />
            <Tooltip
              content={({ active, payload }) => {
                if (!active || !payload || payload.length === 0) return null;
                const row = payload[0]?.payload as { time?: number } | undefined;
                return (
                  <div
                    className={`rounded-lg border px-3 py-2 text-xs shadow-md ${
                      dark
                        ? 'border-slate-700 bg-slate-900 text-slate-100'
                        : 'border-slate-200 bg-white text-slate-900'
                    }`}
                  >
                    <div className="mb-1.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      {row?.time ? formatFullUtc(row.time) : ''}
                    </div>
                    <div className="space-y-1 font-mono">
                      {payload.map((entry) => {
                        const val = Number(entry.value ?? 0);
                        const formatted =
                          metricMode === 'equity'
                            ? `${val.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT`
                            : `${val > 0 ? '+' : ''}${val.toFixed(2)}%`;
                        return (
                          <div key={String(entry.dataKey)} className="flex items-center justify-between gap-4">
                            <span className="font-sans text-[11px]" style={{ color: entry.color }}>
                              {entry.name}
                            </span>
                            <span className="font-semibold">{formatted}</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              }}
            />
            <Legend
              wrapperStyle={{
                fontSize: '11px',
                fontFamily: 'JetBrains Mono, monospace',
                paddingTop: '8px',
              }}
            />
            {seriesMeta.map((s) => (
              <Line
                key={s.key}
                type="monotone"
                dataKey={s.key}
                name={s.label}
                stroke={s.color}
                strokeWidth={2}
                dot={false}
                activeDot={{ r: 4 }}
                isAnimationActive={false}
              />
            ))}
            {showBuyHold && (
              <Line
                type="monotone"
                dataKey="buyHold"
                name="Comprar y mantener"
                stroke={dark ? '#64748b' : '#94a3b8'}
                strokeWidth={1.6}
                strokeDasharray="5 4"
                dot={false}
                isAnimationActive={false}
              />
            )}
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
