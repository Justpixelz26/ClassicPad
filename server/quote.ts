// What a trade returns, computed with Pump's own published math on live reserves.
import { PublicKey } from '@solana/web3.js';
import type { MultiHopLegFees, MultiHopQuoteHop } from '@pump-fun/pump-sdk/swap';
import type { QuoteResponse } from '../shared/api-types.js';
import { currencyDecimals, type Currency, type Side, type Venue } from '../shared/pair.js';
import { SOLC, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, WSOL_MINT } from '../shared/pump.js';
import { coinPriceSolc, solcPriceSol, venueOf, type CoinState, type SolcState } from './chain.js';
import { ApiError } from './errors.js';
import { tokenAmountOf } from './format.js';
import { BN, amm, big, bn, sdk, type Big } from './sdk.js';

export const DEFAULT_SLIPPAGE_BPS = 500; export const MAX_SLIPPAGE_BPS = 5000; export const DEV_BUY_SLIPPAGE_BPS = 1500;
const U64 = 2n ** 64n - 1n;
const ZERO = new BN(0);

/** Base units as a positive decimal string. */
export function parseAmount(v: unknown): bigint {
  if (typeof v !== 'string' || !/^[1-9][0-9]{0,19}$/.test(v) || BigInt(v) > U64) throw new ApiError(400, 'bad_request', 'Send the amount as a whole number of base units, for example "1000000".');
  return BigInt(v);
}
export function parseSlippage(v: unknown, dflt = DEFAULT_SLIPPAGE_BPS): number {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_SLIPPAGE_BPS) throw new ApiError(400, 'bad_request', `Slippage must be 1 to ${MAX_SLIPPAGE_BPS} basis points.`);
  return n;
}

/** Fee rates the coin's own venue charges. SOLC pairs pay Pump's flat custom-pair schedule. */
function coinRates(s: SolcState, c: CoinState, venue: Venue): { protocol: Big; creator: Big; lp: Big } {
  if (venue === 'pool') {
    const p = c.pool!;
    const r = amm().computeFeesBps({ globalConfig: s.ammGlobal, feeConfig: s.ammFee, creator: p.pool.creator, baseMintSupply: bn(c.supply), baseMint: p.pool.baseMint, baseReserve: bn(p.base), quoteReserve: bn(p.quote).add(p.pool.virtualQuoteReserves), quoteMint: p.pool.quoteMint, isMayhemMode: p.pool.isMayhemMode, creatorFeeBps: p.pool.creatorFeeBps });
    return { protocol: r.protocolFeeBps, creator: p.pool.coinCreator.equals(PublicKey.default) ? ZERO : r.creatorFeeBps, lp: r.lpFeeBps };
  }
  const f = sdk().computeFeesBps({ global: s.global, feeConfig: s.feeConfig, mintSupply: bn(c.supply), virtualQuoteReserves: c.curve.virtualQuoteReserves, virtualTokenReserves: c.curve.virtualTokenReserves, quoteMint: c.curve.quoteMint, creatorFeeBps: c.curve.creatorFeeBps });
  return { protocol: f.protocolFeeBps, creator: c.curve.creator.equals(PublicKey.default) ? ZERO : f.creatorFeeBps, lp: ZERO };
}
function solcProtocolBps(s: SolcState): Big {
  const p = s.pool;
  return amm().computeFeesBps({ globalConfig: s.ammGlobal, feeConfig: s.ammFee, creator: p.pool.creator, baseMintSupply: bn(s.mint.supply), baseMint: p.pool.baseMint, baseReserve: bn(p.base), quoteReserve: bn(p.quote).add(p.pool.virtualQuoteReserves), quoteMint: p.pool.quoteMint, isMayhemMode: p.pool.isMayhemMode, creatorFeeBps: p.pool.creatorFeeBps }).protocolFeeBps;
}

/** A curve hop charging only the fees Pump assigns to it: protocol on the trader's own currency, creator on the coin. */
function curveHop(s: SolcState, c: CoinState) {
  return (amountIn: Big, { isBuy, legs }: { isBuy: boolean; legs: MultiHopLegFees }): Big => {
    const r = coinRates(s, c, 'curve');
    const fees = { lpFeeBps: ZERO, protocolFeeBps: legs.protocol ? r.protocol : ZERO, creatorFeeBps: legs.creator ? r.creator : ZERO };
    const feeConfig = { ...s.feeConfig, flatFees: fees, exoticFlatFees: fees };
    const curve = { ...c.curve, creatorFeeBps: ZERO }; const mintSupply = bn(c.supply); // the rate is already resolved above
    return isBuy
      ? sdk().getBuyV3TokenAmountFromQuoteAmount({ global: s.global, feeConfig, mintSupply, bondingCurve: curve, amount: amountIn, curveBaseTokenBalance: bn(c.curveBase) })
      : sdk().getSellSolAmountFromTokenAmount({ global: s.global, feeConfig, mintSupply, bondingCurve: curve, amount: amountIn });
  };
}

export interface Quoted { venue: Venue; amountOut: bigint; minOut: bigint; view: QuoteResponse }
export function quoteTrade(s: SolcState, c: CoinState, o: { side: Side; currency: Currency; amountIn: bigint; slippageBps: number; ticker?: string }): Quoted {
  const venue = venueOf(c);
  if (venue === 'migrating') throw new ApiError(409, 'migrating', 'This coin sold out its bonding curve and is moving to PumpSwap. Trading reopens there shortly.');
  const T22 = new PublicKey(TOKEN_2022_PROGRAM_ID); const solc = new PublicKey(SOLC.mint); const coin = new PublicKey(c.mint);
  const coinHop: MultiHopQuoteHop = venue === 'curve'
    ? { kind: 'curve', baseMint: coin, quoteMint: solc, baseTokenProgram: T22, quoteTokenProgram: T22, quote: curveHop(s, c) }
    : { kind: 'pool', poolKey: new PublicKey(c.pool!.address), pool: c.pool!.pool, baseTokenProgram: T22, quoteTokenProgram: T22, poolBaseAmount: bn(c.pool!.base), poolQuoteAmount: bn(c.pool!.quote), baseMintSupply: bn(c.supply) };
  const solcHop: MultiHopQuoteHop = { kind: 'pool', poolKey: new PublicKey(SOLC.pool), pool: s.pool.pool, baseTokenProgram: T22, quoteTokenProgram: new PublicKey(TOKEN_PROGRAM_ID), poolBaseAmount: bn(s.pool.base), poolQuoteAmount: bn(s.pool.quote), baseMintSupply: bn(s.mint.supply) };
  const buy = o.side === 'buy'; const sol = o.currency === 'SOL';
  const hops = !sol ? [coinHop] : buy ? [solcHop, coinHop] : [coinHop, solcHop];
  const inMint = buy ? (sol ? new PublicKey(WSOL_MINT) : solc) : coin;
  let r: { amountOut: Big; hopAmountsOut: Big[] };
  try { r = amm().multiHopSwapQuote({ inMint, hops, amountIn: bn(o.amountIn), slippage: 0, globalConfig: s.ammGlobal, feeConfig: s.ammFee! }); }
  catch (e) {
    if (/buys no base|sells for no quote|must be positive/i.test((e as Error).message)) throw new ApiError(400, 'amount_too_small', 'That amount is too small to trade.');
    throw e;
  }
  const amountOut = big(r.amountOut); const minOut = (amountOut * BigInt(10_000 - o.slippageBps)) / 10_000n;
  if (minOut <= 0n) throw new ApiError(400, 'amount_too_small', 'That amount is too small to trade.');

  const rates = coinRates(s, c, venue); const protocolBps = Number(sol ? solcProtocolBps(s) : rates.protocol); const creatorBps = Number(rates.creator); const lpBps = Number(rates.lp);
  const totalPct = (protocolBps + creatorBps + lpBps) / 100;
  // Spot value of the input in output units, ignoring fees and size.
  const coinPrice = coinPriceSolc(c); const solPrice = solcPriceSol(s); const curUnit = 10 ** currencyDecimals(o.currency);
  const coinInCurrency = coinPrice === null ? null : sol ? (solPrice === null ? null : coinPrice * solPrice) : coinPrice;
  let impact = 0;
  if (coinInCurrency) {
    const ideal = buy ? (Number(o.amountIn) / curUnit / coinInCurrency) * 1e6 : (Number(o.amountIn) / 1e6) * coinInCurrency * curUnit;
    impact = Math.max(0, (1 - Number(amountOut) / (ideal * (1 - totalPct / 100))) * 100);
  }
  const ticker = o.ticker ?? 'COIN'; const inSym = buy ? o.currency : ticker; const outSym = buy ? ticker : o.currency; const dec = currencyDecimals(o.currency);
  const view: QuoteResponse = {
    mint: c.mint, side: o.side, currency: o.currency, venue, route: !sol ? [inSym, outSym] : [inSym, 'SOLC', outSym],
    amountIn: tokenAmountOf(o.amountIn, buy ? dec : 6, inSym), amountOut: tokenAmountOf(amountOut, buy ? 6 : dec, outSym), minOut: tokenAmountOf(minOut, buy ? 6 : dec, outSym), slippageBps: o.slippageBps,
    fees: { protocolBps, creatorBps, lpBps, totalPct }, priceImpactPct: Math.round(impact * 100) / 100,
    completesCurve: buy && venue === 'curve' && amountOut >= big(c.curve.realTokenReserves),
  };
  return { venue, amountOut, minOut, view };
}
