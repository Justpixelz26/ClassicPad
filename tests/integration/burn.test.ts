// The burn engine against a real database and a pretend chain that keeps real balances and can lose, delay or fail any
// transaction. The question every test asks: does the ledger still equal what the chain did, to the last unit?
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { runBurn, registerCoin } from '../../server/burn';
import { burnSigner, burnWallet, createBurnWallet, seal, unseal } from '../../server/burnwallet';
import { firstWallet } from '../../server/router';
import type { Env } from '../../server/env';
import type { Deps } from '../../server/launch';
import type { ChainTx } from '../../server/rpc';
import { base58Decode, base58Encode, concat } from '../../shared/encoding';
import * as P from '../../shared/pump';
import { startPg, type TestPg } from '../pg';
import { fakeChain, key, splitAccount, testEnv, tokenAccount, type FakeChain } from '../fixtures';

let t: TestPg; let env: Env; let c: FakeChain; let d: Deps; let wallet = ''; const creator = key();
const T22 = P.TOKEN_2022_PROGRAM_ID; const u64 = (v: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; }; const pk = (s: string) => new PublicKey(s).toBytes();
/** The pretend chain's own books. */
let w: { solc: bigint; txs: { sig: string; tx: ChainTx; err: unknown }[]; status: Map<string, { err: unknown; level: string }>; mode: 'land' | 'drop' | 'fail' | 'hold'; sent: string[]; swapOut: bigint; extra: bigint };
const mine = () => P.ata(wallet, P.SOLC.mint, T22); const sync = () => c.m.set(mine(), tokenAccount(w.solc));
const vault = (mint: string) => P.ata(P.curveFeeVault(P.sharingConfigAddress(mint)), P.SOLC.mint, T22);
const event = (mint: string, total: bigint, quote: string, shares: [string, number][]) => concat([228, 69, 165, 46, 81, 203, 154, 29], [165, 55, 129, 112, 4, 179, 202, 40], u64(1n), pk(mint), pk(P.bondingCurveAddress(mint)), pk(P.sharingConfigAddress(mint)), pk(creator), [shares.length, 0, 0, 0], ...shares.flatMap(([a, b]) => [pk(a), [b & 255, b >> 8]]), u64(total), pk(quote));
function push(keys: string[], raw: string, delta: { solc?: bigint; lamports?: bigint; feePayer?: boolean }, inner: { program: string; accounts: string[]; data: Uint8Array }[], sig: string, err: unknown = null, at = 0) {
  const all = [...keys]; for (const x of [mine(), wallet, ...inner.flatMap((i) => [i.program, ...i.accounts])]) if (!all.includes(x)) all.push(x);
  const before = w.solc; if (!err) w.solc += delta.solc ?? 0n; sync(); const i = all.indexOf(mine()); const lam = c.wallets.get(wallet)!; const fee = delta.feePayer ? 5000 : 0; const after = lam + (err ? 0 : Number(delta.lamports ?? 0n)) - fee; c.wallets.set(wallet, after);
  const bal = (v: bigint) => [{ accountIndex: i, mint: P.SOLC.mint, uiTokenAmount: { amount: v.toString() } }]; const me = all.indexOf(wallet);
  w.txs.push({ sig, err, tx: { slot: 100 + w.txs.length, blockTime: 1_798_000_000 + w.txs.length, transaction: [raw, 'base64'], meta: { err, fee: 5000, preBalances: all.map((_, n) => (n === me ? lam : 0)), postBalances: all.map((_, n) => (n === me ? after : 0)), preTokenBalances: bal(before), postTokenBalances: bal(w.solc), loadedAddresses: { writable: all.slice(keys.length), readonly: [] }, innerInstructions: inner.length ? [{ index: at, instructions: inner.map((x) => ({ programIdIndex: all.indexOf(x.program), accounts: x.accounts.map((a) => all.indexOf(a)), data: base58Encode(x.data) })) }] : [] } } });
  w.status.set(sig, { err, level: 'finalized' });
}
/** Runs what the engine sent the way Solana would. */
function execute(b64: string) {
  const v = VersionedTransaction.deserialize(Buffer.from(b64, 'base64')); const keys = v.message.staticAccountKeys.map((k) => k.toBase58()); const sig = base58Encode(v.signatures[0]); if (w.status.has(sig)) return;
  if (w.mode === 'fail') return push(keys, b64, { feePayer: true }, [], sig, { InstructionError: [1, 'x'] });
  for (const [n, ix] of v.message.compiledInstructions.entries()) {
    const program = keys[ix.programIdIndex]; const a = ix.accountKeyIndexes.map((k) => keys[k]);
    if (program === P.PUMP_PROGRAM_ID && ix.data[0] === 255) { const total = P.tokenAmount(c.m.get(vault(a[1]))?.data); c.m.set(vault(a[1]), tokenAccount(0n)); return push(keys, b64, { solc: total / 2n, feePayer: true }, [{ program: P.PUMP_PROGRAM_ID, accounts: [], data: event(a[1], total, P.SOLC.mint, [[creator, 5000], [wallet, 5000]]) }], sig, null, n); }
    if (program === P.PUMP_PROGRAM_ID && ix.data[0] === 165) { const cv = P.curveFeeVault(P.sharingConfigAddress(a[0])); const total = BigInt(c.m.get(cv)!.lamports) - 890_880n; c.m.set(cv, { ...c.m.get(cv)!, lamports: 890_880 }); return push(keys, b64, { lamports: total / 2n, feePayer: true }, [{ program: P.PUMP_PROGRAM_ID, accounts: [], data: event(a[0], total, P.WSOL_MINT, [[creator, 5000], [wallet, 5000]]) }], sig, null, n); }
    if (program === P.PUMP_AMM_PROGRAM_ID && ix.data[0] === 43) return push(keys, b64, { solc: w.swapOut, lamports: -Buffer.from(ix.data).readBigUInt64LE(8), feePayer: true }, [], sig);
    if (program === T22 && ix.data[0] === 15) return push(keys, b64, { solc: -Buffer.from(ix.data).readBigUInt64LE(1), feePayer: true }, [], sig);
  }
  throw new Error('the engine sent something unexpected');
}
/** Someone other than the engine sends a transaction that touches the burn wallet. */
const foreign = (delta: { solc?: bigint; lamports?: bigint }, inner: Parameters<typeof push>[3] = [], sig = key() + key()) => { const kp = Keypair.generate(); const v = VersionedTransaction.deserialize(emptyTx(kp)); push(v.message.staticAccountKeys.map((k) => k.toBase58()), Buffer.from(v.serialize()).toString('base64'), delta, inner, sig); return sig; };
import { TransactionMessage, SystemProgram } from '@solana/web3.js';
const emptyTx = (kp: Keypair) => new VersionedTransaction(new TransactionMessage({ payerKey: kp.publicKey, recentBlockhash: key(), instructions: [SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: kp.publicKey, lamports: 1 })] }).compileToV0Message()).serialize();
const distribution = (mint: string, total: bigint, quote = P.SOLC.mint) => ({ program: P.PUMP_PROGRAM_ID, accounts: [creator, mint, P.bondingCurveAddress(mint), P.sharingConfigAddress(mint)], data: Uint8Array.from([255, 203, 19, 79, 244, 68, 8, 159, 1]), ev: { program: P.PUMP_PROGRAM_ID, accounts: [] as string[], data: event(mint, total, quote, [[creator, 5000], [wallet, 5000]]) } });

async function coin(fees: bigint, currency: 'SOLC' | 'SOL' = 'SOLC') {
  const mint = key(); c.addCoin(mint, { creator: P.sharingConfigAddress(mint), quote: currency === 'SOL' ? P.WSOL_MINT : undefined }); c.m.set(P.sharingConfigAddress(mint), splitAccount(mint, [[creator, 5000], [wallet, 5000]]));
  if (currency === 'SOLC') c.m.set(vault(mint), tokenAccount(fees)); else c.m.set(P.curveFeeVault(P.sharingConfigAddress(mint)), { data: new Uint8Array(), owner: P.SYSTEM_PROGRAM_ID, lamports: 890_880 + Number(fees), executable: false });
  await registerCoin(d, mint, 'Coin', 'COIN'); return mint;
}
const burnedOnChain = () => w.txs.filter((x) => !x.err).reduce((n, x) => { const v = VersionedTransaction.deserialize(Buffer.from(x.tx.transaction[0], 'base64')); const k = v.message.staticAccountKeys.map((a) => a.toBase58()); return n + v.message.compiledInstructions.reduce((m, ix) => (k[ix.programIdIndex] === T22 && ix.data[0] === 15 ? m + Buffer.from(ix.data).readBigUInt64LE(1) : m), 0n); }, 0n);
const totals = () => t.db.burnTotals();

beforeAll(async () => { t = await startPg(); }); afterAll(() => t?.stop());
beforeEach(async () => {
  await t.reset(); env = testEnv({ dbSecret: 'd'.repeat(40) }); c = fakeChain(); w = { solc: 0n, txs: [], status: new Map(), mode: 'land', sent: [], swapOut: 5_000_000_000n, extra: 0n }; d = { env, db: t.db, rpc: c.rpc }; wallet = (await createBurnWallet(t.db, env)).address; await burnWallet(t.db, true); c.wallets.set(wallet, 1e9); sync();
  c.s.cost = 5000; c.rpc.send = async (b) => { w.sent.push(b); if (w.mode !== 'drop' && w.mode !== 'hold') execute(b); return 'ok'; };
  c.rpc.getSignatureStatus = async (s) => { const x = w.status.get(s); return x ? { err: x.err, confirmationStatus: x.level as 'finalized' } : null; };
  c.rpc.getTransaction = async (s) => w.txs.find((x) => x.sig === s)?.tx ?? null;
  c.rpc.getSignatures = async (_a, o) => { const list = [...w.txs].reverse(); const end = o.until ? list.findIndex((x) => x.sig === o.until) : -1; return (end < 0 ? list : list.slice(0, end)).slice(0, o.limit).map((x) => ({ signature: x.sig, slot: 1, err: x.err, blockTime: 1 })); };
});

describe('the wallet', () => {
  it('is created once, opens only with the server secret, and matches its address', async () => {
    expect((await createBurnWallet(t.db, env)).address).toBe(wallet); expect((await burnSigner(t.db, env))!.publicKey.toBase58()).toBe(wallet); const row = (await t.db.burnWallet())!; const kp = (await burnSigner(t.db, env))!;
    expect(row.sealed).not.toContain(Buffer.from(kp.secretKey).toString('base64').slice(0, 20)); expect(() => unseal({ ...env, dbSecret: 'e'.repeat(40) }, row.sealed)).toThrow(); expect(Buffer.from(unseal(env, seal(env, kp.secretKey)))).toEqual(Buffer.from(kp.secretKey));
    await expect(t.admin.query("update classicpad.burn_wallet set address = 'x'")).rejects.toThrow(/immutable/); await expect(t.admin.query('delete from classicpad.burn_wallet')).rejects.toThrow(/cannot be removed/);
  });
});

describe('the first run of the live server', () => {
  it('makes one wallet even when several requests arrive together, and none on a preview', async () => {
    await t.reset(); await firstWallet(t.db, env, false); expect(await t.db.burnWallet()).toBeNull();
    const full = { ...env, supabaseUrl: 'x', supabaseKey: 'x' }; await Promise.all([1, 2, 3, 4].map(() => firstWallet(t.db, full, true))); const row = await t.db.burnWallet(); expect((await burnSigner(t.db, env))!.publicKey.toBase58()).toBe(row!.address);
    await firstWallet(t.db, full, true); expect((await t.db.burnWallet())!.address).toBe(row!.address); expect((await t.admin.query('select 1 from classicpad.burn_wallet')).rowCount).toBe(1);
  });
});

describe('SOLC fees', () => {
  it('are collected and burned directly in one run, with no swap', async () => {
    const a = await coin(80_000_000n); const b = await coin(20_000_001n); const r = await runBurn(d); expect(r).toMatchObject({ collect: { paidOut: 2, errors: [] }, swap: 'nothing to swap' });
    expect(await totals()).toMatchObject({ feesSolc: '50000000', burned: '50000000', burnedDirect: '50000000', bought: '0', burnCount: 1, waitingSolc: '0', atPumpSolc: '0' }); expect(burnedOnChain()).toBe(50_000_000n); expect(w.solc).toBe(0n);
    expect(await t.db.burnCoins([a, b])).toMatchObject({ [a]: { burned: '40000000' }, [b]: { burned: '10000000' } }); expect(await runBurn(d)).toMatchObject({ burn: 'nothing to burn' }); expect(burnedOnChain()).toBe(50_000_000n);
  });
  it('wait at Pump until they are worth a transaction, and are shown as pending', async () => { await coin(1_000_000n); expect(await runBurn(d)).toMatchObject({ collect: { paidOut: 0 } }); expect(await totals()).toMatchObject({ atPumpSolc: '500000', burned: '0' }); expect(w.sent).toHaveLength(0); });
  it('count when anyone else triggers the payout, for example the creator', async () => { const m = await coin(0n); const x = distribution(m, 60_000_000n); foreign({ solc: 30_000_000n }, [x, x.ev]); await runBurn(d); expect(await totals()).toMatchObject({ burned: '30000000' }); expect(w.solc).toBe(0n); });
});

describe('money that is not a creator fee', () => {
  it('is never burned: deposits, tips on top of a payout, unknown coins and copied events', async () => {
    const m = await coin(0n); foreign({ solc: 900_000_000n }); const x = distribution(m, 60_000_000n); foreign({ solc: 30_000_000n + 7_000_000n }, [x, x.ev]); // a payout plus 7 SOLC someone added
    const stranger = distribution(key(), 50_000_000n); foreign({ solc: 25_000_000n }, [stranger, stranger.ev]); foreign({ solc: 40_000_000n }, [{ ...x, program: key() }, { ...x.ev, program: key() }]); // look-alike program
    await runBurn(d); expect(await totals()).toMatchObject({ feesSolc: '30000000', burned: '30000000' }); expect(w.solc).toBe(900_000_000n + 7_000_000n + 25_000_000n + 40_000_000n);
  });
  it('cannot be claimed by an event larger than what arrived', async () => { const m = await coin(0n); const x = distribution(m, 10n ** 15n); foreign({ solc: 5_000_000n }, [x, x.ev]); await runBurn(d); expect(await totals()).toMatchObject({ burned: '5000000' }); });
});

describe('SOL fees', () => {
  it('buy SOLC with exactly those fees, then burn exactly what was bought', async () => {
    const m = await coin(400_000_000n, 'SOL'); const before = c.wallets.get(wallet)!; const r = await runBurn(d); expect(r.error).toBeUndefined();
    expect(await totals()).toMatchObject({ feesSol: '200000000', feesSolc: '0', bought: '5000000000', burned: '5000000000', burnedDirect: '0', waitingSol: '0', waitingSolc: '0' }); expect(await t.db.burnCoins([m])).toMatchObject({ [m]: { burned: '5000000000' } });
    expect(before - c.wallets.get(wallet)!).toBe(15_000); // the wallet's own SOL paid three network fees and nothing else
  });
  it('wait when the swap would move the price too far', async () => { await coin(40_000_000_000n, 'SOL'); const r = await runBurn(d); expect(r.swap).toMatch(/waiting.*move the SOLC price/); expect(await totals()).toMatchObject({ bought: '0', waitingSol: '20000000000' }); });
});

describe('when things go wrong', () => {
  it('a lost burn is retried only after it is provably dead, and burns once', async () => {
    const m = await coin(0n); const x = distribution(m, 60_000_000n); foreign({ solc: 30_000_000n }, [x, x.ev]); env.burn.runMs = 1; w.mode = 'drop'; await runBurn(d); expect((await t.db.engineOpen())!.kind).toBe('burn'); expect(await totals()).toMatchObject({ burned: '0', waitingSolc: '30000000' });
    await runBurn(d); expect(new Set(w.sent).size).toBe(1); // only identical bytes are resent
    c.s.height = 100 + 150 + 21; w.mode = 'land'; const lost = w.sent[0]; c.rpc.send = async (b) => { if (b === lost) return 'dead'; w.sent.push(b); execute(b); return 'ok'; }; env.burn.runMs = 30_000; await runBurn(d); expect(burnedOnChain()).toBe(30_000_000n); expect(await totals()).toMatchObject({ burned: '30000000', burnCount: 1 });
  });
  it('a burn that landed while we were not looking is counted, not repeated', async () => { const m = await coin(0n); const x = distribution(m, 60_000_000n); foreign({ solc: 30_000_000n }, [x, x.ev]); env.burn.runMs = 1; w.mode = 'drop'; await runBurn(d); execute(w.sent[0]); env.burn.runMs = 30_000; w.mode = 'land'; await runBurn(d); expect(burnedOnChain()).toBe(30_000_000n); expect(await totals()).toMatchObject({ burned: '30000000', burnCount: 1 }); });
  it('a failed transaction releases its fees for the next run', async () => { await coin(80_000_000n); w.mode = 'fail'; await runBurn(d); expect(await totals()).toMatchObject({ burned: '0' }); w.mode = 'land'; await runBurn(d); expect(await totals()).toMatchObject({ burned: '40000000' }); expect(burnedOnChain()).toBe(40_000_000n); });
  it('two runs at once send nothing twice', async () => { await coin(80_000_000n); const r = await Promise.all([runBurn(d), runBurn(d), runBurn(d)]); expect(r.filter((x) => x.skipped)).toHaveLength(2); expect(burnedOnChain()).toBe(40_000_000n); });
  it('reading the same history again changes nothing', async () => { await coin(80_000_000n); await runBurn(d); await t.admin.query("delete from classicpad.kv where key = 'burn_cursor'"); await runBurn(d); expect(await totals()).toMatchObject({ feesSolc: '40000000', burned: '40000000', burnCount: 1 }); });
  it('one broken coin does not stop the others', async () => { const bad = await coin(80_000_000n); await coin(20_000_000n); c.m.set(P.sharingConfigAddress(bad), splitAccount(bad, [[creator, 10_000]])); const r = await runBurn(d) as any; expect(r.collect.errors[0]).toContain(bad); expect(await totals()).toMatchObject({ burned: '10000000' }); });
  it('stops itself when the wallet holds less than the ledger says', async () => { const m = await coin(0n); const x = distribution(m, 60_000_000n); foreign({ solc: 30_000_000n }, [x, x.ev]); foreign({ solc: -1n }); const r = await runBurn(d); expect(r.error).toMatch(/ledger expects/); expect(await runBurn(d)).toEqual({ skipped: 'paused' }); expect(burnedOnChain()).toBe(0n); });
  it('keeps its SOL reserve, and does nothing when switched off or paused', async () => { await coin(80_000_000n); c.wallets.set(wallet, 1_000_000); const r = await runBurn(d) as any; expect(r.collect.errors[0]).toMatch(/needs more SOL/); expect(w.sent).toHaveLength(0); env.burn.enabled = false; expect(await runBurn(d)).toEqual({ skipped: 'switched off' }); });
  it('the database refuses a burn whose amount differs from the fees behind it', async () => {
    const m = await coin(0n); const x = distribution(m, 60_000_000n); foreign({ solc: 30_000_000n }, [x, x.ev]); w.mode = 'drop'; env.burn.minSolc = 10n ** 15n; await runBurn(d); const ready = await t.db.engineReady('burn'); const row = { kind: 'burn' as const, signed_tx: '', last_valid_block_height: 1, receipts: ready.receipts };
    await expect(t.db.engineBegin({ ...row, signature: 'a', amount_in: '30000001' })).rejects.toThrow(/does not match/); await expect(t.db.engineBegin({ ...row, signature: 'b', amount_in: '30000000', receipts: [999] })).rejects.toThrow(/does not match/); await t.db.engineBegin({ ...row, signature: 'c', amount_in: '30000000' }); await expect(t.db.engineBegin({ ...row, signature: 'd', amount_in: '30000000' })).rejects.toThrow();
    await expect(t.admin.query('update classicpad.fee_receipts set amount = 1')).rejects.toThrow(/immutable/); await expect(t.admin.query('delete from classicpad.fee_receipts')).rejects.toThrow(/cannot be deleted/);
  });
  it('will not register a coin without a locked share', async () => { const m = key(); c.addCoin(m); await expect(registerCoin(d, m, 'x', 'XX')).rejects.toThrow(/no creator fee split/); });
});
void base58Decode;
