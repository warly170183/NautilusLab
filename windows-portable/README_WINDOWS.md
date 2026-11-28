# NautiLab Portable para Windows

NautiLab está diseñado para funcionar 100% en local, sin claves de API y sin enviar datos a la nube.

## Opción 1: Ejecutable portable autocontenido (`NautiLab-Portable.exe`)
1. Construye la interfaz web desde la raíz del proyecto:
   ```bash
   npm install
   npm run build
   ```
2. Entra en `windows-portable/`, instala Electron y genera el `.exe` autocontenido:
   ```bash
   cd windows-portable
   npm install --no-package-lock
   copy package-portable.json package.json
   npm run build:exe
   ```
3. Obtendrás `release-windows/NautiLab-Portable-1.0.0-win-x64.exe`.
   Al ejecutarlo en cualquier PC Windows, guarda los datos locales en la carpeta `NautiLab-Datos-Locales/` junto al `.exe` (ideal para USB o carpetas sincronizadas).

## Opción 2: Copia directa portátil entre ordenadores (`.nautilab.json`)
- Dentro de la app, abre la pestaña **Portabilidad** y pulsa **Exportar workspace (.nautilab.json)**.
- En otro PC con NautiLab (instalada como App PWA en Edge/Chrome o mediante `.exe`), pulsa **Importar workspace** para restaurar todos tus históricos, ejecuciones, métricas e intentos.
