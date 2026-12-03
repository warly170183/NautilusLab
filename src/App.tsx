import { useCallback, useEffect, useRef, useState } from 'react';
import { Moon, Sun, WifiOff } from 'lucide-react';
import { ArchitectureView } from './components/views/ArchitectureView';
import { ComparatorView } from './components/views/ComparatorView';
import { DataView } from './components/views/DataView';
import { ManualView } from './components/views/ManualView';
import { NewBacktestView } from './components/views/NewBacktestView';
import { PortabilityView } from './components/views/PortabilityView';
import { ReportView } from './components/views/ReportView';
import { StrategiesView } from './components/views/StrategiesView';
import { STRATEGY_DEFINITIONS } from './engine/strategies';
import { type PriorRunHoldoutRef } from './engine/backtestEngine';
import { isSyntheticOrContaminatedRun } from './data/dataIntegrity';
import { TITAN_PRESET_TEMPLATES, buildCustomStrategyMeta } from './engine/customStrategyEngine';
import { useOnlineStatus, usePWAInstall } from './hooks/usePWAInstall';
import {
  attachTitanBrowserListeners,
  clearTitanOutbox,
  deleteTitanProposal,
  fetchTitanBundleJson,
  fetchTitanConfig,
  fetchTitanInbox,
  fetchTitanOutbox,
  fetchTitanResults,
  flushTitanOutbox,
  publishBacktestResultToTitan,
  runTitanHandshake,
  saveTitanConfig,
  submitTitanProposal,
  syncCatalogToTitan,
  syncStrategyToTitan,
} from './integration/titanBridge';
import {
  deleteCustomStrategyLocal,
  deleteDatasetLocal,
  deleteRunLocal,
  loadInitialWorkspace,
  saveCustomStrategyLocal,
  saveDatasetLocal,
  saveRunLocal,
  saveSettingsLocal,
} from './storage/localDb';
import type {
  AppSettings,
  BacktestRequestConfig,
  BacktestRun,
  BuiltInStrategyCode,
  CustomStrategyDefinition,
  DatasetRecord,
  TitanBacktestResultPayload,
  TitanBridgeConfig,
  TitanOutboxEvent,
  TitanProposal,
} from './types/nautilab';
import type { WorkerRequestMessage, WorkerResponseMessage } from './workers/backtest.worker';

type NavTab =
  | 'datos'
  | 'estrategias'
  | 'nuevo'
  | 'informe'
  | 'comparador'
  | 'portabilidad'
  | 'arquitectura'
  | 'manual';

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('datos');
  const [loading, setLoading] = useState(true);
  const [datasets, setDatasets] = useState<DatasetRecord[]>([]);
  const [runs, setRuns] = useState<BacktestRun[]>([]);
  const [customStrategies, setCustomStrategies] = useState<CustomStrategyDefinition[]>([]);
  const [titanProposals, setTitanProposals] = useState<TitanProposal[]>([]);
  const [titanResults, setTitanResults] = useState<TitanBacktestResultPayload[]>([]);
  const [titanConfig, setTitanConfig] = useState<TitanBridgeConfig>({
    titanHostUrl: '',
    mode: 'hybrid',
    autoPushResults: true,
    autoPushStrategies: true,
    autoPushCatalog: false,
    updatedAt: new Date().toISOString(),
  });
  const [titanOutbox, setTitanOutbox] = useState<TitanOutboxEvent[]>([]);
  const [settings, setSettings] = useState<AppSettings>({
    okxDomain: 'www.okx.com',
    theme: 'light',
  });

  const [strategiesSubTab, setStrategiesSubTab] = useState<'builder' | 'titan'>('builder');
  const [selectedDatasetForBacktest, setSelectedDatasetForBacktest] = useState<string | undefined>();
  const [selectedStrategyForBacktest, setSelectedStrategyForBacktest] = useState<string | undefined>();
  const [selectedMarketForBacktest, setSelectedMarketForBacktest] = useState<string | undefined>();
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);

  // Worker execution state
  const workerRef = useRef<Worker | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [progressPct, setProgressPct] = useState(0);
  const [progressStage, setProgressStage] = useState('');
  const [workerError, setWorkerError] = useState<string | null>(null);

  // Latest snapshot ref for external browser sync requests from Titan
  const workspaceSnapshotRef = useRef({
    datasets,
    customStrategies,
    runs,
  });
  useEffect(() => {
    workspaceSnapshotRef.current = { datasets, customStrategies, runs };
  }, [datasets, customStrategies, runs]);

  const isOnline = useOnlineStatus();
  const { isInstallable, isInstalled, install } = usePWAInstall();

  const refreshTitanBridge = useCallback(async () => {
    const [inbox, results, cfg, outbox] = await Promise.all([
      fetchTitanInbox(),
      fetchTitanResults(),
      fetchTitanConfig(),
      fetchTitanOutbox(),
    ]);
    setTitanProposals(inbox);
    setTitanResults(results);
    setTitanConfig(cfg);
    setTitanOutbox(outbox);
  }, []);

  const reloadWorkspace = useCallback(async () => {
    const [data, inbox, results, cfg, outbox] = await Promise.all([
      loadInitialWorkspace(),
      fetchTitanInbox(),
      fetchTitanResults(),
      fetchTitanConfig(),
      fetchTitanOutbox(),
    ]);
    setDatasets(data.datasets);
    setRuns(data.runs);
    setCustomStrategies(data.customStrategies);
    setSettings(data.settings);
    setTitanProposals(inbox);
    setTitanResults(results);
    setTitanConfig(cfg);
    setTitanOutbox(outbox);
    if (data.runs.length > 0) {
      setSelectedRunId((prev) => prev ?? data.runs[0].id);
    }
  }, []);

  useEffect(() => {
    void reloadWorkspace()
      .then(async () => {
        if (typeof window === 'undefined') return;
        const params = new URLSearchParams(window.location.search);
        const tabParam = params.get('tab');
        const subParam = params.get('sub');
        const proposalIdParam = params.get('proposalId');
        const titanPayloadParam = params.get('titanPayload');

        if (titanPayloadParam) {
          try {
            const parsed = JSON.parse(titanPayloadParam) as (typeof TITAN_PRESET_TEMPLATES)[number];
            if (parsed?.strategy && Array.isArray(parsed.strategy.longConditions)) {
              const saved = await submitTitanProposal(parsed);
              setTitanProposals((prev) => [saved, ...prev.filter((p) => p.id !== saved.id)]);
              setStrategiesSubTab('titan');
              setActiveTab('estrategias');
            }
          } catch {
            // ignore malformed external URL payload
          }
        } else if (proposalIdParam || tabParam === 'titan' || subParam === 'titan') {
          setStrategiesSubTab('titan');
          setActiveTab('estrategias');
        } else if (tabParam === 'estrategias') {
          setStrategiesSubTab('builder');
          setActiveTab('estrategias');
        } else if (tabParam === 'manual') {
          setActiveTab('manual');
        }
      })
      .finally(() => setLoading(false));

    const detachTitan = attachTitanBrowserListeners({
      onProposalReceived: (proposal) => {
        setTitanProposals((prev) => [proposal, ...prev.filter((p) => p.id !== proposal.id)]);
        setStrategiesSubTab('titan');
        setActiveTab('estrategias');
      },
      onSyncRequested: () => {
        const snap = workspaceSnapshotRef.current;
        void syncCatalogToTitan(snap.datasets, snap.customStrategies, snap.runs).then(() =>
          refreshTitanBridge()
        );
      },
    });

    return () => {
      detachTitan();
      workerRef.current?.terminate();
    };
  }, [reloadWorkspace]);

  // Sync Tailwind .dark class on <html>
  useEffect(() => {
    const isDark = settings.theme === 'dark';
    document.documentElement.classList.toggle('dark', isDark);
  }, [settings.theme]);

  const handleUpdateSettings = async (next: AppSettings) => {
    setSettings(next);
    await saveSettingsLocal(next);
  };

  const handleSaveDataset = async (ds: DatasetRecord) => {
    await saveDatasetLocal(ds);
    const updatedDatasets = (() => {
      const idx = datasets.findIndex((x) => x.id === ds.id);
      if (idx >= 0) {
        const copy = [...datasets];
        copy[idx] = ds;
        return copy;
      }
      return [ds, ...datasets];
    })();
    setDatasets(updatedDatasets);

    if (titanConfig.autoPushCatalog) {
      void syncCatalogToTitan(updatedDatasets, customStrategies, runs).then(() =>
        refreshTitanBridge()
      );
    }
  };

  const handleDeleteDataset = async (id: string) => {
    await deleteDatasetLocal(id);
    setDatasets((prev) => prev.filter((x) => x.id !== id));
  };

  const handleDeleteRun = async (id: string) => {
    await deleteRunLocal(id);
    setRuns((prev) => {
      const next = prev.filter((r) => r.id !== id);
      if (selectedRunId === id) {
        setSelectedRunId(next[0]?.id ?? null);
      }
      return next;
    });
  };

  const handleSaveCustomStrategy = async (strategy: CustomStrategyDefinition) => {
    const normalized = buildCustomStrategyMeta(strategy);
    await saveCustomStrategyLocal(normalized);
    setCustomStrategies((prev) => {
      const idx = prev.findIndex((s) => s.id === normalized.id || s.code === normalized.code);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = normalized;
        return copy;
      }
      return [normalized, ...prev];
    });

    if (titanConfig.autoPushStrategies) {
      void syncStrategyToTitan(normalized).then(() => refreshTitanBridge());
    }
  };

  const handleDeleteCustomStrategy = async (id: string) => {
    await deleteCustomStrategyLocal(id);
    setCustomStrategies((prev) => prev.filter((s) => s.id !== id));
  };

  const handleTestCustomStrategy = (strategy: CustomStrategyDefinition, preferredMarket?: string) => {
    setSelectedStrategyForBacktest(strategy.code);
    if (preferredMarket) {
      const dsMatch = datasets.find((d) => d.market === preferredMarket);
      setSelectedDatasetForBacktest(dsMatch?.id);
      setSelectedMarketForBacktest(preferredMarket);
    } else {
      setSelectedMarketForBacktest(undefined);
    }
    setActiveTab('nuevo');
  };

  const handleSubmitTitanProposal = async (input: (typeof TITAN_PRESET_TEMPLATES)[number]) => {
    const created = await submitTitanProposal(input);
    setTitanProposals((prev) => [created, ...prev.filter((p) => p.id !== created.id)]);
    return created;
  };

  const handleDeleteTitanProposal = async (id: string) => {
    await deleteTitanProposal(id);
    setTitanProposals((prev) => prev.filter((p) => p.id !== id));
  };

  const handleTestTitanProposal = async (proposal: TitanProposal) => {
    const prepared = buildCustomStrategyMeta({
      ...proposal.strategy,
      id: proposal.strategy.id || `titan_strat_${proposal.id}`,
      origin: 'titan',
      titanProposalId: proposal.id,
      updatedAt: new Date().toISOString(),
    });
    await handleSaveCustomStrategy(prepared);
    handleTestCustomStrategy(prepared, proposal.symbol);
  };

  const handleSaveTitanConfig = async (patch: Partial<TitanBridgeConfig>) => {
    const saved = await saveTitanConfig(patch);
    setTitanConfig(saved);
    return saved;
  };

  const handleTestTitanHandshake = async (url?: string) => {
    const res = await runTitanHandshake(url);
    await refreshTitanBridge();
    return res;
  };

  const handleFlushTitanOutbox = async () => {
    const res = await flushTitanOutbox();
    setTitanOutbox(res.events);
    return { sentCount: res.sentCount };
  };

  const handleClearTitanOutbox = async () => {
    await clearTitanOutbox();
    setTitanOutbox([]);
  };

  const handlePushCatalogToTitan = async () => {
    await syncCatalogToTitan(datasets, customStrategies, runs);
    await refreshTitanBridge();
  };

  const handleExportTitanBundle = async () => {
    const bundle = await fetchTitanBundleJson();
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `nautilab-titan-bundle-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCancelBacktest = () => {
    if (workerRef.current) {
      workerRef.current.terminate();
      workerRef.current = null;
    }
    setIsRunning(false);
    setProgressPct(0);
    setProgressStage('');
    setWorkerError('Ejecución cancelada por el usuario.');
  };

  const handleStartBacktest = (config: BacktestRequestConfig) => {
    const dataset = datasets.find((d) => d.id === config.datasetId);
    if (!dataset) {
      setWorkerError('Conjunto de datos no encontrado.');
      return;
    }

    workerRef.current?.terminate();
    setWorkerError(null);
    setIsRunning(true);
    setProgressPct(5);
    setProgressStage('Iniciando proceso aislado...');

    const worker = new Worker(new URL('./workers/backtest.worker.ts', import.meta.url), {
      type: 'module',
    });
    workerRef.current = worker;

    const attemptNumber = runs.reduce((max, r) => Math.max(max, r.attemptNumber), 0) + 1;

    worker.onmessage = async (event: MessageEvent<WorkerResponseMessage>) => {
      const msg = event.data;
      if (msg.type === 'PROGRESS') {
        setProgressPct(msg.pct);
        setProgressStage(msg.stage);
      } else if (msg.type === 'DONE') {
        worker.terminate();
        workerRef.current = null;
        setIsRunning(false);
        setProgressPct(100);
        await saveRunLocal(msg.run);
        setRuns((prev) => [msg.run, ...prev]);
        setSelectedRunId(msg.run.id);
        setActiveTab('informe');

        const stratName =
          msg.run.config.customStrategy?.name ??
          STRATEGY_DEFINITIONS[msg.run.config.strategy as BuiltInStrategyCode]?.name ??
          msg.run.config.strategy;
        const tf = dataset.timeframe || msg.run.config.customStrategy?.baseTimeframe || '15m';
        void publishBacktestResultToTitan(msg.run, stratName, tf, dataset.quality.source).then(
          () => refreshTitanBridge()
        );
      } else if (msg.type === 'ERROR') {
        worker.terminate();
        workerRef.current = null;
        setIsRunning(false);
        setWorkerError(msg.error);
      }
    };

    worker.onerror = (err) => {
      worker.terminate();
      workerRef.current = null;
      setIsRunning(false);
      setWorkerError(err.message || 'Error en el proceso aislado de backtest.');
    };

    const priorRuns: PriorRunHoldoutRef[] = runs.map((r) => ({
      id: r.id,
      strategy: r.config.strategy,
      market: r.config.market,
      startDate: r.config.startDate,
      endDate: r.config.endDate,
      runMode: r.config.runMode,
      finalTestExpectancyR: r.metrics.finalTestExpectancyR,
      syntheticData: isSyntheticOrContaminatedRun(r, datasets),
    }));

    const supportDatasets =
      config.supportDatasetIds && config.supportDatasetIds.length > 0
        ? config.supportDatasetIds
            .filter((id) => id !== dataset.id)
            .map((id) => datasets.find((d) => d.id === id))
            .filter((d): d is DatasetRecord => Boolean(d))
        : undefined;

    const req: WorkerRequestMessage = {
      type: 'START',
      dataset,
      supportDatasets,
      config,
      attemptNumber,
      priorRuns,
    };
    worker.postMessage(req);
  };

  const dark = settings.theme === 'dark';

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      {/* Strict 3-Zone Top Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur dark:border-slate-800 dark:bg-slate-900/95">
        <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-8 px-6 py-3.5">
          {/* Zone 1: Brand wordmark (single text element) */}
          <button
            type="button"
            onClick={() => setActiveTab('datos')}
            className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap shrink-0"
          >
            NautiLab
          </button>

          {/* Zone 2: Single-line primary nav links */}
          <nav className="flex items-center gap-6 overflow-x-auto text-sm font-medium">
            {(
              [
                ['datos', 'Datos'],
                ['estrategias', 'Estrategias'],
                ['nuevo', 'Nuevo backtest'],
                ['informe', 'Informe'],
                ['comparador', 'Comparador'],
                ['portabilidad', 'Portabilidad'],
                ['arquitectura', 'Arquitectura'],
                ['manual', 'Manual'],
              ] as Array<[NavTab, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`border-b-2 py-1 transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === id
                    ? 'border-teal-700 text-slate-900 dark:border-teal-400 dark:text-slate-100'
                    : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>

          {/* Zone 3: 1 primary action */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('nuevo')}
              className="rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white transition hover:bg-teal-800 whitespace-nowrap shrink-0"
            >
              Ejecutar backtest
            </button>
          </div>
        </div>
      </header>

      {/* Secondary Workspace Toolbar */}
      <div className="border-b border-slate-200/70 bg-white dark:border-slate-800/80 dark:bg-slate-950">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3 px-6 py-2 text-xs text-slate-500 dark:text-slate-400">
          <div className="flex items-center gap-2">
            <span>Datos locales en este equipo</span>
            <span aria-hidden="true">·</span>
            <span>Sin claves API</span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">{runs.length} ejecuciones guardadas</span>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => {
                setStrategiesSubTab('titan');
                setActiveTab('estrategias');
              }}
              className="font-medium text-teal-700 hover:underline dark:text-teal-400 tabular-nums whitespace-nowrap"
            >
              Titan · {titanProposals.filter((p) => p.status === 'pending').length} pendientes
            </button>
            {!isOnline && (
              <>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1 font-medium text-amber-600 dark:text-amber-400">
                  <WifiOff className="h-3.5 w-3.5" />
                  Sin conexión (operando en modo local offline)
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-3">
            {isInstallable && !isInstalled && (
              <button
                type="button"
                onClick={() => void install()}
                className="font-medium text-teal-700 hover:underline dark:text-teal-400 whitespace-nowrap"
              >
                Instalar app en Windows
              </button>
            )}
            <button
              type="button"
              aria-label="Cambiar tema claro u oscuro"
              onClick={() =>
                void handleUpdateSettings({
                  ...settings,
                  theme: dark ? 'light' : 'dark',
                })
              }
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-900 whitespace-nowrap"
            >
              {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
              {dark ? 'Claro' : 'Oscuro'}
            </button>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <main className="mx-auto max-w-[1440px] px-6 py-7">
        {loading ? (
          <div className="space-y-4">
            <div className="h-8 w-64 animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
            <div className="h-64 animate-pulse rounded-xl bg-slate-200/70 dark:bg-slate-800/70" />
          </div>
        ) : (
          <>
            {activeTab === 'datos' && (
              <DataView
                datasets={datasets}
                settings={settings}
                dark={dark}
                onSaveDataset={handleSaveDataset}
                onDeleteDataset={handleDeleteDataset}
                onUpdateSettings={handleUpdateSettings}
                onLaunchBacktestForDataset={(dsId) => {
                  setSelectedDatasetForBacktest(dsId);
                  setActiveTab('nuevo');
                }}
              />
            )}
            {activeTab === 'estrategias' && (
              <StrategiesView
                customStrategies={customStrategies}
                titanProposals={titanProposals}
                titanResults={titanResults}
                titanConfig={titanConfig}
                titanOutbox={titanOutbox}
                initialSubTab={strategiesSubTab}
                onSaveStrategy={handleSaveCustomStrategy}
                onDeleteStrategy={handleDeleteCustomStrategy}
                onTestStrategy={handleTestCustomStrategy}
                onRefreshTitan={refreshTitanBridge}
                onSubmitTitanProposal={handleSubmitTitanProposal}
                onDeleteTitanProposal={handleDeleteTitanProposal}
                onTestTitanProposal={handleTestTitanProposal}
                onSaveTitanConfig={handleSaveTitanConfig}
                onTestTitanHandshake={handleTestTitanHandshake}
                onFlushTitanOutbox={handleFlushTitanOutbox}
                onClearTitanOutbox={handleClearTitanOutbox}
                onPushCatalogToTitan={handlePushCatalogToTitan}
                onExportTitanBundle={handleExportTitanBundle}
              />
            )}
            {activeTab === 'nuevo' && (
              <NewBacktestView
                datasets={datasets}
                runs={runs}
                customStrategies={customStrategies}
                initialDatasetId={selectedDatasetForBacktest}
                initialStrategyCode={selectedStrategyForBacktest}
                initialMarket={selectedMarketForBacktest}
                isRunning={isRunning}
                progressPct={progressPct}
                progressStage={progressStage}
                errorMsg={workerError}
                onStartBacktest={handleStartBacktest}
                onCancelBacktest={handleCancelBacktest}
                onOpenStrategiesBuilder={(sub = 'builder') => {
                  setStrategiesSubTab(sub);
                  setActiveTab('estrategias');
                }}
              />
            )}
            {activeTab === 'informe' && (
              <ReportView
                runs={runs}
                selectedRunId={selectedRunId}
                datasets={datasets}
                dark={dark}
                onSelectRun={setSelectedRunId}
                onDeleteRun={handleDeleteRun}
                onGoToNewBacktest={() => setActiveTab('nuevo')}
              />
            )}
            {activeTab === 'comparador' && (
              <ComparatorView
                runs={runs}
                datasets={datasets}
                dark={dark}
                onOpenReport={(id) => {
                  setSelectedRunId(id);
                  setActiveTab('informe');
                }}
              />
            )}
            {activeTab === 'portabilidad' && (
              <PortabilityView
                datasetsCount={datasets.length}
                runsCount={runs.length}
                onWorkspaceImported={reloadWorkspace}
              />
            )}
            {activeTab === 'arquitectura' && (
              <ArchitectureView
                dark={dark}
                onNavigate={(tab) => setActiveTab(tab)}
              />
            )}
            {activeTab === 'manual' && (
              <ManualView
                dark={dark}
                onNavigate={(tab, sub) => {
                  if (sub) setStrategiesSubTab(sub);
                  setActiveTab(tab);
                }}
              />
            )}
          </>
        )}
      </main>
    </div>
  );
}
