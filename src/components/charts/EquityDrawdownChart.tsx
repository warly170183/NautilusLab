import { useEffect, useRef } from 'react';
import {
  AreaSeries,
  ColorType,
  createChart,
  LineSeries,
  type UTCTimestamp,
} from 'lightweight-charts';
import type { EquityPoint } from '../../types/nautilab';

interface Props {
  equityCurve: EquityPoint[];
  dark: boolean;
  showBuyHold?: boolean;
}

export function EquityDrawdownChart({ equityCurve, dark, showBuyHold = true }: Props) {
  const equityRef = useRef<HTMLDivElement>(null);
  const ddRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!equityRef.current || !ddRef.current || equityCurve.length === 0) return;

    // Downsample gracefully for ultra-fast rendering on 70k+ points
    const step = Math.max(1, Math.floor(equityCurve.length / 1800));
    const sampled: EquityPoint[] = [];
    for (let i = 0; i < equityCurve.length; i += step) {
      sampled.push(equityCurve[i]);
    }
    if (sampled[sampled.length - 1] !== equityCurve[equityCurve.length - 1]) {
      sampled.push(equityCurve[equityCurve.length - 1]);
    }

    const bg = dark ? '#0f172a' : '#ffffff';
    const text = dark ? '#94a3b8' : '#475569';
    const grid = dark ? '#1e293b' : '#f1f5f9';
    const border = dark ? '#334155' : '#e2e8f0';

    const eqChart = createChart(equityRef.current, {
      height: 260,
      layout: {
        background: { type: ColorType.Solid, color: bg },
        textColor: text,
        fontFamily: 'JetBrains Mono, monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: grid },
        horzLines: { color: grid },
      },
      rightPriceScale: { borderColor: border },
      timeScale: { borderColor: border, timeVisible: true },
      crosshair: { mode: 1 },
    });

    const strategySeries = eqChart.addSeries(AreaSeries, {
      lineColor: '#0f766e',
      topColor: 'rgba(15, 118, 110, 0.24)',
      bottomColor: 'rgba(15, 118, 110, 0.01)',
      lineWidth: 2,
      title: 'Estrategia (USDT)',
    });

    strategySeries.setData(
      sampled.map((p) => ({
        time: p.time as UTCTimestamp,
        value: Number(p.equity.toFixed(2)),
      }))
    );

    if (showBuyHold) {
      const bhSeries = eqChart.addSeries(LineSeries, {
        color: dark ? '#64748b' : '#94a3b8',
        lineWidth: 1,
        lineStyle: 2,
        title: 'Comprar y mantener',
      });
      bhSeries.setData(
        sampled.map((p) => ({
          time: p.time as UTCTimestamp,
          value: Number(p.buyHoldEquity.toFixed(2)),
        }))
      );
    }

    const ddChart = createChart(ddRef.current, {
      height: 130,
      layout: {
        background: { type: ColorType.Solid, color: bg },
        textColor: text,
        fontFamily: 'JetBrains Mono, monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: grid },
        horzLines: { color: grid },
      },
      rightPriceScale: { borderColor: border },
      timeScale: { borderColor: border, timeVisible: true },
    });

    const ddSeries = ddChart.addSeries(AreaSeries, {
      lineColor: '#dc2626',
      topColor: 'rgba(220, 38, 38, 0.04)',
      bottomColor: 'rgba(220, 38, 38, 0.24)',
      lineWidth: 1,
      title: 'Drawdown %',
    });

    ddSeries.setData(
      sampled.map((p) => ({
        time: p.time as UTCTimestamp,
        value: -Number(p.drawdownPct.toFixed(2)),
      }))
    );

    eqChart.timeScale().fitContent();
    ddChart.timeScale().fitContent();

    const ro = new ResizeObserver(() => {
      if (equityRef.current) eqChart.applyOptions({ width: equityRef.current.clientWidth });
      if (ddRef.current) ddChart.applyOptions({ width: ddRef.current.clientWidth });
    });
    ro.observe(equityRef.current);
    ro.observe(ddRef.current);

    return () => {
      ro.disconnect();
      eqChart.remove();
      ddChart.remove();
    };
  }, [equityCurve, dark, showBuyHold]);

  return (
    <div className="space-y-3">
      <div>
        <div className="mb-1.5 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
          <span>Curva de equity marcada a mercado (USDT)</span>
          <span className="font-mono">Línea continua: Estrategia · Discontinua: Comprar y mantener</span>
        </div>
        <div ref={equityRef} className="w-full overflow-hidden rounded-lg border border-slate-200 dark:border-slate-800" />
      </div>
      <div>
        <div className="mb-1.5 text-xs text-slate-500 dark:text-slate-400">
          Drawdown marcado a mercado (%)
        </div>
        <div ref={ddRef} className="w-full overflow-hidden rounded-lg border border-slate-200 dark:border-slate-800" />
      </div>
    </div>
  );
}
