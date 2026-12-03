import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Database,
  Layers,
  Network,
  Play,
  ShieldCheck,
  Sliders,
  XCircle,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

type ManualTargetTab =
  | 'datos'
  | 'estrategias'
  | 'nuevo'
  | 'informe'
  | 'comparador'
  | 'portabilidad';

interface Props {
  dark: boolean;
  onNavigate: (tab: ManualTargetTab, subTab?: 'builder' | 'titan') => void;
}

type ChapterId = 'step1' | 'step2' | 'step3' | 'step4' | 'step5' | 'step6';

interface ChapterSpec {
  id: ChapterId;
  order: string;
  title: string;
  shortTitle: string;
  targetTab: ManualTargetTab;
  targetSubTab?: 'builder' | 'titan';
  targetLabel: string;
  goal: string;
  steps: string[];
  avoid: string;
  x: number;
}

const CHAPTERS: ChapterSpec[] = [
  {
    id: 'step1',
    order: '01',
    title: 'Preparar históricos y auditar calidad en Datos',
    shortTitle: 'Datos e ingesta',
    targetTab: 'datos',
    targetLabel: 'Ir a Datos',
    goal: 'Disponer de velas cerradas en UTC y liquidaciones reales de funding según la cadencia real del activo antes de simular cualquier estrategia.',
    steps: [
      'Usa el descargador de 5 años para bajar cualquier par perpetuo USDT-SWAP de OKX (p.ej. BTC, ETH, SOL, ADA o DOGE) sin API keys.',
      'El relleno estimado al 0,01% viene desactivado por defecto para no inventar tasas reales; si lo activas puntualmente, cada registro queda marcado como estimado y el veredicto máximo pasa a «Insuficiente».',
      'Comprueba en el catálogo que el estado muestre funding real completo en el periodo que vas a evaluar y que no existan huecos ni datos sintéticos.',
    ],
    avoid: 'Nunca lances un backtest si falta el historial de funding en el rango elegido o sobre conjuntos marcados como SINTÉTICO O CONTAMINADO.',
    x: 75,
  },
  {
    id: 'step2',
    order: '02',
    title: 'Crear estrategias propias o recibir opciones de Titán',
    shortTitle: 'Estrategias y Titán',
    targetTab: 'estrategias',
    targetSubTab: 'builder',
    targetLabel: 'Ir a Estrategias',
    goal: 'Definir reglas técnicas causales propias o recibir oportunidades detectadas automáticamente por la aplicación maestra Titán.',
    steps: [
      'En Estrategias → Constructor, parte de cero o clona una plantilla (EMA, BBR, ST, KC, TSSMC) combinando filtros 4h/1h y gatillos 15m.',
      'Configura el plan de salida (Stop en ATR o %, Objetivo en R/ATR/% y trailing stop opcional) y guarda en tu catálogo local.',
      'En Integración Titan, revisa las opciones técnicas enviadas por Titán y cárgalas en un clic hacia el backtester.',
    ],
    avoid: 'Evita añadir demasiadas condiciones simultáneas (>4 filtros): reducen drásticamente el número de operaciones y favorecen el sobreajuste.',
    x: 215,
  },
  {
    id: 'step3',
    order: '03',
    title: 'Configurar protocolo Walk-Forward y costes reales',
    shortTitle: 'Nuevo backtest',
    targetTab: 'nuevo',
    targetLabel: 'Ir a Nuevo backtest',
    goal: 'Simular la estrategia respetando latencia de apertura t+1, comisiones reales, deslizamiento, tope 5x y protección de muestra final.',
    steps: [
      'Selecciona el activo, elige el protocolo Walk-Forward (12m/3m) + Prueba final 6m y fija una semilla reproducible. Los indicadores y el HMM arrancan antes de cada ventana con historia previa causal.',
      'Si evalúas una estrategia selectiva (p.ej. TSSMC), puedes marcar activos de apoyo compatibles (mismo timeframe, origen, cierre UTC y funding real completo): el ajuste de parámetros agrupa las operaciones de entrenamiento (>= 50 conjuntas), excluyendo automáticamente en ventanas tempranas activos con menor historial (como SUI), mientras el veredicto OOS, bootstrap y prueba final siguen siendo exclusivos del activo principal.',
      'Mantén activos el filtro de coste (<= 0,20R) y el filtro HMM de 5 estados, que se aplica por igual en entrenamiento, prueba OOS y prueba final.',
      'Si el tramo final de 6 meses ya fue evaluado anteriormente para esa estrategia y mercado (incluso cambiando de versión), el informe queda marcado como «Prueba final contaminada» y no puede ser «Candidata a demo».',
    ],
    avoid: 'No ejecutes en modo simple esperando validación: el modo simple solo calcula dentro de muestra y siempre devuelve veredicto «Insuficiente».',
    x: 355,
  },
  {
    id: 'step4',
    order: '04',
    title: 'Leer el Informe, los 9 criterios OOS y exportar CSV',
    shortTitle: 'Informe y veredicto',
    targetTab: 'informe',
    targetLabel: 'Ir a Informe',
    goal: 'Verificar si las ventanas fuera de muestra superan los 9 umbrales objetivos antes de considerarla apta para cuenta demo o enviarla a Titán.',
    steps: [
      'Revisa primero el Veredicto y la Esperanza neta (R) fuera de muestra (OOS); la cifra dentro de muestra aparece aparte solo como referencia informativa.',
      'Inspecciona la rejilla 3×3 pre-holdout (todas las vecinas deben ser > 0R con > 0 operaciones) y el percentil en R frente a 200 ejecuciones aleatorias OOS (>= P95).',
      'Usa Exportar CSV para guardar métricas OOS, equity y operaciones en disco o audita vela a vela en el gráfico interactivo.',
    ],
    avoid: 'Un resultado positivo dentro de muestra no sirve si falla en las ventanas WF fuera de muestra o si la prueba final de 6 meses queda contaminada.',
    x: 495,
  },
  {
    id: 'step5',
    order: '05',
    title: 'Comparar estrategias y detectar curvas frágiles',
    shortTitle: 'Comparador',
    targetTab: 'comparador',
    targetLabel: 'Ir a Comparador',
    goal: 'Contrastar varias versiones o estrategias sobre una misma escala base 100 para elegir consistencia frente a picos aislados.',
    steps: [
      'Marca múltiples ejecuciones en la tabla del Comparador para superponer sus curvas de equidad normalizadas.',
      'Observa si la ventaja proviene de toda la serie temporal o de una única racha puntual de alta volatilidad.',
      'Verifica cuántas ventanas Walk-Forward cerraron en positivo y compara el Drawdown MTM entre candidatas.',
    ],
    avoid: 'No compares resultados obtenidos sobre conjuntos de datos con hashes o rangos temporales distintos sin tenerlo en cuenta.',
    x: 635,
  },
  {
    id: 'step6',
    order: '06',
    title: 'Portabilidad local y sincronización con Titán',
    shortTitle: 'Portabilidad y Titán',
    targetTab: 'portabilidad',
    targetLabel: 'Ir a Portabilidad',
    goal: 'Respaldar todo el entorno en .nautilab.zip y mantener sincronizados veredictos, estrategias y catálogos con la suite Titán.',
    steps: [
      'Exporta copias completas .nautilab.zip desde Portabilidad para trasladar tus datos, estrategias y ejecuciones a otro equipo Windows.',
      'En Estrategias → Integración Titan, configura la URL local de Titán cuando despliegues la suite maestra para entrega automática.',
      'Si Titán aún no está activo, los veredictos permanecen guardados en la bandeja de salida y pueden reenviarse en un clic.',
    ],
    avoid: 'No introduzcas URLs externas remotas en el enlace Titán: por seguridad opera exclusivamente en red local loopback.',
    x: 775,
  },
];

export function ManualView({ dark, onNavigate }: Props) {
  // Interactive Lab 1: Guided workflow chapter
  const [activeChapterId, setActiveChapterId] = useState<ChapterId>('step1');
  const activeChapter = useMemo(
    () => CHAPTERS.find((c) => c.id === activeChapterId) ?? CHAPTERS[0],
    [activeChapterId]
  );

  // Interactive Lab 2: Data quality & cost filter simulator
  const [closedCandlesOnly, setClosedCandlesOnly] = useState<boolean>(true);
  const [fundingState, setFundingState] = useState<'complete' | 'partial' | 'missing'>('complete');
  const [stopDistancePct, setStopDistancePct] = useState<number>(1.2);
  const [takerFeePct, setTakerFeePct] = useState<number>(0.05);

  const lab2Result = useMemo(() => {
    const roundTripCostPct = takerFeePct * 2;
    const costInR = roundTripCostPct / Math.max(0.15, stopDistancePct + roundTripCostPct);
    const costOk = costInR <= 0.2;
    const leverageRequired = 1.0 / Math.max(0.15, stopDistancePct);
    const effectiveLeverage = Math.min(5, leverageRequired);
    const dataReady = closedCandlesOnly && fundingState === 'complete';
    return {
      costInR,
      costOk,
      effectiveLeverage,
      leverageCapped: leverageRequired > 5,
      dataReady,
      canExecute: dataReady && costOk,
    };
  }, [closedCandlesOnly, fundingState, stopDistancePct, takerFeePct]);

  // Interactive Lab 3: 9 Criteria & 3x3 Stability Simulator
  const [expectancyR, setExpectancyR] = useState<number>(0.24);
  const [ci95LowerR, setCi95LowerR] = useState<number>(0.06);
  const [profitFactor, setProfitFactor] = useState<number>(1.42);
  const [maxDdPct, setMaxDdPct] = useState<number>(12.5);
  const [wfPositivePct, setWfPositivePct] = useState<number>(75);
  const [randomPct, setRandomPct] = useState<number>(97);
  const [oosTrades, setOosTrades] = useState<number>(145);
  const [plateauPreset, setPlateauPreset] = useState<'robust' | 'overfit'>('robust');

  const lab3Criteria = useMemo(() => {
    const gridValues =
      plateauPreset === 'robust'
        ? [0.16, 0.21, 0.18, 0.2, expectancyR, 0.22, 0.14, 0.19, 0.17]
        : [-0.08, -0.04, -0.11, 0.02, expectancyR, -0.03, -0.14, -0.02, -0.09];
    const neighborValues = gridValues.filter((_, idx) => idx !== 4);
    const positiveCells = neighborValues.filter((v) => v > 0).length;
    const allNeighborsPositive = positiveCells === neighborValues.length;
    const criteriaList = [
      { label: 'Mín. operaciones OOS (>= 100)', value: `${oosTrades}`, passed: oosTrades >= 100 },
      { label: 'Esperanza neta OOS (> 0R)', value: `${expectancyR.toFixed(2)}R`, passed: expectancyR > 0 },
      { label: 'IC 95% inferior (> 0R)', value: `${ci95LowerR.toFixed(2)}R`, passed: ci95LowerR > 0 },
      { label: 'Profit Factor neto (>= 1,20)', value: profitFactor.toFixed(2), passed: profitFactor >= 1.2 },
      { label: 'Drawdown MTM (<= 20%)', value: `${maxDdPct.toFixed(1)}%`, passed: maxDdPct <= 20 },
      { label: 'Ventanas WF positivas (>= 60%)', value: `${wfPositivePct}%`, passed: wfPositivePct >= 60 },
      { label: 'Estabilidad 3×3 (todas > 0R y >0 ops)', value: `${positiveCells}/8 vec.`, passed: allNeighborsPositive },
      { label: 'Percentil aleatorio OOS (>= P95)', value: `P${randomPct}`, passed: randomPct >= 95 },
      { label: 'Integridad datos + funding real OOS', value: 'Verificado', passed: true },
    ];
    const passedCount = criteriaList.filter((c) => c.passed).length;
    const verdict =
      passedCount === 9
        ? 'Candidata a demo'
        : oosTrades < 100
        ? 'Insuficiente'
        : 'Descartada';

    const barData = criteriaList.slice(0, 8).map((c, idx) => ({
      name: `C${idx + 1}`,
      fullLabel: c.label,
      score: c.passed ? 100 : 35,
      passed: c.passed,
    }));

    return { gridValues, positiveCells, criteriaList, passedCount, verdict, barData };
  }, [
    expectancyR,
    ci95LowerR,
    profitFactor,
    maxDdPct,
    wfPositivePct,
    randomPct,
    oosTrades,
    plateauPreset,
  ]);

  // Interactive Lab 4: Titan Bidirectional Integration Inspector
  const [titanFlowDirection, setTitanFlowDirection] = useState<'inbound' | 'outbound' | 'outbox'>(
    'outbound'
  );

  const titanFlowDetail = useMemo(() => {
    if (titanFlowDirection === 'inbound') {
      return {
        title: 'Titán → NautiLab: Recepción de opciones de trading detectadas',
        description:
          'Cuando el análisis técnico de Titán identifica un patrón o señal candidata en el mercado, envía su definición declarativa (activo, temporalidad, reglas multicondición y gestión de stop/objetivo) para someterla a validación estadística en NautiLab.',
        channels: 'POST /api/titan/proposals · BroadcastChannel("titan-ecosystem-bus") · window.postMessage · ?titanPayload=',
        sampleJson: JSON.stringify(
          {
            sourceApp: 'Titan',
            title: 'Ruptura EMA20 + ADX14',
            symbol: 'BTC-USDT-SWAP',
            timeframe: '15m',
            confidencePct: 81,
            strategy: {
              code: 'TITAN_MOM_15M',
              baseTimeframe: '15m',
              longConditions: [
                { left: 'close[15m]', operator: 'gt', right: 'ema(20)[15m]' },
                { left: 'adx(14)[15m]', operator: 'gte', right: 22 },
              ],
            },
          },
          null,
          2
        ),
      };
    }
    if (titanFlowDirection === 'outbound') {
      return {
        title: 'NautiLab → Titán: Envío automático de veredictos, catálogo y estrategias',
        description:
          'Al completar cada backtest, guardar una estrategia propia o actualizar el catálogo local de históricos de 5 años, NautiLab publica el resultado con los 9 criterios, curva resumida y huella SHA-256 hacia el webhook local de Titán y los canales del navegador.',
        channels: 'Webhook loopback POST · GET /api/titan/results · GET /api/titan/export-bundle · NAUTILAB_BACKTEST_COMPLETED',
        sampleJson: JSON.stringify(
          {
            source: 'nautilab',
            protocol: 'titan-bridge-v1',
            eventType: 'NAUTILAB_BACKTEST_COMPLETED',
            payload: {
              proposalId: 'titan_8921',
              strategyCode: 'TITAN_MOM_15M',
              market: 'BTC-USDT-SWAP',
              verdict: 'Candidata a demo',
              expectancyR: 0.241,
              ci95LowerR: 0.062,
              profitFactor: 1.42,
              maxDrawdownPct: 12.5,
              criteriaPassedCount: 9,
              dataHash: '25c8957dcb8a1120',
            },
          },
          null,
          2
        ),
      };
    }
    return {
      title: 'Tolerancia a fallos: Bandeja de salida local (Outbox) para integración futura',
      description:
        'Aunque Titán todavía no esté ejecutándose en tu equipo, cada backtest, estrategia y catálogo queda registrado en la bandeja de salida local. Cuando conectes Titán en un puerto localhost/127.0.0.1, basta un clic en "Reintentar pendientes" para sincronizar todo el historial.',
      channels: 'local-data/titan-outbox.json · POST /api/titan/outbox/flush · POST /api/titan/handshake',
      sampleJson: JSON.stringify(
        {
          titanConfig: {
            titanHostUrl: 'http://127.0.0.1:4000/api/nautilab/webhook',
            mode: 'hybrid',
            autoPushResults: true,
            autoPushStrategies: true,
          },
          outboxStatus: 'queued -> sent tras handshake local',
        },
        null,
        2
      ),
    };
  }, [titanFlowDirection]);

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <div className="max-w-3xl">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100 text-balance">
            Manual de Usuario de NautiLab
          </h1>
          <p className="mt-1 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
            Guía práctica e interactiva para importar históricos de 5 años, construir o validar estrategias sin sobreajuste, interpretar los 9 criterios de veredicto y conectar NautiLab dentro del ecosistema <strong>Titán</strong>.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => onNavigate('datos')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            <Database className="h-3.5 w-3.5 text-teal-700 dark:text-teal-400" />
            Empezar por Datos
          </button>
          <button
            type="button"
            onClick={() => onNavigate('estrategias', 'titan')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-teal-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-teal-800 whitespace-nowrap"
          >
            <Network className="h-3.5 w-3.5" />
            Configurar puente Titán
          </button>
        </div>
      </div>

      {/* Section 1: Interactive 6-Step Operational Workflow */}
      <section className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900 dark:text-slate-100">
              <BookOpen className="h-4 w-4 text-teal-700 dark:text-teal-400" />
              01. Flujo completo de uso paso a paso
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Selecciona cualquier etapa del diagrama para ver instrucciones detalladas, qué errores evitar y acceder directamente al módulo.
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
            Etapa {activeChapter.order} / 06
          </span>
        </div>

        {/* Interactive SVG Pipeline Diagram */}
        <div className="mt-5 overflow-x-auto pb-2">
          <svg
            viewBox="0 0 920 120"
            className="min-w-[760px] w-full select-none"
            role="img"
            aria-label="Diagrama interactivo de 6 pasos de uso de NautiLab"
          >
            {/* Base connecting track */}
            <line
              x1="90"
              y1="52"
              x2="830"
              y2="52"
              stroke={dark ? '#334155' : '#cbd5e1'}
              strokeWidth="2"
              strokeDasharray="4 4"
            />
            {CHAPTERS.map((ch, idx) => {
              const active = ch.id === activeChapterId;
              const cx = 90 + idx * 148;
              const passed = idx < CHAPTERS.findIndex((c) => c.id === activeChapterId);
              return (
                <g
                  key={ch.id}
                  onClick={() => setActiveChapterId(ch.id)}
                  style={{ cursor: 'pointer' }}
                >
                  {idx > 0 && passed && (
                    <line
                      x1={90 + (idx - 1) * 148}
                      y1="52"
                      x2={cx}
                      y2="52"
                      stroke="#0f766e"
                      strokeWidth="2.5"
                    />
                  )}
                  <rect
                    x={cx - 64}
                    y="16"
                    width="128"
                    height="72"
                    rx="10"
                    fill={
                      active
                        ? dark
                          ? '#042f2e'
                          : '#f0fdfa'
                        : dark
                        ? '#0f172a'
                        : '#ffffff'
                    }
                    stroke={
                      active
                        ? '#0f766e'
                        : passed
                        ? '#14b8a6'
                        : dark
                        ? '#334155'
                        : '#cbd5e1'
                    }
                    strokeWidth={active ? '2' : '1.25'}
                  />
                  <text
                    x={cx}
                    y="40"
                    textAnchor="middle"
                    fontSize="11"
                    fontFamily="ui-monospace, monospace"
                    fontWeight="700"
                    fill={active ? '#0f766e' : dark ? '#94a3b8' : '#64748b'}
                  >
                    {ch.order}
                  </text>
                  <text
                    x={cx}
                    y="61"
                    textAnchor="middle"
                    fontSize="11.5"
                    fontWeight={active ? '700' : '600'}
                    fill={dark ? '#f1f5f9' : '#0f172a'}
                  >
                    {ch.shortTitle}
                  </text>
                  <text
                    x={cx}
                    y="77"
                    textAnchor="middle"
                    fontSize="10"
                    fill={dark ? '#94a3b8' : '#64748b'}
                  >
                    {active ? 'Seleccionado' : 'Ver guía'}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>

        {/* Active Step Detail Card */}
        <div className="mt-4 grid grid-cols-1 gap-6 border-t border-slate-100 pt-5 lg:grid-cols-12 dark:border-slate-800">
          <div className="space-y-3 lg:col-span-8">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                {activeChapter.order}. {activeChapter.title}
              </h3>
              <button
                type="button"
                onClick={() => onNavigate(activeChapter.targetTab, activeChapter.targetSubTab)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 dark:bg-teal-700 dark:hover:bg-teal-600 whitespace-nowrap"
              >
                {activeChapter.targetLabel}
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              {activeChapter.goal}
            </p>
            <ol className="space-y-2 text-xs text-slate-700 dark:text-slate-300">
              {activeChapter.steps.map((step, i) => (
                <li key={i} className="flex items-start gap-2.5">
                  <span className="mt-0.5 font-mono text-[11px] font-semibold text-teal-700 dark:text-teal-400">
                    {i + 1}.
                  </span>
                  <span className="leading-relaxed">{step}</span>
                </li>
              ))}
            </ol>
          </div>

          <div className="rounded-lg border border-amber-200/80 bg-amber-50/50 p-4 text-xs lg:col-span-4 dark:border-amber-900/50 dark:bg-amber-950/20">
            <div className="flex items-center gap-1.5 font-semibold text-amber-800 dark:text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              Error frecuente que debes evitar
            </div>
            <p className="mt-2 leading-relaxed text-amber-900/90 dark:text-amber-200/90">
              {activeChapter.avoid}
            </p>
          </div>
        </div>
      </section>

      {/* Section 2: Interactive Data Audit & 0.20R Cost Filter Simulator */}
      <section className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-1">
          <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900 dark:text-slate-100">
            <ShieldCheck className="h-4 w-4 text-teal-700 dark:text-teal-400" />
            02. Laboratorio interactivo: Auditoría de datos y filtro de coste (0,20R)
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Modifica las condiciones de entrada para observar en vivo cuándo NautiLab bloquea datos defectuosos o rechaza operaciones donde las comisiones devoran tu ventaja estadística.
          </p>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Controls */}
          <div className="space-y-4 lg:col-span-5 text-xs">
            <div>
              <span className="block font-medium text-slate-700 dark:text-slate-300">
                Estado de las velas importadas
              </span>
              <div className="mt-1.5 flex gap-2">
                <button
                  type="button"
                  onClick={() => setClosedCandlesOnly(true)}
                  className={`flex-1 rounded-md border px-3 py-1.5 font-medium transition ${
                    closedCandlesOnly
                      ? 'border-teal-700 bg-teal-50 text-teal-900 dark:border-teal-500 dark:bg-teal-950/40 dark:text-teal-200'
                      : 'border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-400'
                  }`}
                >
                  Solo cerradas (confirm=1)
                </button>
                <button
                  type="button"
                  onClick={() => setClosedCandlesOnly(false)}
                  className={`flex-1 rounded-md border px-3 py-1.5 font-medium transition ${
                    !closedCandlesOnly
                      ? 'border-red-500 bg-red-50 text-red-800 dark:border-red-700 dark:bg-red-950/40 dark:text-red-200'
                      : 'border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-400'
                  }`}
                >
                  Vela en formación
                </button>
              </div>
            </div>

            <div>
              <span className="block font-medium text-slate-700 dark:text-slate-300">
                Cobertura de funding histórico (cadencia real)
              </span>
              <div className="mt-1.5 grid grid-cols-3 gap-1.5">
                {(
                  [
                    ['complete', 'Completo'],
                    ['partial', 'Con huecos'],
                    ['missing', 'Sin funding'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setFundingState(key)}
                    className={`rounded-md border px-2 py-1.5 font-medium transition ${
                      fundingState === key
                        ? key === 'complete'
                          ? 'border-teal-700 bg-teal-50 text-teal-900 dark:border-teal-500 dark:bg-teal-950/40 dark:text-teal-200'
                          : 'border-red-500 bg-red-50 text-red-800 dark:border-red-700 dark:bg-red-950/40 dark:text-red-200'
                        : 'border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-400'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="flex justify-between font-medium text-slate-700 dark:text-slate-300">
                <span>Distancia del Stop Loss</span>
                <span className="font-mono tabular-nums">{stopDistancePct.toFixed(2)}%</span>
              </div>
              <input
                type="range"
                min={0.25}
                max={3.0}
                step={0.05}
                value={stopDistancePct}
                onChange={(e) => setStopDistancePct(Number(e.target.value))}
                className="mt-1.5 w-full accent-teal-700"
              />
            </div>

            <div>
              <div className="flex justify-between font-medium text-slate-700 dark:text-slate-300">
                <span>Comisión Taker por lado</span>
                <span className="font-mono tabular-nums">{takerFeePct.toFixed(2)}%</span>
              </div>
              <input
                type="range"
                min={0.02}
                max={0.12}
                step={0.01}
                value={takerFeePct}
                onChange={(e) => setTakerFeePct(Number(e.target.value))}
                className="mt-1.5 w-full accent-teal-700"
              />
            </div>
          </div>

          {/* Live Dynamic SVG Pipeline Visualization */}
          <div className="space-y-4 lg:col-span-7">
            <div className="overflow-x-auto rounded-lg border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-950/60">
              <svg viewBox="0 0 640 165" className="w-full min-w-[520px] select-none">
                {/* Connectors */}
                <line
                  x1="150"
                  y1="75"
                  x2="230"
                  y2="75"
                  stroke={lab2Result.dataReady ? '#0f766e' : '#dc2626'}
                  strokeWidth="2.5"
                />
                <line
                  x1="390"
                  y1="75"
                  x2="470"
                  y2="75"
                  stroke={lab2Result.canExecute ? '#0f766e' : '#dc2626'}
                  strokeWidth="2.5"
                />

                {/* Gate 1: Data Audit */}
                <rect
                  x="15"
                  y="24"
                  width="145"
                  height="102"
                  rx="8"
                  fill={dark ? '#0f172a' : '#ffffff'}
                  stroke={lab2Result.dataReady ? '#0f766e' : '#dc2626'}
                  strokeWidth="1.75"
                />
                <text
                  x="87"
                  y="48"
                  textAnchor="middle"
                  fontSize="11"
                  fontWeight="700"
                  fill={dark ? '#f1f5f9' : '#0f172a'}
                >
                  1. Auditoría Datos
                </text>
                <text
                  x="87"
                  y="72"
                  textAnchor="middle"
                  fontSize="10.5"
                  fill={closedCandlesOnly ? '#0f766e' : '#dc2626'}
                >
                  {closedCandlesOnly ? 'Velas cerradas OK' : 'Bloqueo: vela abierta'}
                </text>
                <text
                  x="87"
                  y="92"
                  textAnchor="middle"
                  fontSize="10.5"
                  fill={fundingState === 'complete' ? '#0f766e' : '#dc2626'}
                >
                  {fundingState === 'complete'
                    ? 'Funding real completo'
                    : fundingState === 'partial'
                    ? 'Bloqueo: huecos reales'
                    : 'Bloqueo: sin funding'}
                </text>
                <text
                  x="87"
                  y="112"
                  textAnchor="middle"
                  fontSize="10"
                  fontFamily="ui-monospace, monospace"
                  fill={dark ? '#94a3b8' : '#64748b'}
                >
                  {lab2Result.dataReady ? 'SHA-256 VÁLIDO' : 'BLOQUEADO'}
                </text>

                {/* Gate 2: Cost & Sizing */}
                <rect
                  x="230"
                  y="24"
                  width="165"
                  height="102"
                  rx="8"
                  fill={dark ? '#0f172a' : '#ffffff'}
                  stroke={!lab2Result.dataReady ? '#64748b' : lab2Result.costOk ? '#0f766e' : '#d97706'}
                  strokeWidth="1.75"
                />
                <text
                  x="312"
                  y="48"
                  textAnchor="middle"
                  fontSize="11"
                  fontWeight="700"
                  fill={dark ? '#f1f5f9' : '#0f172a'}
                >
                  2. Riesgo y Filtro Coste
                </text>
                <text
                  x="312"
                  y="73"
                  textAnchor="middle"
                  fontSize="12"
                  fontFamily="ui-monospace, monospace"
                  fontWeight="700"
                  fill={lab2Result.costOk ? '#0f766e' : '#dc2626'}
                >
                  Coste: {lab2Result.costInR.toFixed(3)}R
                </text>
                <text
                  x="312"
                  y="93"
                  textAnchor="middle"
                  fontSize="10.5"
                  fill={dark ? '#cbd5e1' : '#334155'}
                >
                  Apalancamiento: {lab2Result.effectiveLeverage.toFixed(2)}x{' '}
                  {lab2Result.leverageCapped ? '(tope 5x)' : ''}
                </text>
                <text
                  x="312"
                  y="112"
                  textAnchor="middle"
                  fontSize="10"
                  fontFamily="ui-monospace, monospace"
                  fill={lab2Result.costOk ? '#0f766e' : '#d97706'}
                >
                  {lab2Result.costOk ? '<= 0,20R PERMITIDO' : '> 0,20R RECHAZADA'}
                </text>

                {/* Gate 3: Simulation Result */}
                <rect
                  x="465"
                  y="24"
                  width="160"
                  height="102"
                  rx="8"
                  fill={dark ? '#0f172a' : '#ffffff'}
                  stroke={lab2Result.canExecute ? '#0f766e' : '#dc2626'}
                  strokeWidth="1.75"
                />
                <text
                  x="545"
                  y="48"
                  textAnchor="middle"
                  fontSize="11"
                  fontWeight="700"
                  fill={dark ? '#f1f5f9' : '#0f172a'}
                >
                  3. Ejecución t+1
                </text>
                <text
                  x="545"
                  y="76"
                  textAnchor="middle"
                  fontSize="11.5"
                  fontWeight="700"
                  fill={lab2Result.canExecute ? '#0f766e' : '#dc2626'}
                >
                  {lab2Result.canExecute ? 'Orden simulable' : 'Entrada bloqueada'}
                </text>
                <text
                  x="545"
                  y="98"
                  textAnchor="middle"
                  fontSize="10"
                  fill={dark ? '#94a3b8' : '#64748b'}
                >
                  {lab2Result.canExecute
                    ? 'Apta para informe y Titán'
                    : !lab2Result.dataReady
                    ? 'Corrige datos en pestaña Datos'
                    : 'Amplía stop o reduce comisión'}
                </text>
              </svg>
            </div>
            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
              <strong>Regla práctica:</strong> si colocas un Stop demasiado ceñido (p.ej. 0,30%) con comisiones taker de 0,05% por lado (0,10% ida y vuelta), las comisiones representan más de un cuarto de tu riesgo (<span className="font-mono">0,25R &gt; 0,20R</span>). NautiLab descarta esa entrada automáticamente en la simulación para proteger tu esperanza matemática real.
            </p>
            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
              <strong>Órdenes límite FVG (convención conservadora):</strong> si la vela cruza el límite dentro del rango intravela (sin hueco de apertura), la entrada se registra en la <strong>hora de cierre de esa vela</strong> y nunca antes (sin aproximaciones de media vela). Si cruza el límite con hueco en la apertura, entra al precio de apertura en la hora de inicio de la vela. Cuando una misma vela toca el límite y el stop/objetivo, el conflicto queda registrado en el contador <strong>Ambiguas</strong> (priorizando el stop si se toca) sin asumir un orden favorable intravela.
            </p>
          </div>
        </div>
      </section>

      {/* Section 3: Interactive 9 Criteria & 3x3 Parameter Stability Heatmap */}
      <section className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900 dark:text-slate-100">
              <Sliders className="h-4 w-4 text-teal-700 dark:text-teal-400" />
              03. Cómo interpretar el Veredicto (9 criterios) y la Meseta 3×3
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Ajusta las métricas o alterna entre una meseta estable y un pico sobreajustado para entender por qué una estrategia se aprueba o se descarta.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setExpectancyR(0.24);
                setCi95LowerR(0.06);
                setProfitFactor(1.42);
                setMaxDdPct(12.5);
                setWfPositivePct(75);
                setRandomPct(97);
                setOosTrades(145);
                setPlateauPreset('robust');
              }}
              className="rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              Caso sólido
            </button>
            <button
              type="button"
              onClick={() => {
                setExpectancyR(0.32);
                setCi95LowerR(-0.04);
                setProfitFactor(1.15);
                setMaxDdPct(24.0);
                setWfPositivePct(45);
                setRandomPct(72);
                setOosTrades(78);
                setPlateauPreset('overfit');
              }}
              className="rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              Caso sobreajustado
            </button>
          </div>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Sliders */}
          <div className="space-y-3 text-xs lg:col-span-4">
            <div>
              <div className="flex justify-between">
                <span className="text-slate-700 dark:text-slate-300">Esperanza neta (R)</span>
                <span className="font-mono tabular-nums">{expectancyR.toFixed(2)}R</span>
              </div>
              <input
                type="range"
                min={-0.2}
                max={0.5}
                step={0.02}
                value={expectancyR}
                onChange={(e) => setExpectancyR(Number(e.target.value))}
                className="w-full accent-teal-700"
              />
            </div>
            <div>
              <div className="flex justify-between">
                <span className="text-slate-700 dark:text-slate-300">IC 95% inferior (R)</span>
                <span className="font-mono tabular-nums">{ci95LowerR.toFixed(2)}R</span>
              </div>
              <input
                type="range"
                min={-0.15}
                max={0.25}
                step={0.01}
                value={ci95LowerR}
                onChange={(e) => setCi95LowerR(Number(e.target.value))}
                className="w-full accent-teal-700"
              />
            </div>
            <div>
              <div className="flex justify-between">
                <span className="text-slate-700 dark:text-slate-300">Profit Factor neto</span>
                <span className="font-mono tabular-nums">{profitFactor.toFixed(2)}</span>
              </div>
              <input
                type="range"
                min={0.8}
                max={2.2}
                step={0.05}
                value={profitFactor}
                onChange={(e) => setProfitFactor(Number(e.target.value))}
                className="w-full accent-teal-700"
              />
            </div>
            <div>
              <div className="flex justify-between">
                <span className="text-slate-700 dark:text-slate-300">Drawdown MTM máximo (%)</span>
                <span className="font-mono tabular-nums">{maxDdPct.toFixed(1)}%</span>
              </div>
              <input
                type="range"
                min={4}
                max={35}
                step={0.5}
                value={maxDdPct}
                onChange={(e) => setMaxDdPct(Number(e.target.value))}
                className="w-full accent-teal-700"
              />
            </div>
            <div>
              <div className="flex justify-between">
                <span className="text-slate-700 dark:text-slate-300">Ventanas WF positivas (%)</span>
                <span className="font-mono tabular-nums">{wfPositivePct}%</span>
              </div>
              <input
                type="range"
                min={20}
                max={100}
                step={5}
                value={wfPositivePct}
                onChange={(e) => setWfPositivePct(Number(e.target.value))}
                className="w-full accent-teal-700"
              />
            </div>
            <div>
              <div className="flex justify-between">
                <span className="text-slate-700 dark:text-slate-300">Percentil aleatorio (200x)</span>
                <span className="font-mono tabular-nums">{randomPct}%</span>
              </div>
              <input
                type="range"
                min={40}
                max={99}
                step={1}
                value={randomPct}
                onChange={(e) => setRandomPct(Number(e.target.value))}
                className="w-full accent-teal-700"
              />
            </div>
            <div>
              <div className="flex justify-between">
                <span className="text-slate-700 dark:text-slate-300">Operaciones OOS</span>
                <span className="font-mono tabular-nums">{oosTrades}</span>
              </div>
              <input
                type="range"
                min={30}
                max={300}
                step={5}
                value={oosTrades}
                onChange={(e) => setOosTrades(Number(e.target.value))}
                className="w-full accent-teal-700"
              />
            </div>
          </div>

          {/* 3x3 Parameter Stability Heatmap */}
          <div className="space-y-3 lg:col-span-4">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                Mapa de estabilidad 3×3
              </span>
              <div className="flex items-center gap-1 rounded-md bg-slate-100 p-0.5 dark:bg-slate-800">
                <button
                  type="button"
                  onClick={() => setPlateauPreset('robust')}
                  className={`rounded px-2 py-1 text-[11px] font-medium ${
                    plateauPreset === 'robust'
                      ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                      : 'text-slate-500'
                  }`}
                >
                  Meseta
                </button>
                <button
                  type="button"
                  onClick={() => setPlateauPreset('overfit')}
                  className={`rounded px-2 py-1 text-[11px] font-medium ${
                    plateauPreset === 'overfit'
                      ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-900 dark:text-slate-100'
                      : 'text-slate-500'
                  }`}
                >
                  Pico único
                </button>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {lab3Criteria.gridValues.map((val, idx) => {
                const isCenter = idx === 4;
                const pos = val > 0;
                return (
                  <div
                    key={idx}
                    className={`rounded-lg border p-3 text-center font-mono tabular-nums ${
                      isCenter
                        ? 'border-slate-900 ring-1 ring-slate-900/20 dark:border-teal-400'
                        : 'border-slate-200 dark:border-slate-800'
                    } ${
                      pos
                        ? 'bg-emerald-50/70 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300'
                        : 'bg-red-50/70 text-red-700 dark:bg-red-950/30 dark:text-red-300'
                    }`}
                  >
                    <div className="text-[10px] text-slate-500 dark:text-slate-400">
                      {isCenter ? 'Centro' : `Vecino ${idx + 1}`}
                    </div>
                    <div className="mt-0.5 text-xs font-semibold">
                      {val >= 0 ? `+${val.toFixed(2)}R` : `${val.toFixed(2)}R`}
                    </div>
                  </div>
                );
              })}
            </div>

            <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
              {plateauPreset === 'robust'
                ? 'Meseta saludable: todas las celdas vecinas superan 0R con operaciones reales (> 0 ops), evaluadas antes de los 6m finales.'
                : 'Pico aislado sobreajustado: si falla aunque sea una celda vecina o queda en 0 operaciones, el criterio de estabilidad falla.'}
            </p>
          </div>

          {/* Live Criteria Chart + Verdict */}
          <div className="space-y-3 lg:col-span-4">
            <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs dark:border-slate-800 dark:bg-slate-950/60">
              <span className="font-medium text-slate-700 dark:text-slate-300">
                Veredicto simulado ({lab3Criteria.passedCount}/9):
              </span>
              <span
                className={`font-semibold ${
                  lab3Criteria.verdict === 'Candidata a demo'
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : lab3Criteria.verdict === 'Descartada'
                    ? 'text-red-600 dark:text-red-400'
                    : 'text-amber-600 dark:text-amber-400'
                }`}
              >
                {lab3Criteria.verdict}
              </span>
            </div>

            <div className="h-44 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={lab3Criteria.barData} margin={{ top: 8, right: 8, left: -24, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={dark ? '#1e293b' : '#e2e8f0'} />
                  <XAxis dataKey="name" tick={{ fontSize: 11, fill: dark ? '#94a3b8' : '#64748b' }} />
                  <YAxis domain={[0, 100]} hide />
                  <ReferenceLine y={60} stroke="#64748b" strokeDasharray="3 3" />
                  <Tooltip
                    formatter={(_v, _n, item) => [
                      item.payload.passed ? 'Superado' : 'No superado',
                      item.payload.fullLabel,
                    ]}
                    contentStyle={{
                      backgroundColor: dark ? '#0f172a' : '#ffffff',
                      borderColor: dark ? '#334155' : '#cbd5e1',
                      fontSize: '11px',
                    }}
                  />
                  <Bar dataKey="score" radius={[4, 4, 0, 0]}>
                    {lab3Criteria.barData.map((entry, idx) => (
                      <Cell key={idx} fill={entry.passed ? '#0f766e' : '#dc2626'} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>

            <div className="grid grid-cols-1 gap-1 text-[11px]">
              {lab3Criteria.criteriaList.map((c, i) => (
                <div key={i} className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300 truncate">
                    {c.passed ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5 shrink-0 text-red-600" />
                    )}
                    {c.label}
                  </span>
                  <span className="font-mono tabular-nums text-slate-700 dark:text-slate-200">
                    {c.value}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Section 4: Bidirectional Ecosystem Integration Guide with Titán */}
      <section className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900 dark:text-slate-100">
              <Layers className="h-4 w-4 text-teal-700 dark:text-teal-400" />
              04. Integración bidireccional con Titán (arquitectura preparada)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Explora cómo NautiLab se comunica en ambos sentidos con la aplicación principal <strong>Titán</strong> desde ahora y cómo activar el envío automático.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('estrategias', 'titan')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 dark:bg-teal-700 dark:hover:bg-teal-600 whitespace-nowrap shrink-0"
          >
            <Play className="h-3 w-3 fill-current" />
            Abrir panel de conexión Titán
          </button>
        </div>

        {/* Direction selector */}
        <div className="mt-4 flex flex-wrap gap-2">
          {(
            [
              ['inbound', '1. Titán → NautiLab (Opciones técnicas)'],
              ['outbound', '2. NautiLab → Titán (Veredictos, métricas y catálogo)'],
              ['outbox', '3. Bandeja de salida offline (Reintentos)'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTitanFlowDirection(key)}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                titanFlowDirection === key
                  ? 'border-teal-700 bg-teal-50 text-teal-900 dark:border-teal-500 dark:bg-teal-950/40 dark:text-teal-200'
                  : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Interactive Ecosystem Diagram */}
          <div className="space-y-4 lg:col-span-6">
            <div className="overflow-x-auto rounded-lg border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-950/60">
              <svg viewBox="0 0 540 185" className="w-full min-w-[420px] select-none">
                {/* Titan Box */}
                <rect
                  x="15"
                  y="32"
                  width="165"
                  height="118"
                  rx="10"
                  fill={dark ? '#0f172a' : '#ffffff'}
                  stroke="#0f766e"
                  strokeWidth="2"
                />
                <text
                  x="97"
                  y="60"
                  textAnchor="middle"
                  fontSize="13"
                  fontWeight="700"
                  fill={dark ? '#f1f5f9' : '#0f172a'}
                >
                  Suite Titán
                </text>
                <text
                  x="97"
                  y="80"
                  textAnchor="middle"
                  fontSize="10"
                  fill={dark ? '#94a3b8' : '#64748b'}
                >
                  Análisis técnico y gestión
                </text>
                <text
                  x="97"
                  y="104"
                  textAnchor="middle"
                  fontSize="10"
                  fontFamily="ui-monospace, monospace"
                  fill="#0f766e"
                >
                  Webhook / BroadcastBus
                </text>
                <text
                  x="97"
                  y="124"
                  textAnchor="middle"
                  fontSize="10"
                  fontFamily="ui-monospace, monospace"
                  fill={dark ? '#94a3b8' : '#64748b'}
                >
                  localhost / iframe
                </text>

                {/* Top arrow: Titan -> NautiLab */}
                <line
                  x1="185"
                  y1="62"
                  x2="352"
                  y2="62"
                  stroke={titanFlowDirection === 'inbound' ? '#0f766e' : dark ? '#334155' : '#cbd5e1'}
                  strokeWidth={titanFlowDirection === 'inbound' ? '3' : '1.5'}
                />
                <polygon
                  points="355,62 346,57 346,67"
                  fill={titanFlowDirection === 'inbound' ? '#0f766e' : dark ? '#475569' : '#94a3b8'}
                />
                <text
                  x="270"
                  y="52"
                  textAnchor="middle"
                  fontSize="10"
                  fontWeight={titanFlowDirection === 'inbound' ? '700' : '500'}
                  fill={titanFlowDirection === 'inbound' ? '#0f766e' : dark ? '#94a3b8' : '#64748b'}
                >
                  Opciones técnicas →
                </text>

                {/* Bottom arrow: NautiLab -> Titan */}
                <line
                  x1="188"
                  y1="118"
                  x2="355"
                  y2="118"
                  stroke={titanFlowDirection !== 'inbound' ? '#0f766e' : dark ? '#334155' : '#cbd5e1'}
                  strokeWidth={titanFlowDirection !== 'inbound' ? '3' : '1.5'}
                />
                <polygon
                  points="182,118 191,113 191,123"
                  fill={titanFlowDirection !== 'inbound' ? '#0f766e' : dark ? '#475569' : '#94a3b8'}
                />
                <text
                  x="270"
                  y="138"
                  textAnchor="middle"
                  fontSize="10"
                  fontWeight={titanFlowDirection !== 'inbound' ? '700' : '500'}
                  fill={titanFlowDirection !== 'inbound' ? '#0f766e' : dark ? '#94a3b8' : '#64748b'}
                >
                  ← Veredictos, catálogo y outbox
                </text>

                {/* NautiLab Box */}
                <rect
                  x="358"
                  y="32"
                  width="167"
                  height="118"
                  rx="10"
                  fill={dark ? '#0f172a' : '#ffffff'}
                  stroke="#0f766e"
                  strokeWidth="2"
                />
                <text
                  x="441"
                  y="60"
                  textAnchor="middle"
                  fontSize="13"
                  fontWeight="700"
                  fill={dark ? '#f1f5f9' : '#0f172a'}
                >
                  NautiLab
                </text>
                <text
                  x="441"
                  y="80"
                  textAnchor="middle"
                  fontSize="10"
                  fill={dark ? '#94a3b8' : '#64748b'}
                >
                  Backtesting causal y WF
                </text>
                <text
                  x="441"
                  y="104"
                  textAnchor="middle"
                  fontSize="10"
                  fontFamily="ui-monospace, monospace"
                  fill="#0f766e"
                >
                  /api/titan/* + Worker
                </text>
                <text
                  x="441"
                  y="124"
                  textAnchor="middle"
                  fontSize="10"
                  fontFamily="ui-monospace, monospace"
                  fill={dark ? '#94a3b8' : '#64748b'}
                >
                  local-data/titan-outbox
                </text>
              </svg>
            </div>

            <div className="space-y-1.5 text-xs">
              <h3 className="font-semibold text-slate-900 dark:text-slate-100">
                {titanFlowDetail.title}
              </h3>
              <p className="leading-relaxed text-slate-600 dark:text-slate-400">
                {titanFlowDetail.description}
              </p>
              <div className="pt-1 font-mono text-[11px] text-teal-700 dark:text-teal-400">
                Canales: {titanFlowDetail.channels}
              </div>
            </div>
          </div>

          {/* Contract Preview */}
          <div className="space-y-2 lg:col-span-6">
            <div className="text-xs font-semibold text-slate-700 dark:text-slate-300">
              Contrato JSON intercambiado entre Titán y NautiLab
            </div>
            <pre className="max-h-72 overflow-auto rounded-lg border border-slate-200 bg-slate-950 p-4 font-mono text-[11px] leading-relaxed text-slate-100 dark:border-slate-800">
              {titanFlowDetail.sampleJson}
            </pre>
          </div>
        </div>
      </section>
    </div>
  );
}
