// Market data. Prices, progress and graduation come from the chain; volume comes from DexScreener. Unknown values stay null.
import { COIN_DECIMALS, SOLC_DECIMALS } from '../shared/pair.js';
import type { MarketView, PairResponse } from '../shared/api-types.js';
import { INITIAL_REAL_TOKEN_RESERVES, SOLC, TOKEN_2022_PROGRAM_ID, bondingProgressPct, type CurveState } from '../shared/pump.js';
import { coinPriceSolc, isListed, newCoinCurve, pairProblem, snapshot, solcPriceSol, venueOf, type CoinState } from './chain.js';
import type { TokenRow } from './db.js';
import { tokenAmountOf } from './format.js';
import type { Deps } from './launch.js';
import { big } from './sdk.js';

export type FetchJson = (url: string) => Promise<unknown>;
export const fetchJson: FetchJson = async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } }); if (!r.ok) throw new Error(`http ${r.status}`); return r.json(); };
const num = (v: unknown): number | null => { const n = typeof v === 'string' && v !== '' ? Number(v) : v; return typeof n === 'number' && Number.isFinite(n) ? n : null; };
const pos = (v: unknown) => { const n = num(v); return n !== null && n >= 0 ? n : null; };
interface Pair { chainId?: string; baseToken?: { address?: string }; priceUsd?: unknown; volume?: { h1?: unknown; h24?: unknown }; priceChange?: { h24?: unknown }; liquidity?: { usd?: unknown } }

let usd: { at: number; value: number | null } | null = null;
export const clearUsdCache = () => { usd = null; };
/** SOLC in USD from its own PumpSwap pool. Cached for 30 seconds; on failure the last known price is used for up to 5 minutes. */
export async function solcUsd(d: Deps, get: FetchJson): Promise<number | null> {
  const now = (d.now ?? Date.now)();
  if (usd && now - usd.at < 30_000) return usd.value;
  if (d.env.network !== 'mainnet-beta') return null;
  try {
    const r = (await get(`https://api.dexscreener.com/latest/dex/pairs/solana/${SOLC.pool}`)) as { pairs?: Pair[] | null };
    const p = r.pairs?.find((x) => x?.baseToken?.address === SOLC.mint); const value = p ? pos(p.priceUsd) : null;
    if (value) { usd = { at: now, value }; return value; }
  } catch { /* fall through to the last known price */ }
  return usd && now - usd.at < 300_000 ? usd.value : null;
}
const round = (v: number | null) => (v === null ? null : Number(v.toPrecision(9)));

export function marketOf(c: CoinState, solUsd: number | null, pairs: Pair[] | null, last: MarketView | null): MarketView {
  const venue = venueOf(c); const price = coinPriceSolc(c); const cap = price === null ? null : (price * Number(c.supply)) / 10 ** COIN_DECIMALS;
  const mine = pairs?.filter((p) => p?.chainId === 'solana' && p.baseToken?.address === c.mint) ?? [];
  const sum = (k: 'h1' | 'h24', old: number | null | undefined) => { const v = mine.map((p) => pos(p.volume?.[k])).filter((x): x is number => x !== null); return v.length ? v.reduce((a, b) => a + b, 0) : pairs ? null : old ?? null; };
  const top = [...mine].sort((a, b) => (pos(b.liquidity?.usd) ?? 0) - (pos(a.liquidity?.usd) ?? 0))[0];
  const liquidity = venue === 'pool' ? c.pool!.quote : big(c.curve.realQuoteReserves);
  return {
    status: venue === 'curve' ? 'live' : venue === 'pool' ? 'graduated' : 'migrating',
    priceSolc: round(price), priceUsd: round(price !== null && solUsd !== null ? price * solUsd : null), marketCapSolc: round(cap), marketCapUsd: round(cap !== null && solUsd !== null ? cap * solUsd : null),
    volume1hUsd: sum('h1', last?.volume1hUsd), volume24hUsd: sum('h24', last?.volume24hUsd), priceChange24hPct: top ? num(top.priceChange?.h24) : pairs ? null : last?.priceChange24hPct ?? null,
    bondingProgressPct: bondingProgressPct({ complete: c.curve.complete, realTokenReserves: big(c.curve.realTokenReserves) } as CurveState), liquiditySolc: Number(liquidity) / 10 ** SOLC_DECIMALS,
  };
}

export const STALE_MS = 30_000; const BATCH = 30; // DexScreener takes at most 30 addresses
/** Refreshes the stalest of `rows` in place and saves the result. A failure leaves the last known data. */
export async function refreshMarkets(d: Deps, rows: TokenRow[], get: FetchJson = fetchJson): Promise<number> {
  const now = (d.now ?? Date.now)();
  const stale = rows.filter((r) => !r.market_at || now - Date.parse(r.market_at) > STALE_MS).slice(0, BATCH);
  if (!stale.length) return 0;
  const mints = stale.map((r) => r.mint!);
  const [snap, dex, solUsd] = await Promise.all([snapshot(d.rpc, mints), d.env.network === 'mainnet-beta' ? get(`https://api.dexscreener.com/tokens/v1/solana/${mints.join(',')}`).catch(() => null) : [], solcUsd(d, get)]);
  const pairs = Array.isArray(dex) ? (dex as Pair[]) : null; const at = new Date(now).toISOString();
  const updates = stale.flatMap((r, i) => { const c = snap.coins[i]; if (!c) return []; const market = marketOf(c, solUsd, pairs, r.market); Object.assign(r, { market, market_at: at }); return [{ mint: r.mint!, market }]; });
  await d.db.tokensUpdate(updates);
  return updates.length;
}
/** Keeps "trending", "graduated" and the other lists current even for coins nobody is looking at. Runs behind list requests and the daily job. */
export async function refreshStalest(d: Deps, get: FetchJson = fetchJson): Promise<number> {
  if (!(await d.db.lease('markets', 15))) return 0;
  return refreshMarkets(d, await d.db.tokensDue(BATCH), get);
}

export async function pairView(d: Deps, get: FetchJson = fetchJson): Promise<PairResponse> {
  const [{ solc }, priceUsd] = await Promise.all([snapshot(d.rpc), solcUsd(d, get)]);
  const reason = pairProblem(solc); let newCoin: PairResponse['newCoin'] = null;
  if (!reason) {
    const c = newCoinCurve(solc); const vq = big(c.virtualQuoteReserves); const vt = big(c.virtualTokenReserves);
    const cap = Number(vq * big(c.tokenTotalSupply) / vt) / 10 ** SOLC_DECIMALS;
    newCoin = { startMarketCapSolc: cap, startMarketCapUsd: priceUsd === null ? null : cap * priceUsd, raiseToGraduateSolc: Number((INITIAL_REAL_TOKEN_RESERVES * vq) / (vt - INITIAL_REAL_TOKEN_RESERVES)) / 10 ** SOLC_DECIMALS };
  }
  return { symbol: 'SOLC', mint: SOLC.mint, decimals: SOLC_DECIMALS, tokenProgram: TOKEN_2022_PROGRAM_ID, pool: SOLC.pool, eligible: !reason, reason, admittedAs: reason ? null : isListed(solc) ? 'listed' : 'pump_coin', priceSol: round(solcPriceSol(solc)), priceUsd, supply: tokenAmountOf(solc.mint.supply, SOLC_DECIMALS, 'SOLC'), newCoin, updatedAt: new Date().toISOString() };
}
