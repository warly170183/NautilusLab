import JSZip from 'jszip';
import { buildAllInitialSeedDatasets } from '../data/seedData';
import type {
  AppSettings,
  BacktestRun,
  CustomStrategyDefinition,
  DatasetRecord,
  PortableWorkspaceBundle,
} from '../types/nautilab';

const DB_NAME = 'nautilab_local_v1';
const DB_VERSION = 2;
const STORE_DATASETS = 'datasets';
const STORE_RUNS = 'runs';
const STORE_SETTINGS = 'settings';
const STORE_CUSTOM_STRATEGIES = 'custom_strategies';

const DEFAULT_SETTINGS: AppSettings = {
  okxDomain: 'www.okx.com',
  theme: 'light',
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_DATASETS)) {
        db.createObjectStore(STORE_DATASETS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_RUNS)) {
        db.createObjectStore(STORE_RUNS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
        db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_CUSTOM_STRATEGIES)) {
        db.createObjectStore(STORE_CUSTOM_STRATEGIES, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txGetAll<T>(storeName: string): Promise<T[]> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const req = store.getAll();
        req.onsuccess = () => resolve((req.result || []) as T[]);
        req.onerror = () => reject(req.error);
      })
  );
}

function txPut<T>(storeName: string, value: T): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      })
  );
}

function txDelete(storeName: string, key: string): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      })
  );
}

function txClear(storeName: string): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      })
  );
}

export async function loadInitialWorkspace(): Promise<{
  datasets: DatasetRecord[];
  runs: BacktestRun[];
  settings: AppSettings;
  customStrategies: CustomStrategyDefinition[];
}> {
  let datasets = await txGetAll<DatasetRecord>(STORE_DATASETS);
  if (datasets.length === 0) {
    datasets = buildAllInitialSeedDatasets();
    for (const ds of datasets) {
      await txPut(STORE_DATASETS, ds);
    }
  }

  const runs = (await txGetAll<BacktestRun>(STORE_RUNS)).sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );

  const customStrategies = (await txGetAll<CustomStrategyDefinition>(STORE_CUSTOM_STRATEGIES)).sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );

  const rawSettings = await txGetAll<{ key: string; value: AppSettings }>(STORE_SETTINGS);
  const settings = rawSettings.find((r) => r.key === 'app')?.value ?? DEFAULT_SETTINGS;

  return { datasets, runs, settings, customStrategies };
}

export async function saveDatasetLocal(dataset: DatasetRecord): Promise<void> {
  await txPut(STORE_DATASETS, dataset);
}

export async function deleteDatasetLocal(id: string): Promise<void> {
  await txDelete(STORE_DATASETS, id);
}

export async function saveRunLocal(run: BacktestRun): Promise<void> {
  await txPut(STORE_RUNS, run);
}

export async function deleteRunLocal(id: string): Promise<void> {
  await txDelete(STORE_RUNS, id);
}

export async function saveCustomStrategyLocal(strategy: CustomStrategyDefinition): Promise<void> {
  await txPut(STORE_CUSTOM_STRATEGIES, strategy);
}

export async function deleteCustomStrategyLocal(id: string): Promise<void> {
  await txDelete(STORE_CUSTOM_STRATEGIES, id);
}

export async function saveSettingsLocal(settings: AppSettings): Promise<void> {
  await txPut(STORE_SETTINGS, { key: 'app', value: settings });
}

export async function exportPortableWorkspace(): Promise<PortableWorkspaceBundle> {
  const datasets = await txGetAll<DatasetRecord>(STORE_DATASETS);
  const runs = await txGetAll<BacktestRun>(STORE_RUNS);
  const customStrategies = await txGetAll<CustomStrategyDefinition>(STORE_CUSTOM_STRATEGIES);
  const rawSettings = await txGetAll<{ key: string; value: AppSettings }>(STORE_SETTINGS);
  const settings = rawSettings.find((r) => r.key === 'app')?.value ?? DEFAULT_SETTINGS;

  return {
    format: 'nautilab-workspace-v1',
    exportedAt: new Date().toISOString(),
    appVersion: '1.1.0',
    settings,
    datasets,
    runs,
    customStrategies,
  };
}

export async function importPortableWorkspace(
  bundle: PortableWorkspaceBundle,
  mode: 'merge' | 'replace' = 'merge'
): Promise<{ datasetsCount: number; runsCount: number }> {
  if (!bundle || bundle.format !== 'nautilab-workspace-v1') {
    throw new Error('Archivo no válido: se esperaba un paquete `.nautilab.json` (nautilab-workspace-v1).');
  }

  if (mode === 'replace') {
    await txClear(STORE_DATASETS);
    await txClear(STORE_RUNS);
    await txClear(STORE_CUSTOM_STRATEGIES);
  }

  for (const ds of bundle.datasets || []) {
    await txPut(STORE_DATASETS, ds);
  }
  for (const r of bundle.runs || []) {
    await txPut(STORE_RUNS, r);
  }
  for (const s of bundle.customStrategies || []) {
    await txPut(STORE_CUSTOM_STRATEGIES, s);
  }
  if (bundle.settings) {
    await saveSettingsLocal(bundle.settings);
  }

  return {
    datasetsCount: (bundle.datasets || []).length,
    runsCount: (bundle.runs || []).length,
  };
}

export async function exportCompressedWorkspaceZip(): Promise<Blob> {
  const bundle = await exportPortableWorkspace();
  const zip = new JSZip();
  zip.file('workspace.nautilab.json', JSON.stringify(bundle));
  return zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}

export async function importPortableWorkspaceFile(
  file: File,
  mode: 'merge' | 'replace' = 'merge'
): Promise<{ datasetsCount: number; runsCount: number }> {
  const lower = file.name.toLowerCase();
  let jsonText = '';

  if (lower.endsWith('.zip')) {
    const buf = await file.arrayBuffer();
    const zip = await JSZip.loadAsync(buf);
    const jsonEntry = Object.values(zip.files).find((f) => !f.dir && f.name.endsWith('.json'));
    if (!jsonEntry) {
      throw new Error('El paquete .zip no contiene un archivo workspace.nautilab.json.');
    }
    jsonText = await jsonEntry.async('string');
  } else if (lower.endsWith('.gz')) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('Navegador sin soporte para .gz.');
    }
    const stream = file.stream().pipeThrough(new DecompressionStream('gzip'));
    jsonText = await new Response(stream).text();
  } else {
    jsonText = await file.text();
  }

  const bundle = JSON.parse(jsonText) as PortableWorkspaceBundle;
  return importPortableWorkspace(bundle, mode);
}

export async function estimateStorageBytes(): Promise<{ usedBytes: number; quotaBytes: number }> {
  if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    const est = await navigator.storage.estimate();
    return {
      usedBytes: est.usage ?? 0,
      quotaBytes: est.quota ?? 0,
    };
  }
  return { usedBytes: 0, quotaBytes: 0 };
}
