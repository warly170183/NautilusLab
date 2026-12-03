import {
  auditDataQuality,
  normalizeImportedCandleTimestamps,
} from '../data/csvParser';
import {
  auditFundingCoverage,
  computeDatasetSha256Sync,
  fillMissingFundingSlots,
  isSyntheticOrContaminatedDataset,
  isSyntheticOrContaminatedRun,
} from '../data/dataIntegrity';
import { prepareOkxSyncMerge } from '../data/okxSync';
import { buildSeedDataset } from '../data/seedData';
import type {
  BacktestRequestConfig,
  BacktestRun,
  Candle,
  CustomStrategyDefinition,
  DatasetRecord,
  FundingPoint,
  IntegrityTestResult,
  StrategyCode,
  TradeRecord,
} from '../types/nautilab';
import {
  CURRENT_ENGINE_VERSION,
  computeRequiredPreWindowHistorySec,
  evaluateStability3x3,
  executeBacktestPipeline,
  isLegacyEngineRun,
  runRandomBaselineBenchmark,
  simulateSingleRun,
} from './backtestEngine';
import { validateTitanResultPayload } from './version';
import { buildTitanBacktestPayload } from '../integration/titanBridge';
import { buildCustomStrategyMeta, buildDefaultParamsFromRisk } from './customStrategyEngine';
import { verifyHmmNoLookahead } from './hmm';
import {
  aggregateTimeframeCausal,
  computeSMCPivotsCausal,
  resolveCausalSeriesForTf,
} from './indicators';
import {
  buildStrategyContext,
  checkTimeframeCompatibility,
  evaluateStrategySignalAtBar,
} from './strategies';

function makeSyntheticCandles(
  count: number,
  startSec: number,
  tfSec: number,
  priceFn: (i: number) => { o: number; h: number; l: number; c: number; v?: number }
): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < count; i++) {
    const p = priceFn(i);
    out.push({
      time: startSec + i * tfSec,
      open: p.o,
      high: p.h,
      low: p.l,
      close: p.c,
      volume: p.v ?? 500,
      confirm: true,
    });
  }
  return out;
}

function makeBaseTestBacktestConfig(ds: DatasetRecord): BacktestRequestConfig {
  return {
    datasetId: ds.id,
    market: ds.market,
    strategy: 'EMA',
    strategyVersion: 'v1',
    params: { emaFast: 20, emaSlow: 50, stopAtr: 1.5 },
    startDate: new Date(ds.startTime * 1000).toISOString().slice(0, 10),
    endDate: new Date(ds.endTime * 1000).toISOString().slice(0, 10),
    runMode: 'simple',
    seed: 42,
    costs: {
      initialCapital: 10000,
      riskPct: 1,
      maxLeverage: 5,
      makerFeePct: 0.02,
      takerFeePct: 0.05,
      slippageBps: 2,
      useCostFilter: true,
      costFilterMaxR: 0.2,
      useHmmFilter: false,
      maxDailyLossPct: 0,
      maxConsecutiveLosses: 0,
    },
    thresholds: {
      minOutOfSampleTrades: 100,
      minExpectancyR: 0,
      minCi95LowerR: 0,
      minProfitFactor: 1.2,
      maxDrawdownPct: 20,
      minPositiveWfRatio: 0.6,
      minRandomPercentile: 95,
    },
  };
}

export function runIntegrityTestSuite(): IntegrityTestResult[] {
  const results: IntegrityTestResult[] = [];
  const startBase = Math.floor(new Date('2026-01-01T00:00:00Z').getTime() / 1000);

  // 1. HMM causal non-anticipation test
  {
    const t0 = performance.now();
    const ds = buildSeedDataset('BTC-USDT-SWAP', 6);
    const bars1h = aggregateTimeframeCausal(ds.candles.slice(0, 3600), 3600).bars;
    const ok = verifyHmmNoLookahead(bars1h, 42);
    results.push({
      id: 'hmm-no-lookahead',
      name: 'HMM 5 estados sin anticipación (datos futuros)',
      category: 'Regimen HMM',
      passed: ok,
      detail: ok
        ? 'Añadir velas futuras deja idénticas (delta <= 1e-11) todas las probabilidades pasadas.'
        : 'Fallo: las probabilidades pasadas variaron al añadir datos futuros.',
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 2. Timeframe aggregation zero-lookahead
  {
    const t0 = performance.now();
    const bars15m = makeSyntheticCandles(32, startBase + 900, 900, (i) => ({
      o: 100 + i,
      h: 105 + i,
      l: 95 + i,
      c: 101 + i,
    }));
    const agg4h = aggregateTimeframeCausal(bars15m, 14400);
    // First 4h bar closes strictly at index 15 (the 16th 15m candle)
    const beforeClose = agg4h.closedIndexAtBase[14] === -1;
    const atClose = agg4h.closedIndexAtBase[15] === 0;
    const passed = beforeClose && atClose && agg4h.bars.length === 2;
    results.push({
      id: 'agg-no-lookahead',
      name: 'Agregación 15m -> 4h solo al cierre',
      category: 'Motor causal',
      passed,
      detail: passed
        ? 'Las velas 4h permanecen ocultas hasta el cierre exacto de la vela 16 de 15m.'
        : `Fallo en índice de cierre: idx[14]=${agg4h.closedIndexAtBase[14]}, idx[15]=${agg4h.closedIndexAtBase[15]}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 3. SMC Pivot 2-bar confirmation
  {
    const t0 = performance.now();
    // Peak at bar 4 (high = 150)
    const bars = makeSyntheticCandles(10, startBase + 900, 900, (i) => {
      const highs = [100, 102, 105, 110, 150, 112, 108, 104, 101, 99];
      const h = highs[i];
      return { o: h - 5, h, l: h - 10, c: h - 3 };
    });
    const smc = computeSMCPivotsCausal(bars);
    const hiddenAt4 = smc[4].lastPivotHigh === null;
    const hiddenAt5 = smc[5].lastPivotHigh === null;
    const confirmedAt6 = smc[6].lastPivotHigh?.barIndex === 4 && smc[6].lastPivotHigh?.price === 150;
    const passed = hiddenAt4 && hiddenAt5 && confirmedAt6;
    results.push({
      id: 'smc-pivot-2bars',
      name: 'Pivotes SMC confirmados tras 2 velas posteriores',
      category: 'SMC',
      passed,
      detail: passed
        ? 'El extremo en t=4 no existe en t=4 ni t=5; se confirma exactamente al cerrar t=6.'
        : 'El pivote apareció antes del cierre de las 2 velas posteriores.',
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 4. Synthetic golden candles across strategies (EMA, ST, KC, BBR, TSSMC)
  {
    const t0 = performance.now();
    const synth = makeSyntheticCandles(600, startBase + 900, 900, (i) => {
      const wave = Math.sin(i / 18) * 6 + Math.cos(i / 47) * 12;
      const base = 100 + i * 0.03 + wave;
      return {
        o: base - 0.5,
        h: base + 1.8,
        l: base - 1.8,
        c: base + 0.6,
        v: 1000 + (i % 10) * 50,
      };
    });
    const strategies: StrategyCode[] = ['EMA', 'ST', 'KC', 'BBR', 'TSSMC'];
    let allEvaluatedCleanly = true;
    let totalSignals = 0;
    for (const s of strategies) {
      const ctx = buildStrategyContext(synth, s, {});
      for (let i = 30; i < synth.length; i++) {
        const sig = evaluateStrategySignalAtBar(ctx, i, s, {});
        if (sig) totalSignals++;
      }
    }
    results.push({
      id: 'golden-strategies',
      name: 'Velas sintéticas en 5 estrategias (EMA, ST, KC, BBR, TSSMC)',
      category: 'Casos dorados',
      passed: allEvaluatedCleanly && totalSignals > 0,
      detail: `Las 5 estrategias evaluaron 600 velas sintéticas sin errores (${totalSignals} señales causales detectadas).`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 5. Funding missing block rule on a real/non-synthetic dataset
  {
    const t0 = performance.now();
    const seedFixture = buildSeedDataset('BTC-USDT-SWAP', 3);
    const shaRealFixture = computeDatasetSha256Sync(seedFixture.candles, []);
    const blockedDs: DatasetRecord = {
      ...seedFixture,
      id: 'okx_test_BTC-USDT-SWAP_nofund',
      label: 'BTC-USDT-SWAP (Fixture test sin funding)',
      funding: [],
      quality: auditDataQuality(seedFixture.candles, [], '15m', 'OKX API Pública', shaRealFixture, 0, 0, {
        syntheticOrContaminated: false,
      }),
    };
    let blockedByFunding = false;
    try {
      executeBacktestPipeline(blockedDs, makeBaseTestBacktestConfig(blockedDs), 1);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      blockedByFunding = /funding/i.test(msg);
    }

    results.push({
      id: 'funding-block-rule',
      name: 'Bloqueo estricto si falta funding (nunca rellena con ceros)',
      category: 'Reglas obligatorias',
      passed: blockedByFunding,
      detail: blockedByFunding
        ? 'El motor bloqueó correctamente la ejecución ante ausencia de liquidaciones de funding.'
        : 'Fallo: el motor no bloqueó por ausencia de funding.',
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 6. Fase 1.1: OKX sync isolation by row, timeframe, origin, and non-truncation guards
  {
    const t0 = performance.now();
    const baseSeed = buildSeedDataset('BTC-USDT-SWAP', 1);
    const hourlyCandles = makeSyntheticCandles(48, startBase + 3600, 3600, (i) => ({
      o: 90000 + i * 10,
      h: 90020 + i * 10,
      l: 89980 + i * 10,
      c: 90005 + i * 10,
    }));
    const validHourlyDs: DatasetRecord = {
      ...baseSeed,
      id: 'okx5y_BTC-USDT-SWAP_1h',
      label: 'BTC-USDT-SWAP · OKX 1h',
      timeframe: '1h',
      candles: hourlyCandles,
      funding: [
        { time: startBase + 8 * 3600, rate: 0.0001 },
        { time: startBase + 16 * 3600, rate: 0.00012 },
        { time: startBase + 24 * 3600, rate: 0.00009 },
        { time: startBase + 32 * 3600, rate: 0.00011 },
        { time: startBase + 40 * 3600, rate: 0.0001 },
        { time: startBase + 48 * 3600, rate: 0.0001 },
      ],
      quality: auditDataQuality(hourlyCandles, [], '1h', 'OKX API Pública', 'dummy', 0, 0, {
        syntheticOrContaminated: false,
      }),
      startTime: hourlyCandles[0].time,
      endTime: hourlyCandles[hourlyCandles.length - 1].time,
    };

    let rejectedSynthetic = false;
    try {
      prepareOkxSyncMerge({
        existing: {
          ...validHourlyDs,
          id: 'seed_BTC-USDT-SWAP', // Even with OKX source!
        },
        marketId: 'BTC-USDT-SWAP',
        timeframe: '1h',
        spec: validHourlyDs.spec,
        fetchedCandles: hourlyCandles.slice(-5),
        fetchedFunding: [],
      });
    } catch {
      rejectedSynthetic = true;
    }

    let rejectedCsv = false;
    try {
      prepareOkxSyncMerge({
        existing: {
          ...validHourlyDs,
          id: 'ds_csv_1',
          quality: { ...validHourlyDs.quality, source: 'CSV/JSON Importado' },
        },
        marketId: 'BTC-USDT-SWAP',
        timeframe: '1h',
        spec: validHourlyDs.spec,
        fetchedCandles: hourlyCandles.slice(-5),
        fetchedFunding: [],
      });
    } catch {
      rejectedCsv = true;
    }

    let rejectedWrongTimeframe = false;
    try {
      prepareOkxSyncMerge({
        existing: validHourlyDs,
        marketId: 'BTC-USDT-SWAP',
        timeframe: '15m',
        spec: validHourlyDs.spec,
        fetchedCandles: hourlyCandles.slice(-5),
        fetchedFunding: [],
      });
    } catch {
      rejectedWrongTimeframe = true;
    }

    const extra2Bars = makeSyntheticCandles(2, startBase + 49 * 3600, 3600, (i) => ({
      o: 90480 + i * 10,
      h: 90500 + i * 10,
      l: 90460 + i * 10,
      c: 90485 + i * 10,
    }));
    const validMerge = prepareOkxSyncMerge({
      existing: validHourlyDs,
      marketId: 'BTC-USDT-SWAP',
      timeframe: '1h',
      spec: validHourlyDs.spec,
      fetchedCandles: [hourlyCandles[47], ...extra2Bars],
      fetchedFunding: [{ time: startBase + 48 * 3600, rate: 0.00015 }],
    });
    const mergePreservesHistory =
      validMerge.mergedCandles.length === 50 &&
      validMerge.mergedCandles[0].time === hourlyCandles[0].time &&
      validMerge.mergedCandles[49].time === startBase + 50 * 3600;

    const passed =
      rejectedSynthetic && rejectedCsv && rejectedWrongTimeframe && mergePreservesHistory;
    results.push({
      id: 'okx-sync-guards',
      name: 'Fase 1.1: Sync OKX respeta fila, origen, temporalidad y no trunca',
      category: 'Integridad datos',
      passed,
      detail: passed
        ? 'Rechaza conjuntos seed/CSV y cruces 15m/1h; conserva las 48 velas 1h iniciales y suma 2 nuevas (=50).'
        : `Fallo guards: synth=${rejectedSynthetic}, csv=${rejectedCsv}, tf=${rejectedWrongTimeframe}, merge=${mergePreservesHistory}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 7. Fase 1.2: Synthetic datasets never get verdicts, even with spoofed OKX label
  {
    const t0 = performance.now();
    const synthDs = buildSeedDataset('BTC-USDT-SWAP', 2);
    const spoofedDs: DatasetRecord = {
      ...synthDs,
      quality: {
        ...synthDs.quality,
        source: 'OKX API Pública',
        syntheticOrContaminated: false,
      },
    };
    const detectedDataset = isSyntheticOrContaminatedDataset(spoofedDs);

    let engineRejected = false;
    try {
      executeBacktestPipeline(spoofedDs, makeBaseTestBacktestConfig(spoofedDs), 1);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      engineRejected = /No válido: datos sintéticos/i.test(msg);
    }

    const legacyRunOnSeed = {
      config: { datasetId: 'seed_BTC-USDT-SWAP' },
      verdict: 'Candidata a demo',
      syntheticData: false,
    } as unknown as BacktestRun;
    const detectedLegacyRun = isSyntheticOrContaminatedRun(legacyRunOnSeed);

    const passed = detectedDataset && engineRejected && detectedLegacyRun;
    results.push({
      id: 'synthetic-seed-rejected',
      name: 'Fase 1.2: Datos seed_* marcados como sintéticos y bloqueados',
      category: 'Integridad datos',
      passed,
      detail: passed
        ? 'Conjuntos seed_* (incluso reetiquetados) y sus ejecuciones previas quedan bloqueados sin veredicto.'
        : `Fallo: ds=${detectedDataset}, engine=${engineRejected}, run=${detectedLegacyRun}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 8. Fase 1.3: Dynamic funding cadence (4h -> 8h switch), period-scoped audit & estimated backfill
  {
    const t0 = performance.now();
    const daySec = 86400;
    const candles20d = makeSyntheticCandles(20 * 96, startBase + 900, 900, () => ({
      o: 100,
      h: 101,
      l: 99,
      c: 100.5,
    }));

    const funding: FundingPoint[] = [];
    // Day 5 -> Day 9 (4 full days): 4h cadence = 24 records (14400s)
    for (let t = startBase + 5 * daySec + 14400; t <= startBase + 9 * daySec; t += 14400) {
      funding.push({ time: t, rate: 0.0001 });
    }
    // Day 9 -> Day 15 (6 full days): 8h cadence = 18 records (28800s)
    for (let t = startBase + 9 * daySec + 28800; t <= startBase + 15 * daySec; t += 28800) {
      funding.push({ time: t, rate: 0.00012 });
    }
    // Day 15 -> Day 20 has NO funding at all

    // Audit 1: Days 1..4 (missing period) must block
    const gapAudit = auditFundingCoverage(
      candles20d.filter((c) => c.time >= startBase + 1 * daySec && c.time <= startBase + 4 * daySec),
      funding,
      startBase + 1 * daySec,
      startBase + 4 * daySec
    );

    // Audit 2: Days 5..14 (clean transition from 4h to 8h) must PASS with 0 missing intervals and 40 exact points!
    const cleanAudit = auditFundingCoverage(
      candles20d.filter((c) => c.time >= startBase + 5 * daySec + 14400 && c.time <= startBase + 14 * daySec),
      funding,
      startBase + 5 * daySec + 14400,
      startBase + 14 * daySec
    );

    // Audit 3: Days 15..20 (trailing missing) must block
    const tailGapAudit = auditFundingCoverage(
      candles20d.filter((c) => c.time >= startBase + 15 * daySec && c.time <= startBase + 20 * daySec),
      funding,
      startBase + 15 * daySec,
      startBase + 20 * daySec
    );

    // Dynamic 4h backfill test: omit two 4h points on Day 6 (slots +28800 and +43200 after start of Day 6)
    const sliceCandles4h = candles20d.filter(
      (c) => c.time >= startBase + 5 * daySec + 14400 && c.time <= startBase + 8 * daySec
    );
    const omit1 = startBase + 6 * daySec + 14400;
    const omit2 = startBase + 6 * daySec + 28800;
    const funding4hWithHole = funding.filter(
      (f) =>
        f.time >= startBase + 5 * daySec + 14400 &&
        f.time <= startBase + 8 * daySec &&
        f.time !== omit1 &&
        f.time !== omit2
    );
    const filled4h = fillMissingFundingSlots(sliceCandles4h, funding4hWithHole);
    const addedSlot1 = filled4h.funding.find((f) => f.time === omit1);
    const addedSlot2 = filled4h.funding.find((f) => f.time === omit2);

    const passed =
      gapAudit.fundingBlocked === true &&
      cleanAudit.fundingBlocked === false &&
      cleanAudit.missingFundingIntervals === 0 &&
      cleanAudit.fundingPointsInPeriod === 39 && // 24 pts in (Day5+4h..Day9) + 15 pts in (Day9+8h..Day14) = 39
      tailGapAudit.fundingBlocked === true &&
      filled4h.addedCount === 2 &&
      addedSlot1?.estimated === true &&
      addedSlot1?.rate === 0.0001 &&
      addedSlot2?.estimated === true;

    results.push({
      id: 'funding-dynamic-cadence',
      name: 'Fase 1.3: Cadencia dinámica (4h/8h), auditoría por rango y marcas estimadas',
      category: 'Integridad datos',
      passed,
      detail: passed
        ? 'Rango limpio con cambio 4h→8h pasa (39 reg., 0 huecos), rangos rotos bloquean y relleno deduce 4h marcando estimated=true.'
        : `Fallo: gap=${gapAudit.fundingBlocked}, clean=${cleanAudit.fundingBlocked}/${cleanAudit.missingFundingIntervals}/pts=${cleanAudit.fundingPointsInPeriod}, tail=${tailGapAudit.fundingBlocked}, added=${filled4h.addedCount}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 9. Fase 1.4: Open->close timestamp conversion & exact UTC 1h/4h bucket aggregation
  {
    const t0 = performance.now();
    const rawOpen15m: Candle[] = makeSyntheticCandles(32, startBase, 900, (i) =>
      i < 16
        ? { o: 100 + i, h: 105 + i, l: 95 + i, c: 101 + i, v: 100 }
        : {
            o: 200 + (i - 16),
            h: 210 + (i - 16),
            l: 190 + (i - 16),
            c: 201 + (i - 16),
            v: 200,
          }
    );

    // Proof that unconverted open timestamps mis-bucket candle at 00:00 into previous day and 04:00 (high=210) into 00:00-04:00
    const rawBuggyAgg = aggregateTimeframeCausal(rawOpen15m, 14400).bars;
    const rawShiftedBugPresent =
      rawBuggyAgg[0]?.time === startBase &&
      rawBuggyAgg[0]?.volume === 100 &&
      rawBuggyAgg[1]?.high === 210;

    // With canonical conversion open -> close:
    const normalizedClose15m = normalizeImportedCandleTimestamps(rawOpen15m, '15m', 'open');
    const agg1h = aggregateTimeframeCausal(normalizedClose15m, 3600).bars;
    const agg4h = aggregateTimeframeCausal(normalizedClose15m, 14400).bars;

    const bar1hValid =
      agg1h.length === 8 &&
      agg1h[0].time === startBase + 3600 &&
      agg1h[4].time === startBase + 5 * 3600 &&
      agg1h[4].open === 200;

    // Hand-calculated 4h bar[0] (00:00-04:00) and bar[1] (04:00-08:00):
    const bar4h0 = agg4h[0];
    const bar4h1 = agg4h[1];
    const bar4hValid =
      agg4h.length === 2 &&
      bar4h0.time === startBase + 14400 &&
      bar4h0.open === 100 &&
      bar4h0.high === 120 &&
      bar4h0.low === 95 &&
      bar4h0.close === 116 &&
      bar4h0.volume === 1600 &&
      bar4h1.time === startBase + 28800 &&
      bar4h1.open === 200 &&
      bar4h1.high === 225 &&
      bar4h1.low === 190 &&
      bar4h1.close === 216 &&
      bar4h1.volume === 3200;

    const passed = rawShiftedBugPresent && bar1hValid && bar4hValid;
    results.push({
      id: 'timestamp-open-to-close-utc',
      name: 'Fase 1.4: Marca de cierre UTC exacta al agregar 15m -> 1h y 4h',
      category: 'Integridad datos',
      passed,
      detail: passed
        ? '04:00–08:00 contiene exactamente las 16 velas de 15m (O:200 H:225 L:190 C:216 V:3200); sin convertir desplazaba la vela 04:00.'
        : `Fallo UTC buckets: bugShift=${rawShiftedBugPresent}, 1h=${bar1hValid}, 4h=${bar4hValid}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 10. Fase 1.5: Full SHA-256 sensitivity to any single candle price/volume or funding change
  {
    const t0 = performance.now();
    const baseCandles = makeSyntheticCandles(4, startBase + 900, 900, (i) => ({
      o: 100 + i,
      h: 102 + i,
      l: 99 + i,
      c: 101 + i,
      v: 500,
    }));
    const baseFunding: FundingPoint[] = [
      { time: startBase + 28800, rate: 0.0001, estimated: false },
    ];
    const hBase = computeDatasetSha256Sync(baseCandles, baseFunding);

    const modPriceCandles = baseCandles.map((c, idx) =>
      idx === 1 ? { ...c, close: c.close + 0.01 } : c
    );
    const hPrice = computeDatasetSha256Sync(modPriceCandles, baseFunding);

    const modRateFunding: FundingPoint[] = [
      { time: startBase + 28800, rate: 0.000101, estimated: false },
    ];
    const hRate = computeDatasetSha256Sync(baseCandles, modRateFunding);

    const modEstFunding: FundingPoint[] = [
      { time: startBase + 28800, rate: 0.0001, estimated: true },
    ];
    const hEst = computeDatasetSha256Sync(baseCandles, modEstFunding);

    const passed =
      /^[0-9a-f]{64}$/.test(hBase) &&
      hBase !== hPrice &&
      hBase !== hRate &&
      hBase !== hEst;
    results.push({
      id: 'sha256-full-dataset',
      name: 'Fase 1.5: SHA-256 integral sobre todas las velas y funding',
      category: 'Integridad datos',
      passed,
      detail: passed
        ? `Cambiar un único precio (+0.01), tasa o marca estimated produce hashes SHA-256 distintos (${hBase.slice(0, 12)}...).`
        : 'Fallo: el hash no detectó cambios puntuales en velas o funding.',
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 11. Fase 2.1: Timeframe compatibility blocking & zero downward synthesis
  {
    const t0 = performance.now();
    const bars1h = makeSyntheticCandles(200, startBase + 3600, 3600, (i) => ({
      o: 100 + i * 0.1,
      h: 101 + i * 0.1,
      l: 99 + i * 0.1,
      c: 100.5 + i * 0.1,
    }));
    const funding1h: FundingPoint[] = [];
    for (let t = startBase + 28800; t <= startBase + 200 * 3600; t += 28800) {
      funding1h.push({ time: t, rate: 0.0001 });
    }
    const baseSeed = buildSeedDataset('BTC-USDT-SWAP', 1);
    const ds1h: DatasetRecord = {
      ...baseSeed,
      id: 'okx_test_1h',
      label: 'BTC-USDT-SWAP · OKX 1h',
      timeframe: '1h',
      candles: bars1h,
      funding: funding1h,
      startTime: bars1h[0].time,
      endTime: bars1h[bars1h.length - 1].time,
      quality: auditDataQuality(bars1h, funding1h, '1h', 'OKX API Pública', 'sha', 0, 0, {
        syntheticOrContaminated: false,
      }),
    };

    const emaBlockedOn1h = !checkTimeframeCompatibility('1h', 'EMA', undefined, false).ok;
    const stBlockedWithHmmOn4h = !checkTimeframeCompatibility('4h', 'ST', undefined, true).ok;
    const stAllowedNoHmmOn4h = checkTimeframeCompatibility('4h', 'ST', undefined, false).ok;

    const downsampled15m = resolveCausalSeriesForTf(bars1h, '1h', 900);
    const noDownsampling =
      downsampled15m.bars.length === 0 &&
      downsampled15m.closedIndexAtBase.every((idx) => idx === -1);

    let pipelineBlocked = false;
    try {
      executeBacktestPipeline(ds1h, makeBaseTestBacktestConfig(ds1h), 1);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pipelineBlocked = /15m/i.test(msg);
    }

    const passed =
      emaBlockedOn1h &&
      stBlockedWithHmmOn4h &&
      stAllowedNoHmmOn4h &&
      noDownsampling &&
      pipelineBlocked;
    results.push({
      id: 'timeframe-blocking-no-downsample',
      name: 'Fase 2.1: Bloqueo por temporalidad insuficiente y cero submuestreo inventado',
      category: 'Simulación',
      passed,
      detail: passed
        ? '1h bloquea estrategias de 15m, 4h bloquea HMM (1h), y resolveCausalSeriesForTf devuelve 0 velas en lugar de fabricar 15m desde 1h.'
        : `Fallo 2.1: ema1h=${emaBlockedOn1h}, hmm4h=${stBlockedWithHmmOn4h}, st4h=${stAllowedNoHmmOn4h}, noDown=${noDownsampling}, pipe=${pipelineBlocked}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 12. Fase 2.2a: Higher-TF events fire only on closing bar + cross-TF crosses use prior trigger values
  {
    const t0 = performance.now();
    // 24 aligned 15m bars = 6 x 1h bars (1h[0..3]=100, 1h[4]=102 rises, 1h[5]=102 flat)
    const bars15m = makeSyntheticCandles(24, startBase + 900, 900, (i) => {
      const hour = Math.floor(i / 4);
      const c = hour === 4 && i % 4 === 3 ? 105 : hour >= 4 ? 105 : 100;
      return { o: c - 1, h: c + 1, l: c - 2, c };
    });
    // Need >= 15 bars for ATR(14): indices 15..23 have valid ATR.
    // Note hour 4 closes at i=19 (close jumps 100 -> 105); hour 5 closes at i=23 (flat 105 -> 105).
    const rising1hCustom: CustomStrategyDefinition = buildCustomStrategyMeta({
      id: 'test_rising_1h',
      code: 'TEST_R1H',
      name: 'Test Rising 1h',
      isCustom: true,
      origin: 'usuario',
      category: 'Test',
      baseTimeframe: '15m',
      timeframes: ['15m', '1h'],
      directionMode: 'long_only',
      mirrorShorts: false,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'r1',
          left: { indicator: 'close', timeframe: '1h' },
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
        maxHoldBars: 8,
      },
      exitSummary: '',
      rulesSummary: [],
      params: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    const ctxRising = buildStrategyContext(bars15m, rising1hCustom.code, {}, rising1hCustom, '15m');
    const firesAt19 = evaluateStrategySignalAtBar(ctxRising, 19, rising1hCustom.code, {})?.side === 'long';
    const silentAt20 = evaluateStrategySignalAtBar(ctxRising, 20, rising1hCustom.code, {}) === null;
    const silentAt21 = evaluateStrategySignalAtBar(ctxRising, 21, rising1hCustom.code, {}) === null;
    const silentAt22 = evaluateStrategySignalAtBar(ctxRising, 22, rising1hCustom.code, {}) === null;
    const silentAt23 = evaluateStrategySignalAtBar(ctxRising, 23, rising1hCustom.code, {}) === null;

    // Cross-TF cross test: close [15m] crosses_above sma(2) [1h]
    // Hours 0..2: 1h closes at 100 -> sma(2)[1h] = 100.
    // Hour 3 (15m idx 12..15): bars 12..14 have close 99 (<= 100), bar 15 jumps to close 106 -> new 1h[3]=106, sma(2)[1h]=103.
    // Hour 4 (15m idx 16..19): bars remain 106 (no new cross).
    const crossBars15m = makeSyntheticCandles(24, startBase + 900, 900, (i) => {
      if (i < 12) return { o: 100, h: 101, l: 99, c: 100 };
      if (i < 15) return { o: 99, h: 100, l: 98, c: 99 };
      return { o: 105, h: 107, l: 104, c: 106 };
    });
    // Wait: ATR(14) starts at index 14 (valid at i=15!). Set i=15 close=106 so sma(2)[1h]=(100+106)/2=103;
    // Wait: at i=14 (prevTrigger), close[15m]=99 <= 100 = sma(2)[1h], at i=15 close[15m]=106 > 103 -> CROSSES ABOVE!
    // Make bar i=15..19 close=106, i=16 shouldn't re-cross.
    const crossCustom: CustomStrategyDefinition = buildCustomStrategyMeta({
      id: 'test_cross_tf',
      code: 'TEST_XTF',
      name: 'Test Cross TF',
      isCustom: true,
      origin: 'usuario',
      category: 'Test',
      baseTimeframe: '15m',
      timeframes: ['15m', '1h'],
      directionMode: 'long_only',
      mirrorShorts: false,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'x1',
          left: { indicator: 'close', timeframe: '15m' },
          operator: 'crosses_above',
          right: { kind: 'indicator', indicator: 'sma', timeframe: '1h', period: 2 },
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan: {
        stopType: 'atr',
        stopValue: 1.5,
        targetMode: 'r_multiple',
        targetValue: 2.0,
        maxHoldBars: 8,
      },
      exitSummary: '',
      rulesSummary: [],
      params: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    const ctxCross = buildStrategyContext(crossBars15m, crossCustom.code, {}, crossCustom, '15m');
    const crossAt15 = evaluateStrategySignalAtBar(ctxCross, 15, crossCustom.code, {})?.side === 'long';
    const crossSilent16 = evaluateStrategySignalAtBar(ctxCross, 16, crossCustom.code, {}) === null;

    const passed =
      firesAt19 &&
      silentAt20 &&
      silentAt21 &&
      silentAt22 &&
      silentAt23 &&
      crossAt15 &&
      crossSilent16;
    results.push({
      id: 'custom-higher-tf-events-and-cross-tf',
      name: 'Fase 2.2a: Eventos de temporalidad superior solo al cierre y cruces multi-TF',
      category: 'Simulación',
      passed,
      detail: passed
        ? 'rising [1h] solo dispara en la vela exacta de cierre 1h (idx 19), y close[15m] crosses_above sma[1h] usa prevTrigger causal.'
        : `Fallo 2.2a: r19=${firesAt19}, s20..23=${silentAt20}/${silentAt21}/${silentAt22}/${silentAt23}, x15=${crossAt15}, x16=${crossSilent16}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 13. Fase 2.2b: Exact signal parity between 15m and 1m data (time, side, stop, target, duration)
  {
    const t0 = performance.now();
    // 1,200 1m bars = 80 exact 15m bars
    const bars1m = makeSyntheticCandles(1200, startBase + 60, 60, (m) => {
      const wave = Math.sin(m / 65) * 4 + Math.cos(m / 180) * 6;
      const p = 100 + wave;
      return { o: p - 0.15, h: p + 0.45, l: p - 0.45, c: p + 0.15, v: 50 };
    });
    const bars15m = aggregateTimeframeCausal(bars1m, 900).bars;

    const emaParams = { emaFast: 5, emaSlow: 15, stopAtr: 1.5 };
    const ctxEma15 = buildStrategyContext(bars15m, 'EMA', emaParams, undefined, '15m');
    const ctxEma1 = buildStrategyContext(bars1m, 'EMA', emaParams, undefined, '1m');

    const sigsEma15 = bars15m
      .map((b, i) => {
        const s = evaluateStrategySignalAtBar(ctxEma15, i, 'EMA', emaParams);
        return s ? { time: b.time, ...s } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const sigsEma1 = bars1m
      .map((b, i) => {
        const s = evaluateStrategySignalAtBar(ctxEma1, i, 'EMA', emaParams);
        return s ? { time: b.time, ...s } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const emaParity =
      sigsEma15.length >= 2 &&
      sigsEma15.length === sigsEma1.length &&
      sigsEma15.every(
        (s, idx) =>
          s.time === sigsEma1[idx].time &&
          s.side === sigsEma1[idx].side &&
          Math.abs(s.stopPrice - sigsEma1[idx].stopPrice) < 1e-10 &&
          Math.abs(s.targetPrice - sigsEma1[idx].targetPrice) < 1e-10 &&
          s.maxHoldDurationSec === 32 * 900 &&
          s.maxHoldDurationSec === sigsEma1[idx].maxHoldDurationSec
      );

    // Custom strategy using baseTimeframe: '15m' ATR & maxHoldBars
    const custom15m = buildCustomStrategyMeta({
      id: 'parity_custom',
      code: 'PARITY_C',
      name: 'Parity Custom',
      isCustom: true,
      origin: 'usuario',
      category: 'Test',
      baseTimeframe: '15m',
      timeframes: ['15m'],
      directionMode: 'both',
      mirrorShorts: true,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'p1',
          left: { indicator: 'ema', timeframe: '15m', period: 5 },
          operator: 'crosses_above',
          right: { kind: 'indicator', indicator: 'ema', timeframe: '15m', period: 12 },
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan: {
        stopType: 'atr',
        stopValue: 1.5,
        targetMode: 'r_multiple',
        targetValue: 2.0,
        maxHoldBars: 12,
      },
      exitSummary: '',
      rulesSummary: [],
      params: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    const ctxC15 = buildStrategyContext(bars15m, custom15m.code, {}, custom15m, '15m');
    const ctxC1 = buildStrategyContext(bars1m, custom15m.code, {}, custom15m, '1m');

    const sigsC15 = bars15m
      .map((b, i) => {
        const s = evaluateStrategySignalAtBar(ctxC15, i, custom15m.code, {});
        return s ? { time: b.time, ...s } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const sigsC1 = bars1m
      .map((b, i) => {
        const s = evaluateStrategySignalAtBar(ctxC1, i, custom15m.code, {});
        return s ? { time: b.time, ...s } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const customParity =
      sigsC15.length >= 2 &&
      sigsC15.length === sigsC1.length &&
      sigsC15.every(
        (s, idx) =>
          s.time === sigsC1[idx].time &&
          s.side === sigsC1[idx].side &&
          Math.abs(s.stopPrice - sigsC1[idx].stopPrice) < 1e-10 &&
          Math.abs(s.targetPrice - sigsC1[idx].targetPrice) < 1e-10 &&
          s.maxHoldDurationSec === 12 * 900 &&
          s.maxHoldDurationSec === sigsC1[idx].maxHoldDurationSec
      );

    // Verify 1m timeout execution lasts 32*900s = 28800s (not 32 minutes = 1920s!)
    const barsTimeout1m = makeSyntheticCandles(1600, startBase + 60, 60, (m) => {
      // Cross upward near m=944 (bar 15m #62), then hold flat at 100.4 so +/-ATR stop/target never trigger
      const c = m < 930 ? 100 : m <= 944 ? 100 + ((m - 930) / 14) * 0.4 : 100.4;
      return { o: c - 0.05, h: c + 0.08, l: c - 0.08, c };
    });
    const baseSeed = buildSeedDataset('BTC-USDT-SWAP', 1);
    const timeoutCfg: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(baseSeed),
      params: { emaFast: 5, emaSlow: 10, stopAtr: 10 }, // ultra wide stop & target
      costs: {
        ...makeBaseTestBacktestConfig(baseSeed).costs,
        useCostFilter: false,
        useHmmFilter: false,
        slippageBps: 0,
      },
    };
    const sim1mTimeout = simulateSingleRun({
      bars: barsTimeout1m,
      funding: [],
      baseTimeframe: '1m',
      ctVal: 1,
      lotSize: 1,
      strategy: 'EMA',
      params: timeoutCfg.params,
      config: timeoutCfg,
      warmupBars: 600,
    });
    const firstTrade1m = sim1mTimeout.trades[0];
    const durationOk =
      firstTrade1m !== undefined &&
      firstTrade1m.exitReason === 'Tiempo' &&
      firstTrade1m.exitTime - firstTrade1m.entryTime === 32 * 900;

    const passed = emaParity && customParity && durationOk;
    results.push({
      id: 'signal-parity-1m-vs-15m',
      name: 'Fase 2.2b: Paridad exacta de señales 15m vs 1m, ATR de ejecución y duración',
      category: 'Simulación',
      passed,
      detail: passed
        ? `${sigsEma15.length} señales EMA y ${sigsC15.length} personalizadas idénticas (hora, lado, stop, objetivo) en 15m vs 1m; duración Tiempo en 1m = ${firstTrade1m.exitTime - firstTrade1m.entryTime}s (32×15m).`
        : `Fallo 2.2b: emaParity=${emaParity} (${sigsEma15.length} vs ${sigsEma1.length}), customParity=${customParity} (${sigsC15.length} vs ${sigsC1.length}), durationOk=${durationOk} (${firstTrade1m ? firstTrade1m.exitTime - firstTrade1m.entryTime : 'none'})`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 14. Fase 2.3: TSSMC ChoCH breaks pre-sweep pivot (ignores post-sweep minor pivot) & strictly first close
  {
    const t0 = performance.now();
    // Helper to build 620 bars of 15m (= 38 bars of 4h + 12 extra 15m bars inside 4h#38)
    // For Long: 4h closes climb smoothly so macd4h.histogram rises & close4h > ema26; 1h stoch dips < 30 near bar 592.
    const buildTssmcFixture = (isLong: boolean): Candle[] => {
      const n = 620;
      const dir = isLong ? 1 : -1;
      return makeSyntheticCandles(n, startBase + 900, 900, (i) => {
        const b4h = Math.floor(i / 16);
        // For Long: 4h climbs steadily from 70 -> ~102 at b4h=36, then b4h=37 closes at 106 (macd hist rises & close > ema26).
        // For Short: exact mirror around 100: 4h falls from 130 -> ~98 at b4h=36, then b4h=37 closes at 94 (mac hist falls & close < ema26).
        let mid = isLong
          ? 70 + b4h * 0.85 + (b4h >= 37 ? 5 : 0)
          : 130 - b4h * 0.85 - (b4h >= 37 ? 5 : 0);
        // Temporary pullback in 1h bars [584..595] so Stoch %K hits < 25 (long) or > 75 (short) within last 6 1h bars
        if (i >= 584 && i <= 595) {
          mid -= dir * 12;
        }
        // Baseline before custom sweep structure
        const o = mid - dir * 0.2;
        const h = mid + 1;
        const l = mid - 1;
        const c = mid + dir * 0.2;

        // Custom SMC window in 15m bars [598..618]:
        // Anchor all around neutral reference 100 for exact hand verification:
        if (i >= 596 && i <= 618) {
          const base = 100;
          if (isLong) {
            // 596..603: establish pre-sweep pivotHigh H1=130 at i=599 and pivotLow L1=90 at i=602
            const pattern: Record<number, { o: number; h: number; l: number; c: number }> = {
              596: { o: 100, h: 105, l: 96, c: 101 },
              597: { o: 101, h: 108, l: 97, c: 102 },
              598: { o: 102, h: 110, l: 98, c: 105 },
              599: { o: 105, h: 130, l: 104, c: 110 }, // H1 = 130 confirmed at 601
              600: { o: 110, h: 112, l: 100, c: 102 },
              601: { o: 102, h: 106, l: 96, c: 97 },
              602: { o: 97, h: 99, l: 90, c: 95 }, // L1 = 90 confirmed at 604
              603: { o: 95, h: 100, l: 94, c: 98 },
              604: { o: 98, h: 102, l: 95, c: 99 },
              605: { o: 99, h: 101, l: 87, c: 96 }, // SWEEP j=605: low=87 < L1=90, close=96 > 90
              606: { o: 96, h: 103, l: 95, c: 101 },
              607: { o: 101, h: 112, l: 100, c: 106 }, // H2 = 112 (post-sweep minor high!) confirmed at 609
              608: { o: 106, h: 108, l: 101, c: 103 },
              609: { o: 103, h: 107, l: 102, c: 105 },
              610: { o: 105, h: 120, l: 104, c: 118 }, // i_fake: closes 118 (> H2=112, < H1=130) -> MUST BE NULL
              611: { o: 118, h: 135, l: 117, c: 134 }, // i_first: first close > H1=130 -> MUST FIRE LONG
              612: { o: 134, h: 139, l: 132, c: 138 }, // i_second: second close > H1=130 -> MUST BE NULL
            };
            if (pattern[i]) return pattern[i];
          } else {
            // Exact short mirror around 100: pre-sweep L1=70 at 599, pre-sweep H1=110 at 602, sweep j=605 high=113>110 close=104<110,
            // post-sweep minor L2=88 at 607 confirmed at 609, bar 610 closes 82 (< 88, > 70 -> NULL), bar 611 closes 66 (< 70 -> SHORT), bar 612 closes 62 -> NULL
            const pattern: Record<number, { o: number; h: number; l: number; c: number }> = {
              596: { o: 100, h: 104, l: 95, c: 99 },
              597: { o: 99, h: 103, l: 92, c: 98 },
              598: { o: 98, h: 102, l: 90, c: 95 },
              599: { o: 95, h: 96, l: 70, c: 90 }, // L1 = 70 confirmed at 601
              600: { o: 90, h: 100, l: 88, c: 98 },
              601: { o: 98, h: 104, l: 94, c: 103 },
              602: { o: 103, h: 110, l: 101, c: 105 }, // H1 = 110 confirmed at 604
              603: { o: 105, h: 106, l: 100, c: 102 },
              604: { o: 102, h: 105, l: 98, c: 101 },
              605: { o: 101, h: 113, l: 99, c: 104 }, // SWEEP j=605: high=113 > H1=110, close=104 < 110
              606: { o: 104, h: 105, l: 97, c: 99 },
              607: { o: 99, h: 100, l: 88, c: 94 }, // L2 = 88 (post-sweep minor low!) confirmed at 609
              608: { o: 94, h: 99, l: 92, c: 97 },
              609: { o: 97, h: 98, l: 93, c: 95 },
              610: { o: 95, h: 96, l: 80, c: 82 }, // i_fake: closes 82 (< L2=88, > L1=70) -> MUST BE NULL
              611: { o: 82, h: 83, l: 65, c: 66 }, // i_first: first close < L1=70 -> MUST FIRE SHORT
              612: { o: 66, h: 68, l: 61, c: 62 }, // i_second: second close < L1=70 -> MUST BE NULL
            };
            if (pattern[i]) return pattern[i];
          }
          return { o: base, h: base + 1, l: base - 1, c: base };
        }
        return { o, h, l, c, v: 500 };
      });
    };

    const longBars = buildTssmcFixture(true);
    const ctxLong = buildStrategyContext(longBars, 'TSSMC', { stochOversold: 30, targetR: 2, maxBars: 48 }, undefined, '15m');
    const longFake610 = evaluateStrategySignalAtBar(ctxLong, 610, 'TSSMC', { stochOversold: 30, targetR: 2, maxBars: 48 }) === null;
    const longFirst611 = evaluateStrategySignalAtBar(ctxLong, 611, 'TSSMC', { stochOversold: 30, targetR: 2, maxBars: 48 })?.side === 'long';
    const longSecond612 = evaluateStrategySignalAtBar(ctxLong, 612, 'TSSMC', { stochOversold: 30, targetR: 2, maxBars: 48 }) === null;

    const shortBars = buildTssmcFixture(false);
    const ctxShort = buildStrategyContext(shortBars, 'TSSMC', { stochOversold: 30, targetR: 2, maxBars: 48 }, undefined, '15m');
    const shortFake610 = evaluateStrategySignalAtBar(ctxShort, 610, 'TSSMC', { stochOversold: 30, targetR: 2, maxBars: 48 }) === null;
    const shortFirst611 = evaluateStrategySignalAtBar(ctxShort, 611, 'TSSMC', { stochOversold: 30, targetR: 2, maxBars: 48 })?.side === 'short';
    const shortSecond612 = evaluateStrategySignalAtBar(ctxShort, 612, 'TSSMC', { stochOversold: 30, targetR: 2, maxBars: 48 }) === null;

    const passed =
      longFake610 && longFirst611 && longSecond612 && shortFake610 && shortFirst611 && shortSecond612;
    results.push({
      id: 'tssmc-presweep-choch',
      name: 'Fase 2.3: TSSMC ChoCH frente a pivote previo al barrido y solo primer cierre',
      category: 'Simulación',
      passed,
      detail: passed
        ? 'Ignora pivotes menores post-barrido (bar 610), dispara exactamente en el primer cierre tras H1/L1 previo al barrido (bar 611) y bloquea el segundo cierre (612) en largo y corto.'
        : `Fallo 2.3: L=[${longFake610},${longFirst611},${longSecond612}] S=[${shortFake610},${shortFirst611},${shortSecond612}]`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 15. Fase 2.4: Execution (entryTime, next-bar-open Tiempo/Señal exit, non-8h funding & intrabar rule, FVG limit cross/next-bar target/lot rejection, UTC daily consecutiveLosses reset)
  {
    const t0 = performance.now();
    const baseSeed = buildSeedDataset('BTC-USDT-SWAP', 1);
    const febStart = Math.floor(new Date('2026-02-01T00:00:00Z').getTime() / 1000);
    // Bar i closes at febStart + (i + 1) * 900.
    // Signal at bar 30 -> bar 30 closes at 07:45:00Z (31 * 900 = 27900s after 00:00Z).
    // Entry executes at open of bar 31 ([07:45, 08:00], bar.time = 08:00:00Z) -> entryTime MUST be 07:45:00Z!
    // Max hold for EMA = 32 * 900 = 28800s -> hits at bar 62 close (07:45 + 32*900 = 15:45:00Z),
    // and executes at open of bar 63 (open = 115, exitTime = 15:45:00Z)!
    const execBars = makeSyntheticCandles(75, febStart + 900, 900, (i) => {
      if (i < 30) return { o: 100, h: 100.5, l: 99.5, c: 100 };
      if (i === 30) return { o: 100, h: 110.5, l: 99.5, c: 110 }; // ema(2) > ema(4) cross at 07:45:00Z
      if (i < 63) return { o: 110, h: 110.5, l: 109.5, c: 110 };
      if (i === 63) return { o: 115, h: 115.5, l: 114.5, c: 116 }; // gap open 115 -> Tiempo exit at open!
      return { o: 116, h: 116.5, l: 115.5, c: 116 };
    });
    const tSig = febStart + 31 * 900; // 07:45:00Z
    const tExit = tSig + 32 * 900; // 15:45:00Z
    const mixedFunding: FundingPoint[] = [
      { time: tSig, rate: 0.01 }, // equal to entryTime -> MUST NOT charge!
      { time: tSig + 900, rate: 0.002 }, // 08:00:00Z -> MUST charge once (-0.002 * N)
      { time: tSig + 900 + 14400, rate: -0.001 }, // 12:00:00Z (4h cadence!) -> MUST credit once (+0.001 * N)
      { time: tExit, rate: 0.003 }, // 15:45:00Z (= exitTime) -> MUST charge once (-0.003 * N)
      { time: tExit + 900, rate: 0.05 }, // 16:00:00Z (> exitTime) -> MUST NOT charge!
    ];
    const execConfig: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(baseSeed),
      params: { emaFast: 2, emaSlow: 4, stopAtr: 10 }, // wide stop/target so Tiempo triggers cleanly
      costs: {
        ...makeBaseTestBacktestConfig(baseSeed).costs,
        useCostFilter: false,
        useHmmFilter: false,
        slippageBps: 10, // 0.1%
      },
    };
    const simExec = simulateSingleRun({
      bars: execBars,
      funding: mixedFunding,
      baseTimeframe: '15m',
      ctVal: 1,
      lotSize: 1,
      strategy: 'EMA',
      params: execConfig.params,
      config: execConfig,
      warmupBars: 20,
    });
    const trA = simExec.trades[0];
    const expectedFundingA = trA ? trA.contracts * 110 * (-0.002 + 0.001 - 0.003) : NaN;
    const expectedExitPriceA = 115 * (1 - 0.001);
    const subtestAOk =
      trA !== undefined &&
      trA.entryTime === tSig &&
      trA.exitTime === tExit &&
      trA.exitReason === 'Tiempo' &&
      Math.abs(trA.exitPrice - expectedExitPriceA) < 1e-9 &&
      Math.abs(trA.fundingUsdt - expectedFundingA) < 1e-6;

    // Subtest B: Conservative intrabar exit funding (Objetivo hits on bar 31 while 08:00 funding is favorable vs adverse)
    const targetHitBars = execBars.map((b, i) =>
      i === 31 ? { ...b, high: 200, close: 150 } : b
    );
    const simFavIntrabar = simulateSingleRun({
      bars: targetHitBars,
      funding: [{ time: tSig + 900, rate: -0.01 }], // favorable to long on intrabar exit bar -> MUST NOT credit!
      baseTimeframe: '15m',
      ctVal: 1,
      lotSize: 1,
      strategy: 'EMA',
      params: execConfig.params,
      config: execConfig,
      warmupBars: 20,
    });
    const simAdvIntrabar = simulateSingleRun({
      bars: targetHitBars,
      funding: [{ time: tSig + 900, rate: 0.01 }], // adverse to long on intrabar exit bar -> MUST charge!
      baseTimeframe: '15m',
      ctVal: 1,
      lotSize: 1,
      strategy: 'EMA',
      params: execConfig.params,
      config: execConfig,
      warmupBars: 20,
    });
    const subtestBOk =
      simFavIntrabar.trades[0]?.exitReason === 'Objetivo' &&
      simFavIntrabar.trades[0]?.fundingUsdt === 0 &&
      simAdvIntrabar.trades[0]?.exitReason === 'Objetivo' &&
      simAdvIntrabar.trades[0]?.fundingUsdt < 0;

    // Subtest C: FVG limit strict crossing, next-bar target, and minimum-lot rejection logging
    const fvgTssmcBars = makeSyntheticCandles(625, startBase + 900, 900, (i) => {
      const b4h = Math.floor(i / 16);
      let mid = 70 + b4h * 0.85 + (b4h >= 37 ? 5 : 0);
      if (i >= 584 && i <= 595) mid -= 12;
      if (i >= 596 && i <= 620) {
        const pattern: Record<number, { o: number; h: number; l: number; c: number }> = {
          596: { o: 100, h: 105, l: 96, c: 101 },
          597: { o: 101, h: 108, l: 97, c: 102 },
          598: { o: 102, h: 110, l: 98, c: 105 },
          599: { o: 105, h: 130, l: 104, c: 110 },
          600: { o: 110, h: 112, l: 100, c: 102 },
          601: { o: 102, h: 106, l: 96, c: 97 },
          602: { o: 97, h: 99, l: 90, c: 95 },
          603: { o: 95, h: 100, l: 94, c: 98 },
          604: { o: 98, h: 102, l: 95, c: 99 },
          605: { o: 99, h: 101, l: 87, c: 96 }, // sweep j=605
          606: { o: 96, h: 103, l: 95, c: 101 },
          607: { o: 101, h: 108, l: 100, c: 106 }, // 4h #37 closes at 106!
          608: { o: 106, h: 110, l: 105, c: 108 },
          609: { o: 108, h: 112, l: 107, c: 109 }, // candle i-2 high = 112
          610: { o: 109, h: 120, l: 108, c: 118 }, // candle i-1
          611: { o: 118, h: 136, l: 124, c: 134 }, // bar 611: ChoCH > 130 AND bullish FVG [112..124] -> mid = 118!
          // bar 612: ONLY touches limit 118 (low=118.0 -> must NOT fill!)
          612: { o: 130, h: 132, l: 118, c: 128 },
          // bar 613: strictly crosses below 118 (low=116 < 118) AND spikes above huge target (high=300) -> fills at 118, target MUST NOT count on bar 613!
          613: { o: 127, h: 300, l: 116, c: 126 },
          // bar 614: hits target on NEXT bar (high=300) -> MUST close with Objetivo on bar 614!
          614: { o: 126, h: 300, l: 125, c: 128 },
        };
        if (pattern[i]) return pattern[i];
        return { o: 128, h: 129, l: 127, c: 128 };
      }
      return { o: mid - 0.2, h: mid + 1, l: mid - 1, c: mid + 0.2, v: 500 };
    });
    const fvgConfig: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(baseSeed),
      strategy: 'TSSMC',
      params: { stochOversold: 30, targetR: 2, maxBars: 48 },
      costs: {
        ...makeBaseTestBacktestConfig(baseSeed).costs,
        useCostFilter: false,
        useHmmFilter: false,
        allowFvgLimitVariant: true,
      },
    };
    const simFvg = simulateSingleRun({
      bars: fvgTssmcBars,
      funding: [],
      baseTimeframe: '15m',
      ctVal: 1,
      lotSize: 0.01,
      strategy: 'TSSMC',
      params: fvgConfig.params,
      config: fvgConfig,
      warmupBars: 580,
    });
    const fvgTrade = simFvg.trades[0];
    const fvgOk =
      fvgTrade !== undefined &&
      Math.abs(fvgTrade.entryPrice - 118) < 1e-9 &&
      fvgTrade.entryTime === fvgTssmcBars[613].time &&
      fvgTrade.ambiguousBar === true &&
      simFvg.ambiguousBarsCount === 1 &&
      fvgTrade.exitTime === fvgTssmcBars[614].time &&
      fvgTrade.exitReason === 'Objetivo';

    // Rejection when minimum lot is unreachable on FVG limit fill:
    const simFvgTinyLot = simulateSingleRun({
      bars: fvgTssmcBars,
      funding: [],
      baseTimeframe: '15m',
      ctVal: 1,
      lotSize: 1000, // cannot afford 1000 contracts with $10k * 1% risk
      strategy: 'TSSMC',
      params: fvgConfig.params,
      config: fvgConfig,
      warmupBars: 580,
    });
    const fvgRejectionOk =
      simFvgTinyLot.trades.length === 0 &&
      simFvgTinyLot.rejections.some((r) => /lote mínimo/i.test(r.reason));

    // Subtest D: consecutiveLosses resets at start of new UTC day
    // Day 1 (febStart): cross #1 -> stopped out (loss #1), cross #2 same day -> rejected!
    // Day 2 (febStart + 86400): cross #3 on Day 2 -> MUST execute cleanly!
    const dayBars = makeSyntheticCandles(160, febStart + 900, 900, (i) => {
      // Bar 29 closes at 07:30 Day 1; bar 49 closes at 12:30 Day 1; bar 120 closes at 06:15 Day 2
      if (i < 25) return { o: 100, h: 100.5, l: 99.5, c: 100 };
      if (i === 25) return { o: 100, h: 104, l: 99.5, c: 104 }; // Cross 1 on Day 1
      if (i === 26) return { o: 104, h: 104, l: 50, c: 95 }; // Gap/stop loss on Day 1!
      if (i >= 27 && i <= 44) return { o: 95, h: 95.5, l: 94.5, c: 95 };
      if (i === 45) return { o: 95, h: 102, l: 94.5, c: 102 }; // Cross 2 on Day 1 (must be rejected!)
      if (i >= 46 && i <= 114) return { o: 98, h: 98.5, l: 97.5, c: 98 };
      if (i === 115) return { o: 98, h: 105, l: 97.5, c: 105 }; // Cross 3 on Day 2 UTC (must enter!)
      return { o: 105, h: 105.5, l: 104.5, c: 105 };
    });
    const streakConfig: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(baseSeed),
      params: { emaFast: 2, emaSlow: 4, stopAtr: 1 },
      costs: {
        ...makeBaseTestBacktestConfig(baseSeed).costs,
        useCostFilter: false,
        useHmmFilter: false,
        maxConsecutiveLosses: 1,
      },
    };
    const simStreak = simulateSingleRun({
      bars: dayBars,
      funding: [],
      baseTimeframe: '15m',
      ctVal: 1,
      lotSize: 1,
      strategy: 'EMA',
      params: streakConfig.params,
      config: streakConfig,
      warmupBars: 20,
    });
    const rejectedDay1 = simStreak.rejections.some((r) => /Racha máxima/i.test(r.reason));
    const enteredDay2 = simStreak.trades.some(
      (tr) => tr.entryTime >= febStart + 86400
    );
    const subtestDOk = rejectedDay1 && enteredDay2;

    const passed = subtestAOk && subtestBOk && fvgOk && fvgRejectionOk && subtestDOk;
    results.push({
      id: 'execution-entry-funding-fvg-streak',
      name: 'Fase 2.4: Ejecución (apertura real, salidas al open siguiente, funding, FVG límite y racha UTC)',
      category: 'Simulación',
      passed,
      detail: passed
        ? 'entryTime al instante de apertura, salida Tiempo en apertura siguiente, funding 4h/15m sin duplicados ni crédito favorable intravela, FVG requiere cruce y objetivo desde vela siguiente, y racha reinicia cada día UTC.'
        : `Fallo 2.4: A=${subtestAOk}, B=${subtestBOk}, fvg=${fvgOk}, fvgRej=${fvgRejectionOk}, streak=${subtestDOk} (rej=${rejectedDay1}, day2=${enteredDay2})`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // Helper to build clean real DatasetRecord on any timeframe for Phase 3 tests
  const makeRealTestDataset = (
    bars: Candle[],
    tf: '15m' | '1h' | '4h',
    fundingRates: number[] | ((time: number, idx: number) => number) = () => 0.0001,
    estimatedIndices: Set<number> = new Set()
  ): DatasetRecord => {
    const startT = bars[0].time;
    const endT = bars[bars.length - 1].time;
    const funding: FundingPoint[] = [];
    let idx = 0;
    for (let t = startT + 28800; t <= endT; t += 28800) {
      const rate = typeof fundingRates === 'function' ? fundingRates(t, idx) : fundingRates[idx % fundingRates.length];
      funding.push({ time: t, rate, ...(estimatedIndices.has(idx) ? { estimated: true } : {}) });
      idx++;
    }
    const baseSeed = buildSeedDataset('BTC-USDT-SWAP', 1);
    return {
      ...baseSeed,
      id: `okx_p3_${tf}_${bars.length}`,
      label: `BTC-USDT-SWAP · OKX ${tf}`,
      timeframe: tf,
      candles: bars,
      funding,
      startTime: startT,
      endTime: endT,
      quality: auditDataQuality(bars, funding, tf, 'OKX API Pública', 'sha_p3', 0, 0, {
        syntheticOrContaminated: false,
      }),
    };
  };

  // 16. Fase 3.1: Causal pre-window indicator history & WF #1 shift warning
  {
    const t0 = performance.now();
    const startSec = Math.floor(new Date('2025-01-01T00:00:00Z').getTime() / 1000);
    // 720 days of 4h bars = 4320 bars (fits 52d warmup + 365d train + 90d test + 180d final = 687d)
    const bars4h = makeSyntheticCandles(4320, startSec + 14400, 14400, (i) => {
      const day = Math.floor(i / 6);
      const base = 100 + day * 0.1 + (day % 6 === 0 ? 1.5 : -0.8);
      return { o: base - 0.5, h: base + 1.2, l: base - 1.2, c: base + 0.5, v: 300 };
    });
    const ds4h = makeRealTestDataset(bars4h, '4h');

    // A custom strategy needing daily EMA(50) (4,320,000s = 50d) on 4h execution
    const dailyFilterStrat: CustomStrategyDefinition = buildCustomStrategyMeta({
      id: 'p3_daily_ema',
      code: 'P3_DAILY_EMA',
      name: 'Daily EMA50 Prewindow Test',
      isCustom: true,
      origin: 'usuario',
      category: 'Test',
      baseTimeframe: '4h',
      timeframes: ['4h', '1d'],
      directionMode: 'long_only',
      mirrorShorts: false,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'd1',
          left: { indicator: 'close', timeframe: '4h' },
          operator: 'gt',
          right: { kind: 'indicator', indicator: 'ema', timeframe: '1d', period: 50 },
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan: {
        stopType: 'pct',
        stopValue: 3.0,
        targetMode: 'pct',
        targetValue: 3.0,
        maxHoldBars: 6,
      },
      exitSummary: '',
      rulesSummary: [],
      params: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    const reqHistory = computeRequiredPreWindowHistorySec(dailyFilterStrat.code, dailyFilterStrat, {}, false);
    const reqDaysOk = reqHistory.sec === 52 * 86400; // 50 + 2 daily bars = 52 days

    // Evaluate bar at day 90 (= idx 540):
    // In full-series context -> daily EMA(50) is ALREADY valid -> fires long!
    // In isolated 90-day slice starting at bar 540 -> daily EMA(50) is NULL for first 49 days -> returns null!
    const fullCtx = buildStrategyContext(bars4h, dailyFilterStrat.code, {}, dailyFilterStrat, '4h');
    const firesOnFullAt540 =
      evaluateStrategySignalAtBar(fullCtx, 540, dailyFilterStrat.code, {})?.side === 'long';
    const isolatedSlice = bars4h.slice(540, 540 + 540);
    const isoCtx = buildStrategyContext(isolatedSlice, dailyFilterStrat.code, {}, dailyFilterStrat, '4h');
    const nullOnIsolatedDay0 =
      evaluateStrategySignalAtBar(isoCtx, 0, dailyFilterStrat.code, {}) === null;

    // Full WF run shifts WF #1 forward by >= 52 days and sets windowShiftWarning
    const cfgWf: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(ds4h),
      strategy: dailyFilterStrat.code,
      customStrategy: dailyFilterStrat,
      params: {},
      runMode: 'walk_forward',
      costs: { ...makeBaseTestBacktestConfig(ds4h).costs, useHmmFilter: false, useCostFilter: false },
    };
    const wfRun = executeBacktestPipeline(ds4h, cfgWf, 1);
    const shiftedOk =
      Boolean(wfRun.windowShiftWarning) &&
      wfRun.walkForwardWindows.length >= 1 &&
      wfRun.walkForwardWindows[0].trainStart >= bars4h[0].time + 52 * 86400;

    const passed = reqDaysOk && firesOnFullAt540 && nullOnIsolatedDay0 && shiftedOk;
    results.push({
      id: 'phase3-prewindow-causal-history',
      name: 'Fase 3.1: Historia previa causal (indicadores listos día 1 y desplazamiento WF #1)',
      category: 'Validación',
      passed,
      detail: passed
        ? `EMA(50)[1d] requiere ${(reqHistory.sec / 86400).toFixed(0)}d: dispara en barra 540 con contexto continuo (null aislada), y WF #1 arranca desplazada (${wfRun.windowShiftWarning}).`
        : `Fallo 3.1: req=${reqHistory.sec / 86400}d, full540=${firesOnFullAt540}, isoNull=${nullOnIsolatedDay0}, shift=${shiftedOk} (${wfRun.windowShiftWarning})`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 17. Fase 3.2: HMM active inside WF test windows, <50 train trades -> noSelection, cross-version holdout contamination & prior-12m final selection
  {
    const t0 = performance.now();
    const startSec = Math.floor(new Date('2025-01-01T00:00:00Z').getTime() / 1000);
    // 700 days of 1h bars (16800 bars): periodic clean crosses every ~24h so > 150 trades in 12m training
    const bars1h = makeSyntheticCandles(16800, startSec + 3600, 3600, (i) => {
      const cycle = i % 24;
      const base = 100 + (cycle < 12 ? cycle * 0.45 : (24 - cycle) * 0.45) + i * 0.002;
      return { o: base - 0.15, h: base + 0.45, l: base - 0.45, c: base + 0.15, v: 400 };
    });
    const ds1h = makeRealTestDataset(bars1h, '1h');
    const custom1h = buildCustomStrategyMeta({
      id: 'p3_wf_hmm',
      code: 'P3_WF_HMM',
      name: '1h Cross Test',
      isCustom: true,
      origin: 'usuario',
      category: 'Test',
      baseTimeframe: '1h',
      timeframes: ['1h'],
      directionMode: 'long_only',
      mirrorShorts: false,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'h1',
          left: { indicator: 'ema', timeframe: '1h', period: 3 },
          operator: 'crosses_above',
          right: { kind: 'indicator', indicator: 'ema', timeframe: '1h', period: 9 },
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan: {
        stopType: 'pct',
        stopValue: 2.0,
        targetMode: 'pct',
        targetValue: 2.0,
        maxHoldBars: 10,
      },
      exitSummary: '',
      rulesSummary: [],
      params: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    // Subtest A: HMM timeline allows training (> 240h..trainEnd = strong_up) but VETOES OOS WF test windows (sideways=1.0)
    const wfTrainEndApprox = bars1h[0].time + (10 + 365) * 86400; // shift=10d (HMM 240h) + 365d train
    const wfCutoffApprox = bars1h[bars1h.length - 1].time - 180 * 86400;
    const hmmOverride = bars1h.map((b) => {
      const inWfOos = b.time >= wfTrainEndApprox && b.time <= wfCutoffApprox;
      return {
        time: b.time,
        state: (inWfOos ? 'sideways' : 'strong_up') as 'sideways' | 'strong_up',
        probabilities: inWfOos
          ? { strong_down: 0, down: 0, sideways: 1, up: 0, strong_up: 0 }
          : { strong_down: 0, down: 0, sideways: 0, up: 0, strong_up: 1 },
      };
    });

    const cfgHmmWf: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(ds1h),
      strategy: custom1h.code,
      customStrategy: custom1h,
      params: {},
      runMode: 'walk_forward',
      costs: { ...makeBaseTestBacktestConfig(ds1h).costs, useHmmFilter: true, useCostFilter: false },
    };
    const runHmmVeto = executeBacktestPipeline(ds1h, cfgHmmWf, 1, undefined, { hmmTimelineOverride: hmmOverride });
    const wfSelected = runHmmVeto.walkForwardWindows.some((w) => !w.noSelection && w.trainTrades >= 50);
    const hmmVetoedAllOos =
      wfSelected &&
      runHmmVeto.metrics.totalTrades === 0 &&
      runHmmVeto.trades.length === 0 && // Must NOT leak mainSim.trades!
      runHmmVeto.rejections.some((r) => /HMM vetó/i.test(r.reason));

    // Subtest B: <50 training trades -> noSelection: true & positive: false
    const sparseBars = makeSyntheticCandles(16800, startSec + 3600, 3600, (i) => {
      // Only 5 crosses across entire 620 days (every 3000 bars)
      const mod = i % 3000;
      const c = mod === 100 ? 105 : 100;
      return { o: 100, h: c + 0.5, l: 99.5, c, v: 400 };
    });
    const dsSparse = makeRealTestDataset(sparseBars, '1h');
    const runSparse = executeBacktestPipeline(
      dsSparse,
      {
        ...cfgHmmWf,
        datasetId: dsSparse.id,
        costs: { ...cfgHmmWf.costs, useHmmFilter: false },
      },
      2
    );
    const noSelectionOk =
      runSparse.walkForwardWindows.length >= 1 &&
      runSparse.walkForwardWindows.every((w) => w.noSelection === true && w.positive === false && w.testTrades === 0);

    // Subtest C: Cross-version final holdout contamination (v1 -> v2)
    const cfgNoHmm: BacktestRequestConfig = {
      ...cfgHmmWf,
      strategyVersion: 'v1',
      costs: { ...cfgHmmWf.costs, useHmmFilter: false },
    };
    const runV1 = executeBacktestPipeline(ds1h, cfgNoHmm, 3);
    const runV2Contaminated = executeBacktestPipeline(
      ds1h,
      { ...cfgNoHmm, strategyVersion: 'v2' },
      4,
      undefined,
      {
        priorRuns: [
          {
            id: runV1.id,
            strategy: runV1.config.strategy,
            market: runV1.config.market,
            startDate: runV1.config.startDate,
            endDate: runV1.config.endDate,
            runMode: runV1.config.runMode,
            finalTestExpectancyR: runV1.metrics.finalTestExpectancyR,
            syntheticData: false,
          },
        ],
      }
    );
    const contaminationOk =
      runV1.finalTestContaminated === false &&
      runV2Contaminated.finalTestContaminated === true &&
      runV2Contaminated.verdict === 'Descartada' &&
      runV2Contaminated.criteria.some((c) => c.id === 'final_test' && !c.passed && !c.insufficient);

    // Subtest D: Final 6m uses best params from prior 12m, NOT arbitrary user config.params
    const paramCustom: CustomStrategyDefinition = buildCustomStrategyMeta({
      ...custom1h,
      id: 'p3_param_sel',
      code: 'P3_PARAM_SEL',
      riskPlan: { stopType: 'pct', stopValue: 0.5, targetMode: 'pct', targetValue: 0.5, maxHoldBars: 10 },
      params: buildDefaultParamsFromRisk({
        stopType: 'pct',
        stopValue: 0.5,
        targetMode: 'pct',
        targetValue: 0.5,
        maxHoldBars: 10,
      }),
    });
    // Use tiny maxLeverage/high risk? Wait: with stopValue=0.5% (+0.05*2 fees) vs stopValue=1.25%,
    // let's ensure cost filter rejects stopValue <= 0.55% (0.10 / (0.50+0.10) = 0.166 <= 0.20, wait: 0.30% -> 0.10/0.40 = 0.25 > 0.20 -> REJECTED!)
    // So user starts at stopValue = 0.3% (0 trades because cost filter rejects > 0.20R), while grid includes 0.55% / 0.80% (>= 50 trades!).
    // Under old buggy code that evaluated final 6m with config.params (stopValue=0.3%), finalTestTrades would be 0!
    // Under fixed code, prior 12m picks stopValue >= 0.55% and final 6m trades > 0!
    const cfgParamSelect: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(ds1h),
      strategy: paramCustom.code,
      customStrategy: paramCustom,
      params: { stopValue: 0.3, targetValue: 1.5, maxHoldBars: 10 },
      runMode: 'walk_forward',
      costs: {
        ...makeBaseTestBacktestConfig(ds1h).costs,
        useHmmFilter: false,
        useCostFilter: true,
        costFilterMaxR: 0.2,
        takerFeePct: 0.05,
      },
    };
    const runPrior12mParam = executeBacktestPipeline(ds1h, cfgParamSelect, 5);
    const finalUsedPrior12mOk = runPrior12mParam.metrics.finalTestTrades > 0;

    const passed = hmmVetoedAllOos && noSelectionOk && contaminationOk && finalUsedPrior12mOk;
    results.push({
      id: 'phase3-wf-hmm-noselection-contamination',
      name: 'Fase 3.2: HMM en OOS WF, <50 ops sin selección, contaminación entre versiones y parámetros finales de 12m previos',
      category: 'Validación',
      passed,
      detail: passed
        ? 'HMM vetó señales en ventana OOS sin filtrar operaciones de muestra; <50 ops marcó sin selección; v2 heredó contaminación del holdout; y los 6m finales usaron el óptimo de los 12m previos.'
        : `Fallo 3.2: hmmVeto=${hmmVetoedAllOos}, noSel=${noSelectionOk}, contam=${contaminationOk}, prior12m=${finalUsedPrior12mOk} (finalTrades=${runPrior12mParam.metrics.finalTestTrades})`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 18. Fase 3.3: Verdict strictly OOS (in-sample win + OOS loss -> Descartada; simple -> Insuficiente; estimated OOS funding -> <= Insuficiente)
  {
    const t0 = performance.now();
    const startSec = Math.floor(new Date('2025-01-01T00:00:00Z').getTime() / 1000);
    // 750 days of 4h bars = 4500 bars (wfBars=570d -> two 3m WF test windows [365d..545d]).
    // Strategy enters on EMA(2) crosses_above EMA(6), stop 1.0%, target 3.0%.
    // Regime switches cleanly by timestamp:
    // - Months 1..12 + final 6m (bars < 2190 or >= 3270): clean steady rallies after cross -> targets hit (+3R wins!)
    // - OOS WF test region (bars 2190..3269, days 365..545): sharp whipsaws downward right after crosses -> stops hit (-1R losses!)
    const bars4h = makeSyntheticCandles(4500, startSec + 14400, 14400, (i) => {
      const inOosZone = i >= 2190 && i < 3270;
      const ph = i % 10;
      if (!inOosZone) {
        // Every 10 bars: flat/down 0..3 around 100, cross at 4 (101.2), continuous rally from 101.25 open at ph=5 up to 105.0 -> hits +3% target!
        const closes = [100, 99.5, 99.2, 99.3, 101.2, 103.5, 105.0, 105.2, 102.0, 100.5];
        const opens = [100.2, 99.9, 99.4, 99.2, 99.4, 101.25, 103.5, 105.0, 104.5, 101.8];
        const o = opens[ph];
        const c = closes[ph];
        return { o, h: Math.max(o, c) + 0.3, l: Math.min(o, c) - 0.1, c, v: 300 };
      } else {
        // Inside OOS: cross up at ph=4 (101.2), then continuous drop from 101.15 open at ph=5 down to 96.5 -> hits -1% stop every time!
        const closes = [100, 99.5, 99.2, 99.3, 101.2, 96.5, 96.0, 98.0, 99.5, 100];
        const opens = [100.1, 99.9, 99.4, 99.2, 99.4, 101.15, 96.6, 96.1, 98.1, 99.6];
        const o = opens[ph];
        const c = closes[ph];
        return { o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.3, c, v: 300 };
      }
    });
    const dsDiv = makeRealTestDataset(bars4h, '4h');
    const divStrat: CustomStrategyDefinition = buildCustomStrategyMeta({
      id: 'p3_oos_div',
      code: 'P3_OOS_DIV',
      name: 'OOS Divergence Strat',
      isCustom: true,
      origin: 'usuario',
      category: 'Test',
      baseTimeframe: '4h',
      timeframes: ['4h'],
      directionMode: 'long_only',
      mirrorShorts: false,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'c1',
          left: { indicator: 'ema', timeframe: '4h', period: 2 },
          operator: 'crosses_above',
          right: { kind: 'indicator', indicator: 'ema', timeframe: '4h', period: 6 },
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan: { stopType: 'pct', stopValue: 1.0, targetMode: 'pct', targetValue: 3.0, maxHoldBars: 6 },
      exitSummary: '',
      rulesSummary: [],
      params: buildDefaultParamsFromRisk({
        stopType: 'pct',
        stopValue: 1.0,
        targetMode: 'pct',
        targetValue: 3.0,
        maxHoldBars: 6,
      }),
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    const cfgDiv: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(dsDiv),
      strategy: divStrat.code,
      customStrategy: divStrat,
      params: { stopValue: 1.0, targetValue: 3.0, maxHoldBars: 6 },
      runMode: 'walk_forward',
      costs: { ...makeBaseTestBacktestConfig(dsDiv).costs, useHmmFilter: false, useCostFilter: false },
    };
    const wfDiverge = executeBacktestPipeline(dsDiv, cfgDiv, 1);
    const simpleDiverge = executeBacktestPipeline(dsDiv, { ...cfgDiv, runMode: 'simple' }, 2);

    const inSampleWinOosLoseOk =
      (wfDiverge.inSampleMetrics?.netUsdt ?? -1) > 0 &&
      wfDiverge.metrics.netUsdt < 0 &&
      wfDiverge.metrics.expectancyR < 0 &&
      wfDiverge.verdict === 'Descartada';
    const simpleAlwaysInsufOk = simpleDiverge.verdict === 'Insuficiente';

    // Subtest B: All-winning 650-day 4h trend (> 100 OOS trades, beats random 200x, 3x3 all positive, final 6m wins)
    // vs same dataset with 1 estimated funding point inside OOS -> verdict MUST cap at 'Insuficiente'
    const barsWin = makeSyntheticCandles(4800, startSec + 14400, 14400, (i) => {
      // Every 5 bars: dip at ph=0..1 (99.8->99.2), cross up at ph=2 (101.2), rally ph=3..4 (103.5)
      // Across ~150 days of WF OOS windows (~900 bars -> ~180 trades >= 100!).
      // Random entries enter uniformly across all phases (hitting dips ph=0..1 or late peak ph=4 -> lose/flat),
      // while signal enters strictly at ph=3 open (101.2->103.5 win!).
      const ph = i % 5;
      const map = [100.0, 99.1, 101.2, 103.6, 102.0];
      const prev = map[ph];
      return { o: ph === 3 ? 101.2 : prev, h: prev + 0.35, l: prev - 0.35, c: prev, v: 400 };
    });
    const dsCleanWin = makeRealTestDataset(barsWin, '4h', () => 0);
    const estIdx = dsCleanWin.funding.findIndex(
      (fp) => fp.time > startSec + 400 * 86400 && fp.time < startSec + 500 * 86400
    );
    const dsEstOos = makeRealTestDataset(
      barsWin,
      '4h',
      () => 0,
      new Set(estIdx >= 0 ? [estIdx] : [1200])
    );

    const winStrat: CustomStrategyDefinition = buildCustomStrategyMeta({
      ...divStrat,
      id: 'p3_win_est',
      code: 'P3_WIN_EST',
      longConditions: [
        {
          id: 'w1',
          left: { indicator: 'close', timeframe: '4h' },
          operator: 'crosses_above',
          right: { kind: 'indicator', indicator: 'sma', timeframe: '4h', period: 3 },
        },
      ],
      riskPlan: { stopType: 'pct', stopValue: 1.5, targetMode: 'pct', targetValue: 2.0, maxHoldBars: 4 },
      params: buildDefaultParamsFromRisk({
        stopType: 'pct',
        stopValue: 1.5,
        targetMode: 'pct',
        targetValue: 2.0,
        maxHoldBars: 4,
      }),
    });
    const cfgWin: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(dsCleanWin),
      strategy: winStrat.code,
      customStrategy: winStrat,
      params: { stopValue: 1.5, targetValue: 2.0, maxHoldBars: 4 },
      runMode: 'walk_forward',
      costs: {
        ...makeBaseTestBacktestConfig(dsCleanWin).costs,
        useHmmFilter: false,
        useCostFilter: false,
        makerFeePct: 0,
        takerFeePct: 0.01,
        slippageBps: 1,
      },
      thresholds: {
        ...makeBaseTestBacktestConfig(dsCleanWin).thresholds,
        minOutOfSampleTrades: 50,
      },
    };
    const runCleanWin = executeBacktestPipeline(dsCleanWin, cfgWin, 3);
    const runEstOos = executeBacktestPipeline(
      dsEstOos,
      { ...cfgWin, datasetId: dsEstOos.id },
      4
    );

    const estCapOk =
      runCleanWin.verdict === 'Candidata a demo' &&
      (runEstOos.estimatedFundingInOos ?? 0) >= 1 &&
      runEstOos.verdict === 'Insuficiente';

    const passed = inSampleWinOosLoseOk && simpleAlwaysInsufOk && estCapOk;
    results.push({
      id: 'phase3-oos-verdict-and-estimated-cap',
      name: 'Fase 3.3: Veredicto solo fuera de muestra, simple=Insuficiente y tope por funding estimado OOS',
      category: 'Validación',
      passed,
      detail: passed
        ? `Ganadora in-sample (+${wfDiverge.inSampleMetrics?.netUsdt.toFixed(0)}) pero perdedora OOS (${wfDiverge.metrics.netUsdt.toFixed(0)}) -> Descartada; simple -> Insuficiente; 1 punto estimado en OOS rebajó Candidata a demo -> Insuficiente.`
        : `Fallo 3.3: diverge=${inSampleWinOosLoseOk} (in=${wfDiverge.inSampleMetrics?.netUsdt.toFixed(1)}, oos=${wfDiverge.metrics.netUsdt.toFixed(1)}, v=${wfDiverge.verdict}), simple=${simpleAlwaysInsufOk}, estCap=${estCapOk} (clean=${runCleanWin.verdict}, est=${runEstOos.verdict}, estPts=${runEstOos.estimatedFundingInOos})`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 19. Fase 3.4: Random baseline benchmark strictly inside OOS intervals, applies real funding, deterministic in R
  {
    const t0 = performance.now();
    const febStart = Math.floor(new Date('2026-02-01T00:00:00Z').getTime() / 1000);
    // 300 hourly bars:
    // [0..149] (in-sample): price crashes sharply from 1000 down to 100 (every random long loses badly!)
    // [150..299] (OOS interval): price climbs cleanly +0.5% every bar (random long with zero funding wins!)
    const rbBars = makeSyntheticCandles(300, febStart + 3600, 3600, (i) => {
      if (i < 150) {
        const p = Math.max(100, 1000 - i * 6);
        return { o: p + 2, h: p + 3, l: p - 8, c: p - 6 };
      }
      const p = 100 * Math.pow(1.004, i - 150);
      return { o: p * 0.999, h: p * 1.005, l: p * 0.998, c: p * 1.004 };
    });

    const tSplit = rbBars[150].time;
    const tEnd = rbBars[299].time + 1;
    const sampleTrades: TradeRecord[] = Array.from({ length: 20 }, (_, idx) => ({
      id: idx + 1,
      entryTime: tSplit,
      exitTime: tSplit + 5 * 3600,
      side: 'long',
      contracts: 1,
      entryPrice: 100,
      exitPrice: 102,
      stopPrice: 95, // 5% stop -> won't hit in smooth +0.4% drift
      targetPrice: 110,
      exitReason: 'Tiempo',
      grossUsdt: 20,
      feesUsdt: 1,
      fundingUsdt: 0,
      netUsdt: 19,
      rMultiple: 0.25,
      regimeAtEntry: 'sin_filtro',
      ambiguousBar: false,
      sample: 'prueba',
    }));

    const baseSeed = buildSeedDataset('BTC-USDT-SWAP', 1);
    const rbCfg: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(baseSeed),
      costs: {
        ...makeBaseTestBacktestConfig(baseSeed).costs,
        takerFeePct: 0.01,
        slippageBps: 0,
      },
    };

    const resNoFund = runRandomBaselineBenchmark(
      rbBars,
      [],
      sampleTrades,
      [{ start: tSplit, end: tEnd }],
      rbCfg,
      1,
      0.01,
      42,
      3600,
      60
    );
    const resNoFundRepeat = runRandomBaselineBenchmark(
      rbBars,
      [],
      sampleTrades,
      [{ start: tSplit, end: tEnd }],
      rbCfg,
      1,
      0.01,
      42,
      3600,
      60
    );

    const highPosFunding: FundingPoint[] = rbBars
      .slice(150)
      .map((b) => ({ time: b.time, rate: 0.02 })); // 2% positive funding per hour hurts longs!
    const resHighFund = runRandomBaselineBenchmark(
      rbBars,
      highPosFunding,
      sampleTrades,
      [{ start: tSplit, end: tEnd }],
      rbCfg,
      1,
      0.01,
      42,
      3600,
      60
    );

    const passed =
      resNoFund.medianExpectancyR > 0 &&
      resNoFund.medianExpectancyR === resNoFundRepeat.medianExpectancyR &&
      resNoFund.percentile === resNoFundRepeat.percentile &&
      resHighFund.medianExpectancyR < 0 &&
      resHighFund.percentile > resNoFund.percentile;

    results.push({
      id: 'phase3-random-baseline-oos-funding-r',
      name: 'Fase 3.4: Referencia aleatoria solo en intervalos OOS, con funding real y en R',
      category: 'Validación',
      passed,
      detail: passed
        ? `Muestreo OOS aislado del desplome in-sample: mediana sin funding +${resNoFund.medianExpectancyR.toFixed(3)}R; con funding positivo alto cae a ${resHighFund.medianExpectancyR.toFixed(3)}R (determinista con semilla 42).`
        : `Fallo 3.4: noFund=${resNoFund.medianExpectancyR.toFixed(3)}R (P${resNoFund.percentile}), highFund=${resHighFund.medianExpectancyR.toFixed(3)}R (P${resHighFund.percentile})`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 20. Fase 3.5: Pre-holdout 3x3 stability ignores final 6m, fails on ANY losing or 0-trade neighbor, and detects boundary clamping
  {
    const t0 = performance.now();
    const startSec = Math.floor(new Date('2025-01-01T00:00:00Z').getTime() / 1000);
    // 100 bars of 4h pre-holdout with regular crosses, plus 20 bars in final holdout
    const bars = makeSyntheticCandles(120, startSec + 14400, 14400, (i) => {
      const ph = i % 6;
      // Clean rallies inside [0..99], poison crash in [100..119]
      if (i < 100) {
        const map = [100.0, 99.1, 101.2, 104.2, 104.5, 102.0];
        const prev = map[ph];
        return { o: ph === 3 ? 101.2 : prev, h: prev + 0.35, l: ph === 3 ? 101.1 : prev - 0.35, c: prev };
      }
      const c = 100 - (i - 100) * 3;
      return { o: c + 1, h: c + 2, l: c - 4, c };
    });
    const wfSlice = bars.slice(0, 100);
    const evalEnd = wfSlice[wfSlice.length - 1].time + 1;

    const stratStab: CustomStrategyDefinition = buildCustomStrategyMeta({
      id: 'p3_stab',
      code: 'P3_STAB',
      name: 'Stability Strat',
      isCustom: true,
      origin: 'usuario',
      category: 'Test',
      baseTimeframe: '4h',
      timeframes: ['4h'],
      directionMode: 'long_only',
      mirrorShorts: false,
      longLogic: 'AND',
      longConditions: [
        {
          id: 's1',
          left: { indicator: 'close', timeframe: '4h' },
          operator: 'crosses_above',
          right: { kind: 'indicator', indicator: 'sma', timeframe: '4h', period: 3 },
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan: { stopType: 'pct', stopValue: 1.5, targetMode: 'pct', targetValue: 2.0, maxHoldBars: 4 },
      exitSummary: '',
      rulesSummary: [],
      params: [
        { key: 'stopValue', label: 'Stop (%)', min: 1.0, max: 3.0, step: 0.5, defaultValue: 1.5 },
        { key: 'targetValue', label: 'Target (%)', min: 1.0, max: 3.0, step: 0.5, defaultValue: 2.0 },
      ],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    const baseSeed = buildSeedDataset('BTC-USDT-SWAP', 1);
    const stabCfg: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(baseSeed),
      strategy: stratStab.code,
      customStrategy: stratStab,
      params: { stopValue: 1.5, targetValue: 2.0 },
      costs: {
        ...makeBaseTestBacktestConfig(baseSeed).costs,
        useHmmFilter: false,
        useCostFilter: true,
        costFilterMaxR: 0.14, // Let's calibrate: with takerFee 0.05%*2 = 0.10%:
        // stopValue=1.0 -> 0.10/1.10 = 0.091; what if takerFeePct=0.10%? 0.20 / (stop + 0.20):
        // At stop=1.0 -> 0.20/1.20 = 0.1667 (> 0.14 -> REJECTED -> 0 trades for param0=1.0 column!)
        // At stop=1.5 -> 0.20/1.70 = 0.1176 (<= 0.14 -> PASSES!)
        // At stop=2.0 -> 0.20/2.20 = 0.0909 (<= 0.14 -> PASSES!)
        takerFeePct: 0.1,
        slippageBps: 0,
      },
    };

    // Full 9-cell check with poison 0-trades column on stopValue=1.0 (cost filter rejects stop=1.0 -> 3 cells have 0 trades, 6 cells win!)
    // OLD bug checked `positive >= 6` (out of 9) and ignored 0-trade cells -> wrongly passed!
    // NEW rule requires ALL 8 neighbors > 0R AND > 0 trades -> MUST fail!
    const stabFailZero = evaluateStability3x3(
      wfSlice,
      [],
      '4h',
      1,
      0.01,
      stabCfg,
      [],
      [],
      wfSlice[0].time,
      evalEnd
    );
    const positiveCountZero = stabFailZero.neighborHeatmap.filter((c) => c.expectancyR > 0).length;
    const failsOnZeroTradesOk =
      stabFailZero.neighborHeatmap.length === 9 &&
      positiveCountZero >= 6 &&
      stabFailZero.neighborHeatmap.some((c) => c.trades === 0) &&
      !stabFailZero.neighborStabilityPositive;

    // Healthy 9-cell check (useCostFilter: false so all 9 cells have trades > 0 and expectancy > 0)
    const stabPassAll = evaluateStability3x3(
      wfSlice,
      [],
      '4h',
      1,
      0.01,
      { ...stabCfg, costs: { ...stabCfg.costs, useCostFilter: false } },
      [],
      [],
      wfSlice[0].time,
      evalEnd
    );
    const allNineWinOk =
      stabPassAll.neighborHeatmap.length === 9 &&
      stabPassAll.neighborStabilityPositive === true &&
      stabPassAll.neighborGridSummary.atBoundary === false;

    // Boundary clamping check: put stopValue at min (1.0) -> evaluates 6/9 cells & sets atBoundary: true
    const stabBoundary = evaluateStability3x3(
      wfSlice,
      [],
      '4h',
      1,
      0.01,
      {
        ...stabCfg,
        params: { stopValue: 1.0, targetValue: 2.0 },
        costs: { ...stabCfg.costs, useCostFilter: false },
      },
      [],
      [],
      wfSlice[0].time,
      evalEnd
    );
    const boundaryOk =
      stabBoundary.neighborGridSummary.expectedCells === 9 &&
      stabBoundary.neighborGridSummary.evaluatedCells === 6 &&
      stabBoundary.neighborGridSummary.atBoundary === true;

    const passed = failsOnZeroTradesOk && allNineWinOk && boundaryOk;
    results.push({
      id: 'phase3-stability-3x3-strict',
      name: 'Fase 3.5: Estabilidad 3×3 exige todas las vecinas > 0R y > 0 ops, pre-holdout y detecta límite',
      category: 'Validación',
      passed,
      detail: passed
        ? `Rejilla con ${positiveCountZero}/9 positivas pero vecinas en 0 ops falla correctamente; con todas las vecinas >0 ops pasa (9/9); en límite mínimo marca atBoundary (6/9).`
        : `Fallo 3.5: zeroFail=${failsOnZeroTradesOk} (pos=${positiveCountZero}, stab=${stabFailZero.neighborStabilityPositive}), allWin=${allNineWinOk}, boundary=${boundaryOk}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 21. Fase 3.6: Legacy engine invalidation & Titán payload safeguards
  {
    const t0 = performance.now();
    const baseSeed = buildSeedDataset('BTC-USDT-SWAP', 1);
    const templateCfg: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(baseSeed),
      datasetId: 'okx_btc_15m_real',
    };
    const validRun: BacktestRun = {
      id: 'run_v3_valid',
      attemptNumber: 1,
      createdAt: '2026-06-01T00:00:00Z',
      engineVersion: CURRENT_ENGINE_VERSION,
      dataSource: 'OKX API Pública',
      config: templateCfg,
      dataHash: 'abc123',
      verdict: 'Candidata a demo',
      verdictReason: 'Supera los 9 criterios.',
      criteria: [],
      metrics: {
        totalTrades: 120,
        winRatePct: 55,
        netUsdt: 1500,
        grossUsdt: 1800,
        feesUsdt: 250,
        fundingUsdt: -50,
        avgCostR: 0.08,
        expectancyR: 0.25,
        ci95LowerR: 0.08,
        ci95UpperR: 0.42,
        profitFactor: 1.5,
        avgWinR: 1.8,
        avgLossR: -1.0,
        maxDrawdownPct: 9.5,
        worstStreakDays: 14,
        sharpe: 1.9,
        sortino: 2.4,
        timeInMarketPct: 22,
        tradesPerMonth: 10,
        ambiguousBarsCount: 0,
        buyHoldReturnPct: 20,
        buyHoldMaxDrawdownPct: 18,
        randomPercentile: 98,
        randomMedianNetUsdt: 100,
        randomMedianExpectancyR: 0.01,
        neighborStabilityPositive: true,
        finalTestExpectancyR: 0.18,
        finalTestTrades: 28,
      },
      slippageScenarios: [],
      trades: [],
      equityCurve: [],
      rejections: [],
      walkForwardWindows: [],
      hmmTimeline: [],
      breakdowns: { byYear: [], byMonth: [], bySide: [], byExitReason: [], byRegime: [] },
      syntheticData: false,
      estimatedFundingInPeriod: 0,
      estimatedFundingInOos: 0,
      finalTestContaminated: false,
      durationMs: 12,
    };

    const legacyRun: BacktestRun = { ...validRun, id: 'run_legacy', engineVersion: undefined };
    const oldVersionRun: BacktestRun = { ...validRun, id: 'run_old', engineVersion: '2.0.0' };
    const synthRun: BacktestRun = {
      ...validRun,
      id: 'run_synth',
      dataSource: 'Archivo Local Semilla',
      syntheticData: true,
    };
    const contamRun: BacktestRun = {
      ...validRun,
      id: 'run_contam',
      finalTestContaminated: true,
    };
    const estRun: BacktestRun = {
      ...validRun,
      id: 'run_est',
      estimatedFundingInOos: 4,
    };

    const validPayload = buildTitanBacktestPayload(validRun, 'EMA', '15m', 'OKX API Pública');
    const legacyBlocked =
      isLegacyEngineRun(legacyRun) &&
      isLegacyEngineRun(oldVersionRun) &&
      !isLegacyEngineRun(validRun) &&
      buildTitanBacktestPayload(legacyRun, 'EMA', '15m', 'OKX API Pública') === null &&
      buildTitanBacktestPayload(oldVersionRun, 'EMA', '15m', 'OKX API Pública') === null;
    const synthBlocked =
      buildTitanBacktestPayload(synthRun, 'EMA', '15m', 'Archivo Local Semilla') === null;
    const contamDowngraded =
      buildTitanBacktestPayload(contamRun, 'EMA', '15m', 'OKX API Pública')?.verdict === 'Descartada';
    const estDowngraded =
      buildTitanBacktestPayload(estRun, 'EMA', '15m', 'OKX API Pública')?.verdict === 'Insuficiente';

    const passed =
      validPayload !== null &&
      validPayload.engineVersion === CURRENT_ENGINE_VERSION &&
      validPayload.dataSource === 'OKX API Pública' &&
      validPayload.hasEstimatedFunding === false &&
      legacyBlocked &&
      synthBlocked &&
      contamDowngraded &&
      estDowngraded;

    results.push({
      id: 'phase3-engine-version-and-titan-guards',
      name: 'Fase 3.6: Guardas de versión de motor y publicación segura hacia Titán',
      category: 'Validación',
      passed,
      detail: passed
        ? `Motor v${CURRENT_ENGINE_VERSION} validado; ejecuciones antiguas o sintéticas bloqueadas en Titán y resultados contaminados/estimados degradados fuera de Candidata a demo.`
        : `Fallo 3.6: valid=${Boolean(validPayload)}, legacy=${legacyBlocked}, synth=${synthBlocked}, contam=${contamDowngraded}, est=${estDowngraded}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 22. Shared version constant & Titan 422 server guard
  {
    const t0 = performance.now();
    const okCurr = validateTitanResultPayload({
      runId: 'r_ok',
      verdict: 'Candidata a demo',
      engineVersion: CURRENT_ENGINE_VERSION,
      dataSource: 'OKX API Pública',
      syntheticData: false,
      finalTestContaminated: false,
      hasEstimatedFunding: false,
    });
    const rejOld = validateTitanResultPayload({
      runId: 'r_old',
      verdict: 'Candidata a demo',
      engineVersion: '2.0.0',
      dataSource: 'OKX API Pública',
    });
    const rejMissing = validateTitanResultPayload({
      runId: 'r_missing',
      verdict: 'Candidata a demo',
      dataSource: 'OKX API Pública',
    });
    const rejSynth = validateTitanResultPayload({
      runId: 'r_synth',
      verdict: 'Candidata a demo',
      engineVersion: CURRENT_ENGINE_VERSION,
      dataSource: 'Archivo Local Semilla',
      syntheticData: true,
    });
    const rejContam = validateTitanResultPayload({
      runId: 'r_contam',
      verdict: 'Candidata a demo',
      engineVersion: CURRENT_ENGINE_VERSION,
      dataSource: 'OKX API Pública',
      finalTestContaminated: true,
    });
    const rejEst = validateTitanResultPayload({
      runId: 'r_est',
      verdict: 'Candidata a demo',
      engineVersion: CURRENT_ENGINE_VERSION,
      dataSource: 'OKX API Pública',
      hasEstimatedFunding: true,
      estimatedFundingPoints: 1,
    });

    const passed =
      okCurr === null &&
      rejOld?.status === 422 &&
      rejMissing?.status === 422 &&
      rejSynth?.status === 422 &&
      rejContam?.status === 422 &&
      rejEst?.status === 422;

    results.push({
      id: 'shared-version-titan-422-guard',
      name: 'Ajuste 1: Constante única CURRENT_ENGINE_VERSION en motor y guard 422 Titán',
      category: 'Validación',
      passed,
      detail: passed
        ? `validateTitanResultPayload acepta únicamente motor v${CURRENT_ENGINE_VERSION} limpio y devuelve HTTP 422 para versiones previas/ausentes, datos semilla, holdout contaminado y funding estimado.`
        : `Fallo Ajuste 1: ok=${JSON.stringify(okCurr)}, old=${rejOld?.status}, missing=${rejMissing?.status}, synth=${rejSynth?.status}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 23. FVG limit execution timestamp convention (touch -> bar close, open gap -> bar open, conflict -> Ambiguas)
  {
    const t0 = performance.now();
    const startBase = Math.floor(new Date('2026-02-01T00:00:00Z').getTime() / 1000);
    const makeFvgScenarioBars = (
      bar612: { o: number; h: number; l: number; c: number },
      bar613: { o: number; h: number; l: number; c: number },
      bar614: { o: number; h: number; l: number; c: number }
    ): Candle[] =>
      makeSyntheticCandles(625, startBase + 900, 900, (i) => {
        const b4h = Math.floor(i / 16);
        let mid = 70 + b4h * 0.85 + (b4h >= 37 ? 5 : 0);
        if (i >= 584 && i <= 595) mid -= 12;
        if (i >= 596 && i <= 620) {
          const pattern: Record<number, { o: number; h: number; l: number; c: number }> = {
            596: { o: 100, h: 105, l: 96, c: 101 },
            597: { o: 101, h: 108, l: 97, c: 102 },
            598: { o: 102, h: 110, l: 98, c: 105 },
            599: { o: 105, h: 130, l: 104, c: 110 },
            600: { o: 110, h: 112, l: 100, c: 102 },
            601: { o: 102, h: 106, l: 96, c: 97 },
            602: { o: 97, h: 99, l: 90, c: 95 },
            603: { o: 95, h: 100, l: 94, c: 98 },
            604: { o: 98, h: 102, l: 95, c: 99 },
            605: { o: 99, h: 101, l: 87, c: 96 }, // sweep bar, min low = 87 -> stopPrice = 87!
            606: { o: 96, h: 103, l: 95, c: 101 },
            607: { o: 101, h: 108, l: 100, c: 106 },
            608: { o: 106, h: 110, l: 105, c: 108 },
            609: { o: 108, h: 112, l: 107, c: 109 },
            610: { o: 109, h: 120, l: 108, c: 118 },
            611: { o: 118, h: 136, l: 124, c: 134 }, // bullish FVG [112..124] -> limitPrice = 118, risk=31, target=180
            612: bar612,
            613: bar613,
            614: bar614,
          };
          if (pattern[i]) return pattern[i];
          return { o: 128, h: 129, l: 127, c: 128 };
        }
        return { o: mid - 0.2, h: mid + 1, l: mid - 1, c: mid + 0.2, v: 500 };
      });

    const baseSeed = buildSeedDataset('BTC-USDT-SWAP', 1);
    const fvgCfg: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(baseSeed),
      strategy: 'TSSMC',
      params: { stochOversold: 30, targetR: 2, maxBars: 48 },
      costs: {
        ...makeBaseTestBacktestConfig(baseSeed).costs,
        slippageBps: 0,
        useCostFilter: false,
        useHmmFilter: false,
        allowFvgLimitVariant: true,
      },
    };

    // Case A: Intrabar limit cross (no stop/target touched on bar 613) -> entryTime MUST equal bar[613].time (close!), NOT mid-bar;
    // funding at bar[613].time is NOT applied (entry happened at close), funding at bar[614].time IS applied.
    const barsTouch = makeFvgScenarioBars(
      { o: 130, h: 132, l: 118.5, c: 128 }, // 612: above 118
      { o: 127, h: 128, l: 116, c: 126 },   // 613: crosses 118 intrabar, no stop (~84.97) nor target (~232.07)
      { o: 126, h: 245, l: 125, c: 240 }    // 614: hits target (~232.07)
    );
    const fundingTouch: FundingPoint[] = [
      { time: barsTouch[613].time, rate: 0.01 }, // right at bar 613 close -> MUST NOT charge (entry is at bar 613 close!)
      { time: barsTouch[614].time, rate: 0.01 }, // bar 614 close (exit bar, adverse to long) -> MUST charge!
    ];
    const simTouch = simulateSingleRun({
      bars: barsTouch,
      funding: fundingTouch,
      baseTimeframe: '15m',
      ctVal: 1,
      lotSize: 0.01,
      strategy: 'TSSMC',
      params: fvgCfg.params,
      config: fvgCfg,
      warmupBars: 580,
    });
    const trTouch = simTouch.trades[0];
    const expectedTouchFunding =
      trTouch ? -(trTouch.contracts * barsTouch[614].close * 1 * 0.01) : 0;
    const touchOk =
      trTouch !== undefined &&
      Math.abs(trTouch.entryPrice - 118) < 1e-9 &&
      trTouch.entryTime === barsTouch[613].time &&
      trTouch.ambiguousBar === false &&
      simTouch.ambiguousBarsCount === 0 &&
      trTouch.exitReason === 'Objetivo' &&
      Math.abs(trTouch.fundingUsdt - expectedTouchFunding) < 1e-6;

    // Case B: Open gap across limit on bar 612 -> fills at bar.open (115) at bar open timestamp (bar[612].time - 900)
    const barsGap = makeFvgScenarioBars(
      { o: 115, h: 120, l: 114, c: 119 }, // 612: opens at 115 < 118!
      { o: 119, h: 245, l: 118, c: 240 }, // 613: hits target (~232.07)
      { o: 240, h: 242, l: 238, c: 240 }
    );
    const simGap = simulateSingleRun({
      bars: barsGap,
      funding: [],
      baseTimeframe: '15m',
      ctVal: 1,
      lotSize: 0.01,
      strategy: 'TSSMC',
      params: fvgCfg.params,
      config: fvgCfg,
      warmupBars: 580,
    });
    const trGap = simGap.trades[0];
    const gapOk =
      trGap !== undefined &&
      Math.abs(trGap.entryPrice - 115) < 1e-9 &&
      trGap.entryTime === barsGap[612].time - 900 &&
      trGap.ambiguousBar === false &&
      simGap.ambiguousBarsCount === 0 &&
      trGap.exitReason === 'Objetivo';

    // Case C: Ambiguous bar (bar 613 crosses limit 118 AND touches both stop ~84.97 and target ~232.07)
    const barsAmb = makeFvgScenarioBars(
      { o: 130, h: 132, l: 118.5, c: 128 },
      { o: 127, h: 245, l: 84, c: 120 }, // 613: crosses limit 118, touches stop (~84.97) AND target (~232.07)
      { o: 120, h: 122, l: 119, c: 121 }
    );
    const simAmb = simulateSingleRun({
      bars: barsAmb,
      funding: [],
      baseTimeframe: '15m',
      ctVal: 1,
      lotSize: 0.01,
      strategy: 'TSSMC',
      params: fvgCfg.params,
      config: fvgCfg,
      warmupBars: 580,
    });
    const trAmb = simAmb.trades[0];
    const ambOk =
      trAmb !== undefined &&
      Math.abs(trAmb.entryPrice - 118) < 1e-9 &&
      trAmb.entryTime === barsAmb[613].time &&
      trAmb.ambiguousBar === true &&
      simAmb.ambiguousBarsCount === 1 &&
      trAmb.exitReason === 'Stop' &&
      trAmb.stopPrice > 84 &&
      trAmb.stopPrice < 86 &&
      Math.abs(trAmb.exitPrice - trAmb.stopPrice) < 1e-9;

    const passed = touchOk && gapOk && ambOk;
    results.push({
      id: 'fvg-limit-close-gap-ambiguous',
      name: 'Ajuste 2: FVG límite (cierre de vela, hueco en apertura y vela ambigua)',
      category: 'Simulación',
      passed,
      detail: passed
        ? 'Cruce intravela registra entrada al cierre exacto (sin media vela ni funding previo), hueco entra al open de apertura, y conflicto límite+stop/objetivo marca Ambiguas=1 con prioridad Stop.'
        : `Fallo Ajuste 2: touch=${touchOk} (t=${trTouch?.entryTime} vs ${barsTouch[613].time}, fund=${trTouch?.fundingUsdt}), gap=${gapOk} (p=${trGap?.entryPrice}, t=${trGap?.entryTime}, r=${trGap?.exitReason}), amb=${ambOk} (c=${simAmb.ambiguousBarsCount}, r=${trAmb?.exitReason}, stop=${trAmb?.stopPrice}, exit=${trAmb?.exitPrice})`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 24. WF >50% noSelection & 0-OOS HMM/cost veto breakdown summary
  {
    const t0 = performance.now();
    const startSec = Math.floor(new Date('2025-01-01T00:00:00Z').getTime() / 1000);
    const bars1h = makeSyntheticCandles(16800, startSec + 3600, 3600, (i) => {
      const cycle = i % 24;
      const base = 100 + (cycle < 12 ? cycle * 0.45 : (24 - cycle) * 0.45) + i * 0.002;
      return { o: base - 0.15, h: base + 0.45, l: base - 0.45, c: base + 0.15, v: 400 };
    });
    const ds1h = makeRealTestDataset(bars1h, '1h');
    const customCostStrat = buildCustomStrategyMeta({
      id: 'p4_cost_nosel',
      code: 'P4_COST_NOSEL',
      name: 'Tight Stop Cost Test',
      isCustom: true,
      origin: 'usuario',
      category: 'Test',
      baseTimeframe: '1h',
      timeframes: ['1h'],
      directionMode: 'long_only',
      mirrorShorts: false,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'c1',
          left: { indicator: 'ema', timeframe: '1h', period: 3 },
          operator: 'crosses_above',
          right: { kind: 'indicator', indicator: 'ema', timeframe: '1h', period: 9 },
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan: { stopType: 'pct', stopValue: 0.3, targetMode: 'pct', targetValue: 1.0, maxHoldBars: 10 },
      exitSummary: '',
      rulesSummary: [],
      params: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    // Subtest A: Cost filter rejects even widest grid stop (0.40% round-trip / 1.20% >= 0.33 > 0.20R) -> all WF windows noSelection & fullRangeCostVetoes > 100
    const cfgCostBlock: BacktestRequestConfig = {
      ...makeBaseTestBacktestConfig(ds1h),
      strategy: customCostStrat.code,
      customStrategy: customCostStrat,
      params: {},
      runMode: 'walk_forward',
      costs: {
        ...makeBaseTestBacktestConfig(ds1h).costs,
        useHmmFilter: false,
        useCostFilter: true,
        costFilterMaxR: 0.2,
        takerFeePct: 0.2,
      },
    };
    const runCostBlocked = executeBacktestPipeline(ds1h, cfgCostBlock, 1);
    const noSelAll =
      runCostBlocked.walkForwardWindows.length >= 1 &&
      runCostBlocked.walkForwardWindows.every((w) => w.noSelection === true && w.trainTrades === 0);
    const costSummaryOk =
      noSelAll &&
      runCostBlocked.metrics.totalTrades === 0 &&
      (runCostBlocked.rejectionSummary?.fullRangeCostVetoes ?? 0) > 100 &&
      (runCostBlocked.rejectionSummary?.oosCostVetoes ?? -1) === 0;

    // Subtest B: HMM vetoes all OOS entries (after >= 50 training ops selected) -> oosHmmVetoes > 0 with 0 OOS trades
    const wfTrainEndApprox = bars1h[0].time + (10 + 365) * 86400;
    const wfCutoffApprox = bars1h[bars1h.length - 1].time - 180 * 86400;
    const hmmOosVetoTimeline = bars1h.map((b) => {
      const inOos = b.time >= wfTrainEndApprox && b.time <= wfCutoffApprox;
      return {
        time: b.time,
        state: (inOos ? 'sideways' : 'strong_up') as 'sideways' | 'strong_up',
        probabilities: inOos
          ? { strong_down: 0, down: 0, sideways: 1, up: 0, strong_up: 0 }
          : { strong_down: 0, down: 0, sideways: 0, up: 0, strong_up: 1 },
      };
    });
    const runHmmBlockedOos = executeBacktestPipeline(
      ds1h,
      {
        ...cfgCostBlock,
        costs: { ...cfgCostBlock.costs, useHmmFilter: true, useCostFilter: false, takerFeePct: 0.05 },
      },
      2,
      undefined,
      { hmmTimelineOverride: hmmOosVetoTimeline }
    );
    const hmmSummaryOk =
      runHmmBlockedOos.metrics.totalTrades === 0 &&
      (runHmmBlockedOos.rejectionSummary?.oosHmmVetoes ?? 0) > 0 &&
      (runHmmBlockedOos.rejectionSummary?.oosCostVetoes ?? -1) === 0;

    const passed = costSummaryOk && hmmSummaryOk;
    results.push({
      id: 'no-selection-zero-oos-rejection-summary',
      name: 'Ajuste 3: Resumen Sin selección y desglose de vetos HMM/costes con 0 ops OOS',
      category: 'Validación',
      passed,
      detail: passed
        ? `Costes vetaron ${runCostBlocked.rejectionSummary?.fullRangeCostVetoes} señales en rango (${runCostBlocked.walkForwardWindows.length} ventanas sin selección) y HMM vetó ${runHmmBlockedOos.rejectionSummary?.oosHmmVetoes} señales en OOS con 0 operaciones.`
        : `Fallo Ajuste 3: costOk=${costSummaryOk} (fullCost=${runCostBlocked.rejectionSummary?.fullRangeCostVetoes}), hmmOk=${hmmSummaryOk} (oosHmm=${runHmmBlockedOos.rejectionSummary?.oosHmmVetoes})`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // Shared helper for Fase 5 Pooled Walk-Forward tests (4h bars, deterministic closed timestamps)
  const makePooledTestCustomStrat = (): CustomStrategyDefinition =>
    buildCustomStrategyMeta({
      id: 'pooled_wf_test_strat',
      code: 'POOL_TEST',
      name: 'Pooled WF Test Strat',
      isCustom: true,
      origin: 'usuario',
      category: 'Test',
      baseTimeframe: '4h',
      timeframes: ['4h'],
      directionMode: 'long_only',
      mirrorShorts: false,
      longLogic: 'AND',
      longConditions: [
        {
          id: 'c_trig',
          left: { indicator: 'high', timeframe: '4h' },
          operator: 'gt',
          right: { kind: 'constant', value: 105 },
        },
      ],
      shortLogic: 'AND',
      shortConditions: [],
      riskPlan: {
        stopType: 'pct',
        stopValue: 1.0,
        targetMode: 'pct',
        targetValue: 4.5,
        maxHoldBars: 6,
      },
      exitSummary: '',
      rulesSummary: [],
      // Single axis with exactly two values: 1.0 (Combo X) and 3.0 (Combo Y)
      params: [
        {
          key: 'stopValue',
          label: 'Stop %',
          min: 1.0,
          max: 3.0,
          step: 2.0,
          defaultValue: 1.0,
          unit: '%',
        },
      ],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

  const makeControlled4hPoolAsset = (
    id: string,
    market: string,
    totalBars: number,
    startSec: number,
    triggerIndices: Set<number>,
    dipLowOnEntryBar: number
  ): DatasetRecord => {
    const bars = makeSyntheticCandles(totalBars, startSec + 14400, 14400, (i) => {
      if (triggerIndices.has(i)) {
        return { o: 100, h: 106.0, l: 99.5, c: 100.0, v: 500 };
      }
      if (triggerIndices.has(i - 1)) {
        return { o: 100, h: 100.5, l: dipLowOnEntryBar, c: 100.0, v: 500 };
      }
      if (triggerIndices.has(i - 2)) {
        return { o: 100, h: 105.0, l: 99.5, c: 100.0, v: 500 };
      }
      return { o: 100, h: 100.5, l: 99.5, c: 100.0, v: 500 };
    });
    const base = makeRealTestDataset(bars, '4h', () => 0);
    return {
      ...base,
      id,
      market,
      label: `${market} · OKX 4h`,
      quality: auditDataQuality(bars, base.funding, '4h', 'OKX API Pública', `sha_${id}`, 0, 0, {
        syntheticOrContaminated: false,
      }),
    };
  };

  const makePooledBaseCfg = (
    ds: DatasetRecord,
    strat: CustomStrategyDefinition,
    supportDatasetIds?: string[]
  ): BacktestRequestConfig => ({
    ...makeBaseTestBacktestConfig(ds),
    datasetId: ds.id,
    market: ds.market,
    ...(supportDatasetIds !== undefined ? { supportDatasetIds } : {}),
    strategy: strat.code,
    customStrategy: strat,
    params: { stopValue: 1.0, targetValue: 4.5 },
    runMode: 'walk_forward',
    seed: 42,
    costs: {
      ...makeBaseTestBacktestConfig(ds).costs,
      makerFeePct: 0,
      takerFeePct: 0,
      slippageBps: 0,
      useCostFilter: false,
      useHmmFilter: false,
    },
  });

  // 25. Empty supportDatasetIds ([] / undefined) produces bit-for-bit identical baseline hash
  {
    const t0 = performance.now();
    const startSec = Math.floor(new Date('2024-01-01T00:00:00Z').getTime() / 1000);
    const strat = makePooledTestCustomStrat();
    const trigs = new Set<number>();
    for (let i = 40; i < 4200; i += 35) trigs.add(i);
    const ds = makeControlled4hPoolAsset('base_empty', 'BTC-USDT-SWAP', 4320, startSec, trigs, 99.5);

    const runUndef = executeBacktestPipeline(ds, makePooledBaseCfg(ds, strat, undefined), 1);
    const runEmpty = executeBacktestPipeline(ds, makePooledBaseCfg(ds, strat, []), 1, undefined, {
      supportDatasets: [],
    });

    const fpUndef = computeDatasetSha256Sync(
      ds.candles,
      ds.funding
    );
    const hUndef = JSON.stringify({
      m: runUndef.metrics,
      t: runUndef.trades,
      w: runUndef.walkForwardWindows,
      c: runUndef.criteria,
      dh: runUndef.dataHash,
      sm: runUndef.selectionMode,
    });
    const hEmpty = JSON.stringify({
      m: runEmpty.metrics,
      t: runEmpty.trades,
      w: runEmpty.walkForwardWindows,
      c: runEmpty.criteria,
      dh: runEmpty.dataHash,
      sm: runEmpty.selectionMode,
    });

    const passed =
      Boolean(fpUndef) &&
      hUndef === hEmpty &&
      runEmpty.selectionMode === 'single' &&
      runEmpty.dataHash === ds.quality.sha256;

    results.push({
      id: 'pooled-wf-empty-support-identical',
      name: 'WF apoyo 1: supportDatasetIds vacío/ausente es idéntico bit a bit al motor base',
      category: 'Walk-Forward',
      passed,
      detail: passed
        ? `Resultados, trades, ventanas WF, criterios, selectionMode='single' y dataHash idénticos con supportDatasetIds undefined vs [].`
        : `Fallo paridad base: eq=${hUndef === hEmpty}, mode=${runEmpty.selectionMode}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 26. Pooled parameter selection unlocks >= 50 trades and maximizes pooled sumR/totalN (not mean of per-asset E[R])
  {
    const t0 = performance.now();
    const startSec = Math.floor(new Date('2024-01-01T00:00:00Z').getTime() / 1000);
    const strat = makePooledTestCustomStrat();
    // WF #1 train spans bars ~15..2205 (4320 bars = 720d; wfCutoff=540d -> bars 0..3240)
    // Asset A: 10 trades in WF #1 train (low=99.5 -> Combo X +4.5R, Combo Y +1.5R; E_A(X)=+4.5, E_A(Y)=+1.5)
    const trigsA = new Set<number>();
    for (let k = 0; k < 10; k++) trigsA.add(40 + k * 180);
    // OOS triggers for A inside WF #1 test (~days 367..457 -> bars ~2210..2740)
    trigsA.add(2250);
    trigsA.add(2350);

    // Asset B: 60 trades in WF #1 train (low=98.5 -> Combo X hits 1% stop at -1.0R, Combo Y wins +1.5R)
    // Unweighted mean: X = (+4.5 + -1.0)/2 = +1.75R > Y = (+1.5 + +1.5)/2 = +1.50R.
    // True pooled sumR/N (N=70 >= 50): X = (45 - 60)/70 = -0.2143R vs Y = (15 + 90)/70 = +1.5000R -> MUST pick Y (stopValue=3)!
    const trigsB = new Set<number>();
    for (let k = 0; k < 60; k++) trigsB.add(30 + k * 34);

    const dsA = makeControlled4hPoolAsset('pool_a', 'BTC-USDT-SWAP', 4320, startSec, trigsA, 99.5);
    const dsB = makeControlled4hPoolAsset('pool_b', 'ETH-USDT-SWAP', 4320, startSec, trigsB, 98.5);

    const runSingle = executeBacktestPipeline(dsA, makePooledBaseCfg(dsA, strat), 1);
    const runPooled = executeBacktestPipeline(dsA, makePooledBaseCfg(dsA, strat, [dsB.id]), 2, undefined, {
      supportDatasets: [dsB],
    });

    const wSingle = runSingle.walkForwardWindows[0];
    const wPooled = runPooled.walkForwardWindows[0];
    const cA = wPooled?.poolContributions?.find((c) => c.datasetId === dsA.id);
    const cB = wPooled?.poolContributions?.find((c) => c.datasetId === dsB.id);

    const singleOk = Boolean(wSingle?.noSelection) && wSingle?.trainTrades === 10;
    const pooledOk =
      Boolean(wPooled) &&
      wPooled.noSelection === false &&
      wPooled.selectedParams.stopValue === 3 &&
      wPooled.trainTrades === 70 &&
      Math.abs(wPooled.trainExpectancyR - 1.5) < 0.02 &&
      cA?.trainTrades === 10 &&
      cB?.trainTrades === 60 &&
      wPooled.testTrades === 2;

    const passed = singleOk && pooledOk;
    results.push({
      id: 'pooled-wf-weighted-sumr-selection',
      name: 'WF apoyo 2: Selección conjunta (10 + 60 = 70 >= 50 ops) usa sumR/N y desbloquea ventana',
      category: 'Walk-Forward',
      passed,
      detail: passed
        ? `Solo A: Sin selección (10/50 ops). A+B: elige stop=3.0% con 70 ops (A:10 + B:60) y E=${wPooled.trainExpectancyR.toFixed(3)}R (superando media simple errónea de stop=1.0%), y prueba solo las 2 ops OOS de A.`
        : `Fallo selección conjunta: single=(noSel=${wSingle?.noSelection}, tr=${wSingle?.trainTrades}), pooled=(stop=${wPooled?.selectedParams?.stopValue}, tr=${wPooled?.trainTrades}, exp=${wPooled?.trainExpectancyR}, cA=${cA?.trainTrades}, cB=${cB?.trainTrades}, oos=${wPooled?.testTrades})`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 27. Zero future leakage in support asset: altering support bars strictly after trainEnd causes zero change in WF #1
  {
    const t0 = performance.now();
    const startSec = Math.floor(new Date('2024-01-01T00:00:00Z').getTime() / 1000);
    const strat = makePooledTestCustomStrat();
    const trigsA = new Set<number>();
    for (let k = 0; k < 10; k++) trigsA.add(40 + k * 180);
    const trigsB = new Set<number>();
    for (let k = 0; k < 60; k++) trigsB.add(30 + k * 34);

    const dsA = makeControlled4hPoolAsset('caus_a', 'BTC-USDT-SWAP', 4320, startSec, trigsA, 99.5);
    const dsB1 = makeControlled4hPoolAsset('caus_b', 'ETH-USDT-SWAP', 4320, startSec, trigsB, 98.5);

    const run1 = executeBacktestPipeline(dsA, makePooledBaseCfg(dsA, strat, [dsB1.id]), 1, undefined, {
      supportDatasets: [dsB1],
    });
    const wf1TrainEnd = run1.walkForwardWindows[0].trainEnd;

    // Mutate support bars strictly > wf1TrainEnd with extreme crashes & signals
    const mutatedBarsB = dsB1.candles.map((b, idx) =>
      b.time > wf1TrainEnd
        ? {
            ...b,
            open: 100,
            high: idx % 2 === 0 ? 150 : 101,
            low: 10,
            close: idx % 2 === 0 ? 140 : 20,
          }
        : b
    );
    const dsB2: DatasetRecord = {
      ...dsB1,
      candles: mutatedBarsB,
      quality: auditDataQuality(mutatedBarsB, dsB1.funding, '4h', 'OKX API Pública', 'sha_caus_b2', 0, 0, {
        syntheticOrContaminated: false,
      }),
    };
    const run2 = executeBacktestPipeline(dsA, makePooledBaseCfg(dsA, strat, [dsB2.id]), 2, undefined, {
      supportDatasets: [dsB2],
    });

    const w1 = run1.walkForwardWindows[0];
    const w2 = run2.walkForwardWindows[0];
    const passed =
      JSON.stringify(w1.selectedParams) === JSON.stringify(w2.selectedParams) &&
      w1.trainTrades === w2.trainTrades &&
      w1.trainExpectancyR === w2.trainExpectancyR &&
      JSON.stringify(w1.poolContributions) === JSON.stringify(w2.poolContributions);

    results.push({
      id: 'pooled-wf-support-causality-trainend',
      name: 'WF apoyo 3: Alterar barras de apoyo > trainEnd no cambia selección WF #1 (cero fuga)',
      category: 'Walk-Forward',
      passed,
      detail: passed
        ? `Mutaciones extremas tras trainEnd en activo de apoyo producen idéntico selectedParams, trainTrades (${w1.trainTrades}) y aportaciones.`
        : `Fallo causalidad trainEnd: w1=${JSON.stringify(w1)}, w2=${JSON.stringify(w2)}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 28. OOS, equity, bootstrap CI, drawdown, 3x3 stability and random baseline isolation
  {
    const t0 = performance.now();
    const startSec = Math.floor(new Date('2024-01-01T00:00:00Z').getTime() / 1000);
    const strat = makePooledTestCustomStrat();
    const trigsA = new Set<number>();
    for (let k = 0; k < 10; k++) trigsA.add(40 + k * 180);
    for (let k = 0; k < 12; k++) trigsA.add(2230 + k * 35); // OOS test trades on A only

    const trigsB = new Set<number>();
    for (let k = 0; k < 60; k++) trigsB.add(30 + k * 34);

    const dsA = makeControlled4hPoolAsset('iso_a', 'BTC-USDT-SWAP', 4320, startSec, trigsA, 99.5);
    const dsB1 = makeControlled4hPoolAsset('iso_b', 'ETH-USDT-SWAP', 4320, startSec, trigsB, 98.5);
    const run1 = executeBacktestPipeline(dsA, makePooledBaseCfg(dsA, strat, [dsB1.id]), 1, undefined, {
      supportDatasets: [dsB1],
    });
    const wf1 = run1.walkForwardWindows[0];

    // Destroy dsB prices strictly inside WF #1 test window [testStart, testEnd)
    const barsB2 = dsB1.candles.map((b, idx) =>
      b.time >= wf1.testStart && b.time < wf1.testEnd
        ? { ...b, open: 100, high: 200, low: 5, close: idx % 2 === 0 ? 190 : 10 }
        : b
    );
    const dsB2: DatasetRecord = {
      ...dsB1,
      candles: barsB2,
      quality: auditDataQuality(barsB2, dsB1.funding, '4h', 'OKX API Pública', 'sha_iso_b2', 0, 0, {
        syntheticOrContaminated: false,
      }),
    };
    const run2 = executeBacktestPipeline(dsA, makePooledBaseCfg(dsA, strat, [dsB2.id]), 2, undefined, {
      supportDatasets: [dsB2],
    });

    const wf2 = run2.walkForwardWindows[0];
    const passed =
      run1.trades.length === 12 &&
      JSON.stringify(run1.trades) === JSON.stringify(run2.trades) &&
      JSON.stringify(run1.equityCurve) === JSON.stringify(run2.equityCurve) &&
      run1.metrics.ci95LowerR === run2.metrics.ci95LowerR &&
      run1.metrics.ci95UpperR === run2.metrics.ci95UpperR &&
      run1.metrics.maxDrawdownPct === run2.metrics.maxDrawdownPct &&
      run1.metrics.randomPercentile === run2.metrics.randomPercentile &&
      JSON.stringify(run1.neighborHeatmap) === JSON.stringify(run2.neighborHeatmap) &&
      wf1.testTrades === wf2.testTrades &&
      wf1.testNetUsdt === wf2.testNetUsdt;

    results.push({
      id: 'pooled-wf-oos-isolation',
      name: 'WF apoyo 4: Aislamiento total de OOS, equity, bootstrap, DD, 3x3 y referencia aleatoria',
      category: 'Walk-Forward',
      passed,
      detail: passed
        ? `Las 12 operaciones OOS, curva de equidad, IC 95% [${run1.metrics.ci95LowerR.toFixed(3)}, ${run1.metrics.ci95UpperR.toFixed(3)}], DD, estabilidad 3×3 y percentil aleatorio P${run1.metrics.randomPercentile.toFixed(1)} de A permanecen invariantes.`
        : `Fallo aislamiento OOS: tradesEq=${run1.trades.length}/${run2.trades.length}, wf1=${wf1.testNetUsdt}, wf2=${wf2.testNetUsdt}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 29. Pooled trades < 50 -> window still closes with noSelection: true and positive: false
  {
    const t0 = performance.now();
    const startSec = Math.floor(new Date('2024-01-01T00:00:00Z').getTime() / 1000);
    const strat = makePooledTestCustomStrat();
    const trigsA = new Set<number>();
    for (let k = 0; k < 10; k++) trigsA.add(40 + k * 180);
    const trigsB = new Set<number>();
    for (let k = 0; k < 15; k++) trigsB.add(50 + k * 120);

    const dsA = makeControlled4hPoolAsset('under50_a', 'BTC-USDT-SWAP', 4320, startSec, trigsA, 99.5);
    const dsB = makeControlled4hPoolAsset('under50_b', 'ETH-USDT-SWAP', 4320, startSec, trigsB, 99.5);
    const run = executeBacktestPipeline(dsA, makePooledBaseCfg(dsA, strat, [dsB.id]), 1, undefined, {
      supportDatasets: [dsB],
    });
    const wf = run.walkForwardWindows[0];
    const passed =
      Boolean(wf) &&
      wf.trainTrades === 25 &&
      wf.noSelection === true &&
      wf.positive === false &&
      wf.testTrades === 0;

    results.push({
      id: 'pooled-wf-below-50-no-selection',
      name: 'WF apoyo 5: Si la suma conjunta es < 50 ops (10 + 15 = 25), la ventana queda Sin selección',
      category: 'Walk-Forward',
      passed,
      detail: passed
        ? `Suma conjunta 25 < 50 cierra correctamente como noSelection=true, positive=false y 0 ops OOS.`
        : `Fallo < 50 ops conjuntas: trainTrades=${wf?.trainTrades}, noSel=${wf?.noSelection}, pos=${wf?.positive}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 30. Invalid support dataset rejection (synthetic, incomplete funding, diff timeframe, diff source, legacy timestamp)
  {
    const t0 = performance.now();
    const startSec = Math.floor(new Date('2024-01-01T00:00:00Z').getTime() / 1000);
    const strat = makePooledTestCustomStrat();
    const trigs = new Set<number>([40, 200]);
    const dsA = makeControlled4hPoolAsset('val_a', 'BTC-USDT-SWAP', 4320, startSec, trigs, 99.5);
    const dsValidB = makeControlled4hPoolAsset('val_b', 'ETH-USDT-SWAP', 4320, startSec, trigs, 99.5);

    const expectThrows = (badSup: DatasetRecord, expectedPattern: RegExp): boolean => {
      try {
        executeBacktestPipeline(dsA, makePooledBaseCfg(dsA, strat, [badSup.id]), 1, undefined, {
          supportDatasets: [badSup],
        });
        return false;
      } catch (e) {
        return e instanceof Error && expectedPattern.test(e.message);
      }
    };

    const synB: DatasetRecord = {
      ...dsValidB,
      id: 'syn_b',
      quality: { ...dsValidB.quality, syntheticOrContaminated: true },
    };
    const noFundB: DatasetRecord = {
      ...dsValidB,
      id: 'nofund_b',
      funding: dsValidB.funding.slice(0, 10),
      quality: auditDataQuality(dsValidB.candles, dsValidB.funding.slice(0, 10), '4h', 'OKX API Pública', 'sha_nof', 0, 0, {
        syntheticOrContaminated: false,
      }),
    };
    const tf1hB: DatasetRecord = {
      ...dsValidB,
      id: 'tf1h_b',
      timeframe: '1h',
    };
    const diffSrcB: DatasetRecord = {
      ...dsValidB,
      id: 'src_b',
      quality: { ...dsValidB.quality, source: 'CSV/JSON Importado' },
    };
    const legacyTsB: DatasetRecord = {
      ...dsValidB,
      id: 'legts_b',
      quality: { ...dsValidB.quality, source: 'OKX API Pública', timestampConvention: undefined },
    };

    const okSyn = expectThrows(synB, /sintético|contaminado/i);
    const okFund = expectThrows(noFundB, /funding/i);
    const okTf = expectThrows(tf1hB, /temporalidad|timeframe/i);
    const okSrc = expectThrows(diffSrcB, /origen/i);
    const okTs = expectThrows(legacyTsB, /marcas de tiempo|cierre UTC/i);
    const passed = okSyn && okFund && okTf && okSrc && okTs;

    results.push({
      id: 'pooled-wf-reject-invalid-supports',
      name: 'WF apoyo 6: Rechazo estricto de apoyos sintéticos, funding incompleto, distinto TF/origen o timestamp heredado',
      category: 'Walk-Forward',
      passed,
      detail: passed
        ? 'Rechazados los 5 casos inválidos con error explícito sin degradar jamás funding a estimado.'
        : `Fallo rechazo: syn=${okSyn}, fund=${okFund}, tf=${okTf}, src=${okSrc}, ts=${okTs}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 31. Short-history support asset (like SUI) excluded in early WF windows and joins when full history exists
  {
    const t0 = performance.now();
    const startSec = Math.floor(new Date('2024-01-01T00:00:00Z').getTime() / 1000);
    const strat = makePooledTestCustomStrat();
    // 5400 4h bars = 900 days -> wfCutoff = day 720 -> WF #1 (d2..d367), WF #2 (d92..d457), WF #3 (d182..d547)
    const trigsA = new Set<number>();
    for (let k = 0; k < 25; k++) trigsA.add(40 + k * 140);
    const trigsB = new Set<number>();
    for (let k = 0; k < 90; k++) trigsB.add(30 + k * 35);

    const dsA = makeControlled4hPoolAsset('sh_a', 'BTC-USDT-SWAP', 5400, startSec, trigsA, 99.5);
    const dsB = makeControlled4hPoolAsset('sh_b', 'ETH-USDT-SWAP', 5400, startSec, trigsB, 98.5);

    // SUI starts at day 150 (= bar 900 -> startSec + 150*86400), covering WF #3 [182..547] + warmup (~2d)
    const suiOffsetSec = startSec + 150 * 86400;
    const suiTrigs = new Set<number>();
    for (let k = 0; k < 35; k++) suiTrigs.add(40 + k * 45);
    const dsSui = makeControlled4hPoolAsset('sh_sui', 'SUI-USDT-SWAP', 4500, suiOffsetSec, suiTrigs, 98.5);

    const run = executeBacktestPipeline(dsA, makePooledBaseCfg(dsA, strat, [dsB.id, dsSui.id]), 1, undefined, {
      supportDatasets: [dsB, dsSui],
    });

    const w1Sui = run.walkForwardWindows[0]?.poolContributions?.find((c) => c.datasetId === dsSui.id);
    const w2Sui = run.walkForwardWindows[1]?.poolContributions?.find((c) => c.datasetId === dsSui.id);
    const w3Sui = run.walkForwardWindows[2]?.poolContributions?.find((c) => c.datasetId === dsSui.id);

    const passed =
      run.walkForwardWindows.length >= 3 &&
      w1Sui?.participated === false &&
      w1Sui?.trainTrades === 0 &&
      w2Sui?.participated === false &&
      w2Sui?.trainTrades === 0 &&
      w3Sui?.participated === true &&
      (w3Sui?.trainTrades ?? 0) > 0;

    results.push({
      id: 'pooled-wf-short-history-sui-participation',
      name: 'WF apoyo 7: Activo de apoyo con historia corta (tipo SUI) se excluye al principio y entra al cubrir ventana',
      category: 'Walk-Forward',
      passed,
      detail: passed
        ? `SUI excluido en WF #1/#2 por historia previa insuficiente y activo en WF #3 con ${w3Sui?.trainTrades} ops de ajuste.`
        : `Fallo historia corta: windows=${run.walkForwardWindows.length}, w1=${JSON.stringify(w1Sui)}, w2=${JSON.stringify(w2Sui)}, w3=${JSON.stringify(w3Sui)}`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  // 32. Final 6m holdout isolation: altering support asset inside final 6m tail causes zero change to final holdout test
  {
    const t0 = performance.now();
    const startSec = Math.floor(new Date('2024-01-01T00:00:00Z').getTime() / 1000);
    const strat = makePooledTestCustomStrat();
    const trigsA = new Set<number>();
    for (let k = 0; k < 20; k++) trigsA.add(40 + k * 150);
    // Add deterministic trades for A strictly inside final 6m holdout (bars 3300..4200 out of 4320)
    trigsA.add(3400);
    trigsA.add(3500);
    trigsA.add(3600);

    const trigsB = new Set<number>();
    for (let k = 0; k < 80; k++) trigsB.add(30 + k * 34);

    const dsA = makeControlled4hPoolAsset('hold_a', 'BTC-USDT-SWAP', 4320, startSec, trigsA, 99.5);
    const dsB1 = makeControlled4hPoolAsset('hold_b', 'ETH-USDT-SWAP', 4320, startSec, trigsB, 98.5);
    const run1 = executeBacktestPipeline(dsA, makePooledBaseCfg(dsA, strat, [dsB1.id]), 1, undefined, {
      supportDatasets: [dsB1],
    });

    const wfCutoffTime = dsA.candles[dsA.candles.length - 1].time - 180 * 86400;
    const barsB2 = dsB1.candles.map((b, idx) =>
      b.time > wfCutoffTime
        ? { ...b, open: 100, high: 300, low: 1, close: idx % 2 === 0 ? 290 : 2 }
        : b
    );
    const dsB2: DatasetRecord = {
      ...dsB1,
      candles: barsB2,
      quality: auditDataQuality(barsB2, dsB1.funding, '4h', 'OKX API Pública', 'sha_hold_b2', 0, 0, {
        syntheticOrContaminated: false,
      }),
    };
    const run2 = executeBacktestPipeline(dsA, makePooledBaseCfg(dsA, strat, [dsB2.id]), 2, undefined, {
      supportDatasets: [dsB2],
    });

    const passed =
      run1.metrics.finalTestTrades === 3 &&
      run1.metrics.finalTestExpectancyR !== null &&
      run1.metrics.finalTestExpectancyR === run2.metrics.finalTestExpectancyR &&
      run1.metrics.finalTestTrades === run2.metrics.finalTestTrades &&
      run1.verdict === run2.verdict &&
      JSON.stringify(run1.walkForwardWindows) === JSON.stringify(run2.walkForwardWindows);

    results.push({
      id: 'pooled-wf-final-6m-holdout-isolation',
      name: 'WF apoyo 8: Alterar el activo de apoyo en los últimos 6m no altera selección previa ni prueba final de A',
      category: 'Walk-Forward',
      passed,
      detail: passed
        ? `Prueba final 6m de A idéntica (${run1.metrics.finalTestTrades} ops, E=${run1.metrics.finalTestExpectancyR?.toFixed(3)}R) pese a mutar el activo de apoyo en el tramo final.`
        : `Fallo aislamiento 6m: r1=(${run1.metrics.finalTestTrades}, ${run1.metrics.finalTestExpectancyR}), r2=(${run2.metrics.finalTestTrades}, ${run2.metrics.finalTestExpectancyR})`,
      durationMs: Math.round(performance.now() - t0),
    });
  }

  return results;
}
