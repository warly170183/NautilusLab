import type { Candle, DatasetRecord, FundingPoint, MarketId } from '../types/nautilab';
import { auditDataQuality } from './csvParser';
import { MARKET_BASE_PRICES, OKX_MARKETS } from './markets';

function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussianNoise(rng: () => number): number {
  const u1 = Math.max(1e-7, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * SOLO PARA TESTS: genera históricos sintéticos reproducibles 15m OHLCV + funding.
 * Nunca debe cargarse como datos reales de mercado en nuevas instalaciones.
 */
export function buildSeedDataset(marketId: MarketId, months = 21): DatasetRecord {
  const spec = OKX_MARKETS.find((m) => m.instId === marketId) || OKX_MARKETS[0];
  const cfg = MARKET_BASE_PRICES[marketId] || { start: 100, vol: 0.007 };

  const endSec = Math.floor(new Date('2026-11-26T00:00:00Z').getTime() / 1000);
  const listingSec = Math.floor(new Date(`${spec.listingDate}T00:00:00Z`).getTime() / 1000);
  const startSec = Math.max(listingSec, endSec - months * 30 * 86400);

  const tfSec = 900; // 15m closed bars
  const alignedStart = Math.ceil(startSec / tfSec) * tfSec;
  const totalBars = Math.floor((endSec - alignedStart) / tfSec);

  const seedNum = marketId.split('').reduce((a, c) => a * 31 + c.charCodeAt(0), 7);
  const rng = seededRng(seedNum);

  const candles: Candle[] = new Array(totalBars);
  const funding: FundingPoint[] = [];

  let price = cfg.start;
  let regimeDrift = 0.00004;
  let regimeVolMult = 1.0;

  for (let i = 0; i < totalBars; i++) {
    // Formato interno único: hora de cierre UTC (cierre de [alignedStart + i*tfSec, alignedStart + (i+1)*tfSec])
    const time = alignedStart + (i + 1) * tfSec;

    // Switch underlying market regime roughly every ~5–14 days
    if (i % 480 === 0 || rng() < 0.002) {
      const r = rng();
      if (r < 0.22) {
        regimeDrift = 0.00018;
        regimeVolMult = 1.15;
      } else if (r < 0.44) {
        regimeDrift = -0.00016;
        regimeVolMult = 1.35;
      } else if (r < 0.78) {
        regimeDrift = 0.00001;
        regimeVolMult = 0.72;
      } else {
        regimeDrift = 0.00008;
        regimeVolMult = 1.0;
      }
    }

    const open = price;
    const z = gaussianNoise(rng);
    const barRet = regimeDrift + cfg.vol * regimeVolMult * z;
    const close = Math.max(spec.tickSize * 10, open * Math.exp(barRet));

    const bodyHi = Math.max(open, close);
    const bodyLo = Math.min(open, close);
    const wickUp = Math.abs(gaussianNoise(rng)) * cfg.vol * regimeVolMult * open * 0.55;
    const wickDn = Math.abs(gaussianNoise(rng)) * cfg.vol * regimeVolMult * open * 0.55;

    const roundTick = (p: number) => Math.round(p / spec.tickSize) * spec.tickSize;
    const o = roundTick(open);
    const c = roundTick(close);
    const h = roundTick(Math.max(bodyHi + wickUp, o, c));
    const l = roundTick(Math.max(spec.tickSize, Math.min(bodyLo - wickDn, o, c)));

    const volBase = (280 + rng() * 900) * (1 + Math.abs(barRet) * 90) * (cfg.start > 1000 ? 1 : 120);
    candles[i] = {
      time,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: Math.round(volBase * 100) / 100,
      confirm: true,
    };

    if (time % 28800 === 0) {
      const rate = Math.max(-0.0008, Math.min(0.0012, 0.0001 + regimeDrift * 1.4 + gaussianNoise(rng) * 0.00008));
      funding.push({ time, rate: Number(rate.toFixed(6)) });
    }

    price = c;
  }

  const quality = auditDataQuality(
    candles,
    funding,
    '15m',
    'Archivo Local Semilla',
    `seed_${marketId.toLowerCase().replace(/[^a-z0-9]/g, '')}_${totalBars}`,
    0,
    0,
    { syntheticOrContaminated: true, timestampConvention: 'close_v2' }
  );

  return {
    id: `seed_${marketId}`,
    market: marketId,
    label: `${marketId} · Sintético test (${months}m)`,
    timeframe: '15m',
    spec: { ...spec },
    candles,
    funding,
    quality,
    startTime: candles[0].time,
    endTime: candles[candles.length - 1].time,
    updatedAt: '2026-11-26T00:00:00.000Z',
  };
}

export function buildAllInitialSeedDatasets(): DatasetRecord[] {
  return [
    buildSeedDataset('BTC-USDT-SWAP', 22), // 22 months -> supports Walk-Forward 12m/3m + 6m final holdout!
    buildSeedDataset('ETH-USDT-SWAP', 20),
    buildSeedDataset('SOL-USDT-SWAP', 18),
    buildSeedDataset('SUI-USDT-SWAP', 15),
    buildSeedDataset('ONDO-USDT-SWAP', 15),
    buildSeedDataset('XRP-USDT-SWAP', 15),
    buildSeedDataset('TRX-USDT-SWAP', 15),
  ];
}
