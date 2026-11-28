import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileUp,
  FlaskConical,
  FolderArchive,
  HardDriveDownload,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import {
  auditDataQuality,
  computeSha256Hex,
  parseFundingCsv,
  parseHistoricalFile,
} from '../../data/csvParser';
import { OKX_MARKETS } from '../../data/markets';
import {
  deleteLocalSavedFile,
  downloadFiveYearHistory,
  fetchOkxSwapMarkets,
  listLocalSavedFiles,
  loadLocalSavedFile,
  normalizeSwapSymbol,
  saveDatasetToLocalFile,
  syncMarketFromOkx,
  type FiveYearProgress,
  type LocalSavedFileInfo,
} from '../../data/okxSync';
import { runIntegrityTestSuite } from '../../engine/integrityTests';
import type {
  AppSettings,
  DatasetRecord,
  InstrumentSpec,
  IntegrityTestResult,
  MarketId,
} from '../../types/nautilab';
import { RealtimeIndicatorSimulator } from '../charts/RealtimeIndicatorSimulator';

interface Props {
  datasets: DatasetRecord[];
  settings: AppSettings;
  dark: boolean;
  onSaveDataset: (ds: DatasetRecord) => Promise<void>;
  onDeleteDataset: (id: string) => Promise<void>;
  onUpdateSettings: (s: AppSettings) => Promise<void>;
  onLaunchBacktestForDataset: (datasetId: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function DataView({
  datasets,
  settings,
  dark,
  onSaveDataset,
  onDeleteDataset,
  onUpdateSettings,
  onLaunchBacktestForDataset,
}: Props) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fundingInputRef = useRef<HTMLInputElement>(null);
  const fiveYearAbortRef = useRef<AbortController | null>(null);

  const [importMarket, setImportMarket] = useState<string>('BTC-USDT-SWAP');
  const [attachNeutralFunding, setAttachNeutralFunding] = useState<boolean>(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [fundingTargetId, setFundingTargetId] = useState<string | null>(null);
  const [previewDatasetId, setPreviewDatasetId] = useState<string>(
    datasets[0]?.id ?? ''
  );
  const [isDragging, setIsDragging] = useState(false);
  const [testResults, setTestResults] = useState<IntegrityTestResult[] | null>(null);

  // 5-year historical download & local-data folder state
  const [availableOkxMarkets, setAvailableOkxMarkets] = useState<InstrumentSpec[]>(OKX_MARKETS);
  const [fiveYearMarket, setFiveYearMarket] = useState<string>(
    datasets[0]?.market ?? 'BTC-USDT-SWAP'
  );
  const [fiveYearBar, setFiveYearBar] = useState<'1H' | '4H' | '15m'>('1H');
  const [fillMissingFunding5y, setFillMissingFunding5y] = useState<boolean>(true);
  const [downloading5y, setDownloading5y] = useState<boolean>(false);
  const [progress5y, setProgress5y] = useState<FiveYearProgress | null>(null);
  const [localFiles, setLocalFiles] = useState<LocalSavedFileInfo[]>([]);
  const [loadingLocalFiles, setLoadingLocalFiles] = useState<boolean>(false);
  const [savingToFileId, setSavingToFileId] = useState<string | null>(null);
  const [loadingFilename, setLoadingFilename] = useState<string | null>(null);

  const previewDataset = useMemo(
    () => datasets.find((d) => d.id === previewDatasetId) ?? datasets[0],
    [datasets, previewDatasetId]
  );

  const refreshLocalFiles = useCallback(async () => {
    setLoadingLocalFiles(true);
    try {
      const files = await listLocalSavedFiles();
      setLocalFiles(files);
    } catch {
      // keep silent if offline / static mode
    } finally {
      setLoadingLocalFiles(false);
    }
  }, []);

  useEffect(() => {
    void refreshLocalFiles();
  }, [refreshLocalFiles]);

  useEffect(() => {
    let active = true;
    void fetchOkxSwapMarkets(settings.okxDomain).then((list) => {
      if (active && list.length > 0) setAvailableOkxMarkets(list);
    });
    return () => {
      active = false;
    };
  }, [settings.okxDomain]);

  // Keep 5-year asset selector aligned when user picks another analyzed dataset
  useEffect(() => {
    if (!downloading5y && previewDataset?.market) {
      setFiveYearMarket(previewDataset.market);
    }
  }, [previewDataset?.market, downloading5y]);

  const handleDownload5Years = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    const normalizedMarket = normalizeSwapSymbol(fiveYearMarket);
    setFiveYearMarket(normalizedMarket);

    const controller = new AbortController();
    fiveYearAbortRef.current = controller;
    setDownloading5y(true);
    setProgress5y({
      phase: 'init',
      pct: 1,
      bars: 0,
      fundingPoints: 0,
      message: `Iniciando descarga histórica de 5 años para ${normalizedMarket} (${fiveYearBar})...`,
    });

    try {
      const { dataset, file, summary } = await downloadFiveYearHistory({
        marketId: normalizedMarket,
        bar: fiveYearBar,
        years: 5,
        domain: settings.okxDomain,
        fillMissingFunding: fillMissingFunding5y,
        signal: controller.signal,
        onProgress: (p) => setProgress5y(p),
      });

      await onSaveDataset(dataset);
      setPreviewDatasetId(dataset.id);
      await refreshLocalFiles();

      const backfillNote =
        summary.backfilledFundingPoints > 0
          ? ` (${summary.backfilledFundingPoints.toLocaleString('es-ES')} tramos anteriores a archivo ZIP completados con 0,01%)`
          : summary.fundingBlocked
          ? ` (auditoría: faltan ${summary.missingFundingIntervals} intervalos 8h sin ZIP oficial)`
          : '';

      setStatusMsg(
        `Histórico de 5 años guardado en ${file.relativePath} (${formatBytes(
          file.sizeBytes
        )}) y cargado en el catálogo: ${summary.totalBars.toLocaleString('es-ES')} velas (${
          summary.timeframe
        }) · ${summary.fundingPoints.toLocaleString('es-ES')} reg. funding${backfillNote}.`
      );
    } catch (err) {
      if (controller.signal.aborted) {
        setStatusMsg('Descarga histórica de 5 años cancelada.');
      } else {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : 'No se pudo completar la descarga histórica de 5 años desde OKX.'
        );
      }
    } finally {
      fiveYearAbortRef.current = null;
      setDownloading5y(false);
      setProgress5y(null);
    }
  };

  const handleSaveDatasetLocalFile = async (ds: DatasetRecord) => {
    setErrorMsg(null);
    setSavingToFileId(ds.id);
    try {
      const file = await saveDatasetToLocalFile(ds);
      await refreshLocalFiles();
      setStatusMsg(
        `Dataset guardado en archivo local dentro de la app: ${file.relativePath} (${formatBytes(
          file.sizeBytes
        )}).`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error al guardar archivo local.');
    } finally {
      setSavingToFileId(null);
    }
  };

  const handleLoadFromLocalFile = async (filename: string) => {
    setErrorMsg(null);
    setLoadingFilename(filename);
    try {
      const ds = await loadLocalSavedFile(filename);
      await onSaveDataset(ds);
      setPreviewDatasetId(ds.id);
      setStatusMsg(
        `Archivo local-data/${filename} cargado en el catálogo: ${ds.candles.length.toLocaleString(
          'es-ES'
        )} velas (${ds.timeframe}).`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error al cargar archivo local.');
    } finally {
      setLoadingFilename(null);
    }
  };

  const handleDeleteLocalFile = async (filename: string) => {
    setErrorMsg(null);
    try {
      await deleteLocalSavedFile(filename);
      await refreshLocalFiles();
      setStatusMsg(`Archivo local-data/${filename} eliminado de la app.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error al eliminar archivo local.');
    }
  };

  const handleFileImport = async (file: File) => {
    setErrorMsg(null);
    setStatusMsg(`Analizando ${file.name}...`);
    try {
      const ds = await parseHistoricalFile(
        file,
        importMarket,
        attachNeutralFunding
      );
      await onSaveDataset(ds);
      setPreviewDatasetId(ds.id);
      setStatusMsg(
        `Importado ${ds.label}: ${ds.candles.length.toLocaleString('es-ES')} velas (${ds.timeframe}).`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error al importar archivo.');
      setStatusMsg(null);
    }
  };

  const handleFillDatasetMissingFunding = async (target: DatasetRecord) => {
    if (target.candles.length < 2) return;
    setErrorMsg(null);
    try {
      const fMap = new Map<number, number>();
      for (const f of target.funding) fMap.set(f.time, f.rate);
      const startSlot = Math.ceil(target.candles[0].time / 28800) * 28800;
      const endSlot = target.candles[target.candles.length - 1].time;
      const existingTimes = Array.from(fMap.keys()).sort((a, b) => a - b);
      let ptr = 0;
      let added = 0;
      for (let slot = startSlot; slot <= endSlot; slot += 28800) {
        while (ptr < existingTimes.length && existingTimes[ptr] < slot - 14400) ptr++;
        const hasMatch =
          ptr < existingTimes.length && Math.abs(existingTimes[ptr] - slot) <= 14400;
        if (!hasMatch) {
          fMap.set(slot, 0.0001);
          added++;
        }
      }
      const merged = Array.from(fMap.entries())
        .map(([time, rate]) => ({ time, rate }))
        .sort((a, b) => a.time - b.time);

      const sha = await computeSha256Hex(
        `${target.market}:${target.candles.length}:${merged.length}`
      );
      const quality = auditDataQuality(
        target.candles,
        merged,
        target.timeframe,
        target.quality.source,
        sha,
        target.quality.duplicatesRemoved,
        target.quality.incoherentBars
      );

      const updated: DatasetRecord = {
        ...target,
        funding: merged,
        quality,
        updatedAt: new Date().toISOString(),
      };
      await onSaveDataset(updated);
      setStatusMsg(
        `Funding completado en ${target.market}: +${added.toLocaleString(
          'es-ES'
        )} tramos 8h (0,01%) · ${merged.length.toLocaleString('es-ES')} liquidaciones totales.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'No se pudo completar el funding.');
    }
  };

  const handleAttachFundingFile = async (file: File) => {
    if (!fundingTargetId) return;
    const target = datasets.find((d) => d.id === fundingTargetId);
    if (!target) return;
    setErrorMsg(null);
    try {
      const text = await file.text();
      const pts = parseFundingCsv(text, target.market);
      const map = new Map<number, number>();
      for (const f of target.funding) map.set(f.time, f.rate);
      for (const f of pts) map.set(f.time, f.rate);
      const merged = Array.from(map.entries())
        .map(([time, rate]) => ({ time, rate }))
        .sort((a, b) => a.time - b.time);

      const sha = await computeSha256Hex(
        `${target.market}:${target.candles.length}:${merged.length}`
      );
      const quality = auditDataQuality(
        target.candles,
        merged,
        target.timeframe,
        target.quality.source,
        sha,
        target.quality.duplicatesRemoved,
        target.quality.incoherentBars
      );

      const updated: DatasetRecord = {
        ...target,
        funding: merged,
        quality,
        updatedAt: new Date().toISOString(),
      };
      await onSaveDataset(updated);
      setStatusMsg(`Funding adjuntado a ${target.market}: ${merged.length} liquidaciones.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error al leer archivo de funding.');
    } finally {
      setFundingTargetId(null);
    }
  };

  const handleSyncOkx = async (market: MarketId | string) => {
    setErrorMsg(null);
    setSyncingId(market);
    try {
      const existing = datasets.find((d) => d.market === market);
      const updated = await syncMarketFromOkx(existing, market, settings.okxDomain, (msg) =>
        setStatusMsg(msg)
      );
      await onSaveDataset(updated);
      setPreviewDatasetId(updated.id);
      setStatusMsg(
        `Sincronización OKX completada para ${market}: ${updated.candles.length.toLocaleString('es-ES')} velas cerradas.`
      );
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Sin conexión o API OKX no accesible. NautiLab sigue operando 100% offline con tus datos locales.'
      );
      setStatusMsg(null);
    } finally {
      setSyncingId(null);
    }
  };

  return (
    <div className="space-y-8">
      {/* Header & Import Controls */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Datos históricos locales y auditoría de calidad
          </h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Almacenamiento 100% en este PC (IndexedDB + carpeta <span className="font-mono">local-data/</span>). Solo velas cerradas en UTC y verificación obligatoria de funding.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
            <label htmlFor="okx-domain">Dominio OKX:</label>
            <select
              id="okx-domain"
              value={settings.okxDomain}
              onChange={(e) =>
                onUpdateSettings({
                  ...settings,
                  okxDomain: e.target.value as 'www.okx.com' | 'my.okx.com',
                })
              }
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-mono text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            >
              <option value="www.okx.com">www.okx.com (Global)</option>
              <option value="my.okx.com">my.okx.com (Europa)</option>
            </select>
          </div>
        </div>
      </div>

      {/* Import Dropzone Bar */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          const file = e.dataTransfer.files?.[0];
          if (file) void handleFileImport(file);
        }}
        className={`rounded-xl border p-5 transition-colors ${
          isDragging
            ? 'border-teal-600 bg-teal-50/50 dark:border-teal-500 dark:bg-teal-950/20'
            : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'
        }`}
      >
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Importar histórico propio (CSV / JSON / ZIP / GZ)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Arrastra archivos aquí o selecciona desde disco. Empareja automáticamente velas y CSVs de funding dentro de archivos `.zip` de OKX.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <select
              aria-label="Mercado destino"
              value={importMarket}
              onChange={(e) => setImportMarket(e.target.value)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-mono text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
            >
              {availableOkxMarkets.map((m) => (
                <option key={m.instId} value={m.instId}>
                  {m.instId} (ctVal {m.ctVal})
                </option>
              ))}
            </select>

            <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
              <input
                type="checkbox"
                checked={attachNeutralFunding}
                onChange={(e) => setAttachNeutralFunding(e.target.checked)}
                className="rounded border-slate-300 accent-teal-700"
              />
              <span>Incluir funding base (0.01%) si el CSV no trae columna</span>
            </label>

            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,.json,.txt,.zip,.gz"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleFileImport(file);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-2 rounded-lg bg-teal-700 px-4 py-2 text-xs font-medium text-white transition hover:bg-teal-800 whitespace-nowrap shrink-0"
            >
              <FileUp className="h-4 w-4" />
              Importar archivo
            </button>
          </div>
        </div>

        <input
          ref={fundingInputRef}
          type="file"
          accept=".csv,.txt"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void handleAttachFundingFile(file);
            e.target.value = '';
          }}
        />

        {statusMsg && (
          <div className="mt-3 flex items-center gap-2 text-xs text-teal-700 dark:text-teal-400">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{statusMsg}</span>
          </div>
        )}
        {errorMsg && (
          <div className="mt-3 flex items-center gap-2 text-xs text-red-600 dark:text-red-400">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
      </div>

      {/* 5-Year OKX Historical Downloader -> Local File inside the App */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="space-y-1">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
              <HardDriveDownload className="h-4 w-4 text-teal-700 dark:text-teal-400" />
              Descargar histórico de 5 años del activo analizado (OKX Pública)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Descarga velas cerradas UTC de los últimos 5 años y funding histórico oficial sin API keys, y guarda el archivo comprimido dentro de <span className="font-mono">local-data/</span> y del catálogo local.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative">
              <input
                type="text"
                aria-label="Activo cripto para descarga de 5 años"
                list="okx-swap-markets-datalist"
                disabled={downloading5y}
                value={fiveYearMarket}
                onChange={(e) => setFiveYearMarket(e.target.value.toUpperCase())}
                onBlur={(e) => setFiveYearMarket(normalizeSwapSymbol(e.target.value))}
                placeholder="Ej. BTC-USDT-SWAP o ADA"
                className="w-52 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-mono text-slate-800 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
              />
              <datalist id="okx-swap-markets-datalist">
                {availableOkxMarkets.map((m) => (
                  <option key={m.instId} value={m.instId}>
                    {m.baseSymbol} · Alta {m.listingDate}
                  </option>
                ))}
              </datalist>
            </div>

            <select
              aria-label="Temporalidad histórica"
              disabled={downloading5y}
              value={fiveYearBar}
              onChange={(e) => setFiveYearBar(e.target.value as '1H' | '4H' | '15m')}
              className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-mono text-slate-800 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
            >
              <option value="1H">1H · 5 años (~43.8k velas)</option>
              <option value="4H">4H · 5 años (~10.9k velas)</option>
              <option value="15m">15m · 5 años (~175k velas)</option>
            </select>

            {downloading5y ? (
              <button
                type="button"
                onClick={() => fiveYearAbortRef.current?.abort()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 bg-red-50 px-3.5 py-2 text-xs font-medium text-red-700 hover:bg-red-100 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300 whitespace-nowrap shrink-0"
              >
                <X className="h-4 w-4" />
                Cancelar
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleDownload5Years()}
                className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition hover:bg-slate-800 dark:bg-teal-700 dark:hover:bg-teal-600 whitespace-nowrap shrink-0"
              >
                <HardDriveDownload className="h-4 w-4" />
                Descargar 5 años y guardar en local
              </button>
            )}
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300">
          <label className="inline-flex items-center gap-2">
            <input
              type="checkbox"
              disabled={downloading5y}
              checked={fillMissingFunding5y}
              onChange={(e) => setFillMissingFunding5y(e.target.checked)}
              className="rounded border-slate-300 accent-teal-700"
            />
            <span>
              Completar con funding base (0,01% / 8h) los tramos sin archivo ZIP oficial de OKX (p.ej. anteriores a 2022-01)
            </span>
          </label>
          <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
            {availableOkxMarkets.length.toLocaleString('es-ES')} pares SWAP disponibles · escribe cualquier ticker (ej. ADA, DOGE, AVAX)
          </span>
        </div>

        {progress5y && (
          <div className="mt-4 space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/60">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="flex items-center gap-2 font-medium text-slate-800 dark:text-slate-200">
                <RefreshCw className="h-3.5 w-3.5 animate-spin text-teal-700 dark:text-teal-400" />
                {progress5y.message}
              </span>
              <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400">
                {progress5y.pct}% · {progress5y.bars.toLocaleString('es-ES')} velas
                {progress5y.oldestIso ? ` · desde ${progress5y.oldestIso}` : ''}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
              <div
                className="h-full bg-teal-700 transition-all duration-200 dark:bg-teal-500"
                style={{ width: `${Math.min(100, Math.max(2, progress5y.pct))}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Datasets Coverage & Quality Audit Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Catálogo local de mercados ({datasets.length})
          </h2>
          <span className="text-xs text-slate-500 dark:text-slate-400">
            Alta de contrato aplicada · Ficha actual sobre histórico
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
                <th className="px-4 py-2.5 font-medium">Instrumento y origen</th>
                <th className="px-4 py-2.5 font-medium">Rango UTC</th>
                <th className="px-4 py-2.5 text-right font-medium">Velas</th>
                <th className="px-4 py-2.5 text-right font-medium">Huecos / Dup.</th>
                <th className="px-4 py-2.5 font-medium">Estado funding</th>
                <th className="px-4 py-2.5 font-medium">Hash</th>
                <th className="px-4 py-2.5 text-right font-medium">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {datasets.map((ds) => {
                const startStr = new Date(ds.startTime * 1000).toISOString().slice(0, 10);
                const endStr = new Date(ds.endTime * 1000).toISOString().slice(0, 10);
                const isSelected = previewDataset?.id === ds.id;

                return (
                  <tr
                    key={ds.id}
                    className={`transition-colors hover:bg-slate-50/80 dark:hover:bg-slate-800/40 ${
                      isSelected ? 'bg-teal-50/40 dark:bg-teal-950/20' : ''
                    }`}
                  >
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-900 dark:text-slate-100">
                        {ds.market}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        {ds.quality.source} · {ds.timeframe} · ctVal {ds.spec.ctVal}
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-700 dark:text-slate-300">
                      <div>{startStr} → {endStr}</div>
                      <div className="text-[11px] text-slate-400">Alta OKX: {ds.spec.listingDate}</div>
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-slate-800 dark:text-slate-200">
                      {ds.candles.length.toLocaleString('es-ES')}
                    </td>
                    <td className="px-4 py-3 text-right font-mono">
                      <span className={ds.quality.gaps > 0 ? 'text-amber-600' : 'text-slate-600 dark:text-slate-400'}>
                        {ds.quality.gaps} / {ds.quality.duplicatesRemoved}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      {ds.quality.fundingBlocked ? (
                        <div className="space-y-1">
                          <span
                            title={ds.quality.blockReason}
                            className="inline-flex items-center gap-1 font-medium text-red-600 dark:text-red-400"
                          >
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                            {ds.quality.fundingPoints === 0
                              ? 'Bloqueado (sin funding)'
                              : `Incompleto (faltan ${ds.quality.missingFundingIntervals.toLocaleString('es-ES')} tramos · ${ds.quality.fundingPoints.toLocaleString('es-ES')} reg.)`}
                          </span>
                          <div className="flex flex-wrap items-center gap-2.5">
                            <button
                              type="button"
                              onClick={() => {
                                setFundingTargetId(ds.id);
                                fundingInputRef.current?.click();
                              }}
                              className="text-[11px] text-teal-700 underline hover:text-teal-800 dark:text-teal-400"
                            >
                              Adjuntar CSV de funding
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleFillDatasetMissingFunding(ds)}
                              className="text-[11px] text-slate-600 underline hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-100"
                            >
                              Completar huecos (0,01%)
                            </button>
                          </div>
                        </div>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-mono">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          {ds.quality.fundingPoints.toLocaleString('es-ES')} reg. (completo)
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      {ds.quality.sha256.slice(0, 10)}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setPreviewDatasetId(ds.id)}
                          title="Simular indicadores en tiempo real"
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
                        >
                          <SlidersHorizontal className="h-3 w-3" />
                          Simular
                        </button>
                        <button
                          type="button"
                          onClick={() => onLaunchBacktestForDataset(ds.id)}
                          className="rounded-md bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-slate-800 dark:bg-teal-700 dark:hover:bg-teal-600 whitespace-nowrap"
                        >
                          Probar
                        </button>
                        <button
                          type="button"
                          disabled={syncingId === ds.market}
                          onClick={() => void handleSyncOkx(ds.market)}
                          title="Actualizar desde API pública de OKX"
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 p-1 text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                        >
                          {syncingId === ds.market ? (
                            <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Download className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={savingToFileId === ds.id}
                          onClick={() => void handleSaveDatasetLocalFile(ds)}
                          title="Guardar copia comprimida en carpeta local-data/"
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 p-1 text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                        >
                          {savingToFileId === ds.id ? (
                            <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Save className="h-3.5 w-3.5" />
                          )}
                        </button>
                        {!ds.id.startsWith('seed_') && (
                          <button
                            type="button"
                            onClick={() => void onDeleteDataset(ds.id)}
                            title="Eliminar conjunto importado"
                            className="rounded-md border border-slate-200 p-1 text-red-600 hover:bg-red-50 dark:border-slate-700 dark:hover:bg-red-950/40"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Saved Local Files inside the App (local-data/) */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
          <div>
            <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
              <FolderArchive className="h-4 w-4 text-teal-700 dark:text-teal-400" />
              Archivos locales guardados dentro de la app (<span className="font-mono">local-data/</span>)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Ficheros comprimidos en disco listos para recargar sin conexión o transportar junto a la carpeta de la aplicación.
            </p>
          </div>
          <button
            type="button"
            disabled={loadingLocalFiles}
            onClick={() => void refreshLocalFiles()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingLocalFiles ? 'animate-spin' : ''}`} />
            Actualizar lista
          </button>
        </div>

        {localFiles.length === 0 ? (
          <div className="px-5 py-6 text-xs text-slate-500 dark:text-slate-400">
            No hay archivos guardados todavía en <span className="font-mono">local-data/</span>. Usa el descargador de 5 años o el botón Guardar (<Save className="inline h-3.5 w-3.5" />) en cualquier mercado del catálogo.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
                  <th className="px-4 py-2.5 font-medium">Archivo local</th>
                  <th className="px-4 py-2.5 font-medium">Mercado / TF</th>
                  <th className="px-4 py-2.5 font-medium">Rango UTC</th>
                  <th className="px-4 py-2.5 text-right font-medium">Velas / Funding</th>
                  <th className="px-4 py-2.5 text-right font-medium">Tamaño</th>
                  <th className="px-4 py-2.5 text-right font-medium">Acciones</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {localFiles.map((f) => {
                  const startStr = f.startTime ? new Date(f.startTime * 1000).toISOString().slice(0, 10) : '—';
                  const endStr = f.endTime ? new Date(f.endTime * 1000).toISOString().slice(0, 10) : '—';
                  return (
                    <tr key={f.filename} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3 font-mono text-[11px] text-slate-800 dark:text-slate-200">
                        {f.relativePath}
                      </td>
                      <td className="px-4 py-3">
                        <span className="font-medium text-slate-900 dark:text-slate-100">{f.market}</span>{' '}
                        <span className="font-mono text-[11px] text-slate-500">· {f.timeframe}</span>
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-600 dark:text-slate-300">
                        {startStr} → {endStr}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                        {f.totalBars.toLocaleString('es-ES')} / {f.fundingPoints.toLocaleString('es-ES')}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                        {formatBytes(f.sizeBytes)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            disabled={loadingFilename === f.filename}
                            onClick={() => void handleLoadFromLocalFile(f.filename)}
                            className="rounded-md bg-teal-700 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-teal-800 disabled:opacity-50 whitespace-nowrap"
                          >
                            {loadingFilename === f.filename ? 'Cargando...' : 'Cargar al catálogo'}
                          </button>
                          <a
                            href={`/api/local-data/file/${encodeURIComponent(f.filename)}?raw=1`}
                            download={f.filename}
                            title="Descargar archivo .json.gz a tu equipo"
                            className="inline-flex items-center rounded-md border border-slate-200 p-1 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                          >
                            <Download className="h-3.5 w-3.5" />
                          </a>
                          <button
                            type="button"
                            onClick={() => void handleDeleteLocalFile(f.filename)}
                            title="Eliminar archivo de local-data/"
                            className="rounded-md border border-slate-200 p-1 text-red-600 hover:bg-red-50 dark:border-slate-700 dark:hover:bg-red-950/40"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Real-Time Indicator Simulator Sandbox on Selected Dataset */}
      {previewDataset && (
        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Simulador de indicadores técnicos en tiempo real · {previewDataset.market}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Reproduce vela a vela sin mirar al futuro y ajusta parámetros de EMA, Bollinger, Keltner, Supertrend, RSI, MACD, Estocástico y pivotes SMC.
              </p>
            </div>
          </div>
          <RealtimeIndicatorSimulator candles={previewDataset.candles} dark={dark} />
        </div>
      )}

      {/* Integrity & Golden Test Suite */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Suite de integridad causal y casos dorados
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Verifica en local la invariancia del filtro HMM sin mirar al futuro, agregación 15m → 4h, pivotes SMC a 2 velas, bloqueo sin funding y señales sintéticas.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setTestResults(runIntegrityTestSuite())}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs font-medium text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 whitespace-nowrap"
          >
            <FlaskConical className="h-4 w-4 text-teal-700 dark:text-teal-400" />
            Ejecutar pruebas de integridad
          </button>
        </div>

        {testResults && (
          <div className="mt-4 overflow-x-auto border-t border-slate-100 pt-3 dark:border-slate-800">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                  <th className="py-1.5 pr-3 font-medium">Prueba</th>
                  <th className="py-1.5 pr-3 font-medium">Módulo</th>
                  <th className="py-1.5 pr-3 font-medium">Detalle</th>
                  <th className="py-1.5 pr-3 text-right font-medium">Tiempo</th>
                  <th className="py-1.5 text-right font-medium">Estado</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {testResults.map((t) => (
                  <tr key={t.id}>
                    <td className="py-2 pr-3 font-medium text-slate-900 dark:text-slate-100">{t.name}</td>
                    <td className="py-2 pr-3 text-slate-500">{t.category}</td>
                    <td className="py-2 pr-3 text-slate-600 dark:text-slate-300">{t.detail}</td>
                    <td className="py-2 pr-3 text-right font-mono text-slate-500">{t.durationMs} ms</td>
                    <td className="py-2 text-right font-medium">
                      <span className={t.passed ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600'}>
                        {t.passed ? 'Pasa' : 'Falla'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
