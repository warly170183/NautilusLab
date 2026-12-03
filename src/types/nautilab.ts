export type MarketId =
  | 'BTC-USDT-SWAP'
  | 'ETH-USDT-SWAP'
  | 'SOL-USDT-SWAP'
  | 'SUI-USDT-SWAP'
  | 'ONDO-USDT-SWAP'
  | 'XRP-USDT-SWAP'
  | 'TRX-USDT-SWAP';

export type BuiltInStrategyCode = 'TSSMC' | 'EMA' | 'ST' | 'KC' | 'BBR';
export type StrategyCode = BuiltInStrategyCode | (string & {});

export type HmmStateLabel = 'strong_down' | 'down' | 'sideways' | 'up' | 'strong_up';

export type VerdictStatus = 'Candidata a demo' | 'Insuficiente' | 'Descartada';

export type BaseTimeframe = '15m' | '1h' | '4h' | '1m';

export interface InstrumentSpec {
  instId: MarketId | string;
  baseSymbol: string;
  ctVal: number;
  tickSize: number;
  lotSize: number;
  listingDate: string;
  fetchedAt: string;
}

export interface Candle {
  time: number; // UTC epoch seconds (close timestamp)
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  confirm: boolean;
}

export interface FundingPoint {
  time: number; // UTC epoch seconds
  rate: number; // decimal e.g. 0.0001 = 0.01%
  estimated?: boolean;
}

export interface DataQualityReport {
  totalBars: number;
  gaps: number;
  duplicatesRemoved: number;
  incoherentBars: number;
  fundingPoints: number;
  estimatedFundingPoints?: number;
  missingFundingIntervals: number;
  fundingBlocked: boolean;
  blockReason?: string;
  sha256: string;
  source: 'OKX API Pública' | 'CSV/JSON Importado' | 'Archivo Local Semilla';
  syntheticOrContaminated?: boolean;
  timestampConvention?: 'close_v2';
  importedTimestampType?: 'open' | 'close';
  importedAt: string;
}

export interface DatasetRecord {
  id: string;
  market: string;
  label: string;
  timeframe: BaseTimeframe;
  spec: InstrumentSpec;
  candles: Candle[];
  funding: FundingPoint[];
  quality: DataQualityReport;
  startTime: number;
  endTime: number;
  updatedAt: string;
}

export interface StrategyParamSchema {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  unit?: string;
}

export type RuleTimeframe = '15m' | '1h' | '4h' | '1d';

export type RuleIndicatorType =
  | 'close'
  | 'open'
  | 'high'
  | 'low'
  | 'ema'
  | 'sma'
  | 'rsi'
  | 'macd_hist'
  | 'macd_line'
  | 'macd_signal'
  | 'stoch_k'
  | 'stoch_d'
  | 'adx'
  | 'bb_upper'
  | 'bb_middle'
  | 'bb_lower'
  | 'kc_upper'
  | 'kc_middle'
  | 'kc_lower'
  | 'supertrend_line'
  | 'supertrend_dir'
  | 'atr';

export type RuleOperator =
  | 'gt'
  | 'lt'
  | 'gte'
  | 'lte'
  | 'crosses_above'
  | 'crosses_below'
  | 'rising'
  | 'falling';

export interface RuleIndicatorRef {
  indicator: RuleIndicatorType;
  timeframe: RuleTimeframe;
  period?: number;
}

export type RuleOperand =
  | ({ kind: 'indicator' } & RuleIndicatorRef)
  | { kind: 'constant'; value: number };

export interface StrategyConditionRule {
  id: string;
  left: RuleIndicatorRef;
  operator: RuleOperator;
  right?: RuleOperand;
  paramKeyPeriod?: string;
  paramKeyThreshold?: string;
}

export interface CustomRiskPlan {
  stopType: 'atr' | 'pct';
  stopValue: number;
  targetMode: 'r_multiple' | 'atr' | 'pct';
  targetValue: number;
  maxHoldBars: number;
  trailingAtrMult?: number;
}

export interface StrategyDefinition {
  code: StrategyCode;
  name: string;
  category: string;
  timeframes: string[];
  minDatasetTimeframe?: BaseTimeframe;
  exitSummary: string;
  rulesSummary: string[];
  params: StrategyParamSchema[];
}

export interface CustomStrategyDefinition extends StrategyDefinition {
  id: string;
  isCustom: true;
  origin: 'usuario' | 'titan';
  titanProposalId?: string;
  description?: string;
  baseTimeframe: '15m' | '1h' | '4h';
  directionMode: 'both' | 'long_only' | 'short_only';
  mirrorShorts: boolean;
  longLogic: 'AND' | 'OR';
  longConditions: StrategyConditionRule[];
  shortLogic: 'AND' | 'OR';
  shortConditions: StrategyConditionRule[];
  riskPlan: CustomRiskPlan;
  createdAt: string;
  updatedAt: string;
}

export interface TitanProposal {
  id: string;
  sourceApp: 'Titan';
  title: string;
  symbol: string;
  timeframe: '15m' | '1h' | '4h';
  analysisSummary: string;
  confidencePct?: number;
  createdAt: string;
  status: 'pending' | 'tested';
  strategy: CustomStrategyDefinition;
  lastRunVerdict?: VerdictStatus;
  lastRunId?: string;
}

export interface SupportAssetRef {
  datasetId: string;
  market: string;
  sha256: string;
  timeframe: BaseTimeframe;
}

export interface TitanBacktestResultPayload {
  id: string;
  proposalId?: string;
  runId: string;
  strategyCode: string;
  strategyName: string;
  market: string;
  timeframe: string;
  verdict: VerdictStatus;
  verdictReason: string;
  expectancyR: number;
  ci95LowerR?: number;
  profitFactor: number;
  maxDrawdownPct: number;
  netUsdt: number;
  totalTrades: number;
  winRatePct: number;
  randomPercentile?: number;
  positiveWfRatio?: number;
  stabilityPassRatio?: number;
  criteriaPassedCount?: number;
  equitySummary?: Array<{ time: number; equity: number; drawdownPct: number }>;
  selectionMode?: 'single' | 'pooled';
  supportAssets?: SupportAssetRef[];
  dataHash: string;
  dataSource?: string;
  engineVersion?: string;
  hasEstimatedFunding?: boolean;
  estimatedFundingPoints?: number;
  completedAt: string;
}

export interface TitanBridgeConfig {
  titanHostUrl: string;
  mode: 'embedded' | 'standalone' | 'hybrid';
  autoPushResults: boolean;
  autoPushStrategies: boolean;
  autoPushCatalog: boolean;
  updatedAt: string;
}

export interface TitanOutboxEvent {
  id: string;
  eventType:
    | 'NAUTILAB_BACKTEST_COMPLETED'
    | 'NAUTILAB_STRATEGY_SYNC'
    | 'NAUTILAB_CATALOG_SYNC'
    | 'NAUTILAB_HANDSHAKE';
  targetUrl?: string;
  status: 'sent' | 'queued' | 'failed';
  httpStatus?: number;
  detail: string;
  payload: Record<string, unknown>;
  createdAt: string;
  lastAttemptAt?: string;
}

export interface CostAndRiskConfig {
  initialCapital: number;
  riskPct: number; // default 1.0%
  maxLeverage: number; // fixed cap 5x
  makerFeePct: number; // default 0.02%
  takerFeePct: number; // default 0.05%
  slippageBps: number; // default 1, 2, or 5 bps
  useCostFilter: boolean; // reject if round-trip fees > 0.20R
  costFilterMaxR: number; // default 0.20
  useHmmFilter: boolean;
  maxDailyLossPct: number; // 0 = disabled
  maxConsecutiveLosses: number; // 0 = disabled
  allowFvgLimitVariant?: boolean; // TSSMC optional FVG 50% limit
}

export interface VerdictThresholds {
  minOutOfSampleTrades: number; // 100
  minExpectancyR: number; // 0
  minCi95LowerR: number; // 0
  minProfitFactor: number; // 1.20
  maxDrawdownPct: number; // 20
  minPositiveWfRatio: number; // 0.60
  minRandomPercentile: number; // 95
}

export interface BacktestRequestConfig {
  datasetId: string;
  supportDatasetIds?: string[];
  market: string;
  strategy: StrategyCode;
  strategyVersion: string; // e.g. 'v1', 'v2' — locks final 6m test per version
  params: Record<string, number>;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  runMode: 'simple' | 'walk_forward';
  seed: number;
  costs: CostAndRiskConfig;
  thresholds: VerdictThresholds;
  customStrategy?: CustomStrategyDefinition;
  titanProposalId?: string;
}

export interface TradeRecord {
  id: number;
  entryTime: number;
  exitTime: number;
  side: 'long' | 'short';
  contracts: number;
  entryPrice: number;
  exitPrice: number;
  stopPrice: number;
  targetPrice: number;
  exitReason: 'Objetivo' | 'Stop' | 'Tiempo' | 'Señal' | 'Trailing' | 'Cierre final';
  grossUsdt: number;
  feesUsdt: number;
  fundingUsdt: number;
  netUsdt: number;
  rMultiple: number;
  regimeAtEntry: HmmStateLabel | 'sin_filtro';
  ambiguousBar: boolean;
  sample: 'prueba' | 'final' | 'completo';
}

export interface EquityPoint {
  time: number;
  balance: number;
  equity: number;
  drawdownPct: number;
  buyHoldEquity: number;
}

export interface RejectionRecord {
  time: number;
  side: 'long' | 'short';
  signalLabel: string;
  reason: string;
  regime: HmmStateLabel | 'sin_filtro';
}

export interface WalkForwardWindow {
  windowIndex: number;
  trainStart: number;
  trainEnd: number;
  testStart: number;
  testEnd: number;
  selectedParams: Record<string, number>;
  trainTrades: number;
  trainExpectancyR: number;
  testTrades: number;
  testExpectancyR: number;
  testNetUsdt: number;
  positive: boolean;
  noSelection?: boolean;
  poolContributions?: Array<{
    datasetId: string;
    symbol: string;
    trainTrades: number;
    participated?: boolean;
    exclusionReason?: string;
  }>;
}

export interface StabilityCell {
  param0Key: string;
  param0Val: number;
  param1Key?: string;
  param1Val?: number;
  trades: number;
  expectancyR: number;
  netUsdt: number;
  isCenter: boolean;
}

export interface SlippageScenario {
  bps: number;
  netUsdt: number;
  profitFactor: number;
  expectancyR: number;
}

export interface BreakdownBucket {
  key: string;
  trades: number;
  winRatePct: number;
  netUsdt: number;
  expectancyR: number;
}

export interface CriterionEvaluation {
  id: string;
  label: string;
  thresholdText: string;
  actualText: string;
  passed: boolean;
  insufficient?: boolean;
}

export interface HmmComparisonSummary {
  withoutFilter: {
    trades: number;
    expectancyR: number;
    maxDrawdownPct: number;
    netUsdt: number;
  };
  withFilter: {
    trades: number;
    expectancyR: number;
    maxDrawdownPct: number;
    netUsdt: number;
    vetoedSignals: number;
    indistinguishableStatesWarning: boolean;
    lookaheadInvariantPassed: boolean;
  };
}

export interface HmmTimelinePoint {
  time: number;
  state: HmmStateLabel;
  probabilities: Record<HmmStateLabel, number>;
}

export interface BacktestMetrics {
  totalTrades: number;
  winRatePct: number;
  netUsdt: number;
  grossUsdt: number;
  feesUsdt: number;
  fundingUsdt: number;
  avgCostR: number;
  expectancyR: number;
  ci95LowerR: number;
  ci95UpperR: number;
  profitFactor: number;
  avgWinR: number;
  avgLossR: number;
  maxDrawdownPct: number;
  worstStreakDays: number;
  sharpe: number;
  sortino: number;
  timeInMarketPct: number;
  tradesPerMonth: number;
  ambiguousBarsCount: number;
  buyHoldReturnPct: number;
  buyHoldMaxDrawdownPct: number;
  randomPercentile: number;
  randomMedianNetUsdt: number;
  randomMedianExpectancyR?: number;
  neighborStabilityPositive: boolean;
  finalTestExpectancyR: number | null;
  finalTestTrades: number;
}

export interface NeighborGridSummary {
  expectedCells: number;
  evaluatedCells: number;
  atBoundary: boolean;
}

export interface BacktestRun {
  id: string;
  attemptNumber: number;
  createdAt: string;
  engineVersion?: string;
  dataSource?: DataQualityReport['source'];
  config: BacktestRequestConfig;
  dataHash: string;
  verdict: VerdictStatus;
  verdictReason: string;
  criteria: CriterionEvaluation[];
  metrics: BacktestMetrics;
  inSampleMetrics?: BacktestMetrics;
  slippageScenarios: SlippageScenario[];
  trades: TradeRecord[];
  equityCurve: EquityPoint[];
  rejections: RejectionRecord[];
  walkForwardWindows: WalkForwardWindow[];
  neighborHeatmap?: StabilityCell[];
  neighborGridSummary?: NeighborGridSummary;
  hmmComparison?: HmmComparisonSummary;
  hmmTimeline: HmmTimelinePoint[];
  breakdowns: {
    byYear: BreakdownBucket[];
    byMonth: BreakdownBucket[];
    bySide: BreakdownBucket[];
    byExitReason: BreakdownBucket[];
    byRegime: BreakdownBucket[];
  };
  rejectionSummary?: {
    oosHmmVetoes: number;
    oosCostVetoes: number;
    oosOtherVetoes: number;
    fullRangeHmmVetoes: number;
    fullRangeCostVetoes: number;
  };
  syntheticData?: boolean;
  estimatedFundingInPeriod?: number;
  estimatedFundingInOos?: number;
  windowShiftWarning?: string;
  finalTestContaminated?: boolean;
  selectionMode?: 'single' | 'pooled';
  supportAssets?: SupportAssetRef[];
  durationMs: number;
}

export interface IntegrityTestResult {
  id: string;
  name: string;
  category: string;
  passed: boolean;
  detail: string;
  durationMs: number;
}

export interface AppSettings {
  okxDomain: 'www.okx.com' | 'my.okx.com';
  theme: 'light' | 'dark';
  lastSelectedDatasetId?: string;
}

export interface PortableWorkspaceBundle {
  format: 'nautilab-workspace-v1';
  exportedAt: string;
  appVersion: string;
  settings: AppSettings;
  datasets: DatasetRecord[];
  runs: BacktestRun[];
  customStrategies?: CustomStrategyDefinition[];
}
