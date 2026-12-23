// The burn engine. Runs on a schedule on the server; no browser needs to be open.
//
//   collect  ask Pump to pay out a coin's creator fees (half to its creator, half to the burn wallet)
//   record   read what the burn wallet actually received, from finalized transactions only
//   swap     if fees arrived in SOL, buy SOLC with exactly those fees
//   burn     destroy exactly the SOLC those fees produced
//
// Safety rules: one transaction in the air at a time, bound in the database before it is sent; every amount is taken
// from recorded fee receipts, never from the wallet's balance; every transaction is dry-run first; and a result counts
// only after it is finalized and read back from the chain.
import { AddressLookupTableProgram, ComputeBudgetProgram, Keypair, PublicKey, TransactionMessage, VersionedTransaction, type TransactionInstruction } from '@solana/web3.js';
import { createAssociatedTokenAccountIdempotentInstruction, createBurnCheckedInstruction } from '@solana/spl-token';
import { base58Decode, base58Encode, startsWith } from '../shared/encoding.js';
import { SOLC_DECIMALS } from '../shared/pair.js';
import { LAUNCH_TABLE, MAX_TRANSACTION_BYTES, PUMP_AMM_PROGRAM_ID, PUMP_FEE_PROGRAM_ID, PUMP_PROGRAM_ID, SOLC, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, WSOL_MINT, ata, bondingCurveAddress, canonicalPoolAddress, curveFeeVault, decodeBondingCurve, decodeSharingConfig, poolFeeVault, sharingConfigAddress, splitProblem, tokenAmount } from '../shared/pump.js';
import { snapshot } from './chain.js';
import { burnSigner, burnWallet } from './burnwallet.js';
import type { EngineTx, FeeCurrency, Participant, Receipt } from './db.js';
import type { Deps } from './launch.js';
import type { Account, ChainTx } from './rpc.js';
import { amm, big, bn, info, sdk } from './sdk.js';

const T22 = new PublicKey(TOKEN_2022_PROGRAM_ID); const SOLC_KEY = new PublicKey(SOLC.mint);
const DISTRIBUTE = [[165, 114, 103, 0, 121, 206, 247, 81], [255, 203, 19, 79, 244, 68, 8, 159]] as const; // distribute_creator_fees, and its version for token pairs
const EVENT_CPI = [228, 69, 165, 46, 81, 203, 154, 29] as const;
const PAID_EVENT = [165, 55, 129, 112, 4, 179, 202, 40] as const; // DistributeCreatorFeesEvent
const EXPIRY_MARGIN = 20; const RENT_VAULT = 890_880n; const SCAN_LIMIT = 40; const TABLE_META = 56;
const now = (d: Deps) => (d.now ?? Date.now)();

// ---- reading what was received ----------------------------------------------------------------------------------
interface Flat { program: string; accounts: string[]; data: Uint8Array }
function flatten(tx: ChainTx): { keys: string[]; list: Flat[] } | null {
  let v: VersionedTransaction; try { v = VersionedTransaction.deserialize(Buffer.from(tx.transaction[0], 'base64')); } catch { return null; }
  const m = tx.meta!; const keys = [...v.message.staticAccountKeys.map((k) => k.toBase58()), ...(m.loadedAddresses?.writable ?? []), ...(m.loadedAddresses?.readonly ?? [])];
  const list: Flat[] = [];
  v.message.compiledInstructions.forEach((ix, i) => {
    list.push({ program: keys[ix.programIdIndex], accounts: ix.accountKeyIndexes.map((k) => keys[k]), data: ix.data });
    for (const g of m.innerInstructions ?? []) if (g.index === i) for (const x of g.instructions) list.push({ program: keys[x.programIdIndex], accounts: x.accounts.map((k) => keys[k]), data: base58Decode(x.data) ?? new Uint8Array() });
  });
  return { keys, list };
}
const tokenChange = (tx: ChainTx, keys: string[], account: string): bigint => {
  const i = keys.indexOf(account); const at = (l?: { accountIndex: number; uiTokenAmount: { amount: string } }[] | null) => BigInt(l?.find((b) => b.accountIndex === i)?.uiTokenAmount.amount ?? '0');
  return i < 0 ? 0n : at(tx.meta!.postTokenBalances) - at(tx.meta!.preTokenBalances);
};
/**
 * Creator fees a finalized transaction paid to the burn wallet, per coin. The amounts come from Pump's own distribution
 * event and are capped by what the wallet's balance really gained, so tokens someone adds on top are never counted.
 */
export function readReceipts(tx: ChainTx, signature: string, wallet: string, known: Map<string, FeeCurrency>): Receipt[] {
  if (!tx.meta || tx.meta.err || !tx.blockTime) return [];
  const f = flatten(tx); if (!f) return [];
  const paid = new Map<string, bigint>();
  for (let i = 0; i < f.list.length; i++) {
    const ix = f.list[i]; if (ix.program !== PUMP_PROGRAM_ID || !DISTRIBUTE.some((x) => startsWith(ix.data, x))) continue;
    // Pump writes the event as a call to itself, right after paying. Only Pump can sign that call.
    const ev = f.list.slice(i + 1).find((x) => x.program === PUMP_PROGRAM_ID && startsWith(x.data, [...EVENT_CPI, ...PAID_EVENT])); if (!ev) continue;
    let e; try { e = sdk().PUMP_SDK.decodeDistributeCreatorFeesEvent(Buffer.from(ev.data.subarray(16))); } catch { continue; }
    const mint = e.mint.toBase58(); const currency = known.get(mint);
    if (!currency || e.sharingConfig.toBase58() !== sharingConfigAddress(mint) || !ix.accounts.includes(mint)) continue;
    const quote = e.quoteMint.toBase58(); const isSolc = quote === SOLC.mint; if (isSolc !== (currency === 'SOLC')) continue;
    const bps = e.shareholders.find((s) => s.address.toBase58() === wallet)?.shareBps ?? 0;
    const share = (big(e.distributed) * BigInt(bps)) / 10_000n;
    if (share > 0n) paid.set(mint, (paid.get(mint) ?? 0n) + share);
  }
  const at = new Date(tx.blockTime * 1000).toISOString(); const out: Receipt[] = [];
  for (const currency of ['SOLC', 'SOL'] as const) {
    const mine = [...paid].filter(([m]) => known.get(m) === currency); if (!mine.length) continue;
    const me = f.keys.indexOf(wallet); const fee = me === 0 ? BigInt(tx.meta.fee) : 0n;
    let room = currency === 'SOLC' ? tokenChange(tx, f.keys, ata(wallet, SOLC.mint, TOKEN_2022_PROGRAM_ID)) : BigInt(tx.meta.postBalances[me] ?? 0) - BigInt(tx.meta.preBalances[me] ?? 0) + fee;
    for (const [mint, share] of mine) { const amount = share < room ? share : room; if (amount <= 0n) continue; room -= amount; out.push({ signature, mint, currency, amount: amount.toString(), slot: tx.slot, at }); }
  }
  return out;
}
/** Walks the burn wallet's finalized history oldest first, so a crash can only repeat work, never skip it. */
async function record(d: Deps, wallet: string): Promise<{ read: number; added: number }> {
  const cursor = (await d.db.kvGet<string>('burn_cursor')) ?? undefined; const sigs: { signature: string; err: unknown }[] = []; let before: string | undefined;
  for (let page = 0; page < 10; page++) { const p = await d.rpc.getSignatures(wallet, { until: cursor, before, limit: 1000 }); sigs.push(...p); if (p.length < 1000) break; before = p[p.length - 1].signature; }
  const todo = sigs.reverse().slice(0, SCAN_LIMIT); if (!todo.length) return { read: 0, added: 0 };
  let added = 0; let read = 0;
  for (const s of todo) {
    if (!s.err) {
      const tx = await d.rpc.getTransaction(s.signature, 'finalized'); if (!tx) break; // the node has not caught up: stop here and come back
      const f = flatten(tx); const people = await d.db.participants(100, f?.keys ?? []);
      added += await d.db.receiptsAdd(readReceipts(tx, s.signature, wallet, new Map(people.map((p) => [p.mint, p.currency]))));
    }
    read++; await d.db.kvSet('burn_cursor', s.signature);
  }
  return { read, added };
}

// ---- sending -----------------------------------------------------------------------------------------------------
class Skip extends Error {}
/** Signs, dry-runs, reserves in the database, and only then sends. */
async function dispatch(d: Deps, kp: Keypair, ixs: TransactionInstruction[], o: { kind: EngineTx['kind']; units: number; amountIn: bigint; mint?: string; receipts?: number[]; swaps?: string[] }): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await d.rpc.getLatestBlockhash();
  const budget = [ComputeBudgetProgram.setComputeUnitLimit({ units: o.units }), ...(d.env.priorityMicroLamports ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: d.env.priorityMicroLamports })] : [])];
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: kp.publicKey, recentBlockhash: blockhash, instructions: [...budget, ...ixs] }).compileToV0Message()); tx.sign([kp]);
  const raw = tx.serialize(); if (raw.length > MAX_TRANSACTION_BYTES) throw new Error(`${o.kind}: transaction too large`);
  const b64 = Buffer.from(raw).toString('base64'); const me = kp.publicKey.toBase58();
  const [before] = await d.rpc.getAccounts([me]); const have = BigInt(before?.lamports ?? 0);
  const sim = await d.rpc.simulate(b64, [me]); if (sim.err) throw new Error(`${o.kind}: dry run refused ${JSON.stringify(sim.err).slice(0, 120)} ${sim.logs.slice(-2).join(' | ').slice(0, 160)}`);
  const left = BigInt(sim.lamports[0] ?? 0); if (o.kind !== 'collect' && left < d.env.burn.reserveLamports) throw new Skip(`needs more SOL for network fees (has ${Number(have) / 1e9})`);
  if (o.kind === 'collect' && left < d.env.burn.reserveLamports && left < have) throw new Skip(`needs more SOL for network fees (has ${Number(have) / 1e9})`);
  const signature = base58Encode(tx.signatures[0]);
  const row = await d.db.engineBegin({ kind: o.kind, signature, signed_tx: b64, last_valid_block_height: lastValidBlockHeight, mint: o.mint, amount_in: o.amountIn.toString(), receipts: o.receipts, swaps: o.swaps });
  await d.rpc.send(b64).catch((e) => console.error(`[burn:${o.kind}] send`, (e as Error).message.slice(0, 160))); // settle() finds out what really happened
  return row.signature;
}
/** Decides the fate of the transaction in the air, if any. Returns true when nothing is pending any more. */
async function settle(d: Deps, wallet: string): Promise<boolean> {
  const t = await d.db.engineOpen(); if (!t) return true;
  const st = await d.rpc.getSignatureStatus(t.signature);
  if (!st) {
    if ((await d.rpc.getBlockHeight('finalized')) > t.last_valid_block_height + EXPIRY_MARGIN && !(await d.rpc.getSignatureStatus(t.signature))) { await d.db.engineFinish(t.id, false, null, null, 'expired before it landed'); return true; }
    if (t.signed_tx) await d.rpc.send(t.signed_tx).catch(() => undefined); // same bytes, same signature: cannot run twice
    return false;
  }
  if (st.confirmationStatus !== 'finalized') return false;
  if (st.err) { await d.db.engineFinish(t.id, false, null, null, `failed on Solana: ${JSON.stringify(st.err).slice(0, 120)}`); return true; }
  const tx = await d.rpc.getTransaction(t.signature, 'finalized'); if (!tx?.meta || !tx.blockTime) return false;
  const f = flatten(tx); if (!f) return false;
  const change = tokenChange(tx, f.keys, ata(wallet, SOLC.mint, TOKEN_2022_PROGRAM_ID)); const at = new Date(tx.blockTime * 1000).toISOString();
  if (t.kind === 'burn' && change !== -BigInt(t.amount_in)) { await d.db.kvSet('burn_paused', true); throw new Error(`burn ${t.signature} changed the balance by ${change}, expected -${t.amount_in}. The engine is paused.`); }
  if (t.kind === 'swap' && change <= 0n) { await d.db.kvSet('burn_paused', true); throw new Error(`swap ${t.signature} bought nothing. The engine is paused.`); }
  await d.db.engineFinish(t.id, true, t.kind === 'swap' ? change.toString() : null, at, null);
  return true;
}
/** Waits a little for a just-sent transaction, so one run can go from collecting to burning. */
async function finish(d: Deps, wallet: string, deadline: number): Promise<boolean> { for (;;) { if (await settle(d, wallet)) return true; if (now(d) > deadline) return false; await new Promise((r) => setTimeout(r, d.env.network === 'localnet' ? 200 : 2500)); } }

// ---- the four steps ----------------------------------------------------------------------------------------------
const programOf = (c: FeeCurrency) => (c === 'SOLC' ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID); const mintOf = (c: FeeCurrency) => (c === 'SOLC' ? SOLC.mint : WSOL_MINT);
const feeAccounts = (p: Pick<Participant, 'mint' | 'currency'>) => {
  const q = mintOf(p.currency); const tp = programOf(p.currency); const cfg = sharingConfigAddress(p.mint); const cv = curveFeeVault(cfg);
  return [cfg, bondingCurveAddress(p.mint), cv, ata(cv, q, tp), canonicalPoolAddress(p.mint, q), ata(poolFeeVault(cfg), q, tp)];
};
/** All creator fees of a coin still held by Pump, whichever of its four places they are in. */
export function unpaidFees(p: Pick<Participant, 'currency'>, a: (Account | null)[]): bigint {
  const [, curve, vault, vaultAta, pool, poolAta] = a; let sum = tokenAmount(vaultAta?.data) + tokenAmount(poolAta?.data);
  if (curve?.owner === PUMP_PROGRAM_ID) sum += big(sdk().PUMP_SDK.decodeBondingCurve(info(curve)).creatorFee);
  if (pool?.owner === PUMP_AMM_PROGRAM_ID) sum += big((amm().PUMP_AMM_SDK.decodePool(info(pool)) as unknown as { creatorFees: { toString(): string } }).creatorFees as never);
  if (p.currency === 'SOL' && vault && BigInt(vault.lamports) > RENT_VAULT) sum += BigInt(vault.lamports) - RENT_VAULT;
  return sum;
}
async function collectInstructions(p: Participant, payer: PublicKey, a: (Account | null)[]): Promise<TransactionInstruction[]> {
  const S = sdk().PUMP_SDK; const mint = new PublicKey(p.mint); const cfg = new PublicKey(sharingConfigAddress(p.mint)); const quoteMint = new PublicKey(mintOf(p.currency)); const quoteTokenProgram = new PublicKey(programOf(p.currency));
  const out: TransactionInstruction[] = []; const [config, curve, , , pool, poolAta] = a; const q = { quoteMint, quoteTokenProgram };
  if (curve && !sdk().PUMP_SDK.decodeBondingCurve(info(curve)).creatorFee.isZero()) out.push(await S.sweepCreatorFeeInstruction({ payer, mint, creator: cfg, ...q }));
  if (pool?.owner === PUMP_AMM_PROGRAM_ID) {
    const waiting = !(amm().PUMP_AMM_SDK.decodePool(info(pool)) as unknown as { creatorFees: { isZero(): boolean } }).creatorFees.isZero();
    if (waiting) out.push(await S.sweepPoolCreatorFeeInstruction({ payer, mint, coinCreator: cfg, ...q }));
    if (waiting || tokenAmount(poolAta?.data) > 0n) out.push(await S.transferCreatorFeesToPumpV2({ payer, mint, ...q }));
  }
  const sharingConfig = S.decodeSharingConfig(info(config!));
  out.push(p.currency === 'SOL' ? await S.distributeCreatorFees({ mint, sharingConfig, sharingConfigAddress: cfg }) : await S.distributeCreatorFeesV2({ mint, sharingConfig, sharingConfigAddress: cfg, payer, shouldInitializeAta: true, ...q }));
  return out;
}
async function collect(d: Deps, kp: Keypair, deadline: number): Promise<{ checked: number; paidOut: number; errors: string[] }> {
  const wallet = kp.publicKey.toBase58(); const people = await d.db.participants(16); const r = { checked: 0, paidOut: 0, errors: [] as string[] }; if (!people.length) return r;
  const accounts = await d.rpc.getAccounts(people.flatMap(feeAccounts)); const waiting: { mint: string; pending: string }[] = []; const ready: { p: Participant; a: (Account | null)[]; share: bigint }[] = [];
  people.forEach((p, i) => {
    const a = accounts.slice(i * 6, i * 6 + 6); const cfg = a[0]?.owner === PUMP_FEE_PROGRAM_ID ? decodeSharingConfig(a[0].data) : null;
    if (splitProblem(cfg, p.mint, wallet, false)) { r.errors.push(`${p.mint}: ${splitProblem(cfg, p.mint, wallet, false)}`); return; }
    const share = (unpaidFees(p, a) * BigInt(p.burn_bps)) / 10_000n; waiting.push({ mint: p.mint, pending: share.toString() }); r.checked++;
    if (share >= (p.currency === 'SOLC' ? d.env.burn.minSolc : d.env.burn.minLamports)) ready.push({ p, a, share });
  });
  await d.db.participantsPending(waiting);
  for (const { p, a, share } of ready.sort((x, y) => (y.share > x.share ? 1 : -1)).slice(0, 6)) {
    if (now(d) > deadline) break;
    try { await dispatch(d, kp, await collectInstructions(p, kp.publicKey, a), { kind: 'collect', units: 500_000, amountIn: share, mint: p.mint }); if (!(await finish(d, wallet, deadline))) break; await d.db.participantsPending([{ mint: p.mint, pending: '0' }]); r.paidOut++; } 
    catch (e) { r.errors.push(`${p.mint}: ${(e as Error).message}`); if (e instanceof Skip) break; } // one coin's trouble never blocks the others
  }
  return r;
}
async function swap(d: Deps, kp: Keypair): Promise<string> {
  const ready = await d.db.engineReady('swap'); const amount = BigInt(ready.amount); if (amount < d.env.burn.minLamports) return amount ? 'below the minimum' : 'nothing to swap';
  const { solc } = await snapshot(d.rpc); const base = solc.pool.base; const quote = solc.pool.quote + big(solc.pool.pool.virtualQuoteReserves);
  if (base <= 0n || quote <= 0n) return 'the SOLC pool has no liquidity';
  const impactBps = Number((amount * 10_000n) / (quote + amount)); if (impactBps > d.env.burn.maxImpactBps) return `waiting: this would move the SOLC price by ${impactBps / 100}%`;
  const hops = [{ venue: 'pool' as const, baseMint: SOLC_KEY, quoteMint: PublicKey.default, baseTokenProgram: T22, quoteTokenProgram: new PublicKey(TOKEN_PROGRAM_ID) }];
  const spot = (base * amount) / (quote + amount); const minOut = (spot * BigInt(10_000 - 130 - d.env.burn.slippageBps)) / 10_000n; // 1.3% covers Pump's own fees on SOLC
  if (minOut <= 0n) return 'too small to swap';
  return dispatch(d, kp, await sdk().PUMP_SDK.multiHopSwapInstructions({ user: kp.publicKey, hops, side: 'buy', amountIn: bn(amount), minAmountOut: bn(minOut) }), { kind: 'swap', units: 400_000, amountIn: amount, receipts: ready.receipts });
}
async function burn(d: Deps, kp: Keypair): Promise<string> {
  const ready = await d.db.engineReady('burn'); const amount = BigInt(ready.amount); if (amount < d.env.burn.minSolc) return amount ? 'below the minimum' : 'nothing to burn';
  const account = ata(kp.publicKey.toBase58(), SOLC.mint, TOKEN_2022_PROGRAM_ID); const [a] = await d.rpc.getAccounts([account], 'finalized'); const held = tokenAmount(a?.data);
  if (held < amount) { await d.db.kvSet('burn_paused', true); throw new Error(`The ledger expects ${amount} SOLC units but the wallet holds ${held}. The engine is paused.`); }
  return dispatch(d, kp, [createBurnCheckedInstruction(new PublicKey(account), SOLC_KEY, kp.publicKey, amount, SOLC_DECIMALS, [], T22)], { kind: 'burn', units: 60_000, amountIn: amount, receipts: ready.receipts, swaps: ready.swaps });
}

/** One pass. Safe to call at any time and any number of times. */
export async function runBurn(d: Deps, force = false): Promise<Record<string, unknown>> {
  if (!d.env.burn.enabled) return { skipped: 'switched off' };
  if ((await d.db.kvGet<boolean>('burn_paused')) === true) return { skipped: 'paused' };
  const last = await d.db.kvGet<{ startedAt?: string }>('last_burn_run'); const inAir = await d.db.engineOpen();
  if (!force && !inAir && last?.startedAt && now(d) - Date.parse(last.startedAt) < d.env.burn.intervalMs) return { skipped: 'not due yet' };
  if (!(await d.db.lease('burn', 75))) return { skipped: 'another run is in progress' };
  const out: Record<string, unknown> = { startedAt: new Date(now(d)).toISOString() }; const deadline = now(d) + d.env.burn.runMs;
  try {
    const kp = await burnSigner(d.db, d.env); if (!kp) return { skipped: 'no burn wallet yet' };
    const wallet = kp.publicKey.toBase58();
    if (!(await finish(d, wallet, deadline))) { out.waiting = 'a transaction is still settling'; return out; }
    out.collect = await collect(d, kp, deadline); if (!(await settle(d, wallet))) return out;
    out.record = await record(d, wallet);
    for (const [name, step] of [['swap', swap], ['burn', burn]] as const) {
      try { out[name] = await step(d, kp); } catch (e) { if (!(e instanceof Skip)) throw e; out[name] = e.message; }
      if (!(await finish(d, wallet, deadline))) return out;
    }
  } catch (e) { out.error = (e as Error).message.slice(0, 300); console.error('[burn]', out.error); } finally { await d.db.kvSet('last_burn_run', out); await d.db.kvSet('lease:burn', 0); }
  return out;
}

// ---- setup ---------------------------------------------------------------------------------------------------------
/** The fixed address list that lets a coin and its split fit in one transaction. Made once, then frozen for good. */
export async function tableProblem(d: Deps, address: string): Promise<string | null> {
  const [a] = await d.rpc.getAccounts([address]);
  if (!a || a.owner !== AddressLookupTableProgram.programId.toBase58()) return 'The launch table does not exist.';
  if (a.data[21] !== 0) return 'The launch table is not frozen.';
  const got = Array.from({ length: (a.data.length - TABLE_META) / 32 }, (_, i) => base58Encode(a.data.subarray(TABLE_META + i * 32, TABLE_META + (i + 1) * 32)));
  return got.length === LAUNCH_TABLE.length && got.every((x, i) => x === LAUNCH_TABLE[i]) ? null : 'The launch table holds unexpected addresses.';
}
/** Needs a funded burn wallet. Creates its SOLC account and the frozen launch table. Repeating it is harmless. */
export async function setupOnChain(d: Deps): Promise<{ wallet: string; table: string }> {
  const kp = await burnSigner(d.db, d.env); if (!kp) throw new Error('Create the burn wallet first.');
  const have = await burnWallet(d.db, true); if (have?.table) return { wallet: have.address, table: have.table };
  const saved = await d.db.kvGet<{ table: string }>('launch_table_draft');
  let table = saved?.table;
  const send = async (ixs: TransactionInstruction[]) => {
    const { blockhash, lastValidBlockHeight } = await d.rpc.getLatestBlockhash(); const tx = new VersionedTransaction(new TransactionMessage({ payerKey: kp.publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message()); tx.sign([kp]);
    const raw = Buffer.from(tx.serialize()).toString('base64'); const sig = base58Encode(tx.signatures[0]); await d.rpc.send(raw);
    for (;;) { const s = await d.rpc.getSignatureStatus(sig); if (s?.err) throw new Error(`setup failed: ${JSON.stringify(s.err)}`); if (s?.confirmationStatus === 'finalized') return; if (!s && (await d.rpc.getBlockHeight('confirmed')) > lastValidBlockHeight) throw new Error('setup expired, run it again'); await new Promise((r) => setTimeout(r, 1000)); }
  };
  const exists = table ? (await d.rpc.getAccounts([table], 'finalized'))[0] : null;
  if (!exists) {
    const slot = await d.rpc.getSlot(); const [create, address] = AddressLookupTableProgram.createLookupTable({ authority: kp.publicKey, payer: kp.publicKey, recentSlot: slot });
    table = address.toBase58(); await d.db.kvSet('launch_table_draft', { table });
    await send([create, AddressLookupTableProgram.extendLookupTable({ lookupTable: address, authority: kp.publicKey, payer: kp.publicKey, addresses: LAUNCH_TABLE.map((x) => new PublicKey(x)) })]);
  }
  if (await tableProblem(d, table!)) await send([AddressLookupTableProgram.freezeLookupTable({ lookupTable: new PublicKey(table!), authority: kp.publicKey }), createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, new PublicKey(ata(kp.publicKey.toBase58(), SOLC.mint, TOKEN_2022_PROGRAM_ID)), kp.publicKey, SOLC_KEY, T22)]);
  const bad = await tableProblem(d, table!); if (bad) throw new Error(bad);
  await d.db.burnTable(table!); await burnWallet(d.db, true);
  return { wallet: kp.publicKey.toBase58(), table: table! };
}

/** Adds a coin launched elsewhere (for example $CPAD through Proxima), but only if the chain proves its split. */
export async function registerCoin(d: Deps, mint: string, name: string, ticker: string): Promise<{ mint: string; currency: FeeCurrency; burnBps: number }> {
  const w = await burnWallet(d.db); if (!w) throw new Error('Create the burn wallet first.');
  const [cfg, curve] = await d.rpc.getAccounts([sharingConfigAddress(mint), bondingCurveAddress(mint)], 'finalized');
  const c = cfg?.owner === PUMP_FEE_PROGRAM_ID ? decodeSharingConfig(cfg.data) : null; const bad = splitProblem(c, mint, w.address, false); if (bad) throw new Error(bad);
  const k = curve?.owner === PUMP_PROGRAM_ID ? decodeBondingCurve(curve.data) : null; if (!k || k.creator !== sharingConfigAddress(mint)) throw new Error('This coin does not pay its fees through that split.');
  const currency: FeeCurrency | null = k.quoteMint === SOLC.mint ? 'SOLC' : k.quoteMint === PublicKey.default.toBase58() || k.quoteMint === WSOL_MINT ? 'SOL' : null; if (!currency) throw new Error('Only coins paired with SOLC or SOL can take part.');
  const burnBps = c!.shareholders.find((x) => x.address === w.address)!.bps; await d.db.participantAdd({ mint, name, ticker, source: 'registered', currency, burn_bps: burnBps });
  return { mint, currency, burnBps };
}
