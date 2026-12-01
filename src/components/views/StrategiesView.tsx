import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Copy,
  Download,
  FileUp,
  Layers,
  Network,
  Play,
  Plus,
  RefreshCw,
  Save,
  Send,
  Trash2,
} from 'lucide-react';
import { CURRENT_ENGINE_VERSION } from '../../engine/backtestEngine';
import {
  buildCustomStrategyMeta,
  buildDefaultParamsFromRisk,
  cloneBuiltInToCustomTemplate,
  createDefaultCustomStrategy,
  formatConditionText,
  INDICATOR_OPTIONS,
  OPERATOR_OPTIONS,
  TITAN_PRESET_TEMPLATES,
} from '../../engine/customStrategyEngine';
import type {
  BuiltInStrategyCode,
  CustomStrategyDefinition,
  RuleIndicatorType,
  RuleOperator,
  RuleTimeframe,
  StrategyConditionRule,
  TitanBacktestResultPayload,
  TitanBridgeConfig,
  TitanOutboxEvent,
  TitanProposal,
} from '../../types/nautilab';

interface Props {
  customStrategies: CustomStrategyDefinition[];
  titanProposals: TitanProposal[];
  titanResults: TitanBacktestResultPayload[];
  titanConfig: TitanBridgeConfig;
  titanOutbox: TitanOutboxEvent[];
  initialSubTab?: 'builder' | 'titan';
  onSaveStrategy: (strategy: CustomStrategyDefinition) => Promise<void>;
  onDeleteStrategy: (id: string) => Promise<void>;
  onTestStrategy: (strategy: CustomStrategyDefinition, preferredMarket?: string) => void;
  onRefreshTitan: () => Promise<void>;
  onSubmitTitanProposal: (input: (typeof TITAN_PRESET_TEMPLATES)[number]) => Promise<TitanProposal>;
  onDeleteTitanProposal: (id: string) => Promise<void>;
  onTestTitanProposal: (proposal: TitanProposal) => Promise<void>;
  onSaveTitanConfig: (patch: Partial<TitanBridgeConfig>) => Promise<TitanBridgeConfig>;
  onTestTitanHandshake: (
    url?: string
  ) => Promise<{ ok: boolean; status: string; detail: string }>;
  onFlushTitanOutbox: () => Promise<{ sentCount: number }>;
  onClearTitanOutbox: () => Promise<void>;
  onPushCatalogToTitan: () => Promise<void>;
  onExportTitanBundle: () => Promise<void>;
}

const TIMEFRAMES: RuleTimeframe[] = ['15m', '1h', '4h', '1d'];

function makeNewRule(idSuffix: string): StrategyConditionRule {
  return {
    id: `rule_${Date.now()}_${idSuffix}`,
    left: { indicator: 'close', timeframe: '15m' },
    operator: 'gt',
    right: { kind: 'indicator', indicator: 'ema', timeframe: '15m', period: 20 },
  };
}

export function StrategiesView({
  customStrategies,
  titanProposals,
  titanResults,
  titanConfig,
  titanOutbox,
  initialSubTab = 'builder',
  onSaveStrategy,
  onDeleteStrategy,
  onTestStrategy,
  onRefreshTitan,
  onSubmitTitanProposal,
  onDeleteTitanProposal,
  onTestTitanProposal,
  onSaveTitanConfig,
  onTestTitanHandshake,
  onFlushTitanOutbox,
  onClearTitanOutbox,
  onPushCatalogToTitan,
  onExportTitanBundle,
}: Props) {
  const importRef = useRef<HTMLInputElement>(null);
  const [subTab, setSubTab] = useState<'builder' | 'titan'>(initialSubTab);

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  // Builder draft state
  const [draft, setDraft] = useState<CustomStrategyDefinition>(() =>
    createDefaultCustomStrategy('usuario')
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Titan simulator / bridge state
  const [selectedPresetIdx, setSelectedPresetIdx] = useState<number>(0);
  const [titanJsonText, setTitanJsonText] = useState<string>(() =>
    JSON.stringify(TITAN_PRESET_TEMPLATES[0], null, 2)
  );
  const [sendingTitan, setSendingTitan] = useState<boolean>(false);
  const [refreshingTitan, setRefreshingTitan] = useState<boolean>(false);
  const [hostUrlDraft, setHostUrlDraft] = useState<string>(titanConfig.titanHostUrl);
  const [titanModeDraft, setTitanModeDraft] = useState<TitanBridgeConfig['mode']>(
    titanConfig.mode
  );
  const [autoResultsDraft, setAutoResultsDraft] = useState<boolean>(titanConfig.autoPushResults);
  const [autoStratDraft, setAutoStratDraft] = useState<boolean>(titanConfig.autoPushStrategies);
  const [autoCatDraft, setAutoCatDraft] = useState<boolean>(titanConfig.autoPushCatalog);
  const [savingTitanCfg, setSavingTitanCfg] = useState<boolean>(false);
  const [flushingOutbox, setFlushingOutbox] = useState<boolean>(false);

  useEffect(() => {
    setHostUrlDraft(titanConfig.titanHostUrl);
    setTitanModeDraft(titanConfig.mode);
    setAutoResultsDraft(titanConfig.autoPushResults);
    setAutoStratDraft(titanConfig.autoPushStrategies);
    setAutoCatDraft(titanConfig.autoPushCatalog);
  }, [titanConfig]);

  const previewMeta = useMemo(() => buildCustomStrategyMeta(draft), [draft]);

  const handleResetNew = () => {
    setEditingId(null);
    setDraft(createDefaultCustomStrategy('usuario'));
    setStatusMsg(null);
    setErrorMsg(null);
  };

  const handleSelectClone = (code: BuiltInStrategyCode) => {
    setEditingId(null);
    setDraft(cloneBuiltInToCustomTemplate(code));
    setErrorMsg(null);
    setStatusMsg(`Plantilla ${code} cargada en el editor para personalizar.`);
  };

  const handleEditExisting = (s: CustomStrategyDefinition) => {
    setEditingId(s.id);
    setDraft(JSON.parse(JSON.stringify(s)) as CustomStrategyDefinition);
    setSubTab('builder');
    setErrorMsg(null);
    setStatusMsg(`Editando "${s.name}".`);
  };

  const handleDuplicateExisting = (s: CustomStrategyDefinition) => {
    const now = new Date().toISOString();
    const copy = JSON.parse(JSON.stringify(s)) as CustomStrategyDefinition;
    copy.id = `custom_${Date.now()}`;
    copy.code = `${s.code}_2`;
    copy.name = `${s.name} (Copia)`;
    copy.createdAt = now;
    copy.updatedAt = now;
    setEditingId(null);
    setDraft(copy);
    setSubTab('builder');
    setStatusMsg(`Copia preparada en el editor.`);
  };

  const buildValidatedDraft = (): CustomStrategyDefinition => {
    const cleanCode = draft.code
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_]/g, '')
      .slice(0, 24);
    if (!cleanCode) {
      throw new Error('Introduce un código corto válido (ej. MI_RSI_EMA).');
    }
    if (!draft.name.trim()) {
      throw new Error('Introduce un nombre para la estrategia.');
    }
    if (draft.directionMode !== 'short_only' && draft.longConditions.length === 0) {
      throw new Error('Añade al menos una condición de entrada larga.');
    }
    if (
      draft.directionMode === 'short_only' &&
      draft.shortConditions.length === 0
    ) {
      throw new Error('Añade al menos una condición de entrada corta.');
    }
    if (
      draft.directionMode === 'both' &&
      !draft.mirrorShorts &&
      draft.shortConditions.length === 0
    ) {
      throw new Error('Activa el espejo automático o añade al menos una regla corta.');
    }

    const now = new Date().toISOString();
    return buildCustomStrategyMeta({
      ...draft,
      id: editingId ?? draft.id,
      code: cleanCode,
      name: draft.name.trim(),
      params: buildDefaultParamsFromRisk(draft.riskPlan),
      updatedAt: now,
    });
  };

  const handleSave = async (launchBacktestAfter = false) => {
    setErrorMsg(null);
    try {
      const normalized = buildValidatedDraft();
      await onSaveStrategy(normalized);
      setEditingId(normalized.id);
      setDraft(normalized);
      setStatusMsg(`Estrategia "${normalized.name}" guardada localmente en IndexedDB.`);
      if (launchBacktestAfter) {
        onTestStrategy(normalized);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'No se pudo guardar la estrategia.');
    }
  };

  const handleExportJson = (s: CustomStrategyDefinition) => {
    const blob = new Blob([JSON.stringify(s, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `nautilab_estrategia_${s.code.toLowerCase()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportJson = async (file: File) => {
    setErrorMsg(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as CustomStrategyDefinition;
      if (!parsed || !Array.isArray(parsed.longConditions) || !parsed.riskPlan) {
        throw new Error('El JSON no tiene el formato de estrategia de NautiLab.');
      }
      const now = new Date().toISOString();
      const imported = buildCustomStrategyMeta({
        ...parsed,
        id: `custom_${Date.now()}`,
        isCustom: true,
        createdAt: parsed.createdAt || now,
        updatedAt: now,
      });
      await onSaveStrategy(imported);
      setDraft(imported);
      setEditingId(imported.id);
      setStatusMsg(`Estrategia "${imported.name}" importada al catálogo local.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error al importar estrategia JSON.');
    }
  };

  const updateRule = (
    side: 'long' | 'short',
    index: number,
    updater: (prev: StrategyConditionRule) => StrategyConditionRule
  ) => {
    setDraft((prev) => {
      const key = side === 'long' ? 'longConditions' : 'shortConditions';
      const nextRules = prev[key].map((r, i) => (i === index ? updater(r) : r));
      return { ...prev, [key]: nextRules };
    });
  };

  const removeRule = (side: 'long' | 'short', index: number) => {
    setDraft((prev) => {
      const key = side === 'long' ? 'longConditions' : 'shortConditions';
      return { ...prev, [key]: prev[key].filter((_, i) => i !== index) };
    });
  };

  const addRule = (side: 'long' | 'short') => {
    setDraft((prev) => {
      const key = side === 'long' ? 'longConditions' : 'shortConditions';
      return { ...prev, [key]: [...prev[key], makeNewRule(String(prev[key].length + 1))] };
    });
  };

  const renderConditionEditor = (side: 'long' | 'short', rules: StrategyConditionRule[]) => (
    <div className="space-y-2.5">
      {rules.map((rule, idx) => {
        const leftMeta = INDICATOR_OPTIONS.find((o) => o.value === rule.left.indicator);
        const opMeta = OPERATOR_OPTIONS.find((o) => o.value === rule.operator);
        const rightIsConst = !rule.right || rule.right.kind === 'constant';
        const rightInd = rule.right?.kind === 'indicator' ? rule.right : null;
        const rightIndMeta = rightInd
          ? INDICATOR_OPTIONS.find((o) => o.value === rightInd.indicator) ?? null
          : null;

        return (
          <div
            key={rule.id}
            className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 text-xs dark:border-slate-800 dark:bg-slate-950/60"
          >
            <span className="font-mono text-[11px] text-slate-400">#{idx + 1}</span>

            {/* Left timeframe */}
            <select
              aria-label="Timeframe indicador"
              value={rule.left.timeframe}
              onChange={(e) =>
                updateRule(side, idx, (r) => ({
                  ...r,
                  left: { ...r.left, timeframe: e.target.value as RuleTimeframe },
                }))
              }
              className="rounded-md border border-slate-200 bg-white px-2 py-1 font-mono text-xs dark:border-slate-700 dark:bg-slate-900"
            >
              {TIMEFRAMES.map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>

            {/* Left indicator */}
            <select
              aria-label="Indicador izquierdo"
              value={rule.left.indicator}
              onChange={(e) => {
                const nextInd = e.target.value as RuleIndicatorType;
                const meta = INDICATOR_OPTIONS.find((o) => o.value === nextInd);
                updateRule(side, idx, (r) => ({
                  ...r,
                  left: {
                    ...r.left,
                    indicator: nextInd,
                    period: meta?.usesPeriod ? r.left.period ?? meta.defaultPeriod : undefined,
                  },
                }));
              }}
              className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900"
            >
              {INDICATOR_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>

            {/* Left period */}
            {leftMeta?.usesPeriod && (
              <input
                type="number"
                min={2}
                max={300}
                aria-label="Periodo izquierdo"
                value={rule.left.period ?? leftMeta.defaultPeriod}
                onChange={(e) =>
                  updateRule(side, idx, (r) => ({
                    ...r,
                    left: { ...r.left, period: Math.max(2, Number(e.target.value) || leftMeta.defaultPeriod) },
                  }))
                }
                className="w-16 rounded-md border border-slate-200 bg-white px-2 py-1 font-mono text-xs dark:border-slate-700 dark:bg-slate-900"
              />
            )}

            {/* Operator */}
            <select
              aria-label="Operador"
              value={rule.operator}
              onChange={(e) => {
                const nextOp = e.target.value as RuleOperator;
                const needsRight = OPERATOR_OPTIONS.find((o) => o.value === nextOp)?.needsRight ?? true;
                updateRule(side, idx, (r) => ({
                  ...r,
                  operator: nextOp,
                  right: needsRight
                    ? r.right ?? { kind: 'constant', value: 50 }
                    : undefined,
                }));
              }}
              className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900"
            >
              {OPERATOR_OPTIONS.map((op) => (
                <option key={op.value} value={op.value}>
                  {op.label}
                </option>
              ))}
            </select>

            {/* Right operand */}
            {opMeta?.needsRight && (
              <>
                <select
                  aria-label="Tipo de comparador"
                  value={rightIsConst ? 'constant' : 'indicator'}
                  onChange={(e) => {
                    const kind = e.target.value as 'constant' | 'indicator';
                    updateRule(side, idx, (r) => ({
                      ...r,
                      right:
                        kind === 'constant'
                          ? { kind: 'constant', value: 50 }
                          : { kind: 'indicator', indicator: 'ema', timeframe: r.left.timeframe, period: 50 },
                    }));
                  }}
                  className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900"
                >
                  <option value="constant">Valor fijo</option>
                  <option value="indicator">Indicador</option>
                </select>

                {rightIsConst ? (
                  <input
                    type="number"
                    step="any"
                    aria-label="Valor umbral"
                    value={rule.right?.kind === 'constant' ? rule.right.value : 0}
                    onChange={(e) =>
                      updateRule(side, idx, (r) => ({
                        ...r,
                        right: { kind: 'constant', value: Number(e.target.value) },
                      }))
                    }
                    className="w-20 rounded-md border border-slate-200 bg-white px-2 py-1 font-mono text-xs dark:border-slate-700 dark:bg-slate-900"
                  />
                ) : (
                  rule.right?.kind === 'indicator' && (
                    <>
                      <select
                        aria-label="Timeframe derecho"
                        value={rule.right.timeframe}
                        onChange={(e) =>
                          updateRule(side, idx, (r) =>
                            r.right?.kind === 'indicator'
                              ? { ...r, right: { ...r.right, timeframe: e.target.value as RuleTimeframe } }
                              : r
                          )
                        }
                        className="rounded-md border border-slate-200 bg-white px-2 py-1 font-mono text-xs dark:border-slate-700 dark:bg-slate-900"
                      >
                        {TIMEFRAMES.map((tf) => (
                          <option key={tf} value={tf}>
                            {tf}
                          </option>
                        ))}
                      </select>

                      <select
                        aria-label="Indicador derecho"
                        value={rule.right.indicator}
                        onChange={(e) => {
                          const nextInd = e.target.value as RuleIndicatorType;
                          const meta = INDICATOR_OPTIONS.find((o) => o.value === nextInd);
                          updateRule(side, idx, (r) =>
                            r.right?.kind === 'indicator'
                              ? {
                                  ...r,
                                  right: {
                                    ...r.right,
                                    indicator: nextInd,
                                    period: meta?.usesPeriod
                                      ? r.right.period ?? meta.defaultPeriod
                                      : undefined,
                                  },
                                }
                              : r
                          );
                        }}
                        className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900"
                      >
                        {INDICATOR_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>

                      {rightIndMeta?.usesPeriod && (
                        <input
                          type="number"
                          min={2}
                          max={300}
                          aria-label="Periodo derecho"
                          value={rule.right.period ?? rightIndMeta.defaultPeriod}
                          onChange={(e) =>
                            updateRule(side, idx, (r) =>
                              r.right?.kind === 'indicator'
                                ? {
                                    ...r,
                                    right: {
                                      ...r.right,
                                      period: Math.max(
                                        2,
                                        Number(e.target.value) || rightIndMeta.defaultPeriod
                                      ),
                                    },
                                  }
                                : r
                            )
                          }
                          className="w-16 rounded-md border border-slate-200 bg-white px-2 py-1 font-mono text-xs dark:border-slate-700 dark:bg-slate-900"
                        />
                      )}
                    </>
                  )
                )}
              </>
            )}

            <button
              type="button"
              onClick={() => removeRule(side, idx)}
              title="Quitar condición"
              className="ml-auto rounded p-1 text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}

      <button
        type="button"
        onClick={() => addRule(side)}
        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
      >
        <Plus className="h-3.5 w-3.5" />
        Añadir condición
      </button>
    </div>
  );

  const handleSendTitanPayload = async () => {
    setErrorMsg(null);
    setSendingTitan(true);
    try {
      const parsed = JSON.parse(titanJsonText) as (typeof TITAN_PRESET_TEMPLATES)[number];
      const proposal = await onSubmitTitanProposal(parsed);
      setStatusMsg(
        `Opción "${proposal.title}" recibida en la bandeja de NautiLab desde el módulo de Titan.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'JSON de Titan inválido.');
    } finally {
      setSendingTitan(false);
    }
  };

  const pendingProposalsCount = titanProposals.filter((p) => p.status === 'pending').length;

  return (
    <div className="space-y-8">
      {/* Header + Segmented View Switcher */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Estrategias personalizadas e integración con Titan
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Crea y prueba estrategias multi-temporalidad sin escribir código, y conecta las opciones de análisis técnico generadas por Titan para validarlas con el motor de backtesting.
          </p>
        </div>

        <div className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-100 p-1 dark:border-slate-800 dark:bg-slate-900">
          <button
            type="button"
            onClick={() => setSubTab('builder')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'builder'
                ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            Constructor ({customStrategies.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('titan')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'titan'
                ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
            }`}
          >
            <Network className="h-3.5 w-3.5" />
            Integración Titan ({pendingProposalsCount} pendientes)
          </button>
        </div>
      </div>

      {statusMsg && (
        <div className="flex items-center gap-2 rounded-xl border border-teal-200 bg-teal-50/70 px-4 py-3 text-xs text-teal-800 dark:border-teal-900/60 dark:bg-teal-950/30 dark:text-teal-300">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{statusMsg}</span>
        </div>
      )}
      {errorMsg && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300">
          {errorMsg}
        </div>
      )}

      {subTab === 'builder' ? (
        <div className="space-y-8">
          {/* Saved Custom Strategies Table */}
          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Estrategias añadidas por usuario y Titan ({customStrategies.length})
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Guardadas en IndexedDB local y disponibles directamente en Nuevo backtest con Walk-Forward y mapa 3×3.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={importRef}
                  type="file"
                  accept=".json"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleImportJson(f);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  onClick={() => importRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
                >
                  <FileUp className="h-3.5 w-3.5" />
                  Importar JSON
                </button>
                <button
                  type="button"
                  onClick={handleResetNew}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-teal-800 whitespace-nowrap shrink-0"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Nueva estrategia
                </button>
              </div>
            </div>

            {customStrategies.length === 0 ? (
              <div className="px-5 py-6 text-xs text-slate-500 dark:text-slate-400">
                Todavía no has guardado estrategias personalizadas. Configura tus reglas abajo o clona una estrategia base para probarla.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
                      <th className="px-4 py-2.5 font-medium">Código y nombre</th>
                      <th className="px-4 py-2.5 font-medium">Origen</th>
                      <th className="px-4 py-2.5 font-medium">Temporalidad</th>
                      <th className="px-4 py-2.5 font-medium">Gestión riesgo / salida</th>
                      <th className="px-4 py-2.5 text-right font-medium">Acciones</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                    {customStrategies.map((s) => (
                      <tr key={s.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                        <td className="px-4 py-3">
                          <div className="font-semibold text-slate-900 dark:text-slate-100">
                            {s.code} · {s.name}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {s.longConditions.length} regla(s) largo · {s.category}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-slate-600 dark:text-slate-300">
                          {s.origin === 'titan' ? 'Análisis Técnico Titan' : 'Usuario local'}
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-700 dark:text-slate-300">
                          {s.baseTimeframe} ({s.timeframes.join(' / ')})
                        </td>
                        <td className="px-4 py-3 text-slate-600 dark:text-slate-400">
                          {s.exitSummary}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => onTestStrategy(s)}
                              className="inline-flex items-center gap-1 rounded-md bg-teal-700 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-teal-800 whitespace-nowrap"
                            >
                              <Play className="h-3 w-3 fill-current" />
                              Probar
                            </button>
                            <button
                              type="button"
                              onClick={() => handleEditExisting(s)}
                              className="rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
                            >
                              Editar
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDuplicateExisting(s)}
                              title="Duplicar estrategia"
                              className="rounded-md border border-slate-200 p-1 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                            >
                              <Copy className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleExportJson(s)}
                              title="Exportar estrategia JSON"
                              className="rounded-md border border-slate-200 p-1 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                            >
                              <Download className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void onDeleteStrategy(s.id)}
                              title="Eliminar estrategia"
                              className="rounded-md border border-slate-200 p-1 text-red-600 hover:bg-red-50 dark:border-slate-700 dark:hover:bg-red-950/40"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Strategy Visual Rule Builder */}
          <section className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4 dark:border-slate-800">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  {editingId ? `Editando estrategia · ${draft.code}` : 'Añadir nueva estrategia para probar'}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Motor causal multi-temporalidad sin lookahead. Opcionalmente parte de una plantilla base:
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {(['EMA', 'BBR', 'ST', 'KC', 'TSSMC'] as BuiltInStrategyCode[]).map((code) => (
                  <button
                    key={code}
                    type="button"
                    onClick={() => handleSelectClone(code)}
                    className="rounded-md border border-slate-200 px-2.5 py-1 text-[11px] font-mono text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 whitespace-nowrap"
                  >
                    Plantilla {code}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-12">
              <div className="space-y-5 lg:col-span-8">
                {/* Identity */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Nombre de la estrategia
                    </label>
                    <input
                      type="text"
                      value={draft.name}
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                      className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Código corto
                    </label>
                    <input
                      type="text"
                      value={draft.code}
                      onChange={(e) => setDraft({ ...draft, code: e.target.value.toUpperCase() })}
                      className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Vela de disparo
                    </label>
                    <select
                      value={draft.baseTimeframe}
                      onChange={(e) =>
                        setDraft({ ...draft, baseTimeframe: e.target.value as '15m' | '1h' | '4h' })
                      }
                      className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs dark:border-slate-700 dark:bg-slate-950"
                    >
                      <option value="15m">15m</option>
                      <option value="1h">1h</option>
                      <option value="4h">4h</option>
                    </select>
                  </div>
                </div>

                {/* Direction & Logic */}
                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
                    <span>Sentido:</span>
                    <select
                      value={draft.directionMode}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          directionMode: e.target.value as 'both' | 'long_only' | 'short_only',
                        })
                      }
                      className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-950"
                    >
                      <option value="both">Largos y cortos</option>
                      <option value="long_only">Solo largos</option>
                      <option value="short_only">Solo cortos</option>
                    </select>
                  </label>

                  {draft.directionMode === 'both' && (
                    <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={draft.mirrorShorts}
                        onChange={(e) => setDraft({ ...draft, mirrorShorts: e.target.checked })}
                        className="rounded border-slate-300 accent-teal-700"
                      />
                      <span>Generar cortos como espejo exacto de largos</span>
                    </label>
                  )}
                </div>

                {/* Long Conditions */}
                {draft.directionMode !== 'short_only' && (
                  <div className="space-y-2.5 border-t border-slate-100 pt-4 dark:border-slate-800">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        Condiciones de entrada en Largo
                      </h3>
                      <select
                        value={draft.longLogic}
                        onChange={(e) =>
                          setDraft({ ...draft, longLogic: e.target.value as 'AND' | 'OR' })
                        }
                        className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="AND">Cumplir TODAS (Y)</option>
                        <option value="OR">Cumplir ALGUNA (O)</option>
                      </select>
                    </div>
                    {renderConditionEditor('long', draft.longConditions)}
                  </div>
                )}

                {/* Explicit Short Conditions */}
                {(draft.directionMode === 'short_only' ||
                  (draft.directionMode === 'both' && !draft.mirrorShorts)) && (
                  <div className="space-y-2.5 border-t border-slate-100 pt-4 dark:border-slate-800">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        Condiciones de entrada en Corto
                      </h3>
                      <select
                        value={draft.shortLogic}
                        onChange={(e) =>
                          setDraft({ ...draft, shortLogic: e.target.value as 'AND' | 'OR' })
                        }
                        className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] dark:border-slate-700 dark:bg-slate-950"
                      >
                        <option value="AND">Cumplir TODAS (Y)</option>
                        <option value="OR">Cumplir ALGUNA (O)</option>
                      </select>
                    </div>
                    {renderConditionEditor('short', draft.shortConditions)}
                  </div>
                )}
              </div>

              {/* Risk Plan & Live Rule Summary */}
              <div className="space-y-5 lg:col-span-4">
                <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-950/50">
                  <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    Plan de Stop, Objetivo y Salida
                  </h3>
                  <div className="mt-3 grid grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                        Tipo Stop
                      </label>
                      <select
                        value={draft.riskPlan.stopType}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            riskPlan: { ...draft.riskPlan, stopType: e.target.value as 'atr' | 'pct' },
                          })
                        }
                        className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900"
                      >
                        <option value="atr">Múltiplo ATR(14)</option>
                        <option value="pct">Porcentaje (%)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                        Distancia Stop
                      </label>
                      <input
                        type="number"
                        step="0.25"
                        min="0.2"
                        value={draft.riskPlan.stopValue}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            riskPlan: { ...draft.riskPlan, stopValue: Number(e.target.value) || 1.5 },
                          })
                        }
                        className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-900"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                        Modo Objetivo
                      </label>
                      <select
                        value={draft.riskPlan.targetMode}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            riskPlan: {
                              ...draft.riskPlan,
                              targetMode: e.target.value as 'r_multiple' | 'atr' | 'pct',
                            },
                          })
                        }
                        className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900"
                      >
                        <option value="r_multiple">Ratio Riesgo (R)</option>
                        <option value="atr">Múltiplo ATR(14)</option>
                        <option value="pct">Porcentaje (%)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                        Valor Objetivo
                      </label>
                      <input
                        type="number"
                        step="0.5"
                        min="0.5"
                        value={draft.riskPlan.targetValue}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            riskPlan: { ...draft.riskPlan, targetValue: Number(e.target.value) || 2.0 },
                          })
                        }
                        className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-900"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                        Límite velas
                      </label>
                      <input
                        type="number"
                        step="4"
                        min="4"
                        max="480"
                        value={draft.riskPlan.maxHoldBars}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            riskPlan: {
                              ...draft.riskPlan,
                              maxHoldBars: Math.max(4, Number(e.target.value) || 48),
                            },
                          })
                        }
                        className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-900"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400">
                        Trailing ATR (0=off)
                      </label>
                      <input
                        type="number"
                        step="0.5"
                        min="0"
                        value={draft.riskPlan.trailingAtrMult ?? 0}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setDraft({
                            ...draft,
                            riskPlan: {
                              ...draft.riskPlan,
                              trailingAtrMult: v > 0 ? v : undefined,
                            },
                          });
                        }}
                        className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2 py-1.5 font-mono dark:border-slate-700 dark:bg-slate-900"
                      />
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-950/50">
                  <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    Resumen legible de reglas
                  </h3>
                  <ul className="mt-2 space-y-1.5 text-xs text-slate-600 dark:text-slate-300 list-disc pl-4">
                    {previewMeta.rulesSummary.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                  {draft.longConditions.length > 0 && (
                    <div className="mt-3 border-t border-slate-200 pt-2.5 text-[11px] font-mono text-slate-500 dark:border-slate-800">
                      Vista rápida: {draft.longConditions.map(formatConditionText).join(' · ')}
                    </div>
                  )}
                </div>

                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() => void handleSave(true)}
                    className="inline-flex items-center justify-center gap-2 rounded-lg bg-teal-700 px-4 py-2.5 text-xs font-semibold text-white hover:bg-teal-800 whitespace-nowrap"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    Guardar y probar en backtest
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSave(false)}
                    className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 whitespace-nowrap"
                  >
                    <Save className="h-3.5 w-3.5" />
                    Guardar en catálogo local
                  </button>
                </div>
              </div>
            </div>
          </section>
        </div>
      ) : (
        <div className="space-y-8">
          {/* Titan Ecosystem Role Overview */}
          <section className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="max-w-3xl space-y-1.5">
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  Módulo de backtesting conectado al ecosistema Titan
                </h2>
                <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                  Cuando el motor de análisis técnico de <strong>Titan</strong> detecta una nueva oportunidad o configuración operativa, la envía a NautiLab mediante API REST local (<span className="font-mono">POST /api/titan/proposals</span>), canal entre pestañas (<span className="font-mono">BroadcastChannel</span>) o puente iframe (<span className="font-mono">postMessage</span>). Al finalizar el backtest con los 9 criterios cuantitativos, NautiLab devuelve automáticamente el veredicto y métricas a Titan.
                </p>
              </div>
              <button
                type="button"
                disabled={refreshingTitan}
                onClick={() => {
                  setRefreshingTitan(true);
                  void onRefreshTitan().finally(() => setRefreshingTitan(false));
                }}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshingTitan ? 'animate-spin' : ''}`} />
                Sincronizar bandeja Titan
              </button>
            </div>
          </section>

          {/* Incoming Proposals Inbox from Titan */}
          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Bandeja de opciones recibidas desde Titan ({titanProposals.length})
              </h2>
              <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                {pendingProposalsCount} pendientes · local-data/titan-inbox.json
              </span>
            </div>

            {titanProposals.length === 0 ? (
              <div className="px-5 py-6 text-xs text-slate-500 dark:text-slate-400">
                No hay opciones pendientes enviadas desde Titan. Usa el simulador de envío inferior o conecta Titan a <span className="font-mono">POST /api/titan/proposals</span> para recibir setups técnicos automáticamente.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
                      <th className="px-4 py-2.5 font-medium">Opción técnica (Titan)</th>
                      <th className="px-4 py-2.5 font-medium">Activo / TF</th>
                      <th className="px-4 py-2.5 font-medium">Estado</th>
                      <th className="px-4 py-2.5 font-medium">Veredicto</th>
                      <th className="px-4 py-2.5 text-right font-medium">Acciones</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                    {titanProposals.map((p) => (
                      <tr key={p.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                        <td className="px-4 py-3">
                          <div className="font-semibold text-slate-900 dark:text-slate-100">
                            {p.title}
                          </div>
                          <div className="max-w-xl text-[11px] text-slate-500 dark:text-slate-400">
                            {p.analysisSummary}
                          </div>
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-700 dark:text-slate-300">
                          {p.symbol} · {p.timeframe}
                          {p.confidencePct !== undefined && (
                            <div className="text-[11px] text-slate-400">
                              Confianza análisis: {p.confidencePct}%
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-slate-600 dark:text-slate-300">
                          {p.status === 'tested' ? 'Evaluada' : 'Pendiente de backtest'}
                        </td>
                        <td className="px-4 py-3 font-medium">
                          {p.lastRunVerdict ? (
                            <span
                              className={
                                p.lastRunVerdict === 'Candidata a demo'
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : p.lastRunVerdict === 'Descartada'
                                  ? 'text-red-600 dark:text-red-400'
                                  : 'text-amber-600 dark:text-amber-400'
                              }
                            >
                              {p.lastRunVerdict}
                            </span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => void onTestTitanProposal(p)}
                              className="inline-flex items-center gap-1 rounded-md bg-teal-700 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-teal-800 whitespace-nowrap"
                            >
                              <ArrowRight className="h-3 w-3" />
                              Cargar y backtestear
                            </button>
                            <button
                              type="button"
                              onClick={() => void onDeleteTitanProposal(p.id)}
                              title="Descartar propuesta"
                              className="rounded-md border border-slate-200 p-1.5 text-red-600 hover:bg-red-50 dark:border-slate-700 dark:hover:bg-red-950/40"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Titan Payload Simulator + Verdicts Published Back */}
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
            <section className="rounded-xl border border-slate-200 bg-white p-5 lg:col-span-6 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Simular envío desde Análisis Técnico de Titan
                </h2>
                <select
                  aria-label="Plantilla de señal Titan"
                  value={selectedPresetIdx}
                  onChange={(e) => {
                    const idx = Number(e.target.value);
                    setSelectedPresetIdx(idx);
                    setTitanJsonText(JSON.stringify(TITAN_PRESET_TEMPLATES[idx], null, 2));
                  }}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-950"
                >
                  {TITAN_PRESET_TEMPLATES.map((t, i) => (
                    <option key={t.title} value={i}>
                      {t.title}
                    </option>
                  ))}
                </select>
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Envía este contrato JSON real a <span className="font-mono">POST /api/titan/proposals</span> para comprobar la recepción y ejecución completa en NautiLab.
              </p>

              <textarea
                aria-label="Payload JSON de Titan"
                rows={12}
                value={titanJsonText}
                onChange={(e) => setTitanJsonText(e.target.value)}
                className="mt-3 w-full rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-[11px] text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
              />

              <div className="mt-3 flex justify-end">
                <button
                  type="button"
                  disabled={sendingTitan}
                  onClick={() => void handleSendTitanPayload()}
                  className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-teal-700 dark:hover:bg-teal-600 whitespace-nowrap"
                >
                  <Send className="h-3.5 w-3.5" />
                  {sendingTitan ? 'Enviando...' : 'Enviar opción de Titan a NautiLab'}
                </button>
              </div>
            </section>

            <section className="overflow-hidden rounded-xl border border-slate-200 bg-white lg:col-span-6 dark:border-slate-800 dark:bg-slate-900">
              <div className="border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Veredictos publicados hacia Titan ({titanResults.length})
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Disponibles en <span className="font-mono">GET /api/titan/results</span> y emitidos por <span className="font-mono">postMessage</span> / <span className="font-mono">BroadcastChannel</span>.
                </p>
              </div>

              {titanResults.length === 0 ? (
                <div className="px-5 py-6 text-xs text-slate-500 dark:text-slate-400">
                  Cada backtest completado en NautiLab publica automáticamente aquí su veredicto cuantitativo para que Titan lo consuma.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
                        <th className="px-4 py-2 font-medium">Estrategia / Mercado</th>
                        <th className="px-4 py-2 font-medium">Veredicto</th>
                        <th className="px-4 py-2 text-right font-medium">Esp. (R)</th>
                        <th className="px-4 py-2 text-right font-medium">PF</th>
                        <th className="px-4 py-2 text-right font-medium">DD %</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                      {titanResults.slice(0, 12).map((r) => {
                        const isLegacyTitan = !r.engineVersion || r.engineVersion !== CURRENT_ENGINE_VERSION;
                        const isSynthTitan = r.dataSource === 'Archivo Local Semilla';
                        return (
                          <tr key={r.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                            <td className="px-4 py-2.5">
                              <div className="font-medium text-slate-900 dark:text-slate-100">
                                {r.strategyCode} · {r.market}
                              </div>
                              <div className="font-mono text-[11px] text-slate-400">
                                {r.totalTrades} ops · {r.netUsdt.toFixed(1)} USDT
                              </div>
                            </td>
                            <td className="px-4 py-2.5 font-medium">
                              {isSynthTitan ? (
                                <span className="text-red-600 dark:text-red-400">
                                  No válido (sintético)
                                </span>
                              ) : isLegacyTitan ? (
                                <span className="text-red-600 dark:text-red-400">
                                  Motor antiguo (no válido)
                                </span>
                              ) : (
                                <span
                                  className={
                                    r.verdict === 'Candidata a demo'
                                      ? 'text-emerald-700 dark:text-emerald-400'
                                      : r.verdict === 'Descartada'
                                      ? 'text-red-600 dark:text-red-400'
                                      : 'text-amber-600 dark:text-amber-400'
                                  }
                                >
                                  {r.verdict}
                                </span>
                              )}
                              {r.hasEstimatedFunding && (
                                <div className="text-[10px] font-normal text-amber-600 dark:text-amber-400">
                                  Con funding estimado ({r.estimatedFundingPoints ?? '?'})
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                              {r.expectancyR.toFixed(3)}R
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                              {r.profitFactor.toFixed(2)}
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                              {r.maxDrawdownPct.toFixed(1)}%
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>

          {/* Outbound Connection Config & Delivery Queue to Titán */}
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
            <section className="rounded-xl border border-slate-200 bg-white p-6 lg:col-span-5 dark:border-slate-800 dark:bg-slate-900">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Conexión saliente hacia la aplicación maestra Titán
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                Configura desde ahora el receptor local de <strong>Titán</strong>. NautiLab enviará métricas, veredictos, catálogo de datos y estrategias personalizadas automáticamente (y los conservará en bandeja de salida si Titán aún no está en ejecución).
              </p>

              <div className="mt-4 space-y-3 text-xs">
                <div>
                  <label className="block font-medium text-slate-700 dark:text-slate-300">
                    Endpoint webhook local de Titán (solo localhost / 127.0.0.1)
                  </label>
                  <input
                    type="url"
                    value={hostUrlDraft}
                    onChange={(e) => setHostUrlDraft(e.target.value)}
                    placeholder="http://127.0.0.1:4000/api/nautilab/webhook"
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block font-medium text-slate-700 dark:text-slate-300">
                    Modo de despliegue dentro de Titán
                  </label>
                  <select
                    value={titanModeDraft}
                    onChange={(e) =>
                      setTitanModeDraft(e.target.value as TitanBridgeConfig['mode'])
                    }
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  >
                    <option value="hybrid">Híbrido (REST local + BroadcastChannel + postMessage)</option>
                    <option value="embedded">Embebido en contenedor Titán (iframe / postMessage)</option>
                    <option value="standalone">Independiente con sincronización REST</option>
                  </select>
                </div>

                <div className="space-y-2 pt-1">
                  <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={autoResultsDraft}
                      onChange={(e) => setAutoResultsDraft(e.target.checked)}
                      className="rounded border-slate-300 accent-teal-700"
                    />
                    <span>Enviar veredicto y métricas al completar cada backtest</span>
                  </label>
                  <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={autoStratDraft}
                      onChange={(e) => setAutoStratDraft(e.target.checked)}
                      className="rounded border-slate-300 accent-teal-700"
                    />
                    <span>Sincronizar estrategias personalizadas al guardarlas</span>
                  </label>
                  <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={autoCatDraft}
                      onChange={(e) => setAutoCatDraft(e.target.checked)}
                      className="rounded border-slate-300 accent-teal-700"
                    />
                    <span>Notificar catálogo de históricos al importar o descargar 5 años</span>
                  </label>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-2">
                  <button
                    type="button"
                    disabled={savingTitanCfg}
                    onClick={() => {
                      setErrorMsg(null);
                      setStatusMsg(null);
                      setSavingTitanCfg(true);
                      void onSaveTitanConfig({
                        titanHostUrl: hostUrlDraft.trim(),
                        mode: titanModeDraft,
                        autoPushResults: autoResultsDraft,
                        autoPushStrategies: autoStratDraft,
                        autoPushCatalog: autoCatDraft,
                      })
                        .then(() => {
                          setStatusMsg('Configuración de enlace con Titán guardada en local-data/titan-config.json.');
                        })
                        .catch((err) => {
                          setErrorMsg(err instanceof Error ? err.message : 'Error guardando enlace Titán.');
                        })
                        .finally(() => setSavingTitanCfg(false));
                    }}
                    className="rounded-lg bg-teal-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50 whitespace-nowrap"
                  >
                    Guardar enlace Titán
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setErrorMsg(null);
                      setStatusMsg(null);
                      void onTestTitanHandshake(hostUrlDraft.trim())
                        .then((r) => {
                          if (r.ok) {
                            setStatusMsg(`Handshake correcto con Titán: ${r.detail}`);
                          } else {
                            setStatusMsg(`Estado del enlace Titán: ${r.detail}`);
                          }
                        })
                        .catch((err) => {
                          setErrorMsg(err instanceof Error ? err.message : 'No se pudo probar handshake.');
                        });
                    }}
                    className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
                  >
                    Probar conexión
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setErrorMsg(null);
                      void onPushCatalogToTitan()
                        .then(() => {
                          setStatusMsg('Instantánea de catálogo y estrategias encolada/enviada a Titán.');
                        })
                        .catch((err) => {
                          setErrorMsg(err instanceof Error ? err.message : 'Error enviando catálogo.');
                        });
                    }}
                    className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
                  >
                    Enviar estado ahora
                  </button>
                  <button
                    type="button"
                    onClick={() => void onExportTitanBundle()}
                    className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
                  >
                    Descargar paquete JSON
                  </button>
                </div>
              </div>
            </section>

            <section className="overflow-hidden rounded-xl border border-slate-200 bg-white lg:col-span-7 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Bandeja de salida y cola hacia Titán ({titanOutbox.length})
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Garantiza entrega sin pérdidas si Titán está cerrado en el momento del backtest.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={flushingOutbox}
                    onClick={() => {
                      setErrorMsg(null);
                      setFlushingOutbox(true);
                      void onFlushTitanOutbox()
                        .then((r) => {
                          setStatusMsg(`Reintento completado: ${r.sentCount} eventos entregados a Titán.`);
                        })
                        .catch((err) => {
                          setErrorMsg(err instanceof Error ? err.message : 'Error al reintentar envíos.');
                        })
                        .finally(() => setFlushingOutbox(false));
                    }}
                    className="rounded-md bg-slate-900 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-teal-700 dark:hover:bg-teal-600 whitespace-nowrap"
                  >
                    {flushingOutbox ? 'Reintentando...' : 'Reintentar pendientes'}
                  </button>
                  {titanOutbox.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void onClearTitanOutbox()}
                      className="rounded-md border border-slate-200 px-2.5 py-1.5 text-[11px] text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 whitespace-nowrap"
                    >
                      Limpiar
                    </button>
                  )}
                </div>
              </div>

              {titanOutbox.length === 0 ? (
                <div className="px-5 py-6 text-xs text-slate-500 dark:text-slate-400">
                  No hay eventos registrados todavía. Al guardar estrategias o completar backtests verás aquí su envío hacia Titán.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
                        <th className="px-4 py-2 font-medium">Evento</th>
                        <th className="px-4 py-2 font-medium">Estado</th>
                        <th className="px-4 py-2 font-medium">Detalle</th>
                        <th className="px-4 py-2 text-right font-medium">Hora</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                      {titanOutbox.slice(0, 12).map((ev) => (
                        <tr key={ev.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                          <td className="px-4 py-2.5 font-mono text-[11px] font-medium text-slate-900 dark:text-slate-100">
                            {ev.eventType}
                          </td>
                          <td className="px-4 py-2.5 font-medium">
                            <span
                              className={
                                ev.status === 'sent'
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : ev.status === 'failed'
                                  ? 'text-red-600 dark:text-red-400'
                                  : 'text-amber-600 dark:text-amber-400'
                              }
                            >
                              {ev.status === 'sent'
                                ? 'Entregado'
                                : ev.status === 'failed'
                                ? 'Error'
                                : 'En cola local'}
                            </span>
                          </td>
                          <td className="px-4 py-2.5 text-slate-600 dark:text-slate-400">
                            {ev.detail}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[11px] text-slate-400">
                            {ev.createdAt.slice(11, 19)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
