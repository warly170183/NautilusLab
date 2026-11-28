import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  HistogramSeries,
  LineSeries,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { Pause, Play, RotateCcw, SkipForward } from 'lucide-react';
import type { IPriceLine } from 'lightweight-charts';
import {
  computeBollinger,
  computeEMA,
  computeKeltner,
  computeMACD,
  computeRSI,
  computeSMCPivotsCausal,
  computeStochastic,
  computeSupertrend,
} from '../../engine/indicators';
import type { Candle, HmmTimelinePoint, TradeRecord } from '../../types/nautilab';

interface Props {
  candles: Candle[];
  trades?: TradeRecord[];
  hmmTimeline?: HmmTimelinePoint[];
  focusedTrade?: TradeRecord | null;
  onClearFocusedTrade?: () => void;
  dark: boolean;
}

type OscillatorMode = 'none' | 'rsi' | 'macd' | 'stoch';

export function RealtimeIndicatorSimulator({
  candles,
  trades = [],
  hmmTimeline = [],
  focusedTrade = null,
  onClearFocusedTrade,
  dark,
}: Props) {
  const mainChartEl = useRef<HTMLDivElement>(null);
  const oscChartEl = useRef<HTMLDivElement>(null);

  const mainChartApi = useRef<IChartApi | null>(null);
  const oscChartApi = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);

  const emaFastSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const emaSlowSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const upperBandSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const lowerBandSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const midBandSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const supertrendSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);

  // When a focusedTrade is outside the latest 1500 bars, center the 1500-bar window on focusedTrade!
  const viewCandles = useMemo(() => {
    if (candles.length <= 1500) return candles;
    if (focusedTrade) {
      const idx = candles.findIndex((c) => c.time >= focusedTrade.entryTime);
      if (idx !== -1) {
        const start = Math.max(0, idx - 400);
        const end = Math.min(candles.length, start + 1500);
        return candles.slice(Math.max(0, end - 1500), end);
      }
    }
    return candles.slice(candles.length - 1500);
  }, [candles, focusedTrade]);

  const [replayIdx, setReplayIdx] = useState<number>(() => Math.max(0, viewCandles.length - 1));
  const [isPlaying, setIsPlaying] = useState(false);
  const [speedMs, setSpeedMs] = useState<number>(180);

  // Real-time indicator toggles & live editable periods
  const [showEma, setShowEma] = useState(true);
  const [emaFastLen, setEmaFastLen] = useState(20);
  const [emaSlowLen, setEmaSlowLen] = useState(50);

  const [bandOverlay, setBandOverlay] = useState<'none' | 'bollinger' | 'keltner'>('bollinger');
  const [showSupertrend, setShowSupertrend] = useState(false);
  const [showSmcPivots, setShowSmcPivots] = useState(true);
  const [showFvg, setShowFvg] = useState(true);
  const [oscMode, setOscMode] = useState<OscillatorMode>('rsi');

  useEffect(() => {
    setReplayIdx(Math.max(0, viewCandles.length - 1));
    setIsPlaying(false);
  }, [viewCandles]);

  // Precompute all causal indicator arrays on viewCandles
  const indicators = useMemo(() => {
    const closes = viewCandles.map((c) => c.close);
    return {
      emaFast: computeEMA(closes, emaFastLen),
      emaSlow: computeEMA(closes, emaSlowLen),
      bb: computeBollinger(closes, 20, 2),
      keltner: computeKeltner(viewCandles, 20, 10, 2),
      supertrend: computeSupertrend(viewCandles, 10, 3),
      smc: computeSMCPivotsCausal(viewCandles),
      rsi: computeRSI(closes, 14),
      macd: computeMACD(closes, 12, 26, 9),
      stoch: computeStochastic(viewCandles, 14, 3, 3),
    };
  }, [viewCandles, emaFastLen, emaSlowLen]);

  // Replay timer loop
  useEffect(() => {
    if (!isPlaying) return;
    const timer = window.setInterval(() => {
      setReplayIdx((prev) => {
        if (prev >= viewCandles.length - 1) {
          setIsPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, speedMs);
    return () => window.clearInterval(timer);
  }, [isPlaying, speedMs, viewCandles.length]);

  // Initialize charts once per theme change
  useEffect(() => {
    if (!mainChartEl.current) return;
    const bg = dark ? '#0f172a' : '#ffffff';
    const text = dark ? '#94a3b8' : '#475569';
    const grid = dark ? '#1e293b' : '#f1f5f9';
    const border = dark ? '#334155' : '#e2e8f0';

    const chart = createChart(mainChartEl.current, {
      height: 380,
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

    const cs = chart.addSeries(CandlestickSeries, {
      upColor: '#16a34a',
      downColor: '#dc2626',
      borderVisible: false,
      wickUpColor: '#16a34a',
      wickDownColor: '#dc2626',
    });

    const markers = createSeriesMarkers(cs, []);
    const emaF = chart.addSeries(LineSeries, { color: '#0284c7', lineWidth: 1, title: `EMA ${emaFastLen}` });
    const emaS = chart.addSeries(LineSeries, { color: '#d97706', lineWidth: 1, title: `EMA ${emaSlowLen}` });
    const upper = chart.addSeries(LineSeries, { color: 'rgba(100,116,139,0.55)', lineWidth: 1, lineStyle: 2 });
    const mid = chart.addSeries(LineSeries, { color: 'rgba(100,116,139,0.4)', lineWidth: 1 });
    const lower = chart.addSeries(LineSeries, { color: 'rgba(100,116,139,0.55)', lineWidth: 1, lineStyle: 2 });
    const st = chart.addSeries(LineSeries, { color: '#0f766e', lineWidth: 2, title: 'Supertrend' });

    mainChartApi.current = chart;
    candleSeriesRef.current = cs;
    markersPluginRef.current = markers;
    emaFastSeriesRef.current = emaF;
    emaSlowSeriesRef.current = emaS;
    upperBandSeriesRef.current = upper;
    midBandSeriesRef.current = mid;
    lowerBandSeriesRef.current = lower;
    supertrendSeriesRef.current = st;

    const ro = new ResizeObserver(() => {
      if (mainChartEl.current) chart.applyOptions({ width: mainChartEl.current.clientWidth });
    });
    ro.observe(mainChartEl.current);

    return () => {
      ro.disconnect();
      chart.remove();
      mainChartApi.current = null;
    };
  }, [dark, emaFastLen, emaSlowLen]);

  // Update main chart data up to replayIdx (real-time simulation without lookahead)
  useEffect(() => {
    if (!candleSeriesRef.current || viewCandles.length === 0) return;
    const end = Math.min(replayIdx, viewCandles.length - 1);
    const slice = viewCandles.slice(0, end + 1);

    candleSeriesRef.current.setData(
      slice.map((c) => ({
        time: c.time as UTCTimestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      }))
    );

    if (emaFastSeriesRef.current && emaSlowSeriesRef.current) {
      if (showEma) {
        emaFastSeriesRef.current.setData(
          slice
            .map((c, idx) =>
              indicators.emaFast[idx] !== null
                ? { time: c.time as UTCTimestamp, value: indicators.emaFast[idx]! }
                : null
            )
            .filter((x): x is { time: UTCTimestamp; value: number } => x !== null)
        );
        emaSlowSeriesRef.current.setData(
          slice
            .map((c, idx) =>
              indicators.emaSlow[idx] !== null
                ? { time: c.time as UTCTimestamp, value: indicators.emaSlow[idx]! }
                : null
            )
            .filter((x): x is { time: UTCTimestamp; value: number } => x !== null)
        );
      } else {
        emaFastSeriesRef.current.setData([]);
        emaSlowSeriesRef.current.setData([]);
      }
    }

    if (upperBandSeriesRef.current && midBandSeriesRef.current && lowerBandSeriesRef.current) {
      if (bandOverlay !== 'none') {
        const src = bandOverlay === 'bollinger' ? indicators.bb : indicators.keltner;
        const mapBand = (pick: (p: (typeof src)[number]) => number | null) =>
          slice
            .map((c, idx) => {
              const v = pick(src[idx]);
              return v !== null ? { time: c.time as UTCTimestamp, value: v } : null;
            })
            .filter((x): x is { time: UTCTimestamp; value: number } => x !== null);
        upperBandSeriesRef.current.setData(mapBand((p) => p.upper));
        midBandSeriesRef.current.setData(mapBand((p) => p.middle));
        lowerBandSeriesRef.current.setData(mapBand((p) => p.lower));
      } else {
        upperBandSeriesRef.current.setData([]);
        midBandSeriesRef.current.setData([]);
        lowerBandSeriesRef.current.setData([]);
      }
    }

    if (supertrendSeriesRef.current) {
      if (showSupertrend) {
        supertrendSeriesRef.current.setData(
          slice
            .map((c, idx) =>
              indicators.supertrend[idx].line !== null
                ? { time: c.time as UTCTimestamp, value: indicators.supertrend[idx].line! }
                : null
            )
            .filter((x): x is { time: UTCTimestamp; value: number } => x !== null)
        );
      } else {
        supertrendSeriesRef.current.setData([]);
      }
    }

    // Trade + SMC pivot markers up to current replay timestamp
    if (markersPluginRef.current) {
      const currentTime = slice[slice.length - 1]?.time ?? 0;
      const firstTime = slice[0]?.time ?? 0;
      const markers: SeriesMarker<Time>[] = [];

      for (const tr of trades) {
        if (tr.entryTime >= firstTime && tr.entryTime <= currentTime) {
          markers.push({
            time: tr.entryTime as UTCTimestamp,
            position: tr.side === 'long' ? 'belowBar' : 'aboveBar',
            color: tr.side === 'long' ? '#16a34a' : '#dc2626',
            shape: tr.side === 'long' ? 'arrowUp' : 'arrowDown',
            text: tr.side === 'long' ? 'L' : 'S',
          });
        }
        if (tr.exitTime >= firstTime && tr.exitTime <= currentTime) {
          markers.push({
            time: tr.exitTime as UTCTimestamp,
            position: tr.side === 'long' ? 'aboveBar' : 'belowBar',
            color: tr.netUsdt >= 0 ? '#0f766e' : '#b91c1c',
            shape: 'circle',
            text: tr.exitReason.slice(0, 3),
          });
        }
      }

      if (showSmcPivots) {
        let lastHIdx = -1;
        let lastLIdx = -1;
        for (let idx = 4; idx <= end; idx++) {
          const st = indicators.smc[idx];
          if (st.lastPivotHigh && st.lastPivotHigh.barIndex !== lastHIdx) {
            lastHIdx = st.lastPivotHigh.barIndex;
            markers.push({
              time: viewCandles[lastHIdx].time as UTCTimestamp,
              position: 'aboveBar',
              color: '#64748b',
              shape: 'square',
              text: 'PH',
            });
          }
          if (st.lastPivotLow && st.lastPivotLow.barIndex !== lastLIdx) {
            lastLIdx = st.lastPivotLow.barIndex;
            markers.push({
              time: viewCandles[lastLIdx].time as UTCTimestamp,
              position: 'belowBar',
              color: '#64748b',
              shape: 'square',
              text: 'PL',
            });
          }
        }
      }

      if (showFvg) {
        let lastBullCreated = -1;
        let lastBearCreated = -1;
        for (let idx = 2; idx <= end; idx++) {
          const st = indicators.smc[idx];
          if (st.bullishFvgMid && st.bullishFvgMid.createdAt !== lastBullCreated) {
            lastBullCreated = st.bullishFvgMid.createdAt;
            markers.push({
              time: viewCandles[lastBullCreated].time as UTCTimestamp,
              position: 'belowBar',
              color: '#0284c7',
              shape: 'circle',
              text: 'FVG+',
            });
          }
          if (st.bearishFvgMid && st.bearishFvgMid.createdAt !== lastBearCreated) {
            lastBearCreated = st.bearishFvgMid.createdAt;
            markers.push({
              time: viewCandles[lastBearCreated].time as UTCTimestamp,
              position: 'aboveBar',
              color: '#9333ea',
              shape: 'circle',
              text: 'FVG-',
            });
          }
        }
      }

      markers.sort((a, b) => (a.time as number) - (b.time as number));
      markersPluginRef.current.setMarkers(markers);
    }

    // Draw Entry / Stop / Target lines when focusedTrade is active
    for (const pl of priceLinesRef.current) {
      candleSeriesRef.current.removePriceLine(pl);
    }
    priceLinesRef.current = [];

    if (focusedTrade && mainChartApi.current) {
      const entryLine = candleSeriesRef.current.createPriceLine({
        price: focusedTrade.entryPrice,
        color: '#0284c7',
        lineWidth: 2,
        lineStyle: 0,
        axisLabelVisible: true,
        title: `Entrada ${focusedTrade.side === 'long' ? 'L' : 'S'}`,
      });
      const stopLine = candleSeriesRef.current.createPriceLine({
        price: focusedTrade.stopPrice,
        color: '#dc2626',
        lineWidth: 2,
        lineStyle: 2,
        axisLabelVisible: true,
        title: 'Stop',
      });
      const targetLine = candleSeriesRef.current.createPriceLine({
        price: focusedTrade.targetPrice,
        color: '#16a34a',
        lineWidth: 2,
        lineStyle: 2,
        axisLabelVisible: true,
        title: 'Objetivo',
      });
      priceLinesRef.current = [entryLine, stopLine, targetLine];

      const from = (focusedTrade.entryTime - 25 * 900) as UTCTimestamp;
      const to = (Math.max(focusedTrade.exitTime, focusedTrade.entryTime + 900) + 25 * 900) as UTCTimestamp;
      try {
        mainChartApi.current.timeScale().setVisibleRange({ from, to });
      } catch {
        mainChartApi.current.timeScale().fitContent();
      }
    } else if (end === viewCandles.length - 1) {
      mainChartApi.current?.timeScale().fitContent();
    }
  }, [
    viewCandles,
    replayIdx,
    indicators,
    showEma,
    bandOverlay,
    showSupertrend,
    showSmcPivots,
    showFvg,
    trades,
    focusedTrade,
  ]);

  // Oscillator sub-pane
  useEffect(() => {
    if (!oscChartEl.current || oscMode === 'none' || viewCandles.length === 0) return;

    const bg = dark ? '#0f172a' : '#ffffff';
    const text = dark ? '#94a3b8' : '#475569';
    const grid = dark ? '#1e293b' : '#f1f5f9';
    const border = dark ? '#334155' : '#e2e8f0';

    const oscChart = createChart(oscChartEl.current, {
      height: 135,
      layout: {
        background: { type: ColorType.Solid, color: bg },
        textColor: text,
        fontFamily: 'JetBrains Mono, monospace',
        fontSize: 11,
      },
      grid: { vertLines: { color: grid }, horzLines: { color: grid } },
      rightPriceScale: { borderColor: border },
      timeScale: { borderColor: border, timeVisible: true },
    });
    oscChartApi.current = oscChart;

    const end = Math.min(replayIdx, viewCandles.length - 1);
    const slice = viewCandles.slice(0, end + 1);

    if (oscMode === 'rsi') {
      const s = oscChart.addSeries(LineSeries, { color: '#0f766e', lineWidth: 2, title: 'RSI(14)' });
      s.setData(
        slice
          .map((c, idx) =>
            indicators.rsi[idx] !== null
              ? { time: c.time as UTCTimestamp, value: indicators.rsi[idx]! }
              : null
          )
          .filter((x): x is { time: UTCTimestamp; value: number } => x !== null)
      );
    } else if (oscMode === 'stoch') {
      const kS = oscChart.addSeries(LineSeries, { color: '#0284c7', lineWidth: 2, title: '%K(14,3,3)' });
      const dS = oscChart.addSeries(LineSeries, { color: '#d97706', lineWidth: 1, title: '%D' });
      kS.setData(
        slice
          .map((c, idx) =>
            indicators.stoch[idx]?.k !== null
              ? { time: c.time as UTCTimestamp, value: indicators.stoch[idx].k! }
              : null
          )
          .filter((x): x is { time: UTCTimestamp; value: number } => x !== null)
      );
      dS.setData(
        slice
          .map((c, idx) =>
            indicators.stoch[idx]?.d !== null
              ? { time: c.time as UTCTimestamp, value: indicators.stoch[idx].d! }
              : null
          )
          .filter((x): x is { time: UTCTimestamp; value: number } => x !== null)
      );
    } else if (oscMode === 'macd') {
      const hS = oscChart.addSeries(HistogramSeries, { title: 'Hist MACD' });
      const mS = oscChart.addSeries(LineSeries, { color: '#0284c7', lineWidth: 1, title: 'MACD' });
      hS.setData(
        slice
          .map((c, idx) => {
            const h = indicators.macd[idx]?.histogram;
            return h !== null
              ? {
                  time: c.time as UTCTimestamp,
                  value: h,
                  color: h >= 0 ? 'rgba(22,163,74,0.65)' : 'rgba(220,38,38,0.65)',
                }
              : null;
          })
          .filter((x): x is { time: UTCTimestamp; value: number; color: string } => x !== null)
      );
      mS.setData(
        slice
          .map((c, idx) =>
            indicators.macd[idx]?.macd !== null
              ? { time: c.time as UTCTimestamp, value: indicators.macd[idx].macd! }
              : null
          )
          .filter((x): x is { time: UTCTimestamp; value: number } => x !== null)
      );
    }

    oscChart.timeScale().fitContent();
    const ro = new ResizeObserver(() => {
      if (oscChartEl.current) oscChart.applyOptions({ width: oscChartEl.current.clientWidth });
    });
    ro.observe(oscChartEl.current);

    return () => {
      ro.disconnect();
      oscChart.remove();
      oscChartApi.current = null;
    };
  }, [oscMode, dark, viewCandles, replayIdx, indicators]);

  const currentBar = viewCandles[replayIdx];
  const currentRsi = indicators.rsi[replayIdx];
  const currentMacd = indicators.macd[replayIdx];
  const currentStoch = indicators.stoch[replayIdx];
  const currentSt = indicators.supertrend[replayIdx];

  const currentHmmState = useMemo(() => {
    if (!currentBar || hmmTimeline.length === 0) return null;
    let found: HmmTimelinePoint | null = null;
    for (let i = hmmTimeline.length - 1; i >= 0; i--) {
      if (hmmTimeline[i].time <= currentBar.time) {
        found = hmmTimeline[i];
        break;
      }
    }
    return found;
  }, [currentBar, hmmTimeline]);

  return (
    <div className="space-y-3">
      {/* Replay & Live Indicator Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3 dark:border-slate-800">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              if (replayIdx >= viewCandles.length - 1) setReplayIdx(Math.min(60, viewCandles.length - 1));
              setIsPlaying((p) => !p);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-teal-800 whitespace-nowrap shrink-0"
          >
            {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
            {isPlaying ? 'Pausar simulación' : 'Simular tiempo real'}
          </button>
          <button
            type="button"
            onClick={() => {
              setIsPlaying(false);
              setReplayIdx((prev) => Math.min(viewCandles.length - 1, prev + 1));
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 whitespace-nowrap shrink-0"
          >
            <SkipForward className="h-3.5 w-3.5" />
            +1 vela
          </button>
          <button
            type="button"
            onClick={() => {
              setIsPlaying(false);
              setReplayIdx(Math.max(0, viewCandles.length - 1));
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Ver todo
          </button>
          <select
            aria-label="Velocidad de simulación"
            value={speedMs}
            onChange={(e) => setSpeedMs(Number(e.target.value))}
            className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-mono text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
          >
            <option value={400}>1x lento</option>
            <option value={180}>5x normal</option>
            <option value={50}>20x rápido</option>
          </select>
        </div>

        {/* Indicator overlay controls */}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => setShowEma((v) => !v)}
            className={`rounded-md px-2.5 py-1 font-medium border transition whitespace-nowrap shrink-0 ${
              showEma
                ? 'border-teal-600 bg-teal-50 text-teal-800 dark:bg-teal-950/50 dark:text-teal-300'
                : 'border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-400'
            }`}
          >
            EMA {emaFastLen}/{emaSlowLen}
          </button>
          {showEma && (
            <div className="flex items-center gap-1 font-mono text-[11px] text-slate-500">
              <input
                type="number"
                aria-label="EMA rápida"
                min={5}
                max={60}
                value={emaFastLen}
                onChange={(e) => setEmaFastLen(Math.max(5, Math.min(60, Number(e.target.value) || 20)))}
                className="w-12 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-center dark:border-slate-700 dark:bg-slate-900"
              />
              <span>/</span>
              <input
                type="number"
                aria-label="EMA lenta"
                min={10}
                max={200}
                value={emaSlowLen}
                onChange={(e) => setEmaSlowLen(Math.max(10, Math.min(200, Number(e.target.value) || 50)))}
                className="w-12 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-center dark:border-slate-700 dark:bg-slate-900"
              />
            </div>
          )}
          <select
            aria-label="Bandas"
            value={bandOverlay}
            onChange={(e) => setBandOverlay(e.target.value as 'none' | 'bollinger' | 'keltner')}
            className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
          >
            <option value="bollinger">Bollinger (20,2)</option>
            <option value="keltner">Keltner (20,10,2)</option>
            <option value="none">Sin bandas</option>
          </select>
          <button
            type="button"
            onClick={() => setShowSupertrend((v) => !v)}
            className={`rounded-md px-2.5 py-1 font-medium border transition whitespace-nowrap shrink-0 ${
              showSupertrend
                ? 'border-teal-600 bg-teal-50 text-teal-800 dark:bg-teal-950/50 dark:text-teal-300'
                : 'border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-400'
            }`}
          >
            Supertrend
          </button>
          <button
            type="button"
            onClick={() => setShowSmcPivots((v) => !v)}
            className={`rounded-md px-2.5 py-1 font-medium border transition whitespace-nowrap shrink-0 ${
              showSmcPivots
                ? 'border-teal-600 bg-teal-50 text-teal-800 dark:bg-teal-950/50 dark:text-teal-300'
                : 'border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-400'
            }`}
          >
            Pivotes SMC
          </button>
          <button
            type="button"
            onClick={() => setShowFvg((v) => !v)}
            className={`rounded-md px-2.5 py-1 font-medium border transition whitespace-nowrap shrink-0 ${
              showFvg
                ? 'border-teal-600 bg-teal-50 text-teal-800 dark:bg-teal-950/50 dark:text-teal-300'
                : 'border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-400'
            }`}
          >
            Huecos FVG
          </button>
          <select
            aria-label="Oscilador inferior"
            value={oscMode}
            onChange={(e) => setOscMode(e.target.value as OscillatorMode)}
            className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
          >
            <option value="rsi">Panel: RSI(14)</option>
            <option value="macd">Panel: MACD(12,26,9)</option>
            <option value="stoch">Panel: Estocástico(14,3,3)</option>
            <option value="none">Ocultar oscilador</option>
          </select>
        </div>
      </div>

      {/* Focused Trade Detail Banner */}
      {focusedTrade && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-teal-200 bg-teal-50/50 px-3.5 py-2 text-xs font-mono text-slate-800 dark:border-teal-900 dark:bg-teal-950/30 dark:text-slate-200">
          <div>
            Operación #{focusedTrade.id} · {focusedTrade.side === 'long' ? 'Largo' : 'Corto'} ·{' '}
            Entrada {focusedTrade.entryPrice.toFixed(2)} · Stop {focusedTrade.stopPrice.toFixed(2)} ·{' '}
            Objetivo {focusedTrade.targetPrice.toFixed(2)} · Resultado{' '}
            {focusedTrade.netUsdt >= 0 ? '+' : ''}
            {focusedTrade.netUsdt.toFixed(2)} USDT ({focusedTrade.rMultiple.toFixed(2)}R)
          </div>
          {onClearFocusedTrade && (
            <button
              type="button"
              onClick={onClearFocusedTrade}
              className="font-sans text-xs font-medium text-teal-700 hover:underline dark:text-teal-400"
            >
              Limpiar líneas
            </button>
          )}
        </div>
      )}

      {/* Live Bar Telemetry Readout (no lookahead, unboxed clean text) */}
      {currentBar && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-slate-600 dark:text-slate-300 font-mono">
          <span>
            Vela {replayIdx + 1}/{viewCandles.length} ·{' '}
            {new Date(currentBar.time * 1000).toISOString().replace('T', ' ').slice(0, 16)} UTC
          </span>
          <span>Cierre: {currentBar.close.toLocaleString('es-ES', { maximumFractionDigits: 4 })}</span>
          {currentRsi !== null && <span>RSI(14): {currentRsi.toFixed(1)}</span>}
          {currentStoch?.k !== null && <span>Estoc %K: {currentStoch.k.toFixed(1)}</span>}
          {currentMacd?.histogram !== null && (
            <span>MACD Hist: {currentMacd.histogram.toFixed(3)}</span>
          )}
          {currentSt?.direction !== 0 && (
            <span>Supertrend: {currentSt.direction === 1 ? 'Alcista' : 'Bajista'}</span>
          )}
          {currentHmmState && (
            <span className="text-teal-700 dark:text-teal-400 font-medium">
              HMM: {currentHmmState.state} (P={Math.round(currentHmmState.probabilities[currentHmmState.state] * 100)}%)
            </span>
          )}
        </div>
      )}

      {/* Scrubber Slider */}
      <div className="flex items-center gap-3">
        <input
          type="range"
          aria-label="Línea temporal de simulación"
          min={Math.min(20, Math.max(0, viewCandles.length - 1))}
          max={Math.max(0, viewCandles.length - 1)}
          value={replayIdx}
          onChange={(e) => {
            setIsPlaying(false);
            setReplayIdx(Number(e.target.value));
          }}
          className="w-full accent-teal-700"
        />
      </div>

      {/* Lightweight Charts Canvases */}
      <div ref={mainChartEl} className="w-full overflow-hidden rounded-lg border border-slate-200 dark:border-slate-800" />
      {oscMode !== 'none' && (
        <div ref={oscChartEl} className="w-full overflow-hidden rounded-lg border border-slate-200 dark:border-slate-800" />
      )}
    </div>
  );
}
