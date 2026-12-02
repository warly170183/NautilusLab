# NautiLab

Plataforma local de **backtesting cuantitativo** para futuros perpetuos de OKX. Su objetivo no es encontrar estrategias que "ganen" en el pasado, sino decidir con rigor estadístico si una estrategia merece pasar a demo. Un resultado positivo en backtest no demuestra rentabilidad futura.

Funciona 100% en local: sin claves de API y sin enviar datos a la nube.

## Qué hace

- **Descarga y gestiona datos reales** de OKX (velas, funding por liquidación) y también admite CSV propios. Guarda todo en el navegador (IndexedDB) y en la carpeta `local-data/`.
- **Audita la integridad de los datos:** huecos de velas y de funding, hash SHA-256 del conjunto, y marcado de datos sintéticos o contaminados. Si faltan liquidaciones de funding, la app se niega a rellenarlas con ceros.
- **Simula con un motor propio en TypeScript** (no usa NautilusTrader): ejecución al open de la vela siguiente, órdenes límite que deben cruzar el precio, comisiones, funding real, tope de apalancamiento 5x y reglas de racha perdedora por día UTC.
- **Estrategias incluidas:** EMA, Supertrend, Keltner Channel, Bandas de Bollinger con reversión y TSSMC (Triple Screen + Smart Money Concepts). También permite estrategias personalizadas.
- **Filtro de régimen HMM** de 5 estados (HMM gaussiano causal, ventana de 180 días, reentrenado cada 30), comparado siempre con y sin filtro.
- **Validación walk-forward:** ajuste de 12 meses, prueba de 3 meses, y prueba final de 6 meses que no se toca durante el ajuste. Si una ventana de ajuste tiene menos de 50 operaciones, no se selecciona parámetro y la ventana queda "Sin selección".
- **Veredicto por 9 criterios fijos, solo con datos fuera de muestra:** nº de operaciones, esperanza e IC 95% (bootstrap), profit factor neto, drawdown máximo, neto positivo con deslizamiento, ventanas positivas, comparación con una referencia aleatoria (200 simulaciones), estabilidad de parámetros vecinos 3×3 y prueba final de 6 meses. Los umbrales no se relajan.
- **Informe completo** con curva de capital, desglose por régimen, escenarios de deslizamiento, ventanas walk-forward, comparador entre ejecuciones y exportación a CSV.
- **Integración con Titán:** solo acepta resultados del motor vigente (`CURRENT_ENGINE_VERSION`, en `src/engine/version.ts`) y rechaza con HTTP 422 los datos sintéticos, los motores antiguos y los resultados con holdout contaminado o funding estimado.
- **Portabilidad:** exporta e importa el workspace como `.nautilab.json`, y hay versión portable para Windows.
- **Pruebas de integridad** incorporadas (`src/engine/integrityTests.ts`) que verifican causalidad, sin fuga de datos futuros, paridad y los guards del servidor.

## Pestañas de la app

Datos · Estrategias · Nuevo backtest · Informe · Comparador · Portabilidad · Arquitectura · Manual

## Estructura

- `src/engine/`: motor de simulación, estrategias, indicadores, HMM, versión y tests de integridad.
- `src/data/`: sincronización con OKX, importación de CSV, auditoría de integridad y base local.
- `src/workers/`: el backtest se ejecuta en un Web Worker.
- `src/components/views/`: las pantallas de la app.
- `src/integration/`: puente con Titán.
- `server.ts`: servidor Express local (archivos locales, proxy de OKX, API de Titán).
- `windows-portable/`: empaquetado para Windows (ver `README_WINDOWS.md`).

## Cómo ejecutarla

```bash
npm install
npm run dev     # servidor local en http://localhost:3000
npm run build   # compilación de producción
npm run lint    # comprobación de tipos (tsc --noEmit)
```

Stack: React 19, Vite, Express, TypeScript, Tailwind, Recharts y lightweight-charts.

## Aviso

NautiLab es una herramienta de investigación. No da asesoramiento financiero ni garantiza resultados futuros. Un veredicto "Descartada" o "Insuficiente" es un resultado válido y esperable, sobre todo con estrategias de baja frecuencia.
