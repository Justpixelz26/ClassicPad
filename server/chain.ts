// One consistent read of everything needed to price SOLC and any SOLC-paired coin, straight from the chain.
import { PublicKey } from '@solana/web3.js';
import type { BondingCurve, FeeConfig, Global, PumpQuoteCurve, QuoteControl } from '@pump-fun/pump-sdk';
import type { FeeConfig as AmmFeeConfig, GlobalConfig, Pool } from '@pump-fun/pump-sdk/swap';
import { SOLC_DECIMALS } from '../shared/pair.js';
import { AMM_FEE_CONFIG, AMM_GLOBAL_CONFIG, PUMP_AMM_PROGRAM_ID, PUMP_FEE_CONFIG, PUMP_GLOBAL, PUMP_PROGRAM_ID, QUOTE_CONTROL, SOLC, TOKEN_2022_PROGRAM_ID, WSOL_MINT, ata, bondingCurveAddress, canonicalPoolAddress, decodeBondingCurve, decodeMint, tokenAmount, type MintInfo } from '../shared/pump.js';
import { ApiError } from './errors.js';
import type { Account, Rpc } from './rpc.js';
import { amm, bn, info, sdk, big } from './sdk.js';

export interface PoolState { address: string; pool: Pool; base: bigint; quote: bigint }
export interface SolcState { global: Global; feeConfig: FeeConfig; quoteControl: QuoteControl | null; ammGlobal: GlobalConfig; ammFee: AmmFeeConfig | null; mint: MintInfo; curve: BondingCurve; pool: PoolState }
export interface CoinState { mint: string; supply: bigint; curve: BondingCurve; curveBase: bigint; pool: PoolState | null }

const BASE = [PUMP_GLOBAL, PUMP_FEE_CONFIG, QUOTE_CONTROL, AMM_GLOBAL_CONFIG, AMM_FEE_CONFIG, SOLC.mint, SOLC.curve, SOLC.pool, SOLC.baseVault, SOLC.quoteVault];
export const coinAddresses = (mint: string) => {
  const curve = bondingCurveAddress(mint); const pool = canonicalPoolAddress(mint, SOLC.mint);
  return [mint, curve, ata(curve, mint, TOKEN_2022_PROGRAM_ID), pool, ata(pool, mint, TOKEN_2022_PROGRAM_ID), ata(pool, SOLC.mint, TOKEN_2022_PROGRAM_ID)];
};
const owned = (a: Account | null, by: string) => (a && a.owner === by ? a : null);
const poolState = (address: string, a: Account | null, base: Account | null, quote: Account | null): PoolState | null => {
  const p = owned(a, PUMP_AMM_PROGRAM_ID);
  return p && base && quote ? { address, pool: amm().PUMP_AMM_SDK.decodePool(info(p)), base: tokenAmount(base.data), quote: tokenAmount(quote.data) } : null;
};

/** Why SOLC cannot be used as a pair right now, or null. Mirrors the checks Pump's `create_v2` makes, plus our own safety rules. */
export function pairProblem(s: SolcState): string | null {
  if (s.mint.decimals !== SOLC_DECIMALS) return 'SOLC has unexpected decimals.';
  if (s.mint.mintAuthority || s.mint.freezeAuthority) return 'SOLC still has a mint or freeze authority.';
  if (s.mint.unsafe.length) return `SOLC has an unsafe token feature: ${s.mint.unsafe.join(', ')}.`;
  if (s.pool.pool.isMayhemMode) return 'The SOLC pool is a mayhem pool, which Pump routes refuse.';
  try { newCoinCurve(s); return null; } catch (e) { return `Pump would refuse SOLC as a pair: ${(e as Error).message}`; }
}
export const isListed = (s: SolcState): boolean => {
  const m = new PublicKey(SOLC.mint);
  return s.global.whitelistedQuoteMints.some((x) => x.equals(m)) || !!s.quoteControl?.mints.some((x) => x.mint.equals(m));
};
const pumpQuote = (s: SolcState): PumpQuoteCurve => ({
  mint: new PublicKey(SOLC.mint), bondingCurve: s.curve, quoteControl: s.quoteControl, chain: [],
  pool: { baseReserves: bn(s.pool.base), quoteReserves: bn(s.pool.quote), virtualQuoteReserves: s.pool.pool.virtualQuoteReserves },
});
/** The bonding curve Pump would open for a SOLC-paired coin created right now, priced from SOLC's live pool. Throws when Pump would refuse. */
export function newCoinCurve(s: SolcState, creator?: string): BondingCurve {
  const c = sdk().newBondingCurve(s.global, new PublicKey(SOLC.mint), s.quoteControl, undefined, false, pumpQuote(s));
  return { ...c, isMayhemMode: false, ...(creator ? { creator: new PublicKey(creator) } : {}) };
}
export const newCoinState = (s: SolcState, mint: string, creator: string): CoinState => {
  const curve = newCoinCurve(s, creator); const supply = big(s.global.tokenTotalSupply);
  return { mint, supply, curve, curveBase: supply, pool: null };
};

/** Reads SOLC and any number of coins at once. Coins that are not SOLC-paired Pump coins come back as null. */
export async function snapshot(rpc: Rpc, mints: string[] = []): Promise<{ solc: SolcState; coins: (CoinState | null)[]; at: number }> {
  const a = await rpc.getAccounts([...BASE, ...mints.flatMap(coinAddresses)]);
  const { PUMP_SDK } = sdk(); const { PUMP_AMM_SDK } = amm();
  const [g, fc, qc, ag, af, m, c, p, pb, pq] = a;
  const curve = owned(c, PUMP_PROGRAM_ID); const mint = m && m.owner === TOKEN_2022_PROGRAM_ID ? decodeMint(m.data) : null; const pool = poolState(SOLC.pool, p, pb, pq);
  if (!owned(g, PUMP_PROGRAM_ID) || !fc || !ag || !curve || !mint || !pool || pool.pool.quoteMint.toBase58() !== WSOL_MINT) throw new ApiError(503, 'chain_unavailable', 'SOLC could not be read from Solana. Try again in a moment.');
  const solc: SolcState = {
    global: PUMP_SDK.decodeGlobal(info(g!)), feeConfig: PUMP_SDK.decodeFeeConfig(info(fc)), quoteControl: owned(qc, PUMP_PROGRAM_ID) ? PUMP_SDK.decodeQuoteControl(info(qc!)) : null,
    ammGlobal: PUMP_AMM_SDK.decodeGlobalConfig(info(ag)), ammFee: af ? PUMP_AMM_SDK.decodeFeeConfig(info(af)) : null, mint, curve: PUMP_SDK.decodeBondingCurve(info(curve)), pool,
  };
  const coins = mints.map((address, i): CoinState | null => {
    const [cm, cc, cb, cp, cpb, cpq] = a.slice(BASE.length + i * 6, BASE.length + i * 6 + 6);
    const raw = owned(cc, PUMP_PROGRAM_ID); const state = raw && decodeBondingCurve(raw.data); const cmint = cm && cm.owner === TOKEN_2022_PROGRAM_ID ? decodeMint(cm.data) : null;
    if (!raw || !state || !cmint || state.quoteMint !== SOLC.mint) return null;
    const cpool = poolState(coinAddresses(address)[3], cp, cpb, cpq);
    return { mint: address, supply: cmint.supply, curve: PUMP_SDK.decodeBondingCurve(info(raw)), curveBase: tokenAmount(cb?.data), pool: cpool };
  });
  return { solc, coins, at: Date.now() };
}
export const venueOf = (c: CoinState): 'curve' | 'pool' | 'migrating' => (!c.curve.complete ? 'curve' : c.pool ? 'pool' : 'migrating');

// ---- spot prices (before fees) -----------------------------------------------------------------------------------
const ratio = (a: bigint, b: bigint): number | null => (a > 0n && b > 0n ? Number(a) / Number(b) : null);
const poolQuote = (p: PoolState) => p.quote + big(p.pool.virtualQuoteReserves); // Pump prices pools on this adjusted value, which can be negative-adjusted
/** SOL per SOLC. */
export const solcPriceSol = (s: SolcState): number | null => { const r = ratio(poolQuote(s.pool), s.pool.base); return r === null ? null : r / 1e3; }; // 9 vs 6 decimals
/** SOLC per coin (both have 6 decimals). */
export function coinPriceSolc(c: CoinState): number | null {
  const v = venueOf(c);
  if (v === 'pool') return ratio(poolQuote(c.pool!), c.pool!.base);
  return ratio(big(c.curve.virtualQuoteReserves), big(c.curve.virtualTokenReserves));
}
