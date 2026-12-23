// Shared fixtures, including account data encoded with Pump's own IDL so our readers see real layouts.
import { crc32, deflateSync } from 'node:zlib';
import { Keypair, PublicKey } from '@solana/web3.js';
import type { Env } from '../server/env';
import type { Account, Rpc, SigStatus, SimResult } from '../server/rpc';
import { BN, amm, sdk } from '../server/sdk';
import { coinAddresses } from '../server/chain';
import * as P from '../shared/pump';

export function png(w = 128, h = 128, extra: [string, Buffer][] = []): Buffer {
  const chunk = (t: string, d: Buffer) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(t, 4, 'latin1'); d.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, 8 + d.length)), 8 + d.length); return b; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), ...extra.map(([t, d]) => chunk(t, d)), chunk('IDAT', deflateSync(Buffer.alloc(h * (1 + w * 3)))), chunk('IEND', Buffer.alloc(0))]);
}
export const pngUrl = (b = png()) => `data:image/png;base64,${b.toString('base64')}`;
export const key = () => Keypair.generate().publicKey.toBase58();
export const TOKEN = { name: 'Classic Coin', ticker: 'CLSC', description: 'A test coin' };
export const testEnv = (o: Partial<Env> = {}): Env => ({ network: 'localnet', apiUrl: 'https://classicpad.io', siteUrl: 'https://classicpad.io', rpcUrl: 'http://127.0.0.1:1', supabaseUrl: 'http://db', supabaseKey: 'k', dbSecret: 's', launchEnabled: true, tradingEnabled: true, priorityMicroLamports: 0, computeUnitLimit: 400_000, burn: { enabled: true, minSolc: 1_000_000n, minLamports: 1_000_000n, reserveLamports: 5_000_000n, maxImpactBps: 200, slippageBps: 150, intervalMs: 0, runMs: 30_000 }, adminToken: 'a'.repeat(40), cronSecret: 'c'.repeat(40), allowedOrigins: ['https://classicpad.io'], ...o });

// ---- encoding real account layouts -----------------------------------------------------------------------------
const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
function blank(idl: any, t: any): any {
  if (t === 'bool') return false; if (t === 'pubkey') return PublicKey.default; if (t === 'string') return ''; if (['u8', 'u16', 'u32'].includes(t)) return 0; if (typeof t === 'string') return new BN(0);
  if (t.array) return Array.from({ length: t.array[1] }, () => blank(idl, t.array[0])); if (t.vec) return []; if (t.option) return null;
  const d = idl.types.find((x: any) => camel(x.name).toLowerCase() === camel(t.defined.name).toLowerCase()); if (d.type.kind === 'enum') return { [camel(d.type.variants[0].name).replace(/^./, (c: string) => c.toLowerCase())]: {} }; return Object.fromEntries(d.type.fields.map((f: any) => [camel(f.name), blank(idl, f.type)]));
}
function encode(which: 'pump' | 'amm', name: string, over: Record<string, unknown>): Uint8Array {
  const program: any = which === 'pump' ? sdk().getPumpProgram(null as never) : amm().getPumpAmmProgram(null as never);
  const acct = program.idl.accounts.find((a: any) => a.name.toLowerCase() === name.toLowerCase()); const value = { ...blank(program.idl, { defined: { name } }), ...over };
  const layout = program.coder.accounts.accountLayouts.get(acct.name); const b = Buffer.alloc(8000); const n = (layout.layout ?? layout).encode(value, b);
  return new Uint8Array(Buffer.concat([Buffer.from(acct.discriminator), b.subarray(0, n)]));
}
const pk = (s: string) => new PublicKey(s); const n = (v: bigint | number) => new BN(v.toString());
const padded = (d: Uint8Array) => { const b = new Uint8Array(4097); b.set(d); return b; }; // live fee-config accounts are 4097 bytes
const acct = (data: Uint8Array, owner: string): Account => ({ data, owner, lamports: 5_000_000, executable: false });
export const mintAccount = (supply: bigint, o: { ext?: number[]; authority?: boolean; decimals?: number } = {}): Account => {
  const ext = o.ext ?? [18, 19]; const b = Buffer.alloc(166 + ext.length * 68); if (o.authority) b.writeUInt32LE(1, 0); b.writeBigUInt64LE(supply, 36); b[44] = o.decimals ?? 6; b[45] = 1; b[165] = 1;
  ext.forEach((e, i) => { b.writeUInt16LE(e, 166 + i * 68); b.writeUInt16LE(64, 168 + i * 68); }); return acct(new Uint8Array(b), P.TOKEN_2022_PROGRAM_ID);
};
export const tokenAccount = (amount: bigint): Account => { const b = Buffer.alloc(165); b.writeBigUInt64LE(amount, 64); return acct(new Uint8Array(b), P.TOKEN_2022_PROGRAM_ID); };
export const SUPPLY = 1_000_000_000_000_000n;
export const CURVE0 = { virtualTokenReserves: n(1_073_000_000_000_000n), realTokenReserves: n(793_100_000_000_000n), tokenTotalSupply: n(SUPPLY) };
export const RATES = { lpFeeBps: n(20), protocolFeeBps: n(95), creatorFeeBps: n(30) };

/** A pretend chain holding SOLC as a graduated Pump coin (60M SOLC / 600 SOL in its pool) plus any coins added to it. */
export function fakeChain() {
  const m = new Map<string, Account | null>(); const wallets = new Map<string, number>();
  const feeTier = { marketCapLamportsThreshold: n(0), fees: { lpFeeBps: n(20), protocolFeeBps: n(5), creatorFeeBps: n(5) } };
  const poolFor = (base: string, quote: string, o: Record<string, unknown> = {}) => { const address = P.canonicalPoolAddress(base, quote); return encode('amm', 'Pool', { index: 0, creator: sdk().pumpPoolAuthorityPda(pk(base)), baseMint: pk(base), quoteMint: pk(quote), coinCreator: pk(key()), poolBaseTokenAccount: pk(P.ata(address, base, P.TOKEN_2022_PROGRAM_ID)), poolQuoteTokenAccount: pk(P.ata(address, quote, quote === P.WSOL_MINT ? P.TOKEN_PROGRAM_ID : P.TOKEN_2022_PROGRAM_ID)), ...o }); };
  const program = { data: new Uint8Array(), owner: 'BPFLoaderUpgradeab1e11111111111111111111111', lamports: 1, executable: true };
  for (const p of [P.PUMP_PROGRAM_ID, P.PUMP_AMM_PROGRAM_ID, P.PUMP_FEE_PROGRAM_ID]) m.set(p, program);
  const setGlobal = (o: Record<string, unknown> = {}) => m.set(P.PUMP_GLOBAL, acct(encode('pump', 'Global', { initialized: true, initialVirtualTokenReserves: CURVE0.virtualTokenReserves, initialVirtualSolReserves: n(30_000_000_000n), initialRealTokenReserves: CURVE0.realTokenReserves, tokenTotalSupply: n(SUPPLY), poolMigrationFee: n(15_000_001), createV2Enabled: true, buybackBasisPoints: n(5000), maxCurveDepth: 2, creatorFeeConfigurable: true, ...o }), P.PUMP_PROGRAM_ID));
  setGlobal();
  const fees = { feeTiers: [feeTier], stableFeeTiers: [feeTier], flatFees: RATES, exoticFlatFees: RATES };
  m.set(P.PUMP_FEE_CONFIG, acct(padded(encode('pump', 'FeeConfig', fees)), P.PUMP_FEE_PROGRAM_ID)); m.set(P.AMM_FEE_CONFIG, acct(padded(encode('amm', 'FeeConfig', fees)), P.PUMP_FEE_PROGRAM_ID)); m.set(P.AMM_GLOBAL_CONFIG, acct(encode('amm', 'GlobalConfig', {}), P.PUMP_AMM_PROGRAM_ID));
  m.set(P.SOLC.mint, mintAccount(968_791_534_410_637n)); const setSolcCurve = (o: Record<string, unknown> = {}) => m.set(P.SOLC.curve, acct(encode('pump', 'BondingCurve', { complete: true, tokenTotalSupply: n(SUPPLY), ...o }), P.PUMP_PROGRAM_ID)); setSolcCurve();
  m.set(P.SOLC.pool, acct(poolFor(P.SOLC.mint, P.WSOL_MINT), P.PUMP_AMM_PROGRAM_ID)); m.set(P.SOLC.baseVault, tokenAccount(60_000_000_000_000n)); m.set(P.SOLC.quoteVault, tokenAccount(600_000_000_000n));
  const s = { height: 100, status: null as SigStatus | null, sends: [] as string[], sendError: null as Error | null, sigs: [] as any[], cost: 20_000_000, sim: null as Partial<SimResult> | null, tx: null as any };
  const rpc: Rpc = {
    getTransaction: async () => s.tx, getGenesisHash: async () => 'local', getSlot: async () => 1, getBlockHeight: async () => s.height, getSignatureStatus: async () => s.status, getSignatures: async () => s.sigs,
    getAccounts: async (a) => a.map((x) => (wallets.has(x) ? { ...acct(new Uint8Array(), P.SYSTEM_PROGRAM_ID), lamports: wallets.get(x)! } : m.get(x) ?? null)), getLatestBlockhash: async () => ({ blockhash: key(), lastValidBlockHeight: s.height + 150 }),
    simulate: async (_t, w) => ({ err: null, logs: [], unitsConsumed: 1, lamports: w.map((x) => (wallets.get(x) ?? 0) - s.cost), ...s.sim }), send: async (x) => { s.sends.push(x); if (s.sendError) throw s.sendError; return 'sig'; },
  };
  return {
    s, rpc, m, wallets, setGlobal, setSolcCurve,
    /** A SOLC-paired coin on its curve. `sold` tokens have been bought from the starting curve. */
    addCoin(mint: string, o: { sold?: bigint; creator?: string; quote?: string; complete?: boolean; pool?: [bigint, bigint]; vq?: bigint } = {}) {
      const [, curve, curveBase, pool, pb, pq] = coinAddresses(mint); const vt = 1_073_000_000_000_000n; const vq0 = o.vq ?? 2_800_000_000_000n; const sold = o.sold ?? 0n; const vq = (vt * vq0) / (vt - sold);
      m.set(mint, mintAccount(SUPPLY)); m.set(curveBase, tokenAccount(SUPPLY - sold));
      const live = o.pool ? {} : { virtualTokenReserves: n(vt - sold), virtualQuoteReserves: n(vq), realTokenReserves: n(793_100_000_000_000n - sold), realQuoteReserves: n(vq - vq0) };
      m.set(curve, acct(encode('pump', 'BondingCurve', { ...live, tokenTotalSupply: n(SUPPLY), complete: o.complete ?? !!o.pool, creator: pk(o.creator ?? key()), quoteMint: pk(o.quote ?? P.SOLC.mint), depth: 1 }), P.PUMP_PROGRAM_ID));
      if (o.pool) { m.set(pool, acct(poolFor(mint, P.SOLC.mint), P.PUMP_AMM_PROGRAM_ID)); m.set(pb, tokenAccount(o.pool[0])); m.set(pq, tokenAccount(o.pool[1])); }
    },
  };
}
/** A coin's fee split as Pump stores it. */
export const splitAccount = (mint: string, shares: [string, number][], o: { locked?: boolean } = {}): Account => acct(encode('pump', 'SharingConfig', { bump: 1, version: 2, status: { active: {} }, mint: pk(mint), admin: pk(shares[0][0]), adminRevoked: o.locked ?? true, shareholders: shares.map(([a, b]) => ({ address: pk(a), shareBps: b })) }), P.PUMP_FEE_PROGRAM_ID);
export const tableAccount = (entries: readonly string[] = P.LAUNCH_TABLE, frozen = true): Account => { const b = new Uint8Array(56 + entries.length * 32); b[0] = 1; b[21] = frozen ? 0 : 1; entries.forEach((e, i) => b.set(pk(e).toBytes(), 56 + i * 32)); return acct(b, 'AddressLookupTab1e1111111111111111111111111'); };
export type FakeChain = ReturnType<typeof fakeChain>;
