import { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Database,
  Layers,
  Pause,
  Play,
  RotateCcw,
  ShieldCheck,
  Sliders,
  XCircle,
} from 'lucide-react';

type TargetTab = 'datos' | 'nuevo' | 'informe' | 'comparador' | 'portabilidad';

interface Props {
  dark: boolean;
  onNavigate: (tab: TargetTab) => void;
}

type StageId = 'ingest' | 'storage' | 'worker' | 'execution' | 'validation';
type TopologyScenario = 'offline' | 'okx_sync' | 'portable_win';

interface StageSpec {
  id: StageId;
  order: string;
  title: string;
  shortTitle: string;
  module: string;
  targetTab: TargetTab;
  targetLabel: string;
  summary: string;
  invariants: string[];
  inputs: string;
  outputs: string;
  x: number;
}

const STAGES: StageSpec[] = [
  {
    id: 'ingest',
    order: '01',
    title: 'Ingesta y auditoría estricta de datos',
    shortTitle: 'Ingesta y auditoría',
    module: 'csvParser.ts / okxSync.ts / server.ts',
    targetTab: 'datos',
    targetLabel: 'Abrir Datos',
    summary:
      'Importa archivos locales (.csv, .json, .gz, .zip) o descarga históricos públicos desde OKX sin usar claves de API. Solo acepta velas cerradas (confirm = 1) unificadas a hora de cierre UTC, deduce la cadencia real del funding (8h, 4h u otra), detecta huecos en el periodo elegido y bloquea cualquier backtest sobre datos sintéticos o sin funding real.',
    invariants: [
      'Bloqueo obligatorio si faltan puntos de funding en el periodo elegido (relleno estimado desactivado por defecto).',
      'Solo velas cerradas (confirm = 1) en hora de cierre UTC ordenada.',
      'Huella criptográfica SHA-256 para vincular cada resultado a su serie exacta.',
    ],
    inputs: 'CSV/JSON/ZIP local · API pública OKX',
    outputs: 'DatasetRecord validado + SHA-256',
    x: 90,
  },
  {
    id: 'storage',
    order: '02',
    title: 'Persistencia privada offline y portabilidad',
    shortTitle: 'IndexedDB + PWA',
    module: 'localDb.ts / Service Worker',
    targetTab: 'portabilidad',
    targetLabel: 'Abrir Portabilidad',
    summary:
      'Toda la base de datos vive en IndexedDB dentro del equipo del usuario. El Service Worker PWA almacena los recursos estáticos para trabajar completamente sin internet y permite exportar todo el entorno en un paquete comprimido .nautilab.zip o ejecutarlo como aplicación independiente en Windows.',
    invariants: [
      'Cero envío de estrategias, históricos o resultados a servidores externos.',
      'Reconstrucción íntegra en otro PC mediante copia comprimida DEFLATE (.nautilab.zip).',
      'Modo independiente en Windows vía PWA instalable o envoltorio Electron autocontenido.',
    ],
    inputs: 'DatasetRecord · BacktestRun · AppSettings',
    outputs: 'Almacén IndexedDB local · Backup .nautilab.zip',
    x: 270,
  },
  {
    id: 'worker',
    order: '03',
    title: 'Aislamiento en Web Worker y filtro causal HMM',
    shortTitle: 'Web Worker + HMM',
    module: 'backtest.worker.ts / hmm.ts / indicators.ts',
    targetTab: 'nuevo',
    targetLabel: 'Ir a Nuevo backtest',
    summary:
      'Las simulaciones se ejecutan en un hilo separado (Web Worker) para que la interfaz responda siempre con fluidez. Antes de simular órdenes, agrega velas 15m a 1h y 4h de forma estrictamente causal y entrena el modelo oculto de Markov (HMM) de 5 estados con ventana móvil de 180 días y reentreno cada 30 días.',
    invariants: [
      'Ventana de calentamiento fija (240 barras 1h) para evitar fugas estadísticas.',
      'Una vela 4h permanece invisible hasta que cierra la 16ª vela de 15m.',
      'Pivotes SMC confirmados exclusivamente tras 2 velas posteriores cerradas.',
    ],
    inputs: 'Velas 15m cerradas · Semilla determinista',
    outputs: 'Timeline HMM causal · Planes de señal',
    x: 450,
  },
  {
    id: 'execution',
    order: '04',
    title: 'Motor de ejecución, costes y control de riesgo',
    shortTitle: 'Motor y costes',
    module: 'backtestEngine.ts / strategies.ts',
    targetTab: 'informe',
    targetLabel: 'Ver Informe',
    summary:
      'Toda señal generada al cierre de la vela t se ejecuta en la apertura de t+1 aplicando deslizamiento (1, 2 o 5 pb). Calcula el tamaño de contrato según el 1% de riesgo con tope estricto de 5x de apalancamiento, descuenta comisiones, liquida el funding real según su intervalo real de mercado y rechaza entradas con coste > 0,20R.',
    invariants: [
      'Regla conservadora: si una vela toca Stop y Objetivo, se liquida como Stop.',
      'Tope fijo de 5x de apalancamiento y filtro de coste de ida y vuelta <= 0,20R.',
      'Mismo filtro HMM aplicado en entrenamiento WF, prueba OOS y prueba final de 6 meses.',
    ],
    inputs: 'Señales causales · Funding real · Reglas de coste',
    outputs: 'TradeRecord[] · EquityPoint[] · RejectionRecord[]',
    x: 630,
  },
  {
    id: 'validation',
    order: '05',
    title: 'Walk-Forward OOS, meseta 3×3 y veredicto objetivo',
    shortTitle: 'Walk-Forward y veredicto',
    module: 'backtestEngine.ts / integrityTests.ts',
    targetTab: 'comparador',
    targetLabel: 'Abrir Comparador',
    summary:
      'Precalcula indicadores y HMM antes de cada ventana con historia previa causal y evalúa exclusivamente fuera de muestra en ventanas Walk-Forward encadenadas (12m ajuste >= 50 ops / 3m prueba) y prueba final de 6m sin fugas ni reevaluaciones. Mide estabilidad 3×3 pre-holdout (todas las vecinas > 0R y > 0 ops) y referencia aleatoria OOS en R.',
    invariants: [
      'Métricas, deslizamiento y 200x aleatoria calculados solo fuera de muestra (inSampleMetrics es meramente informativo).',
      'Contaminación detectada si se reevalúa el tramo final de 6 meses aunque cambie la versión.',
      'Suite de pruebas de integridad verificables en la pestaña Datos.',
    ],
    inputs: 'Ventanas 12m/3m · Prueba final 6m · 200x aleatoria OOS',
    outputs: 'Veredicto OOS · Mapa 3×3 · Curvas encadenadas',
    x: 810,
  },
];

// Deterministic sample 15m close trajectory for Interactive Causality Lab (t = 0 .. 18)
const CAUSAL_SERIES = [
  100.4, 100.9, 101.3, 101.8, 102.5, 103.4, 104.2, // t=6 is local swing high!
  103.5, 102.8, 102.2, 101.9, 102.4, 103.1, 103.9, 104.6, 105.1, // t=15 closes 16th 15m bar (4h bar 1!)
  105.4, 105.8, 105.3,
];

function computeHmmBarsForT(t: number): Array<{ label: string; prob: number; color: string }> {
  const prev = CAUSAL_SERIES[Math.max(0, t - 1)];
  const curr = CAUSAL_SERIES[t];
  const slope4 = curr - CAUSAL_SERIES[Math.max(0, t - 4)];
  const step = curr - prev;

  let strongDown = 0.05;
  let down = 0.1;
  let sideways = 0.25;
  let up = 0.35;
  let strongUp = 0.25;

  if (slope4 > 1.8 && step > 0) {
    strongDown = 0.03;
    down = 0.06;
    sideways = 0.14;
    up = 0.42;
    strongUp = 0.35;
  } else if (slope4 < -0.6) {
    strongDown = 0.18;
    down = 0.41;
    sideways = 0.26;
    up = 0.11;
    strongUp = 0.04;
  } else if (Math.abs(slope4) <= 0.6) {
    strongDown = 0.07;
    down = 0.16;
    sideways = 0.52;
    up = 0.18;
    strongUp = 0.07;
  }

  return [
    { label: 'strong_down', prob: strongDown, color: '#dc2626' },
    { label: 'down', prob: down, color: '#ea580c' },
    { label: 'sideways', prob: sideways, color: '#64748b' },
    { label: 'up', prob: up, color: '#0284c7' },
    { label: 'strong_up', prob: strongUp, color: '#0f766e' },
  ];
}

export function ArchitectureView({ dark, onNavigate }: Props) {
  // Section 1: Interactive Pipeline Flow
  const [selectedStageId, setSelectedStageId] = useState<StageId>('ingest');
  const [isAutoPlaying, setIsAutoPlaying] = useState<boolean>(true);
  const [flowSpeedMs, setFlowSpeedMs] = useState<number>(2200);
  const [scenario, setScenario] = useState<TopologyScenario>('offline');

  useEffect(() => {
    if (!isAutoPlaying) return;
    const timer = window.setInterval(() => {
      setSelectedStageId((prev) => {
        const idx = STAGES.findIndex((s) => s.id === prev);
        return STAGES[(idx + 1) % STAGES.length].id;
      });
    }, flowSpeedMs);
    return () => window.clearInterval(timer);
  }, [isAutoPlaying, flowSpeedMs]);

  const activeStage = useMemo(
    () => STAGES.find((s) => s.id === selectedStageId) ?? STAGES[0],
    [selectedStageId]
  );

  // Section 2: Interactive Causality (No-Lookahead) Lab
  const [cursorT, setCursorT] = useState<number>(8);
  const [showLookaheadBug, setShowLookaheadBug] = useState<boolean>(false);

  const causalStats = useMemo(() => {
    const pivotT = 6; // high = 104.2
    const pivotConfirmedCausal = cursorT >= pivotT + 2; // requires 2 closed bars after pivotT (t=8)
    const h4Bar1Closed = cursorT >= 15; // 16 bars of 15m (0..15)
    const hmmBars = computeHmmBarsForT(cursorT);
    const pTrendUp = (hmmBars[3].prob + hmmBars[4].prob) * 100;
    const hmmAllowsLong = pTrendUp >= 60;
    return {
      pivotT,
      pivotConfirmedCausal,
      h4Bar1Closed,
      hmmBars,
      pTrendUp,
      hmmAllowsLong,
      entryBarIfSignalAtT: Math.min(CAUSAL_SERIES.length - 1, cursorT + 1),
    };
  }, [cursorT]);

  // Section 3: Interactive Execution, 0.20R Cost Filter & Ambiguous Bar Simulator
  const [stopDistPct, setStopDistPct] = useState<number>(0.85);
  const [takerFeePct, setTakerFeePct] = useState<number>(0.05);
  const [slippageBps, setSlippageBps] = useState<1 | 2 | 5>(2);
  const [intrabarCase, setIntrabarCase] = useState<'target' | 'stop' | 'ambiguous'>('ambiguous');

  const execMetrics = useMemo(() => {
    const entryBase = 90000;
    const capital = 10000;
    const riskUsd = capital * 0.01; // 1% = 100 USDT
    const entryPrice = entryBase * (1 + slippageBps / 10000);
    const stopPrice = entryBase * (1 - stopDistPct / 100);
    const stopDistUsd = Math.max(1, entryPrice - stopPrice);
    const targetPrice = entryPrice + stopDistUsd * 2.0; // 2R target

    const roundTripFeeRatio = (takerFeePct / 100) * 2;
    const feePerUnitUsd = entryPrice * roundTripFeeRatio;
    const lossPerUnitUsd = stopDistUsd + feePerUnitUsd;
    const costRatioR = feePerUnitUsd / lossPerUnitUsd;
    const costFilterRejected = costRatioR > 0.2;

    const rawNotional = (riskUsd / lossPerUnitUsd) * entryPrice;
    const maxNotional = capital * 5; // 5x leverage cap
    const cappedByLeverage = rawNotional > maxNotional;
    const finalNotional = Math.min(rawNotional, maxNotional);
    const effectiveLeverage = finalNotional / capital;

    const resolvedAsTarget = intrabarCase === 'target';
    const outcomeR = costFilterRejected
      ? 0
      : resolvedAsTarget
        ? 2.0 - costRatioR
        : -1.0;

    return {
      entryBase,
      entryPrice,
      stopPrice,
      targetPrice,
      costRatioR,
      costFilterRejected,
      finalNotional,
      effectiveLeverage,
      cappedByLeverage,
      resolvedAsTarget,
      outcomeR,
    };
  }, [stopDistPct, takerFeePct, slippageBps, intrabarCase]);

  // Section 4: Interactive Walk-Forward & 9-Criteria Verdict Sandbox
  const [wfTrades, setWfTrades] = useState<number>(135);
  const [wfExpectancyR, setWfExpectancyR] = useState<number>(0.16);
  const [wfProfitFactor, setWfProfitFactor] = useState<number>(1.38);
  const [wfDrawdownPct, setWfDrawdownPct] = useState<number>(11.4);
  const [wfPositiveRatio, setWfPositiveRatio] = useState<number>(0.75);
  const [wfRandomPct, setWfRandomPct] = useState<number>(97);
  const [wfNeighborOk, setWfNeighborOk] = useState<boolean>(true);
  const [selectedWfWin, setSelectedWfWin] = useState<number>(1);

  const verdictSim = useMemo(() => {
    const ci95Lower = wfExpectancyR - 1.96 * (0.95 / Math.sqrt(Math.max(10, wfTrades)));
    const checks = [
      { label: 'Operaciones OOS >= 100', ok: wfTrades >= 100, val: `${wfTrades}` },
      { label: 'Esperanza neta > 0R', ok: wfExpectancyR > 0, val: `${wfExpectancyR.toFixed(2)}R` },
      { label: 'IC 95% inferior > 0R', ok: ci95Lower > 0, val: `${ci95Lower.toFixed(2)}R` },
      { label: 'Profit Factor >= 1,20', ok: wfProfitFactor >= 1.2, val: wfProfitFactor.toFixed(2) },
      { label: 'Drawdown máx. <= 20%', ok: wfDrawdownPct <= 20, val: `${wfDrawdownPct.toFixed(1)}%` },
      { label: 'Ventanas WF >= 60%', ok: wfPositiveRatio >= 0.6, val: `${Math.round(wfPositiveRatio * 100)}%` },
      { label: 'Percentil aleatorio >= 95', ok: wfRandomPct >= 95, val: `P${wfRandomPct}` },
      { label: 'Meseta vecinos 3×3', ok: wfNeighborOk, val: wfNeighborOk ? 'Positiva' : 'Frágil' },
    ];
    let verdict: 'Candidata a demo' | 'Insuficiente' | 'Descartada' = 'Candidata a demo';
    if (wfTrades < 100) verdict = 'Insuficiente';
    else if (checks.some((c) => !c.ok)) verdict = 'Descartada';
    return { ci95Lower, checks, verdict };
  }, [wfTrades, wfExpectancyR, wfProfitFactor, wfDrawdownPct, wfPositiveRatio, wfRandomPct, wfNeighborOk]);

  const activeIndex = STAGES.findIndex((s) => s.id === selectedStageId);

  return (
    <div className="space-y-10">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="max-w-3xl">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Arquitectura interna y garantías metodológicas de NautiLab
          </h1>
          <p className="mt-1.5 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
            Explora de forma interactiva cómo circulan los datos desde el almacenamiento local hasta el veredicto final, cómo se evita mirar al futuro en indicadores y cómo se modelan comisiones, funding y riesgo.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setIsAutoPlaying((p) => !p)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 whitespace-nowrap shrink-0"
          >
            {isAutoPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
            {isAutoPlaying ? 'Pausar recorrido' : 'Reproducir recorrido'}
          </button>
          <button
            type="button"
            onClick={() => setFlowSpeedMs((s) => (s === 2200 ? 1100 : 2200))}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-mono text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 whitespace-nowrap shrink-0"
          >
            {flowSpeedMs === 2200 ? 'Velocidad 1x' : 'Velocidad 2x'}
          </button>
        </div>
      </div>

      {/* SECTION 01: Interactive Architecture Flow Diagram */}
      <section className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              01. Flujo completo de datos, aislamiento y privacidad local
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Haz clic en cualquier bloque del diagrama o cambia el escenario operativo para inspeccionar conexiones activas e invariantes.
            </p>
          </div>

          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 text-xs dark:bg-slate-950">
            {(
              [
                ['offline', '100% Offline local'],
                ['okx_sync', 'Descarga OKX pública'],
                ['portable_win', 'Portable Windows (.exe/.zip)'],
              ] as Array<[TopologyScenario, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setScenario(id)}
                className={`rounded-md px-2.5 py-1.5 font-medium transition-colors whitespace-nowrap shrink-0 ${
                  scenario === id
                    ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Dynamic Interactive SVG Pipeline */}
        <div className="mt-5 overflow-x-auto">
          <svg
            viewBox="0 0 900 225"
            className="w-full min-w-[720px] select-none"
            role="img"
            aria-label="Diagrama interactivo del flujo de datos en NautiLab"
          >
            {/* External Boundary Banner */}
            <rect
              x="14"
              y="10"
              width="872"
              height="205"
              rx="12"
              fill={dark ? '#0f172a' : '#f8fafc'}
              stroke={dark ? '#1e293b' : '#e2e8f0'}
              strokeWidth="1"
            />

            {/* Top boundary label */}
            <text
              x="28"
              y="32"
              fontSize="11"
              fontFamily="JetBrains Mono, monospace"
              fill={scenario === 'okx_sync' ? (dark ? '#2dd4bf' : '#0f766e') : (dark ? '#94a3b8' : '#64748b')}
            >
              {scenario === 'offline'
                ? 'Entorno aislado en este equipo · Red externa desconectada · Datos privados en IndexedDB'
                : scenario === 'okx_sync'
                  ? 'Proxy público OKX activo (/api/okx/*) · Solo velas confirm=1 y funding ZIP · Sin claves API'
                  : 'Modo portátil Windows · IndexedDB + copia comprimida .nautilab.zip / Electron autocontenido'}
            </text>

            {/* Connecting conduits */}
            {STAGES.slice(0, -1).map((stage, i) => {
              const next = STAGES[i + 1];
              const x1 = stage.x + 68;
              const x2 = next.x - 68;
              const y = 112;
              const isLit = i < activeIndex;
              const isActiveStep = i === activeIndex;
              return (
                <g key={stage.id}>
                  <line
                    x1={x1}
                    y1={y}
                    x2={x2}
                    y2={y}
                    stroke={
                      isLit || isActiveStep
                        ? '#0f766e'
                        : dark
                          ? '#334155'
                          : '#cbd5e1'
                    }
                    strokeWidth={isActiveStep ? 3 : 2}
                    strokeDasharray={isActiveStep ? '6 4' : undefined}
                  />
                  <polygon
                    points={`${x2 - 6},${y - 4} ${x2},${y} ${x2 - 6},${y + 4}`}
                    fill={isLit || isActiveStep ? '#0f766e' : dark ? '#475569' : '#94a3b8'}
                  />
                </g>
              );
            })}

            {/* Moving Signal Packet Indicator */}
            <circle
              cx={STAGES[activeIndex].x}
              cy={58}
              r={5}
              fill="#0f766e"
              className="transition-all duration-300"
            />
            <line
              x1={STAGES[activeIndex].x}
              y1={63}
              x2={STAGES[activeIndex].x}
              y2={74}
              stroke="#0f766e"
              strokeWidth="1.5"
            />

            {/* Stage Nodes */}
            {STAGES.map((stage) => {
              const active = stage.id === selectedStageId;
              const highlightedByScenario =
                (scenario === 'okx_sync' && stage.id === 'ingest') ||
                (scenario === 'portable_win' && stage.id === 'storage') ||
                (scenario === 'offline' && stage.id !== 'ingest');
              const strokeColor = active
                ? '#0f766e'
                : highlightedByScenario
                  ? dark
                    ? '#14b8a6'
                    : '#0d9488'
                  : dark
                    ? '#334155'
                    : '#cbd5e1';

              return (
                <g
                  key={stage.id}
                  onClick={() => {
                    setIsAutoPlaying(false);
                    setSelectedStageId(stage.id);
                  }}
                  className="cursor-pointer"
                >
                  <rect
                    x={stage.x - 68}
                    y={74}
                    width={136}
                    height={76}
                    rx={10}
                    fill={
                      active
                        ? dark
                          ? '#134e4a'
                          : '#f0fdfa'
                        : dark
                          ? '#1e293b'
                          : '#ffffff'
                    }
                    stroke={strokeColor}
                    strokeWidth={active ? 2.2 : 1.2}
                  />
                  <text
                    x={stage.x - 56}
                    y={94}
                    fontSize="10"
                    fontFamily="JetBrains Mono, monospace"
                    fontWeight="600"
                    fill={active ? (dark ? '#5eead4' : '#0f766e') : dark ? '#94a3b8' : '#64748b'}
                  >
                    Paso {stage.order}
                  </text>
                  <text
                    x={stage.x - 56}
                    y={114}
                    fontSize="12"
                    fontWeight="600"
                    fill={dark ? '#f1f5f9' : '#0f172a'}
                  >
                    {stage.shortTitle}
                  </text>
                  <text
                    x={stage.x - 56}
                    y={134}
                    fontSize="9.5"
                    fontFamily="JetBrains Mono, monospace"
                    fill={dark ? '#94a3b8' : '#64748b'}
                  >
                    {stage.id === 'ingest'
                      ? 'CSV · ZIP · OKX'
                      : stage.id === 'storage'
                        ? 'IndexedDB local'
                        : stage.id === 'worker'
                          ? 'Hilo aislado'
                          : stage.id === 'execution'
                            ? '0,20R · 5x · real'
                            : '12m/3m + 6m'}
                  </text>
                </g>
              );
            })}

            {/* Bottom security strip inside SVG */}
            <text
              x="28"
              y="192"
              fontSize="10.5"
              fontFamily="JetBrains Mono, monospace"
              fill={dark ? '#94a3b8' : '#475569'}
            >
              Garantía constante: Sin claves API · Sin envío de órdenes · Bloqueo estricto sin funding · Reproducibilidad por semilla
            </text>
          </svg>
        </div>

        {/* Selected Stage Inspector Panel (whitespace & hairline divider, zero nested card clutter) */}
        <div className="mt-5 grid grid-cols-1 gap-6 border-t border-slate-100 pt-5 lg:grid-cols-12 dark:border-slate-800">
          <div className="lg:col-span-7">
            <div className="flex flex-wrap items-baseline gap-2 text-xs font-mono text-teal-700 dark:text-teal-400">
              <span>Etapa {activeStage.order}</span>
              <span aria-hidden="true">·</span>
              <span>{activeStage.module}</span>
            </div>
            <h3 className="mt-1 text-base font-semibold text-slate-900 dark:text-slate-100">
              {activeStage.title}
            </h3>
            <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
              {activeStage.summary}
            </p>
            <div className="mt-4">
              <button
                type="button"
                onClick={() => onNavigate(activeStage.targetTab)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-teal-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-teal-800 whitespace-nowrap"
              >
                <span>{activeStage.targetLabel}</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="space-y-3 border-t border-slate-100 pt-4 lg:col-span-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-6 dark:border-slate-800">
            <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
              Reglas e invariantes de esta etapa
            </div>
            <ul className="space-y-1.5 text-xs text-slate-600 dark:text-slate-400 list-disc pl-4">
              {activeStage.invariants.map((inv, idx) => (
                <li key={idx}>{inv}</li>
              ))}
            </ul>
            <div className="grid grid-cols-2 gap-3 border-t border-slate-100 pt-3 text-xs font-mono dark:border-slate-800">
              <div>
                <div className="font-sans text-[11px] text-slate-400">Entrada</div>
                <div className="mt-0.5 text-slate-700 dark:text-slate-300">{activeStage.inputs}</div>
              </div>
              <div>
                <div className="font-sans text-[11px] text-slate-400">Salida</div>
                <div className="mt-0.5 text-slate-700 dark:text-slate-300">{activeStage.outputs}</div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* SECTION 02: Interactive No-Lookahead Causality Lab */}
      <section className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              02. Laboratorio causal: cómo evitamos mirar al futuro
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Desliza el cursor temporal de cierre <code className="font-mono">t</code> (velas 15m) y compara cómo reacciona el motor causal frente a un backtest con fuga de futuro.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 text-xs dark:bg-slate-950">
              <button
                type="button"
                onClick={() => setShowLookaheadBug(false)}
                className={`rounded-md px-3 py-1.5 font-medium transition-colors whitespace-nowrap ${
                  !showLookaheadBug
                    ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Modo NautiLab (causal)
              </button>
              <button
                type="button"
                onClick={() => setShowLookaheadBug(true)}
                className={`rounded-md px-3 py-1.5 font-medium transition-colors whitespace-nowrap ${
                  showLookaheadBug
                    ? 'bg-white text-red-700 shadow-sm dark:bg-slate-800 dark:text-red-400'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Simular sesgo futuro (error clásico)
              </button>
            </div>
          </div>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Interactive SVG Price & Future Veil */}
          <div className="lg:col-span-7">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <label htmlFor="causal-slider" className="font-medium text-slate-700 dark:text-slate-300">
                Vela cerrada actual: <span className="font-mono text-teal-700 dark:text-teal-400">t = {cursorT}</span> (de {CAUSAL_SERIES.length - 1})
              </label>
              <div className="flex items-center gap-2 font-mono text-[11px] text-slate-500">
                <button
                  type="button"
                  onClick={() => setCursorT(6)}
                  className="rounded border border-slate-200 px-2 py-0.5 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  Ir a t=6 (máximo)
                </button>
                <button
                  type="button"
                  onClick={() => setCursorT(8)}
                  className="rounded border border-slate-200 px-2 py-0.5 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  Ir a t=8 (confirma pivote)
                </button>
                <button
                  type="button"
                  onClick={() => setCursorT(15)}
                  className="rounded border border-slate-200 px-2 py-0.5 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  Ir a t=15 (cierra 4h)
                </button>
              </div>
            </div>

            <input
              id="causal-slider"
              type="range"
              min={1}
              max={CAUSAL_SERIES.length - 1}
              value={cursorT}
              onChange={(e) => setCursorT(Number(e.target.value))}
              className="w-full accent-teal-700"
            />

            <svg
              viewBox="0 0 620 220"
              className="mt-3 w-full rounded-lg border border-slate-200 dark:border-slate-800"
              role="img"
              aria-label="Simulador visual de causalidad sin mirar al futuro"
            >
              <rect width="620" height="220" fill={dark ? '#0f172a' : '#ffffff'} />

              {/* Future zone shading */}
              {(() => {
                const xCursor = 30 + (cursorT / (CAUSAL_SERIES.length - 1)) * 560;
                return (
                  <rect
                    x={xCursor}
                    y={12}
                    width={604 - xCursor}
                    height={180}
                    fill={
                      showLookaheadBug
                        ? dark
                          ? 'rgba(220, 38, 38, 0.14)'
                          : 'rgba(220, 38, 38, 0.08)'
                        : dark
                          ? 'rgba(15, 23, 42, 0.72)'
                          : 'rgba(241, 245, 249, 0.85)'
                    }
                  />
                );
              })()}

              {/* 4h block boundary marker at t=15 */}
              {(() => {
                const x15 = 30 + (15 / (CAUSAL_SERIES.length - 1)) * 560;
                return (
                  <g>
                    <line
                      x1={x15}
                      y1={16}
                      x2={x15}
                      y2={192}
                      stroke={causalStats.h4Bar1Closed ? '#0f766e' : '#94a3b8'}
                      strokeWidth="1"
                      strokeDasharray="3 3"
                    />
                    <text
                      x={x15 - 4}
                      y={26}
                      textAnchor="end"
                      fontSize="9.5"
                      fontFamily="JetBrains Mono, monospace"
                      fill={causalStats.h4Bar1Closed ? '#0f766e' : '#64748b'}
                    >
                      Cierre 4h (vela 16)
                    </text>
                  </g>
                );
              })()}

              {/* Price polyline */}
              {(() => {
                const minP = 100;
                const maxP = 106.5;
                const toX = (i: number) => 30 + (i / (CAUSAL_SERIES.length - 1)) * 560;
                const toY = (p: number) => 180 - ((p - minP) / (maxP - minP)) * 145;

                const knownPts = CAUSAL_SERIES.slice(0, cursorT + 1)
                  .map((p, i) => `${toX(i).toFixed(1)},${toY(p).toFixed(1)}`)
                  .join(' ');
                const futurePts = CAUSAL_SERIES.slice(cursorT)
                  .map((p, i) => `${toX(cursorT + i).toFixed(1)},${toY(p).toFixed(1)}`)
                  .join(' ');

                const xPivot = toX(6);
                const yPivot = toY(CAUSAL_SERIES[6]);
                const pivotVisible = showLookaheadBug ? cursorT >= 6 : causalStats.pivotConfirmedCausal;

                return (
                  <g>
                    {/* Future path (ghosted unless lookahead bug) */}
                    {cursorT < CAUSAL_SERIES.length - 1 && (
                      <polyline
                        fill="none"
                        stroke={showLookaheadBug ? '#dc2626' : dark ? '#334155' : '#cbd5e1'}
                        strokeWidth="1.8"
                        strokeDasharray="4 4"
                        points={futurePts}
                      />
                    )}
                    {/* Causal visible path */}
                    <polyline
                      fill="none"
                      stroke="#0f766e"
                      strokeWidth="2.5"
                      points={knownPts}
                    />
                    {/* Cursor vertical line */}
                    <line
                      x1={toX(cursorT)}
                      y1={14}
                      x2={toX(cursorT)}
                      y2={192}
                      stroke="#0284c7"
                      strokeWidth="1.5"
                    />
                    <circle cx={toX(cursorT)} cy={toY(CAUSAL_SERIES[cursorT])} r={4.5} fill="#0284c7" />

                    {/* Swing high at t=6 */}
                    <circle
                      cx={xPivot}
                      cy={yPivot}
                      r={pivotVisible ? 5.5 : 3.5}
                      fill={
                        pivotVisible
                          ? showLookaheadBug && cursorT < 8
                            ? '#dc2626'
                            : '#d97706'
                          : 'transparent'
                      }
                      stroke={dark ? '#94a3b8' : '#64748b'}
                      strokeWidth="1.5"
                    />
                    <text
                      x={xPivot}
                      y={yPivot - 10}
                      textAnchor="middle"
                      fontSize="10"
                      fontFamily="JetBrains Mono, monospace"
                      fill={
                        pivotVisible
                          ? showLookaheadBug && cursorT < 8
                            ? '#dc2626'
                            : '#d97706'
                          : '#64748b'
                      }
                    >
                      {pivotVisible
                        ? showLookaheadBug && cursorT < 8
                          ? 'FUGA: pivote t=6 visto antes de t=8'
                          : 'Pivote SMC t=6 confirmado en t=8'
                        : 'Extremo t=6 aún oculto'}
                    </text>

                    {/* X-axis tick labels */}
                    {[0, 4, 6, 8, 12, 15, 18].map((tick) => (
                      <text
                        key={tick}
                        x={toX(tick)}
                        y={208}
                        textAnchor="middle"
                        fontSize="9.5"
                        fontFamily="JetBrains Mono, monospace"
                        fill={dark ? '#94a3b8' : '#64748b'}
                      >
                        t={tick}
                      </text>
                    ))}
                  </g>
                );
              })()}
            </svg>
          </div>

          {/* Live Causal State Inspection */}
          <div className="space-y-4 lg:col-span-5">
            <div className="space-y-2.5 border-b border-slate-100 pb-4 text-xs dark:border-slate-800">
              <div className="flex items-center justify-between">
                <span className="text-slate-600 dark:text-slate-400">Estado de pivote SMC (t=6):</span>
                <span
                  className={`font-mono font-semibold ${
                    showLookaheadBug && cursorT >= 6 && cursorT < 8
                      ? 'text-red-600 dark:text-red-400'
                      : causalStats.pivotConfirmedCausal
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-amber-600 dark:text-amber-400'
                  }`}
                >
                  {showLookaheadBug && cursorT >= 6 && cursorT < 8
                    ? 'Fuga ilegal (sin +2 velas)'
                    : causalStats.pivotConfirmedCausal
                      ? 'Confirmado (>= t+2)'
                      : 'Pendiente de confirmación'}
                </span>
              </div>

              <div className="flex items-center justify-between">
                <span className="text-slate-600 dark:text-slate-400">Vela 4h agregada (16 × 15m):</span>
                <span
                  className={`font-mono font-semibold ${
                    causalStats.h4Bar1Closed || showLookaheadBug
                      ? showLookaheadBug && !causalStats.h4Bar1Closed
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-emerald-700 dark:text-emerald-400'
                      : 'text-slate-500'
                  }`}
                >
                  {causalStats.h4Bar1Closed
                    ? 'Cerrada y disponible'
                    : showLookaheadBug
                      ? 'Fuga: lee máximo futuro de 4h'
                      : 'Oculta hasta t=15'}
                </span>
              </div>

              <div className="flex items-center justify-between">
                <span className="text-slate-600 dark:text-slate-400">Ejecución si hay señal en t={cursorT}:</span>
                <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                  {showLookaheadBug
                    ? `Cierre t=${cursorT} (irreal)`
                    : `Apertura t=${causalStats.entryBarIfSignalAtT} (+deslizamiento)`}
                </span>
              </div>
            </div>

            {/* Causal 5-state HMM probabilities at cursorT */}
            <div>
              <div className="flex items-baseline justify-between text-xs">
                <span className="font-semibold text-slate-800 dark:text-slate-200">
                  Inferencia causal HMM (5 estados) hasta t={cursorT}
                </span>
                <span className="font-mono text-[11px] text-slate-500">
                  P(up+strong_up) = {causalStats.pTrendUp.toFixed(0)}%
                </span>
              </div>
              <div className="mt-2.5 space-y-2">
                {causalStats.hmmBars.map((b) => (
                  <div key={b.label} className="flex items-center gap-2 text-xs font-mono">
                    <span className="w-24 text-[11px] text-slate-600 dark:text-slate-400">{b.label}</span>
                    <div className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                      <div
                        className="h-full transition-all duration-200"
                        style={{
                          width: `${Math.round(b.prob * 100)}%`,
                          backgroundColor: b.color,
                        }}
                      />
                    </div>
                    <span className="w-10 text-right text-[11px] text-slate-700 dark:text-slate-300">
                      {Math.round(b.prob * 100)}%
                    </span>
                  </div>
                ))}
              </div>
              <p className="mt-2.5 text-[11px] text-slate-500 dark:text-slate-400">
                {causalStats.hmmAllowsLong
                  ? 'Régimen alcista suficiente (>= 60%): el filtro HMM permite señales largas.'
                  : 'Probabilidad alcista < 60%: el filtro HMM veta entradas largas en este régimen.'}
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* SECTION 03: Execution, 0.20R Cost Filter, Leverage Cap & Ambiguous Bar Simulator */}
      <section className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              03. Simulador de orden: filtro de coste 0,20R, tope 5x y vela ambigua
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Ajusta la distancia al stop, comisiones y deslizamiento para comprobar en vivo cuándo el motor acepta o veta una operación.
            </p>
          </div>
          <Sliders className="h-4 w-4 text-slate-400" />
        </div>

        <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Interactive Controls */}
          <div className="space-y-4 lg:col-span-5">
            <div>
              <div className="flex justify-between text-xs">
                <label htmlFor="stop-dist-slider" className="font-medium text-slate-700 dark:text-slate-300">
                  Distancia al Stop (%)
                </label>
                <span className="font-mono text-slate-900 dark:text-slate-100">{stopDistPct.toFixed(2)}%</span>
              </div>
              <input
                id="stop-dist-slider"
                type="range"
                min={0.2}
                max={3.0}
                step={0.05}
                value={stopDistPct}
                onChange={(e) => setStopDistPct(Number(e.target.value))}
                className="mt-1.5 w-full accent-teal-700"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs">
                <label htmlFor="fee-slider" className="font-medium text-slate-700 dark:text-slate-300">
                  Comisión Taker por lado (%)
                </label>
                <span className="font-mono text-slate-900 dark:text-slate-100">{takerFeePct.toFixed(2)}%</span>
              </div>
              <input
                id="fee-slider"
                type="range"
                min={0.02}
                max={0.15}
                step={0.01}
                value={takerFeePct}
                onChange={(e) => setTakerFeePct(Number(e.target.value))}
                className="mt-1.5 w-full accent-teal-700"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-slate-700 dark:text-slate-300">Deslizamiento:</span>
              <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-950">
                {([1, 2, 5] as const).map((pb) => (
                  <button
                    key={pb}
                    type="button"
                    onClick={() => setSlippageBps(pb)}
                    className={`rounded px-2.5 py-1 font-mono text-xs ${
                      slippageBps === pb
                        ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100'
                        : 'text-slate-500'
                    }`}
                  >
                    {pb} pb
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-slate-700 dark:text-slate-300">Escenario intrabarra:</span>
              <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-950">
                {(
                  [
                    ['target', 'Objetivo'],
                    ['stop', 'Stop'],
                    ['ambiguous', 'Ambigua'],
                  ] as const
                ).map(([id, lbl]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setIntrabarCase(id)}
                    className={`rounded px-2.5 py-1 font-medium text-xs ${
                      intrabarCase === id
                        ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100'
                        : 'text-slate-500'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>

            {/* Live Cost Ratio Meter */}
            <div className="border-t border-slate-100 pt-3 dark:border-slate-800">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-600 dark:text-slate-400">Peso de comisiones respecto al riesgo:</span>
                <span
                  className={`font-mono font-semibold ${
                    execMetrics.costFilterRejected
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-emerald-700 dark:text-emerald-400'
                  }`}
                >
                  {execMetrics.costRatioR.toFixed(3)}R (límite 0,200R)
                </span>
              </div>
              <div className="mt-2 h-2.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                <div
                  className={`h-full transition-all duration-150 ${
                    execMetrics.costFilterRejected ? 'bg-red-600' : 'bg-teal-600'
                  }`}
                  style={{ width: `${Math.min(100, (execMetrics.costRatioR / 0.4) * 100)}%` }}
                />
              </div>
              <div className="mt-2 text-xs">
                {execMetrics.costFilterRejected ? (
                  <span className="font-medium text-red-600 dark:text-red-400">
                    Orden vetada automáticamente: el coste de ida y vuelta supera el 20% de 1R.
                  </span>
                ) : (
                  <span className="font-medium text-emerald-700 dark:text-emerald-400">
                    Orden aceptada · Apalancamiento efectivo {execMetrics.effectiveLeverage.toFixed(2)}x
                    {execMetrics.cappedByLeverage ? ' (limitado por tope 5x)' : ''}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Dynamic SVG Intrabar Candle Resolution Diagram */}
          <div className="lg:col-span-7">
            <svg
              viewBox="0 0 600 215"
              className="w-full rounded-lg border border-slate-200 dark:border-slate-800"
              role="img"
              aria-label="Simulación visual de vela ambigua, entrada en apertura y niveles Stop y Objetivo"
            >
              <rect width="600" height="215" fill={dark ? '#0f172a' : '#ffffff'} />

              {/* Target line */}
              <line x1="36" y1="36" x2="564" y2="36" stroke="#16a34a" strokeWidth="1.5" strokeDasharray="5 4" />
              <text x="42" y="29" fontSize="10.5" fontFamily="JetBrains Mono, monospace" fill="#16a34a">
                Objetivo (+2,0R) · {execMetrics.targetPrice.toFixed(0)} USDT
              </text>

              {/* Entry line */}
              <line x1="36" y1="126" x2="564" y2="126" stroke="#0284c7" strokeWidth="1.5" />
              <text x="42" y="119" fontSize="10.5" fontFamily="JetBrains Mono, monospace" fill="#0284c7">
                Entrada open(t+1) +{slippageBps} pb · {execMetrics.entryPrice.toFixed(1)} USDT
              </text>

              {/* Stop line */}
              <line x1="36" y1="176" x2="564" y2="176" stroke="#dc2626" strokeWidth="1.5" strokeDasharray="5 4" />
              <text x="42" y="192" fontSize="10.5" fontFamily="JetBrains Mono, monospace" fill="#dc2626">
                Stop (-1,0R) · {execMetrics.stopPrice.toFixed(0)} USDT
              </text>

              {/* Candle body & wicks depending on intrabar scenario */}
              {(() => {
                const wickTop = intrabarCase === 'stop' ? 105 : 24;
                const wickBottom = intrabarCase === 'target' ? 142 : 186;
                const bodyTop = intrabarCase === 'target' ? 48 : 112;
                const bodyHeight = intrabarCase === 'target' ? 78 : 34;
                const candleColor = intrabarCase === 'target' ? '#16a34a' : '#dc2626';
                return (
                  <g>
                    <line
                      x1="360"
                      y1={wickTop}
                      x2="360"
                      y2={wickBottom}
                      stroke={candleColor}
                      strokeWidth="2.5"
                    />
                    <rect
                      x="342"
                      y={bodyTop}
                      width="36"
                      height={bodyHeight}
                      rx="3"
                      fill={candleColor}
                      opacity={execMetrics.costFilterRejected ? 0.3 : 0.9}
                    />
                    <text
                      x="404"
                      y="98"
                      fontSize="11"
                      fontWeight="600"
                      fill={dark ? '#f1f5f9' : '#0f172a'}
                    >
                      {execMetrics.costFilterRejected
                        ? 'Sin posición (veto 0,20R)'
                        : intrabarCase === 'ambiguous'
                          ? 'Vela ambigua -> liquidada como Stop'
                          : intrabarCase === 'target'
                            ? 'Toca Objetivo limpio'
                            : 'Toca Stop'}
                    </text>
                    <text
                      x="404"
                      y="116"
                      fontSize="10.5"
                      fontFamily="JetBrains Mono, monospace"
                      fill={execMetrics.outcomeR > 0 ? '#16a34a' : execMetrics.outcomeR < 0 ? '#dc2626' : '#64748b'}
                    >
                      Resultado neto: {execMetrics.outcomeR >= 0 ? '+' : ''}
                      {execMetrics.outcomeR.toFixed(2)}R · Nominal {execMetrics.finalNotional.toFixed(0)} USDT
                    </text>
                  </g>
                );
              })()}
            </svg>
          </div>
        </div>
      </section>

      {/* SECTION 04: Walk-Forward Timeline & Interactive 9-Criteria Verdict Sandbox */}
      <section className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              04. Protocolo Walk-Forward (12m/3m), bloqueo final 6m y veredicto
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Selecciona cualquier ventana móvil o ajusta los resultados simulados para ver cómo NautiLab emite el veredicto con los criterios fijados antes de ejecutar.
            </p>
          </div>
          <div className="flex items-center gap-1.5 text-xs">
            <button
              type="button"
              onClick={() => {
                setWfTrades(135);
                setWfExpectancyR(0.16);
                setWfProfitFactor(1.38);
                setWfDrawdownPct(11.4);
                setWfPositiveRatio(0.75);
                setWfRandomPct(97);
                setWfNeighborOk(true);
              }}
              className="rounded-md border border-slate-200 px-2.5 py-1 text-xs hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
            >
              Perfil: Robusta
            </button>
            <button
              type="button"
              onClick={() => {
                setWfTrades(140);
                setWfExpectancyR(0.08);
                setWfProfitFactor(1.14);
                setWfDrawdownPct(23.5);
                setWfPositiveRatio(0.5);
                setWfRandomPct(72);
                setWfNeighborOk(false);
              }}
              className="rounded-md border border-slate-200 px-2.5 py-1 text-xs hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
            >
              Perfil: Frágil
            </button>
            <button
              type="button"
              onClick={() => {
                setWfTrades(48);
                setWfExpectancyR(0.24);
                setWfProfitFactor(1.55);
                setWfDrawdownPct(9.2);
                setWfPositiveRatio(0.75);
                setWfRandomPct(96);
                setWfNeighborOk(true);
              }}
              className="rounded-md border border-slate-200 px-2.5 py-1 text-xs hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
            >
              Perfil: Insuficiente
            </button>
          </div>
        </div>

        {/* Interactive Walk-Forward Timeline */}
        <div className="mt-4 overflow-x-auto">
          <div className="min-w-[640px] space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950">
            <div className="flex items-center justify-between text-xs font-mono text-slate-600 dark:text-slate-400">
              <span>Mes 1</span>
              <span>Ventanas móviles (12m ajuste rejilla &lt;= 25 comb. / 3m prueba)</span>
              <span>Últimos 6 meses: Prueba final bloqueada por versión</span>
            </div>

            {[1, 2, 3].map((win) => {
              const offsetPct = (win - 1) * 12;
              const selected = selectedWfWin === win;
              return (
                <button
                  key={win}
                  type="button"
                  onClick={() => setSelectedWfWin(win)}
                  className={`flex w-full items-center gap-2 rounded-md p-1.5 text-left transition ${
                    selected ? 'bg-white shadow-sm ring-1 ring-teal-700 dark:bg-slate-900 dark:ring-teal-500' : 'hover:bg-white/60 dark:hover:bg-slate-900/50'
                  }`}
                >
                  <span className="w-16 font-mono text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                    WF #{win}
                  </span>
                  <div className="relative h-5 flex-1 rounded bg-slate-200/70 dark:bg-slate-800">
                    <div
                      className="absolute top-0 h-full rounded-l bg-sky-600/80 text-[10px] font-mono text-white flex items-center justify-center"
                      style={{ left: `${offsetPct}%`, width: '40%' }}
                    >
                      12m ajuste (&gt;=50 ops)
                    </div>
                    <div
                      className="absolute top-0 h-full rounded-r bg-teal-700 text-[10px] font-mono text-white flex items-center justify-center"
                      style={{ left: `${offsetPct + 40}%`, width: '12%' }}
                    >
                      3m OOS
                    </div>
                    <div
                      className="absolute top-0 right-0 h-full rounded bg-amber-600/85 text-[10px] font-mono text-white flex items-center justify-center"
                      style={{ width: '24%' }}
                    >
                      Holdout 6m (1 vez / versión)
                    </div>
                  </div>
                </button>
              );
            })}

            <div className="pt-1 text-xs text-slate-600 dark:text-slate-400">
              {selectedWfWin === 1 && 'WF #1 selecciona los parámetros óptimos en los primeros 12 meses (rejilla máx. 25 combinaciones con >= 50 ops) y evalúa sin reajustar los siguientes 3 meses. Si activas «Activos de apoyo», solo sus operaciones de ajuste anteriores a trainEnd se agrupan para superar el mínimo de 50 ops.'}
              {selectedWfWin === 2 && 'WF #2 avanza 3 meses hacia delante para verificar si la ventaja estadística persiste al cambiar las condiciones de mercado; cualquier activo de apoyo con historia más corta queda excluido hasta cubrir warmup y ventana completa.'}
              {selectedWfWin === 3 && 'WF #3 cierra la evaluación previa al tramo final; ninguna operación de un activo de apoyo entra en OOS, bootstrap, referencia aleatoria ni holdout final de 6 meses (exclusivo del activo evaluado por versión v1, v2...).'}
            </div>
          </div>
        </div>

        {/* Interactive Verdict Sandbox */}
        <div className="mt-5 grid grid-cols-1 gap-6 border-t border-slate-100 pt-5 lg:grid-cols-12 dark:border-slate-800">
          <div className="grid grid-cols-2 gap-4 lg:col-span-5 sm:grid-cols-3 lg:grid-cols-2">
            <div>
              <label className="block text-[11px] text-slate-500">Ops fuera de muestra</label>
              <input
                type="number"
                min={10}
                max={400}
                value={wfTrades}
                onChange={(e) => setWfTrades(Number(e.target.value) || 0)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-500">Esperanza (R)</label>
              <input
                type="number"
                step={0.02}
                value={wfExpectancyR}
                onChange={(e) => setWfExpectancyR(Number(e.target.value) || 0)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-500">Profit Factor</label>
              <input
                type="number"
                step={0.05}
                value={wfProfitFactor}
                onChange={(e) => setWfProfitFactor(Number(e.target.value) || 0)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-500">Drawdown máx (%)</label>
              <input
                type="number"
                step={0.5}
                value={wfDrawdownPct}
                onChange={(e) => setWfDrawdownPct(Number(e.target.value) || 0)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-500">Ventanas WF pos. (0-1)</label>
              <input
                type="number"
                min={0}
                max={1}
                step={0.05}
                value={wfPositiveRatio}
                onChange={(e) => setWfPositiveRatio(Number(e.target.value) || 0)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-500">Percentil aleatorio</label>
              <input
                type="number"
                min={0}
                max={100}
                value={wfRandomPct}
                onChange={(e) => setWfRandomPct(Number(e.target.value) || 0)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-mono dark:border-slate-700 dark:bg-slate-950"
              />
            </div>
            <label className="col-span-2 flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={wfNeighborOk}
                onChange={(e) => setWfNeighborOk(e.target.checked)}
                className="rounded border-slate-300 accent-teal-700"
              />
              <span>Estabilidad de parámetros vecinos 3×3 positiva</span>
            </label>
          </div>

          <div className="lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800">
              <div className="flex items-center gap-2">
                {verdictSim.verdict === 'Candidata a demo' ? (
                  <CheckCircle2 className="h-5 w-5 text-emerald-700 dark:text-emerald-400" />
                ) : verdictSim.verdict === 'Insuficiente' ? (
                  <ShieldCheck className="h-5 w-5 text-amber-600 dark:text-amber-400" />
                ) : (
                  <XCircle className="h-5 w-5 text-red-600 dark:text-red-400" />
                )}
                <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Veredicto simulado: {verdictSim.verdict}
                </span>
              </div>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                Un resultado positivo en backtest no demuestra rentabilidad futura.
              </span>
            </div>

            <div className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2 text-xs">
              {verdictSim.checks.map((c) => (
                <div
                  key={c.label}
                  className="flex items-center justify-between border-b border-slate-100 py-1.5 dark:border-slate-800/80"
                >
                  <span className="text-slate-600 dark:text-slate-400">{c.label}</span>
                  <span
                    className={`font-mono font-semibold ${
                      c.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                    }`}
                  >
                    {c.val} · {c.ok ? 'Cumple' : 'Falla'}
                  </span>
                </div>
              ))}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => onNavigate('nuevo')}
                className="inline-flex items-center gap-1.5 rounded-lg bg-teal-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-teal-800"
              >
                <Layers className="h-3.5 w-3.5" />
                Probar en Nuevo backtest
              </button>
              <button
                type="button"
                onClick={() => onNavigate('datos')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <Database className="h-3.5 w-3.5" />
                Ejecutar pruebas de integridad
              </button>
              <button
                type="button"
                onClick={() => {
                  setCursorT(8);
                  setShowLookaheadBug(false);
                  setStopDistPct(0.85);
                  setTakerFeePct(0.05);
                  setSlippageBps(2);
                  setIntrabarCase('ambiguous');
                }}
                className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Restablecer simuladores
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
