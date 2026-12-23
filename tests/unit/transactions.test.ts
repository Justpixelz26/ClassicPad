// Our encoding against the official SDK, then hostile edits: each starts from a genuine transaction and changes one thing.
import { describe, expect, it } from 'vitest';
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { launchInstructions } from '../../server/launch';
import { compile, sdk } from '../../server/sdk';
import { signaturesValid } from '../../server/signatures';
import { tradeInstructions } from '../../server/trade';
import * as P from '../../shared/pump';
import { key } from '../fixtures';

const bh = key(); const wallet = Keypair.generate(); const mint = Keypair.generate(); const attacker = key();
const TABLE = key();
const spec: P.LaunchSpec = { burnWallet: key(), wallet: wallet.publicKey.toBase58(), mint: mint.publicKey.toBase58(), name: 'Classic Coin', ticker: 'CLSC', metadataUri: 'https://classicpad.io/api/asset/abcdefghijklmnopqrstuv.json' };
const opt: { units: number; microLamports: number; table?: { address: string; entries: readonly string[] } } = { units: 600_000, microLamports: 1000 }; const table = { address: TABLE, entries: P.LAUNCH_TABLE };
type Edit = (x: TransactionInstruction[]) => TransactionInstruction[]; const same: Edit = (x) => x;
const launch = async (s = spec, edit = same, o = opt) => compile(s.wallet, bh, edit(await launchInstructions(s)), { table, ...o });
const all: P.TradeSpec[] = (['buy', 'sell'] as const).flatMap((side) => (['SOL', 'SOLC'] as const).flatMap((currency) => (['curve', 'pool'] as const).map((venue) => ({ wallet: spec.wallet, mint: spec.mint, side, currency, venue, amountIn: 1_000_000_000n, minOut: 5_000_000n }))));
const trade = async (s: P.TradeSpec, edit = same, o = opt) => compile(s.wallet, bh, edit(await tradeInstructions(s)), o);
const steal = SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: new PublicKey(attacker), lamports: 1 });
const label = (t: P.TradeSpec) => `${t.side} ${t.currency} ${t.venue}`;

describe('addresses agree with the official SDK', () => {
  it('for SOLC and for new coins', () => {
    const m = new PublicKey(P.SOLC.mint); const c = new PublicKey(spec.mint); const S = sdk();
    expect(P.SOLC.curve).toBe(S.bondingCurvePda(m).toBase58()); expect(P.SOLC.pool).toBe(S.canonicalPumpPoolPdaWithQuote(m, new PublicKey(P.WSOL_MINT)).toBase58()); expect(P.SOLC.pool).toBe('3EEzxPgc5z3Ezx1YmqmxYEko96hohke8DXpNQAq9qnTC'); // SOLC's live pool
    expect(P.QUOTE_CONTROL).toBe('6z6GDdfb2AjR9ZhJmAUQ5cipJCVxQvLJhB2H8mCwTFBP'); expect(P.PUMP_FEE_CONFIG).toBe('8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt'); expect(P.AMM_FEE_CONFIG).toBe('5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx'); expect(P.AMM_GLOBAL_CONFIG).toBe('ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw'); // published in Pump's docs
    expect(P.canonicalPoolAddress(spec.mint, P.SOLC.mint)).toBe(S.canonicalPumpPoolPdaWithQuote(c, m).toBase58());
  });
});

describe('launch transaction', () => {
  it('matches the SDK byte for byte and fits with the longest allowed name', async () => {
    expect(P.checkLaunchTransaction(await launch(), spec, TABLE)).toBeNull(); expect(P.checkLaunchTransaction(await launch(spec, same, { ...opt, microLamports: 0 }), spec, TABLE)).toBeNull();
    const long = { ...spec, name: 'N'.repeat(32), ticker: 'T'.repeat(10) }; const tx = await launch(long); expect(P.checkLaunchTransaction(tx, long, TABLE)).toBeNull(); console.log('longest launch', tx.serialize().length, 'bytes'); expect(tx.serialize().length).toBeLessThanOrEqual(P.MAX_TRANSACTION_BYTES);
    const uni = { ...spec, name: 'Ünï ◎' }; expect(P.checkLaunchTransaction(await launch(uni), uni, TABLE)).toBeNull();
  });
  it('is paired with SOLC and nothing else', async () => { const [ix] = await launchInstructions(spec); expect(ix.keys[16].pubkey.toBase58()).toBe('9Dhqtqn6CbMobNBcEZVDD6MUNJjsxdx4RNrtKWAUSoLC'); expect(ix.keys).toHaveLength(24); });
  it('refuses any added, missing or repeated instruction', async () => { for (const e of [(x) => [steal, ...x], (x) => [...x, steal], (x) => [...x, ...x], () => []] as Edit[]) expect(P.checkLaunchTransaction(await launch(spec, e), spec, TABLE)).not.toBeNull(); });
  it('refuses a swap of any single account in any step', async () => {
    const base = await launchInstructions(spec); expect(base).toHaveLength(5);
    for (let i = 0; i < 5; i++) for (let k = 0; k < base[i].keys.length; k++) expect(P.checkLaunchTransaction(await launch(spec, (x) => x.map((ix, j) => (j !== i ? ix : new TransactionInstruction({ ...ix, keys: ix.keys.map((m, q) => (q === k ? { ...m, isSigner: false, pubkey: new PublicKey(attacker) } : m)) })))), spec, TABLE), `${i}/${k}`).not.toBeNull();
  });
  it('locks exactly half of the creator fees to the burn wallet', async () => {
    const split = (await launchInstructions(spec)).at(-1)!; const d = split.data; expect(d.readUInt32LE(8)).toBe(2);
    expect([new PublicKey(d.subarray(12, 44)).toBase58(), d.readUInt16LE(44), new PublicKey(d.subarray(46, 78)).toBase58(), d.readUInt16LE(78)]).toEqual([spec.wallet, 5000, spec.burnWallet, 5000]);
    expect(P.checkLaunchTransaction(await launch(), { ...spec, burnWallet: attacker }, TABLE)).toMatch(/fee split/); expect(P.checkLaunchTransaction(await launch(spec, (x) => x.slice(0, 1)), spec, TABLE)).toMatch(/missing/);
  });
  it('accepts no lookup table but its own, and no entry outside it', async () => {
    expect(P.checkLaunchTransaction(await launch(), spec, key())).toMatch(/lookup table/); const tx = await launch(); tx.message.addressTableLookups[0].readonlyIndexes[0] = 200; expect(P.checkLaunchTransaction(tx, spec, TABLE)).toMatch(/entry/);
    expect(P.LAUNCH_TABLE.length).toBeLessThanOrEqual(30); expect(new Set(P.LAUNCH_TABLE).size).toBe(P.LAUNCH_TABLE.length); for (const x of [spec.wallet, spec.mint, spec.burnWallet]) expect(P.LAUNCH_TABLE).not.toContain(x);
  });
  it('refuses a flip of any single data byte', async () => { const tx = await launch(); for (const ix of tx.message.compiledInstructions.slice(-5)) for (let b = 0; b < ix.data.length; b++) { ix.data[b] ^= 1; expect(P.checkLaunchTransaction(tx, spec, TABLE)).not.toBeNull(); ix.data[b] ^= 1; } expect(P.checkLaunchTransaction(tx, spec, TABLE)).toBeNull(); });
  it('refuses oversized fees and unknown budget instructions', async () => { for (const [e, o] of [[same, { ...opt, microLamports: 5_000_001 }], [same, { ...opt, units: 800_001 }], [(x) => [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 9 }), ...x], opt], [(x) => [ComputeBudgetProgram.requestHeapFrame({ bytes: 32768 }), ...x], opt]] as [Edit, typeof opt][]) expect(P.checkLaunchTransaction(await launch(spec, e, o), spec, TABLE)).toMatch(/fee|limit|budget/i); });
  it('accepts only genuine signatures from both keys', async () => { const tx = await launch(); expect(signaturesValid(tx)).toBe(false); tx.sign([wallet]); expect(signaturesValid(tx)).toBe(false); tx.sign([mint]); expect(signaturesValid(tx)).toBe(true); tx.signatures[0] = new Uint8Array(64).fill(7); expect(signaturesValid(tx)).toBe(false); });
});

describe('trade transaction', () => {
  it('matches the SDK byte for byte on all eight routes and fits in one transaction', async () => { for (const t of all) { const tx = await trade(t); expect(P.checkTradeTransaction(tx, t), label(t)).toBeNull(); expect(tx.serialize().length).toBeLessThanOrEqual(P.MAX_TRANSACTION_BYTES - 90); } });
  it('refuses a transaction for any other route, amount, minimum, coin or wallet', async () => {
    for (const t of all) { const tx = await trade(t); for (const o of all) if (o !== t) expect(P.checkTradeTransaction(tx, o), `${label(t)} as ${label(o)}`).not.toBeNull(); for (const p of [{ amountIn: 1_000_000_001n }, { minOut: 4_999_999n }, { mint: key() }, { wallet: key() }, { minOut: 0n }]) expect(P.checkTradeTransaction(tx, { ...t, ...p })).not.toBeNull(); }
  });
  it('refuses added instructions and any swapped account', async () => {
    for (const t of all) {
      for (const guards of [false, true]) for (const e of [(x) => [steal, ...x], (x) => [...x, steal]] as Edit[]) expect(P.checkTradeTransaction(await trade(t, e), t, guards)).toMatch(/extra/);
      const base = await tradeInstructions(t);
      for (let i = 0; i < base.length; i++) for (let k = 0; k < base[i].keys.length; k++) { if (base[i].keys[k].pubkey.toBase58() === attacker) continue; const tx = await trade(t, (x) => x.map((ix, j) => (j !== i ? ix : new TransactionInstruction({ ...ix, keys: ix.keys.map((m, q) => (q === k ? { ...m, isSigner: false, pubkey: new PublicKey(attacker) } : m)) })))); expect(P.checkTradeTransaction(tx, t, true), `${label(t)} ${i}/${k}`).not.toBeNull(); }
    }
  }, 60_000);
  it('allows wallet fee settings and Lighthouse checks only after signing, with a cost cap', async () => {
    const t = all[0]; const guard = new TransactionInstruction({ programId: new PublicKey(P.LIGHTHOUSE_PROGRAM_ID), keys: [{ pubkey: wallet.publicKey, isSigner: false, isWritable: false }], data: Buffer.from([1]) });
    const tx = await trade(t, (x) => [...x, guard]); expect(P.checkTradeTransaction(tx, t)).not.toBeNull(); expect(P.checkTradeTransaction(tx, t, true)).toBeNull();
    expect(P.checkTradeTransaction(await trade(t, same, { units: 600_000, microLamports: 16_000_000 }), t, true)).toBeNull(); expect(P.checkTradeTransaction(await trade(t, same, { units: 600_000, microLamports: 17_000_000 }), t, true)).toMatch(/Priority fee/);
  });
});
