import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  FileArchive,
  FileUp,
  HardDrive,
  Laptop,
  ShieldCheck,
} from 'lucide-react';
import { usePWAInstall } from '../../hooks/usePWAInstall';
import {
  estimateStorageBytes,
  exportCompressedWorkspaceZip,
  exportPortableWorkspace,
  importPortableWorkspaceFile,
} from '../../storage/localDb';

interface Props {
  datasetsCount: number;
  runsCount: number;
  onWorkspaceImported: () => Promise<void>;
}

export function PortabilityView({ datasetsCount, runsCount, onWorkspaceImported }: Props) {
  const { isInstallable, isInstalled, install } = usePWAInstall();
  const importRef = useRef<HTMLInputElement>(null);

  const [storageStats, setStorageStats] = useState<{ usedBytes: number; quotaBytes: number }>({
    usedBytes: 0,
    quotaBytes: 0,
  });
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    void estimateStorageBytes().then(setStorageStats);
  }, [datasetsCount, runsCount]);

  const runtimeEnvironment = useMemo(() => {
    if (typeof window === 'undefined') return 'Entorno local';
    const ua = window.navigator.userAgent || '';
    if (ua.includes('Electron')) return 'Aplicación de escritorio Windows (Electron)';
    if (isInstalled || window.matchMedia?.('(display-mode: standalone)').matches) {
      return 'PWA instalada en ventana independiente';
    }
    return ua.includes('Windows') ? 'Navegador Windows (local)' : 'Navegador local';
  }, [isInstalled]);

  const handleExportCompressedZip = async () => {
    setErrorMsg(null);
    setStatusMsg('Comprimiendo históricos y resultados (.nautilab.zip)...');
    try {
      const zipBlob = await exportCompressedWorkspaceZip();
      const url = URL.createObjectURL(zipBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `NautiLab-Backup-${new Date().toISOString().slice(0, 10)}.nautilab.zip`;
      a.click();
      URL.revokeObjectURL(url);
      setStatusMsg(
        `Copia comprimida exportada (${(zipBlob.size / (1024 * 1024)).toFixed(2)} MB). Lista para mover entre PCs.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error al comprimir workspace.');
      setStatusMsg(null);
    }
  };

  const handleExportWorkspace = async () => {
    setErrorMsg(null);
    setStatusMsg('Empaquetando históricos, ejecuciones y configuración local...');
    try {
      const bundle = await exportPortableWorkspace();
      const json = JSON.stringify(bundle);
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `NautiLab-Backup-${new Date().toISOString().slice(0, 10)}.nautilab.json`;
      a.click();
      URL.revokeObjectURL(url);
      setStatusMsg(
        `Copia portable exportada (${(blob.size / (1024 * 1024)).toFixed(2)} MB). Muévela a cualquier PC con Windows.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error al exportar workspace.');
      setStatusMsg(null);
    }
  };

  const handleImportWorkspace = async (file: File) => {
    setErrorMsg(null);
    setStatusMsg(`Restaurando ${file.name}...`);
    try {
      const res = await importPortableWorkspaceFile(file, importMode);
      await onWorkspaceImported();
      setStatusMsg(
        `Workspace restaurado en local: ${res.datasetsCount} conjuntos de datos y ${res.runsCount} ejecuciones.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Archivo portable no válido.');
      setStatusMsg(null);
    }
  };

  const handleDownloadWindowsBat = () => {
    const batContent = [
      '@echo off',
      'title NautiLab - Backtesting Cuantitativo Local',
      'cd /d "%~dp0"',
      'set HOST=127.0.0.1',
      'set PORT=3000',
      'set NODE_ENV=production',
      'echo Iniciando NautiLab en http://127.0.0.1:3000 (100%% local y offline)...',
      'start "" "http://127.0.0.1:3000"',
      'node server.ts',
      'pause',
    ].join('\r\n');
    const blob = new Blob([batContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'Iniciar_NautiLab.bat';
    a.click();
    URL.revokeObjectURL(url);
  };

  const usedMb = (storageStats.usedBytes / (1024 * 1024)).toFixed(2);

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
          Privacidad offline, portabilidad entre PCs y Windows
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Todos tus datos históricos, estrategias y resultados se guardan exclusivamente en este equipo (IndexedDB + caché local). Cero claves de API, cero telemetría externa.
        </p>
      </div>

      {/* Local Storage Summary */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
            <HardDrive className="h-4 w-4 text-teal-700 dark:text-teal-400" />
            <span>Almacenamiento local en este PC</span>
          </div>
          <div className="mt-4 space-y-2 text-xs text-slate-600 dark:text-slate-400 font-mono">
            <div className="flex justify-between">
              <span>Históricos almacenados:</span>
              <span className="font-semibold text-slate-900 dark:text-slate-100">{datasetsCount}</span>
            </div>
            <div className="flex justify-between">
              <span>Ejecuciones guardadas:</span>
              <span className="font-semibold text-slate-900 dark:text-slate-100">{runsCount}</span>
            </div>
            <div className="flex justify-between">
              <span>Espacio usado IndexedDB:</span>
              <span className="font-semibold text-slate-900 dark:text-slate-100">{usedMb} MB</span>
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
            <ShieldCheck className="h-4 w-4 text-teal-700 dark:text-teal-400" />
            <span>Privacidad y ejecución offline</span>
          </div>
          <ul className="mt-3 space-y-1.5 text-xs text-slate-600 dark:text-slate-400 list-disc pl-4">
            <li>El motor de backtesting e indicadores corre en tu procesador local mediante Web Workers.</li>
            <li>Funciona completamente sin internet gracias al Service Worker PWA offline y almacenamiento local.</li>
            <li>No solicita claves de API ni envía órdenes reales o demo.</li>
          </ul>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
            <Laptop className="h-4 w-4 text-teal-700 dark:text-teal-400" />
            <span>Aplicación independiente Windows</span>
          </div>
          <p className="mt-2 text-xs text-slate-600 dark:text-slate-400">
            Instala NautiLab como ventana independiente de escritorio en Windows (Edge/Chrome) o compila el ejecutable autocontenido <code className="font-mono">.exe</code>.
          </p>
          <div className="mt-2 text-[11px] font-mono text-teal-700 dark:text-teal-400">
            Entorno detectado: {runtimeEnvironment}
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            {isInstallable && !isInstalled && (
              <button
                type="button"
                onClick={() => void install()}
                className="rounded-lg bg-teal-700 px-3 py-2 text-xs font-medium text-white hover:bg-teal-800"
              >
                Instalar app offline en Windows
              </button>
            )}
            {isInstalled && (
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 className="h-4 w-4" />
                Ejecutándose en modo aplicación independiente
              </span>
            )}
            <button
              type="button"
              onClick={handleDownloadWindowsBat}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Download className="h-3.5 w-3.5" />
              Descargar Iniciar_NautiLab.bat
            </button>
          </div>
        </div>
      </div>

      {/* Cross-PC Portable Workspace Export / Import */}
      <div className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
          Portabilidad completa entre ordenadores (`.nautilab.zip` / `.nautilab.json`)
        </h2>
        <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
          Exporta todo tu entorno (históricos de velas, funding, ejecuciones, métricas e historial de intentos) a un único fichero portable comprimido para moverlo por USB a otro PC Windows.
        </p>

        <div className="mt-5 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void handleExportCompressedZip()}
            className="inline-flex items-center gap-2 rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800"
          >
            <FileArchive className="h-4 w-4" />
            Exportar copia comprimida (.nautilab.zip)
          </button>

          <button
            type="button"
            onClick={() => void handleExportWorkspace()}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
          >
            <Download className="h-4 w-4" />
            Exportar JSON (.nautilab.json)
          </button>

          <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
            <select
              aria-label="Modo de importación"
              value={importMode}
              onChange={(e) => setImportMode(e.target.value as 'merge' | 'replace')}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs dark:border-slate-700 dark:bg-slate-950"
            >
              <option value="merge">Combinar con datos actuales</option>
              <option value="replace">Reemplazar todo el almacenamiento local</option>
            </select>

            <input
              ref={importRef}
              type="file"
              accept=".json,.nautilab.json,.zip,.gz"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleImportWorkspace(file);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => importRef.current?.click()}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            >
              <FileUp className="h-4 w-4" />
              Importar copia (.zip / .json / .gz)
            </button>
          </div>
        </div>

        {statusMsg && (
          <div className="mt-4 flex items-center gap-2 text-xs text-teal-700 dark:text-teal-400">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{statusMsg}</span>
          </div>
        )}
        {errorMsg && (
          <div className="mt-4 text-xs text-red-600 dark:text-red-400">{errorMsg}</div>
        )}
      </div>

      {/* Standalone Windows Portable .exe Build Reference */}
      <div className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
          Generar ejecutable Windows autocontenido (`NautiLab-Portable.exe`)
        </h2>
        <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
          El proyecto incluye la carpeta <code className="font-mono">windows-portable/</code> preparada para compilar un <code className="font-mono">.exe</code> portable sin instalador que guarda su base de datos en <code className="font-mono">NautiLab-Datos-Locales/</code> junto al ejecutable:
        </p>
        <pre className="mt-3 overflow-x-auto rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-800 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200">
{`npm run build
cd windows-portable
npm install --no-package-lock
copy package-portable.json package.json
npm run build:exe
# Genera release-windows\\NautiLab-Portable-1.0.0-win-x64.exe`}
        </pre>
      </div>
    </div>
  );
}
