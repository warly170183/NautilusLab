import type {
  BaseTimeframe,
  BuiltInStrategyCode,
  Candle,
  CustomRiskPlan,
  CustomStrategyDefinition,
  RuleIndicatorRef,
  RuleIndicatorType,
  RuleOperator,
  RuleTimeframe,
  StrategyConditionRule,
  StrategyParamSchema,
} from '../types/nautilab';
import { timeframeToSeconds } from '../data/dataIntegrity';
import {
  computeADX,
  computeATR,
  computeBollinger,
  computeEMA,
  computeKeltner,
  computeMACD,
  computeRSI,
  computeSMA,
  computeStochastic,
  computeSupertrend,
  resolveCausalSeriesForTf,
} from './indicators';
import type { StrategyPositionManageAction, StrategySignalPlan } from './strategies';

export const INDICATOR_OPTIONS: Array<{
  value: RuleIndicatorType;
  label: string;
  usesPeriod: boolean;
  defaultPeriod: number;
  category: 'Precio' | 'Tendencia' | 'Momentum' | 'Volatilidad';
}> = [
  { value: 'close', label: 'Precio cierre', usesPeriod: false, defaultPeriod: 1, category: 'Precio' },
  { value: 'open', label: 'Precio apertura', usesPeriod: false, defaultPeriod: 1, category: 'Precio' },
  { value: 'high', label: 'Máximo vela', usesPeriod: false, defaultPeriod: 1, category: 'Precio' },
  { value: 'low', label: 'Mínimo vela', usesPeriod: false, defaultPeriod: 1, category: 'Precio' },
  { value: 'ema', label: 'EMA', usesPeriod: true, defaultPeriod: 20, category: 'Tendencia' },
  { value: 'sma', label: 'SMA', usesPeriod: true, defaultPeriod: 50, category: 'Tendencia' },
  { value: 'supertrend_dir', label: 'Dirección Supertrend (1/-1)', usesPeriod: true, defaultPeriod: 10, category: 'Tendencia' },
  { value: 'supertrend_line', label: 'Línea Supertrend', usesPeriod: true, defaultPeriod: 10, category: 'Tendencia' },
  { value: 'adx', label: 'ADX', usesPeriod: true, defaultPeriod: 14, category: 'Tendencia' },
  { value: 'rsi', label: 'RSI', usesPeriod: true, defaultPeriod: 14, category: 'Momentum' },
  { value: 'macd_hist', label: 'MACD Histograma (12,26,9)', usesPeriod: false, defaultPeriod: 12, category: 'Momentum' },
  { value: 'macd_line', label: 'MACD Línea (12,26)', usesPeriod: false, defaultPeriod: 12, category: 'Momentum' },
  { value: 'macd_signal', label: 'MACD Señal (9)', usesPeriod: false, defaultPeriod: 9, category: 'Momentum' },
  { value: 'stoch_k', label: 'Estocástico %K (14,3,3)', usesPeriod: true, defaultPeriod: 14, category: 'Momentum' },
  { value: 'stoch_d', label: 'Estocástico %D (14,3,3)', usesPeriod: true, defaultPeriod: 14, category: 'Momentum' },
  { value: 'bb_upper', label: 'Bollinger Banda Superior (20,2)', usesPeriod: true, defaultPeriod: 20, category: 'Volatilidad' },
  { value: 'bb_middle', label: 'Bollinger Media (20,2)', usesPeriod: true, defaultPeriod: 20, category: 'Volatilidad' },
  { value: 'bb_lower', label: 'Bollinger Banda Inferior (20,2)', usesPeriod: true, defaultPeriod: 20, category: 'Volatilidad' },
  { value: 'kc_upper', label: 'Keltner Banda Superior (20,2)', usesPeriod: true, defaultPeriod: 20, category: 'Volatilidad' },
  { value: 'kc_middle', label: 'Keltner Media EMA (20)', usesPeriod: true, defaultPeriod: 20, category: 'Volatilidad' },
  { value: 'kc_lower', label: 'Keltner Banda Inferior (20,2)', usesPeriod: true, defaultPeriod: 20, category: 'Volatilidad' },
  { value: 'atr', label: 'ATR', usesPeriod: true, defaultPeriod: 14, category: 'Volatilidad' },
];

export const OPERATOR_OPTIONS: Array<{
  value: RuleOperator;
  label: string;
  needsRight: boolean;
}> = [
  { value: 'gt', label: 'es mayor que (>)', needsRight: true },
  { value: 'lt', label: 'es menor que (<)', needsRight: true },
  { value: 'gte', label: 'es mayor o igual (>=)', needsRight: true },
  { value: 'lte', label: 'es menor o igual (<=)', needsRight: true },
  { value: 'crosses_above', label: 'cruza por encima de', needsRight: true },
  { value: 'crosses_below', label: 'cruza por debajo de', needsRight: true },
  { value: 'rising', label: 'sube respecto a vela previa', needsRight: false },
  { value: 'falling', label: 'baja respecto a vela previa', needsRight: false },
];

function formatRef(ref: RuleIndicatorRef): string {
  const opt = INDICATOR_OPTIONS.find((o) => o.value === ref.indicator);
  const name = opt?.label.split(' (')[0] ?? ref.indicator;
  const p = opt?.usesPeriod && ref.period ? `(${ref.period})` : '';
  return `${name}${p} [${ref.timeframe}]`;
}

export function formatConditionText(rule: StrategyConditionRule): string {
  const left = formatRef(rule.left);
  const op = OPERATOR_OPTIONS.find((o) => o.value === rule.operator)?.label ?? rule.operator;
  if (rule.operator === 'rising' || rule.operator === 'falling' || !rule.right) {
    return `${left} ${op}`;
  }
  const right =
    rule.right.kind === 'constant' ? String(rule.right.value) : formatRef(rule.right);
  return `${left} ${op} ${right}`;
}

export function buildDefaultParamsFromRisk(riskPlan: CustomRiskPlan): StrategyParamSchema[] {
  const stopUnit = riskPlan.stopType === 'atr' ? 'ATR' : '%';
  const stopMin = riskPlan.stopType === 'atr' ? 0.5 : 0.3;
  const stopMax = riskPlan.stopType === 'atr' ? 4.0 : 6.0;
  const stopStep = riskPlan.stopType === 'atr' ? 0.5 : 0.25;

  const targetUnit =
    riskPlan.targetMode === 'r_multiple' ? 'R' : riskPlan.targetMode === 'atr' ? 'ATR' : '%';
  const targetMin = riskPlan.targetMode === 'pct' ? 0.5 : 1.0;
  const targetMax = riskPlan.targetMode === 'pct' ? 12.0 : 5.0;
  const targetStep = 0.5;

  return [
    {
      key: 'stopValue',
      label: `Stop (${stopUnit})`,
      min: stopMin,
      max: stopMax,
      step: stopStep,
      defaultValue: riskPlan.stopValue,
      unit: stopUnit,
    },
    {
      key: 'targetValue',
      label: `Objetivo (${targetUnit})`,
      min: targetMin,
      max: targetMax,
      step: targetStep,
      defaultValue: riskPlan.targetValue,
      unit: targetUnit,
    },
    {
      key: 'maxHoldBars',
      label: `Máx. velas (${riskPlan.maxHoldBars})`,
      min: 8,
      max: 240,
      step: 8,
      defaultValue: riskPlan.maxHoldBars,
    },
  ];
}

export function buildCustomStrategyMeta(def: CustomStrategyDefinition): CustomStrategyDefinition {
  const tfSet = new Set<string>([def.baseTimeframe]);
  for (const r of [...def.longConditions, ...def.shortConditions]) {
    tfSet.add(r.left.timeframe);
    if (r.right?.kind === 'indicator') tfSet.add(r.right.timeframe);
  }

  const stopTxt =
    def.riskPlan.stopType === 'atr'
      ? `${def.riskPlan.stopValue} ATR`
      : `${def.riskPlan.stopValue}%`;
  const targetTxt =
    def.riskPlan.targetMode === 'r_multiple'
      ? `${def.riskPlan.targetValue}R`
      : def.riskPlan.targetMode === 'atr'
      ? `${def.riskPlan.targetValue} ATR`
      : `${def.riskPlan.targetValue}%`;
  const trailTxt = def.riskPlan.trailingAtrMult
    ? ` · Trailing ${def.riskPlan.trailingAtrMult} ATR`
    : '';

  const exitSummary = `Stop ${stopTxt}, objetivo ${targetTxt}${trailTxt} o ${def.riskPlan.maxHoldBars} velas`;

  const rulesSummary: string[] = [];
  if (def.directionMode !== 'short_only' && def.longConditions.length > 0) {
    const joiner = def.longLogic === 'AND' ? ' Y ' : ' O ';
    rulesSummary.push(
      `Largo (${def.baseTimeframe}): ${def.longConditions.map(formatConditionText).join(joiner)}.`
    );
  }
  if (def.directionMode === 'both') {
    if (def.mirrorShorts) {
      rulesSummary.push('Corto: espejo cuantitativo exacto de las condiciones largas.');
    } else if (def.shortConditions.length > 0) {
      const joiner = def.shortLogic === 'AND' ? ' Y ' : ' O ';
      rulesSummary.push(
        `Corto (${def.baseTimeframe}): ${def.shortConditions.map(formatConditionText).join(joiner)}.`
      );
    }
  } else if (def.directionMode === 'short_only' && def.shortConditions.length > 0) {
    const joiner = def.shortLogic === 'AND' ? ' Y ' : ' O ';
    rulesSummary.push(
      `Solo corto (${def.baseTimeframe}): ${def.shortConditions.map(formatConditionText).join(joiner)}.`
    );
  }
  rulesSummary.push(`Salida: ${exitSummary}.`);

  const params =
    def.params && def.params.length > 0 ? def.params : buildDefaultParamsFromRisk(def.riskPlan);

  return {
    ...def,
    timeframes: Array.from(tfSet),
    minDatasetTimeframe: getCustomStrategyMinTimeframe(def),
    exitSummary,
    rulesSummary,
    params,
  };
}

function ruleTfToSeconds(tf: RuleTimeframe): number {
  if (tf === '15m') return 900;
  if (tf === '1h') return 3600;
  if (tf === '4h') return 14400;
  return 86400;
}

export function getCustomStrategyMinTimeframe(def: CustomStrategyDefinition): BaseTimeframe {
  let minSec = ruleTfToSeconds(def.baseTimeframe);
  const rules = [
    ...def.longConditions,
    ...(def.mirrorShorts ? [] : def.shortConditions),
  ];
  for (const r of rules) {
    minSec = Math.min(minSec, ruleTfToSeconds(r.left.timeframe));
    if (r.right?.kind === 'indicator') {
      minSec = Math.min(minSec, ruleTfToSeconds(r.right.timeframe));
    }
  }
  if (minSec <= 900) return '15m';
  if (minSec <= 3600) return '1h';
  return '4h';
}

function mirrorIndicator(ind: RuleIndicatorType): RuleIndicatorType {
  if (ind === 'bb_lower') return 'bb_upper';
  if (ind === 'bb_upper') return 'bb_lower';
  if (ind === 'kc_lower') return 'kc_upper';
  if (ind === 'kc_upper') return 'kc_lower';
  return ind;
}

function mirrorOperator(op: RuleOperator): RuleOperator {
  switch (op) {
    case 'gt':
      return 'lt';
    case 'lt':
      return 'gt';
    case 'gte':
      return 'lte';
    case 'lte':
      return 'gte';
    case 'crosses_above':
      return 'crosses_below';
    case 'crosses_below':
      return 'crosses_above';
    case 'rising':
      return 'falling';
    case 'falling':
      return 'rising';
  }
}

export function mirrorConditionRule(rule: StrategyConditionRule): StrategyConditionRule {
  const leftInd = mirrorIndicator(rule.left.indicator);
  const op = mirrorOperator(rule.operator);
  let right = rule.right;

  if (right?.kind === 'indicator') {
    right = {
      ...right,
      indicator: mirrorIndicator(right.indicator),
    };
  } else if (right?.kind === 'constant') {
    const val = right.value;
    if (leftInd === 'rsi' || leftInd === 'stoch_k' || leftInd === 'stoch_d') {
      right = { kind: 'constant', value: 100 - val };
    } else if (
      leftInd === 'supertrend_dir' ||
      leftInd === 'macd_hist' ||
      leftInd === 'macd_line' ||
      leftInd === 'macd_signal'
    ) {
      right = { kind: 'constant', value: -val };
    }
  }

  return {
    ...rule,
    left: { ...rule.left, indicator: leftInd },
    operator: op,
    right,
  };
}

export function createDefaultCustomStrategy(origin: 'usuario' | 'titan' = 'usuario'): CustomStrategyDefinition {
  const now = new Date().toISOString();
  const riskPlan: CustomRiskPlan = {
    stopType: 'atr',
    stopValue: 1.5,
    targetMode: 'r_multiple',
    targetValue: 2.0,
    maxHoldBars: 48,
  };
  return buildCustomStrategyMeta({
    id: `custom_${Date.now()}`,
    code: origin === 'titan' ? 'TITAN_CUSTOM' : 'MI_ESTRATEGIA',
    name: 'EMA Momentum + RSI (Personalizada)',
    isCustom: true,
    origin,
    category: origin === 'titan' ? 'Análisis Técnico Titan' : 'Personalizada',
    baseTimeframe: '15m',
    timeframes: ['15m', '1h'],
    directionMode: 'both',
    mirrorShorts: true,
    longLogic: 'AND',
    longConditions: [
      {
        id: 'r1',
        left: { indicator: 'ema', timeframe: '15m', period: 20 },
        operator: 'crosses_above',
        right: { kind: 'indicator', indicator: 'ema', timeframe: '15m', period: 50 },
      },
      {
        id: 'r2',
        left: { indicator: 'rsi', timeframe: '1h', period: 14 },
        operator: 'gt',
        right: { kind: 'constant', value: 52 },
      },
    ],
    shortLogic: 'AND',
    shortConditions: [],
    riskPlan,
    exitSummary: '',
    rulesSummary: [],
    params: buildDefaultParamsFromRisk(riskPlan),
    createdAt: now,
    updatedAt: now,
  });
}

export function cloneBuiltInToCustomTemplate(code: BuiltInStrategyCode): CustomStrategyDefinition {
  const now = new Date().toISOString();
  if (code === 'BBR') {
    const riskPlan: CustomRiskPlan = {
      stopType: 'atr',
      stopValue: 1.5,
      targetMode: 'r_multiple',
      targetValue: 2.0,
      maxHoldBars: 24,
    };
    return buildCustomStrategyMeta({
      id: `custom_bbr_${Date.now()}`,
      code: 'CUSTOM_BBR',
      name: 'Copia Bollinger + RSI (Editable)',
      isCustom: true,
      origin: 'usuario',
      category: 'Reversión a la media',
      baseTimeframe: '15m',
      timeframes: ['15m', '1h'],
      directionMode: 'both',
      mirrorShorts: true,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'bbr1',
          left: { indicator: 'close', timeframe: '15m' },
          operator: 'crosses_above',
          right: { kind: 'indicator', indicator: 'bb_lower', timeframe: '15m', period: 20 },
        },
        {
          id: 'bbr2',
          left: { indicator: 'rsi', timeframe: '15m', period: 14 },
          operator: 'lt',
          right: { kind: 'constant', value: 35 },
        },
        {
          id: 'bbr3',
          left: { indicator: 'adx', timeframe: '1h', period: 14 },
          operator: 'lt',
          right: { kind: 'constant', value: 25 },
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan,
      exitSummary: '',
      rulesSummary: [],
      params: buildDefaultParamsFromRisk(riskPlan),
      createdAt: now,
      updatedAt: now,
    });
  }

  if (code === 'ST') {
    const riskPlan: CustomRiskPlan = {
      stopType: 'atr',
      stopValue: 2.0,
      targetMode: 'r_multiple',
      targetValue: 2.5,
      maxHoldBars: 96,
      trailingAtrMult: 2.0,
    };
    return buildCustomStrategyMeta({
      id: `custom_st_${Date.now()}`,
      code: 'CUSTOM_ST',
      name: 'Copia Supertrend 4h + EMA 1D',
      isCustom: true,
      origin: 'usuario',
      category: 'Tendencia',
      baseTimeframe: '4h',
      timeframes: ['4h', '1d'],
      directionMode: 'both',
      mirrorShorts: true,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'st1',
          left: { indicator: 'supertrend_dir', timeframe: '4h', period: 10 },
          operator: 'crosses_above',
          right: { kind: 'constant', value: 0 },
        },
        {
          id: 'st2',
          left: { indicator: 'close', timeframe: '1d' },
          operator: 'gt',
          right: { kind: 'indicator', indicator: 'ema', timeframe: '1d', period: 50 },
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan,
      exitSummary: '',
      rulesSummary: [],
      params: buildDefaultParamsFromRisk(riskPlan),
      createdAt: now,
      updatedAt: now,
    });
  }

  if (code === 'KC') {
    const riskPlan: CustomRiskPlan = {
      stopType: 'atr',
      stopValue: 2.0,
      targetMode: 'atr',
      targetValue: 4.5,
      maxHoldBars: 96,
    };
    return buildCustomStrategyMeta({
      id: `custom_kc_${Date.now()}`,
      code: 'CUSTOM_KC',
      name: 'Copia Ruptura Keltner 4h',
      isCustom: true,
      origin: 'usuario',
      category: 'Tendencia',
      baseTimeframe: '4h',
      timeframes: ['4h', '1d'],
      directionMode: 'both',
      mirrorShorts: true,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'kc1',
          left: { indicator: 'close', timeframe: '4h' },
          operator: 'crosses_above',
          right: { kind: 'indicator', indicator: 'kc_upper', timeframe: '4h', period: 20 },
        },
        {
          id: 'kc2',
          left: { indicator: 'adx', timeframe: '1d', period: 14 },
          operator: 'gt',
          right: { kind: 'constant', value: 20 },
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan,
      exitSummary: '',
      rulesSummary: [],
      params: buildDefaultParamsFromRisk(riskPlan),
      createdAt: now,
      updatedAt: now,
    });
  }

  // Default / EMA / TSSMC template
  const riskPlan: CustomRiskPlan = {
    stopType: 'atr',
    stopValue: 1.5,
    targetMode: 'atr',
    targetValue: 3.0,
    maxHoldBars: 32,
  };
  return buildCustomStrategyMeta({
    id: `custom_ema_${Date.now()}`,
    code: code === 'TSSMC' ? 'CUSTOM_MULTI' : 'CUSTOM_EMA',
    name: code === 'TSSMC' ? 'Plantilla Multi-TF MACD + Estocástico' : 'Copia Cruce de EMAs (Editable)',
    isCustom: true,
    origin: 'usuario',
    category: 'Tendencia',
    baseTimeframe: '15m',
    timeframes: code === 'TSSMC' ? ['4h', '1h', '15m'] : ['15m'],
    directionMode: 'both',
    mirrorShorts: true,
    longLogic: 'AND',
    longConditions:
      code === 'TSSMC'
        ? [
            {
              id: 't1',
              left: { indicator: 'macd_hist', timeframe: '4h' },
              operator: 'rising',
            },
            {
              id: 't2',
              left: { indicator: 'close', timeframe: '4h' },
              operator: 'gt',
              right: { kind: 'indicator', indicator: 'ema', timeframe: '4h', period: 26 },
            },
            {
              id: 't3',
              left: { indicator: 'stoch_k', timeframe: '1h', period: 14 },
              operator: 'lt',
              right: { kind: 'constant', value: 35 },
            },
            {
              id: 't4',
              left: { indicator: 'close', timeframe: '15m' },
              operator: 'crosses_above',
              right: { kind: 'indicator', indicator: 'ema', timeframe: '15m', period: 20 },
            },
          ]
        : [
            {
              id: 'e1',
              left: { indicator: 'ema', timeframe: '15m', period: 20 },
              operator: 'crosses_above',
              right: { kind: 'indicator', indicator: 'ema', timeframe: '15m', period: 50 },
            },
          ],
    shortLogic: 'AND',
    shortConditions: [],
    riskPlan,
    exitSummary: '',
    rulesSummary: [],
    params: buildDefaultParamsFromRisk(riskPlan),
    createdAt: now,
    updatedAt: now,
  });
}

// ---------- Causal Multi-Timeframe Evaluation Cache ----------

export interface CustomEvalCache {
  baseTimeframe: BaseTimeframe;
  execTimeframe: RuleTimeframe;
  barsByTf: Record<RuleTimeframe, Candle[]>;
  idxAtBaseByTf: Record<RuleTimeframe, number[]>;
  prevTriggerBaseIdx: number[];
  seriesCache: Map<string, (number | null)[]>;
  atrExecTf: (number | null)[];
}

function getSeriesForRef(cache: CustomEvalCache, ref: RuleIndicatorRef): (number | null)[] {
  const period = Math.max(1, Math.round(ref.period ?? 14));
  const key = `${ref.timeframe}:${ref.indicator}:${period}`;
  const cached = cache.seriesCache.get(key);
  if (cached) return cached;

  const bars = cache.barsByTf[ref.timeframe];
  const closes = bars.map((b) => b.close);
  let series: (number | null)[];

  switch (ref.indicator) {
    case 'close':
      series = closes;
      break;
    case 'open':
      series = bars.map((b) => b.open);
      break;
    case 'high':
      series = bars.map((b) => b.high);
      break;
    case 'low':
      series = bars.map((b) => b.low);
      break;
    case 'ema':
      series = computeEMA(closes, period);
      break;
    case 'sma':
      series = computeSMA(closes, period);
      break;
    case 'rsi':
      series = computeRSI(closes, period);
      break;
    case 'adx':
      series = computeADX(bars, period);
      break;
    case 'atr':
      series = computeATR(bars, period);
      break;
    case 'macd_hist': {
      const m = computeMACD(closes, 12, 26, 9);
      series = m.map((p) => p.histogram);
      break;
    }
    case 'macd_line': {
      const m = computeMACD(closes, 12, 26, 9);
      series = m.map((p) => p.macd);
      break;
    }
    case 'macd_signal': {
      const m = computeMACD(closes, 12, 26, 9);
      series = m.map((p) => p.signal);
      break;
    }
    case 'stoch_k': {
      const st = computeStochastic(bars, period, 3, 3);
      series = st.map((p) => p.k);
      break;
    }
    case 'stoch_d': {
      const st = computeStochastic(bars, period, 3, 3);
      series = st.map((p) => p.d);
      break;
    }
    case 'bb_upper': {
      const bb = computeBollinger(closes, period, 2);
      series = bb.map((p) => p.upper);
      break;
    }
    case 'bb_middle': {
      const bb = computeBollinger(closes, period, 2);
      series = bb.map((p) => p.middle);
      break;
    }
    case 'bb_lower': {
      const bb = computeBollinger(closes, period, 2);
      series = bb.map((p) => p.lower);
      break;
    }
    case 'kc_upper': {
      const kc = computeKeltner(bars, period, 10, 2);
      series = kc.map((p) => p.upper);
      break;
    }
    case 'kc_middle': {
      const kc = computeKeltner(bars, period, 10, 2);
      series = kc.map((p) => p.middle);
      break;
    }
    case 'kc_lower': {
      const kc = computeKeltner(bars, period, 10, 2);
      series = kc.map((p) => p.lower);
      break;
    }
    case 'supertrend_line': {
      const st = computeSupertrend(bars, period, 3);
      series = st.map((p) => p.line);
      break;
    }
    case 'supertrend_dir': {
      const st = computeSupertrend(bars, period, 3);
      series = st.map((p) => (p.direction === 0 ? null : p.direction));
      break;
    }
  }

  cache.seriesCache.set(key, series);
  return series;
}

export function buildCustomEvalCache(
  baseBars: Candle[],
  def: CustomStrategyDefinition,
  baseTimeframe: BaseTimeframe = '15m'
): CustomEvalCache {
  const minTf = getCustomStrategyMinTimeframe(def);
  if (timeframeToSeconds(baseTimeframe) > timeframeToSeconds(minTf)) {
    throw new Error(
      `La estrategia "${def.code}" requiere velas de ${minTf} o menor, pero los datos están en ${baseTimeframe}. Descarga históricos en ${minTf} (o 1m) en Datos.`
    );
  }

  const agg15m = resolveCausalSeriesForTf(baseBars, baseTimeframe, 900);
  const agg1h = resolveCausalSeriesForTf(baseBars, baseTimeframe, 3600);
  const agg4h = resolveCausalSeriesForTf(baseBars, baseTimeframe, 14400);
  const agg1d = resolveCausalSeriesForTf(baseBars, baseTimeframe, 86400);

  const barsByTf: Record<RuleTimeframe, Candle[]> = {
    '15m': agg15m.bars,
    '1h': agg1h.bars,
    '4h': agg4h.bars,
    '1d': agg1d.bars,
  };
  const idxAtBaseByTf: Record<RuleTimeframe, number[]> = {
    '15m': agg15m.closedIndexAtBase,
    '1h': agg1h.closedIndexAtBase,
    '4h': agg4h.closedIndexAtBase,
    '1d': agg1d.closedIndexAtBase,
  };

  // Record for each base bar the immediately preceding base bar where def.baseTimeframe closed
  const triggerIdxArr = idxAtBaseByTf[def.baseTimeframe];
  const prevTriggerBaseIdx = new Array<number>(baseBars.length).fill(-1);
  let lastTriggerCloseBase = -1;
  for (let b = 0; b < baseBars.length; b++) {
    const currTfIdx = triggerIdxArr[b];
    const prevTfIdx = b > 0 ? triggerIdxArr[b - 1] : -1;
    if (currTfIdx >= 0 && currTfIdx !== prevTfIdx) {
      prevTriggerBaseIdx[b] = lastTriggerCloseBase;
      lastTriggerCloseBase = b;
    } else {
      prevTriggerBaseIdx[b] = lastTriggerCloseBase;
    }
  }

  const cache: CustomEvalCache = {
    baseTimeframe,
    execTimeframe: def.baseTimeframe,
    barsByTf,
    idxAtBaseByTf,
    prevTriggerBaseIdx,
    seriesCache: new Map(),
    atrExecTf: computeATR(barsByTf[def.baseTimeframe], 14),
  };

  // Warm up series referenced in rules
  const allRules = [
    ...def.longConditions,
    ...(def.mirrorShorts ? def.longConditions.map(mirrorConditionRule) : def.shortConditions),
  ];
  for (const r of allRules) {
    getSeriesForRef(cache, r.left);
    if (r.right?.kind === 'indicator') {
      getSeriesForRef(cache, r.right);
    }
  }
  return cache;
}

function evalSingleRule(
  cache: CustomEvalCache,
  baseIdx: number,
  prevBaseIdx: number,
  rule: StrategyConditionRule
): boolean {
  const iLeftCurr = cache.idxAtBaseByTf[rule.left.timeframe][baseIdx];
  if (iLeftCurr < 0) return false;
  const leftSeries = getSeriesForRef(cache, rule.left);
  const lCurr = leftSeries[iLeftCurr];
  if (lCurr === null || lCurr === undefined) return false;

  const iLeftPrev = prevBaseIdx >= 0 ? cache.idxAtBaseByTf[rule.left.timeframe][prevBaseIdx] : -1;
  const lPrev = iLeftPrev >= 0 ? (leftSeries[iLeftPrev] ?? null) : null;

  if (rule.operator === 'rising') {
    // Fires strictly on the closing bar of rule.left.timeframe (when lPrev differs from prior TF close)
    return iLeftPrev >= 0 && iLeftCurr !== iLeftPrev && lPrev !== null && lCurr > lPrev;
  }
  if (rule.operator === 'falling') {
    return iLeftPrev >= 0 && iLeftCurr !== iLeftPrev && lPrev !== null && lCurr < lPrev;
  }

  if (!rule.right) return false;

  let rCurr: number | null = null;
  let rPrev: number | null = null;

  if (rule.right.kind === 'constant') {
    rCurr = rule.right.value;
    rPrev = rule.right.value;
  } else {
    const iRightCurr = cache.idxAtBaseByTf[rule.right.timeframe][baseIdx];
    if (iRightCurr < 0) return false;
    const rightSeries = getSeriesForRef(cache, rule.right);
    rCurr = rightSeries[iRightCurr] ?? null;
    const iRightPrev = prevBaseIdx >= 0 ? cache.idxAtBaseByTf[rule.right.timeframe][prevBaseIdx] : -1;
    rPrev = iRightPrev >= 0 ? (rightSeries[iRightPrev] ?? null) : null;
  }

  if (rCurr === null || !Number.isFinite(rCurr)) return false;

  switch (rule.operator) {
    case 'gt':
      return lCurr > rCurr;
    case 'lt':
      return lCurr < rCurr;
    case 'gte':
      return lCurr >= rCurr;
    case 'lte':
      return lCurr <= rCurr;
    case 'crosses_above':
      return lPrev !== null && rPrev !== null && lPrev <= rPrev && lCurr > rCurr;
    case 'crosses_below':
      return lPrev !== null && rPrev !== null && lPrev >= rPrev && lCurr < rCurr;
  }
}

function evalRuleGroup(
  cache: CustomEvalCache,
  baseIdx: number,
  prevBaseIdx: number,
  rules: StrategyConditionRule[],
  logic: 'AND' | 'OR'
): boolean {
  if (rules.length === 0) return false;
  if (logic === 'AND') {
    for (const r of rules) {
      if (!evalSingleRule(cache, baseIdx, prevBaseIdx, r)) return false;
    }
    return true;
  }
  for (const r of rules) {
    if (evalSingleRule(cache, baseIdx, prevBaseIdx, r)) return true;
  }
  return false;
}

export function evaluateCustomStrategyAtBar(
  cache: CustomEvalCache,
  _baseBars: Candle[],
  baseIdx: number,
  def: CustomStrategyDefinition,
  params: Record<string, number>
): StrategySignalPlan | null {
  if (baseIdx < 1) return null;

  // Trigger strictly when def.baseTimeframe closes cleanly
  const triggerTf: RuleTimeframe = def.baseTimeframe;
  const idxCurr = cache.idxAtBaseByTf[triggerTf][baseIdx];
  const idxPrev = cache.idxAtBaseByTf[triggerTf][baseIdx - 1];
  const prevBaseIdx = cache.prevTriggerBaseIdx[baseIdx];
  if (idxCurr <= 0 || idxCurr === idxPrev || prevBaseIdx < 0) return null;

  const atr = cache.atrExecTf[idxCurr];
  const close = cache.barsByTf[triggerTf][idxCurr]?.close;
  if (atr === null || atr === undefined || atr <= 0 || !Number.isFinite(close) || close <= 0) return null;

  const stopVal = Math.max(0.1, params.stopValue ?? def.riskPlan.stopValue);
  const targetVal = Math.max(0.2, params.targetValue ?? def.riskPlan.targetValue);
  const maxHoldBars = Math.max(4, Math.round(params.maxHoldBars ?? def.riskPlan.maxHoldBars));
  const maxHoldDurationSec = maxHoldBars * ruleTfToSeconds(triggerTf);

  const stopDist =
    def.riskPlan.stopType === 'atr' ? stopVal * atr : close * (stopVal / 100);
  if (stopDist <= 0) return null;

  const targetDist =
    def.riskPlan.targetMode === 'r_multiple'
      ? stopDist * targetVal
      : def.riskPlan.targetMode === 'atr'
      ? targetVal * atr
      : close * (targetVal / 100);

  if (def.directionMode !== 'short_only') {
    const longHit = evalRuleGroup(cache, baseIdx, prevBaseIdx, def.longConditions, def.longLogic);
    if (longHit) {
      return {
        side: 'long',
        stopPrice: close - stopDist,
        targetPrice: close + targetDist,
        maxHoldBars,
        maxHoldDurationSec,
        label: `${def.code} Largo`,
      };
    }
  }

  if (def.directionMode !== 'long_only') {
    const shortRules = def.mirrorShorts
      ? def.longConditions.map(mirrorConditionRule)
      : def.shortConditions;
    const shortLogic = def.mirrorShorts ? def.longLogic : def.shortLogic;
    const shortHit = evalRuleGroup(cache, baseIdx, prevBaseIdx, shortRules, shortLogic);
    if (shortHit) {
      return {
        side: 'short',
        stopPrice: close + stopDist,
        targetPrice: close - targetDist,
        maxHoldBars,
        maxHoldDurationSec,
        label: `${def.code} Corto`,
      };
    }
  }

  return null;
}

export function manageCustomOpenPosition(
  cache: CustomEvalCache,
  _baseBars: Candle[],
  baseIdx: number,
  def: CustomStrategyDefinition,
  side: 'long' | 'short',
  currentStop: number
): StrategyPositionManageAction | null {
  const trailMult = def.riskPlan.trailingAtrMult;
  if (!trailMult || trailMult <= 0 || baseIdx < 1) return null;

  const triggerTf: RuleTimeframe = def.baseTimeframe;
  const idxCurr = cache.idxAtBaseByTf[triggerTf][baseIdx];
  const idxPrev = cache.idxAtBaseByTf[triggerTf][baseIdx - 1];
  if (idxCurr <= 0 || idxCurr === idxPrev) return null;

  const atr = cache.atrExecTf[idxCurr];
  const close = cache.barsByTf[triggerTf][idxCurr]?.close;
  if (atr === null || atr === undefined || atr <= 0 || !Number.isFinite(close)) return null;

  if (side === 'long') {
    const candidate = close - trailMult * atr;
    if (candidate > currentStop) {
      return { newStopPrice: candidate };
    }
  } else {
    const candidate = close + trailMult * atr;
    if (candidate < currentStop) {
      return { newStopPrice: candidate };
    }
  }
  return null;
}

// ---------- Titan Ecosystem Preset Technical Setups ----------

export const TITAN_PRESET_TEMPLATES: Array<{
  title: string;
  symbol: string;
  timeframe: '15m' | '1h' | '4h';
  analysisSummary: string;
  confidencePct: number;
  strategy: CustomStrategyDefinition;
}> = [
  {
    title: 'Titan · Impulso EMA(20/50) + Fuerza ADX(14) > 22',
    symbol: 'BTC-USDT-SWAP',
    timeframe: '15m',
    analysisSummary:
      'El módulo de análisis técnico de Titan detectó alineación de tendencia con cruce EMA(20/50) en 15m filtrado por ADX(14) > 22 en 1h y pendiente positiva de MACD 4h.',
    confidencePct: 84,
    strategy: buildCustomStrategyMeta({
      id: 'titan_preset_ema_adx',
      code: 'TITAN_TREND',
      name: 'Titan Tendencia EMA + ADX + MACD',
      isCustom: true,
      origin: 'titan',
      category: 'Análisis Técnico Titan',
      baseTimeframe: '15m',
      timeframes: ['15m', '1h', '4h'],
      directionMode: 'both',
      mirrorShorts: true,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'tp1',
          left: { indicator: 'ema', timeframe: '15m', period: 20 },
          operator: 'crosses_above',
          right: { kind: 'indicator', indicator: 'ema', timeframe: '15m', period: 50 },
        },
        {
          id: 'tp2',
          left: { indicator: 'adx', timeframe: '1h', period: 14 },
          operator: 'gt',
          right: { kind: 'constant', value: 22 },
        },
        {
          id: 'tp3',
          left: { indicator: 'macd_hist', timeframe: '4h' },
          operator: 'rising',
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan: {
        stopType: 'atr',
        stopValue: 1.5,
        targetMode: 'r_multiple',
        targetValue: 2.0,
        maxHoldBars: 48,
      },
      exitSummary: '',
      rulesSummary: [],
      params: [],
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:00:00.000Z',
    }),
  },
  {
    title: 'Titan · Rebote Bollinger(20,2) + RSI(14) en Rango',
    symbol: 'ETH-USDT-SWAP',
    timeframe: '15m',
    analysisSummary:
      'Titan identificó régimen lateral en 1h (ADX < 26) con recuperación sobre banda inferior de Bollinger(20,2) y RSI(14) < 38 en 15m.',
    confidencePct: 79,
    strategy: buildCustomStrategyMeta({
      id: 'titan_preset_bb_rsi',
      code: 'TITAN_REVERT',
      name: 'Titan Reversión Bollinger + RSI',
      isCustom: true,
      origin: 'titan',
      category: 'Análisis Técnico Titan',
      baseTimeframe: '15m',
      timeframes: ['15m', '1h'],
      directionMode: 'both',
      mirrorShorts: true,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'tr1',
          left: { indicator: 'close', timeframe: '15m' },
          operator: 'crosses_above',
          right: { kind: 'indicator', indicator: 'bb_lower', timeframe: '15m', period: 20 },
        },
        {
          id: 'tr2',
          left: { indicator: 'rsi', timeframe: '15m', period: 14 },
          operator: 'lt',
          right: { kind: 'constant', value: 38 },
        },
        {
          id: 'tr3',
          left: { indicator: 'adx', timeframe: '1h', period: 14 },
          operator: 'lt',
          right: { kind: 'constant', value: 26 },
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan: {
        stopType: 'atr',
        stopValue: 1.5,
        targetMode: 'r_multiple',
        targetValue: 2.0,
        maxHoldBars: 32,
      },
      exitSummary: '',
      rulesSummary: [],
      params: [],
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:00:00.000Z',
    }),
  },
  {
    title: 'Titan · Ruptura Keltner 4h + Filtro EMA(50) Diario',
    symbol: 'SOL-USDT-SWAP',
    timeframe: '4h',
    analysisSummary:
      'Configuración swing generada por Titan: expansión de volatilidad rompiendo Keltner(20,2) en 4h a favor de la tendencia diaria sobre EMA(50).',
    confidencePct: 87,
    strategy: buildCustomStrategyMeta({
      id: 'titan_preset_kc_4h',
      code: 'TITAN_SWING4H',
      name: 'Titan Swing Keltner 4h + EMA 1D',
      isCustom: true,
      origin: 'titan',
      category: 'Análisis Técnico Titan',
      baseTimeframe: '4h',
      timeframes: ['4h', '1d'],
      directionMode: 'both',
      mirrorShorts: true,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'tk1',
          left: { indicator: 'close', timeframe: '4h' },
          operator: 'crosses_above',
          right: { kind: 'indicator', indicator: 'kc_upper', timeframe: '4h', period: 20 },
        },
        {
          id: 'tk2',
          left: { indicator: 'close', timeframe: '1d' },
          operator: 'gt',
          right: { kind: 'indicator', indicator: 'ema', timeframe: '1d', period: 50 },
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan: {
        stopType: 'atr',
        stopValue: 2.0,
        targetMode: 'r_multiple',
        targetValue: 2.5,
        maxHoldBars: 72,
        trailingAtrMult: 2.0,
      },
      exitSummary: '',
      rulesSummary: [],
      params: [],
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:00:00.000Z',
    }),
  },
];
