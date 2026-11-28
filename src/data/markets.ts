import type { InstrumentSpec, MarketId } from '../types/nautilab';

export const OKX_MARKETS: InstrumentSpec[] = [
  {
    instId: 'BTC-USDT-SWAP',
    baseSymbol: 'BTC',
    ctVal: 0.01,
    tickSize: 0.1,
    lotSize: 1,
    listingDate: '2019-11-12',
    fetchedAt: '2026-11-26',
  },
  {
    instId: 'ETH-USDT-SWAP',
    baseSymbol: 'ETH',
    ctVal: 0.1,
    tickSize: 0.01,
    lotSize: 1,
    listingDate: '2019-11-12',
    fetchedAt: '2026-11-26',
  },
  {
    instId: 'SOL-USDT-SWAP',
    baseSymbol: 'SOL',
    ctVal: 1,
    tickSize: 0.01,
    lotSize: 1,
    listingDate: '2021-01-22',
    fetchedAt: '2026-11-26',
  },
  {
    instId: 'SUI-USDT-SWAP',
    baseSymbol: 'SUI',
    ctVal: 10,
    tickSize: 0.0001,
    lotSize: 1,
    listingDate: '2023-05-05',
    fetchedAt: '2026-11-26',
  },
  {
    instId: 'ONDO-USDT-SWAP',
    baseSymbol: 'ONDO',
    ctVal: 10,
    tickSize: 0.0001,
    lotSize: 1,
    listingDate: '2024-08-06',
    fetchedAt: '2026-11-26',
  },
  {
    instId: 'XRP-USDT-SWAP',
    baseSymbol: 'XRP',
    ctVal: 100,
    tickSize: 0.0001,
    lotSize: 1,
    listingDate: '2019-11-12',
    fetchedAt: '2026-11-26',
  },
  {
    instId: 'TRX-USDT-SWAP',
    baseSymbol: 'TRX',
    ctVal: 1000,
    tickSize: 0.00001,
    lotSize: 1,
    listingDate: '2019-11-12',
    fetchedAt: '2026-11-26',
  },
];

export const MARKET_BASE_PRICES: Record<MarketId, { start: number; vol: number }> = {
  'BTC-USDT-SWAP': { start: 64200, vol: 0.0052 },
  'ETH-USDT-SWAP': { start: 2680, vol: 0.0064 },
  'SOL-USDT-SWAP': { start: 142, vol: 0.0085 },
  'SUI-USDT-SWAP': { start: 1.85, vol: 0.0105 },
  'ONDO-USDT-SWAP': { start: 0.78, vol: 0.0115 },
  'XRP-USDT-SWAP': { start: 0.62, vol: 0.0075 },
  'TRX-USDT-SWAP': { start: 0.16, vol: 0.0058 },
};

export function getInstrumentSpec(instId: string): InstrumentSpec {
  const found = OKX_MARKETS.find((m) => m.instId === instId);
  if (found) return { ...found };
  return {
    instId,
    baseSymbol: instId.split('-')[0] || instId,
    ctVal: 1,
    tickSize: 0.01,
    lotSize: 1,
    listingDate: '2023-01-01',
    fetchedAt: new Date().toISOString().slice(0, 10),
  };
}
