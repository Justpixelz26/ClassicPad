// The complete life of a ClassicPad coin on a LOCAL fork of Solana mainnet: the real Pump and PumpSwap programs and the
// real SOLC token and pool, with free pretend SOL. Reads mainnet, never writes to it. Needs internet access.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { ComputeBudgetProgram, Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { createApi, type ClassicPadApi } from '../../client/api';
import { buildLaunch, signAndSubmit, signLaunchWithDevBuy, startLaunch, trackLaunch } from '../../client/launch';
import { buildTrade, signAndSendTrade } from '../../client/trade';
import type { ConnectedWallet } from '../../client/wallet';
import { registerCoin, runBurn, setupOnChain, tableProblem } from '../../server/burn';
import { burnWallet, createBurnWallet } from '../../server/burnwallet';
import { pairProblem, snapshot, venueOf } from '../../server/chain';
import type { Env } from '../../server/env';
import type { Deps } from '../../server/launch';
import { chainProblems } from '../../server/readiness';
import { JsonRpc } from '../../server/rpc';
import { sdk } from '../../server/sdk';
import { SOLC, TOKEN_2022_PROGRAM_ID, ata, bondingCurveAddress, decodeBondingCurve, decodeMint, decodeSharingConfig, sharingConfigAddress, splitProblem, tokenAmount } from '../../shared/pump';
import { startChain, serve, sleep, type TestChain } from '../chain';
import { startPg, type TestPg } from '../pg';
import { TOKEN, pngUrl, testEnv } from '../fixtures';

let c: TestChain; let db: TestPg; let env: Env; let deps: Deps; let api: ClassicPadApi; let server: Server; let ip = 0; let mint = ''; let burn = '';
const alice = Keypair.generate(); const whale = Keypair.generate();
const wallet = (kp: Keypair): ConnectedWallet => { const sign = async (tx: VersionedTransaction) => { tx.sign([kp]); return tx; }; return { id: 'phantom', address: kp.publicKey.toBase58(), signTransaction: sign, signAllTransactions: async (l) => Promise.all(l.map(sign)), disconnect: async () => undefined }; };
const held = async (kp: Keypair, m: string) => tokenAmount((await deps.rpc.getAccounts([ata(kp.publicKey.toBase58(), m, TOKEN_2022_PROGRAM_ID)]))[0]?.data);
beforeAll(async () => {
  [c, db] = await Promise.all([startChain(), startPg()]); c.fund(alice.publicKey, 20); c.fund(whale.publicKey, 2000); await sleep(1000);
  env = testEnv({ rpcUrl: c.url, dbSecret: 'd'.repeat(40) }); env.burn.runMs = 90_000; deps = { env, db: db.db, rpc: new JsonRpc(c.url, 30_000) }; let url: string; ({ url, server } = await serve(() => deps, () => env));
  api = createApi(url, (u, i) => fetch(u, { ...i, headers: { ...(i?.headers as object), 'x-real-ip': `10.0.0.${ip}` } }));
}, 180_000);
beforeEach(() => { ip++; }); afterAll(async () => { server?.close(); c?.stop(); await db?.stop(); });

/** Trades through the public API and checks the chain paid exactly what was quoted. */
async function trade(kp: Keypair, side: 'buy' | 'sell', currency: 'SOL' | 'SOLC', amount: bigint) {
  const out = side === 'buy' ? mint : currency === 'SOLC' ? SOLC.mint : null; const before = out ? await held(kp, out) : 0n; const lamports = await c.conn.getBalance(kp.publicKey, 'confirmed');
  const b = await buildTrade(api, { wallet: kp.publicKey.toBase58(), mint, side, currency, amount: amount.toString(), slippageBps: 300 }); const s = await signAndSendTrade(api, wallet(kp), b); await c.finalized(s.signature);
  if (out) { const got = (await held(kp, out)) - before; console.log(`${side} ${currency} on ${b.terms.venue}: quoted ${b.quote.amountOut.raw}, received ${got}`); expect(got).toBe(BigInt(b.quote.amountOut.raw)); }
  else { const got = (await c.conn.getBalance(kp.publicKey, 'confirmed')) - lamports; console.log(`${side} ${currency} on ${b.terms.venue}: quoted ${b.quote.amountOut.raw}, wallet change ${got}`); expect(Math.abs(got - Number(b.quote.amountOut.raw))).toBeLessThan(6_000_000); /* network fee and first-time deposits */ }
  return b;
}
const buySolc = async (kp: Keypair, sol: number) => { // straight on SOLC's own pool, to have SOLC to trade with
  const S = sdk(); const hops = [{ venue: 'pool' as const, baseMint: new PublicKey(SOLC.mint), quoteMint: PublicKey.default, baseTokenProgram: new PublicKey(TOKEN_2022_PROGRAM_ID), quoteTokenProgram: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') }];
  const BN = (await import('bn.js')).default; await c.send([ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...(await S.PUMP_SDK.multiHopSwapInstructions({ user: kp.publicKey, hops, side: 'buy', amountIn: new BN(sol * 1e9), minAmountOut: new BN(1) }))], [kp]);
};

const solcSupply = async () => decodeMint((await deps.rpc.getAccounts([SOLC.mint], 'finalized'))[0]!.data)!.supply;
/** Runs the engine and proves SOLC's real supply fell by exactly what the ledger claims. */
async function burnRun() {
  const before = await solcSupply(); const was = BigInt((await db.db.burnTotals()).burned); const r = await runBurn(deps); const t = await db.db.burnTotals(); console.log('engine', JSON.stringify(r), JSON.stringify(t)); expect(r.error).toBeUndefined();
  const burned = BigInt(t.burned) - was; expect(before - (await solcSupply())).toBe(burned); return { r: r as any, burned, t };
}
describe.sequential('a coin from launch to PumpSwap', () => {
  it('sets up the burn wallet and freezes the launch table', async () => {
    burn = (await createBurnWallet(db.db, env)).address; c.fund(burn, 1); await sleep(1500); const before = await c.conn.getBalance(new PublicKey(burn)); const r = await setupOnChain(deps); expect(await tableProblem(deps, r.table)).toBeNull(); expect(await setupOnChain(deps)).toEqual(r); expect((await burnWallet(db.db))!.table).toBe(r.table); console.log(`setup cost ${(before - (await c.conn.getBalance(new PublicKey(burn)))) / 1e9} SOL`);
  }, 120_000);
  it('SOLC qualifies as a pair on the live programs', async () => {
    expect(await chainProblems(env, deps.rpc)).toEqual([]); const { solc } = await snapshot(deps.rpc); expect(pairProblem(solc)).toBeNull(); expect(solc.mint).toMatchObject({ decimals: 6, mintAuthority: false, freezeAuthority: false, unsafe: [] });
    const p = await api.pair(); console.log('SOLC', JSON.stringify(p), 'extensions', solc.mint.extensions, 'depth', solc.curve.depth, 'max depth', solc.global.maxCurveDepth); expect(p.eligible).toBe(true);
  }, 60_000);
  it('launches a SOLC-paired coin with a first buy in SOL', async () => {
    const s = await startLaunch(api, alice.publicKey.toBase58(), TOKEN, pngUrl()); const { built, tx } = await buildLaunch(api, s, { currency: 'SOL', amount: '500000000' }); mint = s.mint.publicKey.toBase58();
    const r = await signLaunchWithDevBuy(api, s, wallet(alice), built, tx, undefined, 300); expect(r.devBuy.error).toBeUndefined(); await c.finalized(r.devBuy.sent!.signature); expect((await trackLaunch(api, s.prepared.launchId, () => undefined, { intervalMs: 300 })).state).toBe('verified');
    const curve = decodeBondingCurve((await deps.rpc.getAccounts([bondingCurveAddress(mint)]))[0]!.data)!; expect(curve.quoteMint).toBe(SOLC.mint); expect(curve.creator).toBe(sharingConfigAddress(mint));
    const split = decodeSharingConfig((await deps.rpc.getAccounts([sharingConfigAddress(mint)]))[0]!.data)!; console.log('split', JSON.stringify(split)); expect(splitProblem(split, mint, burn)).toBeNull(); expect(split.shareholders).toEqual([{ address: alice.publicKey.toBase58(), bps: 5000 }, { address: burn, bps: 5000 }]); expect((await api.token(mint)).burn).toMatchObject({ burnBps: 5000 });
    expect(await held(alice, mint)).toBe(BigInt(built.devBuy!.quote.amountOut.raw)); console.log(`launch cost ${built.total.sol} SOL`);
  }, 120_000);
  it('launches without a first buy, for exactly the disclosed cost', async () => { const s = await startLaunch(api, alice.publicKey.toBase58(), { ...TOKEN, ticker: 'PLAIN' }, pngUrl()); const { built, tx } = await buildLaunch(api, s); const before = await c.conn.getBalance(alice.publicKey, 'confirmed'); await signAndSubmit(api, s, wallet(alice), tx); expect((await trackLaunch(api, s.prepared.launchId, () => undefined, { intervalMs: 300 })).state).toBe('verified'); expect(before - (await c.conn.getBalance(alice.publicKey, 'confirmed'))).toBe(Number(built.total.lamports)); }, 90_000);
  it('trades on the curve in SOL and SOLC, paying exactly what was quoted', async () => { await buySolc(alice, 2); await trade(alice, 'buy', 'SOL', 300_000_000n); await trade(alice, 'buy', 'SOLC', (await held(alice, SOLC.mint)) / 4n); await trade(alice, 'sell', 'SOLC', (await held(alice, mint)) / 4n); await trade(alice, 'sell', 'SOL', (await held(alice, mint)) / 4n); }, 120_000);
  it('the creator cannot change the split afterwards', async () => { const S = sdk().PUMP_SDK; const m = new PublicKey(mint); const q = { quoteMint: new PublicKey(SOLC.mint), quoteTokenProgram: new PublicKey(TOKEN_2022_PROGRAM_ID) }; const ix = await S.updateFeeSharesV2({ authority: alice.publicKey, mint: m, ...q, currentShareholders: [alice.publicKey, new PublicKey(burn)], newShareholders: [{ address: alice.publicKey, shareBps: 10_000 }], bondingCurveComplete: false }); const sweep = await S.sweepCreatorFeeInstruction({ payer: alice.publicKey, mint: m, creator: new PublicKey(sharingConfigAddress(mint)), ...q }); await expect(c.send([ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), sweep, ix], [alice])).rejects.toThrow(); }, 60_000);
  it('pays half of the trading fees to the creator and burns the other half', async () => { const mine = await held(alice, SOLC.mint); const { burned, t } = await burnRun(); const got = (await held(alice, SOLC.mint)) - mine; expect(burned).toBeGreaterThan(0n); expect(t.bought).toBe('0'); expect(got - burned >= -1n && got - burned <= 1n, `creator ${got}, burned ${burned}`).toBe(true); expect((await api.token(mint)).burn!.burned.raw).toBe(burned.toString()); const again = await burnRun(); expect(again.burned).toBe(0n); }, 150_000);
  it('a big buy finishes the curve and trading pauses', async () => { const b = await trade(whale, 'buy', 'SOL', 400_000_000_000n); expect(b.quote.completesCurve).toBe(true); expect(venueOf((await snapshot(deps.rpc, [mint])).coins[0]!)).toBe('migrating'); await expect(api.quote({ mint, side: 'buy', currency: 'SOL', amount: '100000000' })).rejects.toMatchObject({ code: 'migrating' }); }, 120_000);
  it('migrates to a PumpSwap pool against SOLC with the liquidity tokens burned', async () => {
    const { solc } = await snapshot(deps.rpc); const T22 = new PublicKey(TOKEN_2022_PROGRAM_ID); // anyone may run this; on mainnet Pump does it
    await c.send([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), await sdk().PUMP_SDK.migrateV2Instruction({ withdrawAuthority: solc.global.withdrawAuthority, mint: new PublicKey(mint), user: whale.publicKey, quoteMint: new PublicKey(SOLC.mint), baseTokenProgram: T22, quoteTokenProgram: T22 })], [whale]);
    const coin = (await snapshot(deps.rpc, [mint])).coins[0]!; expect(venueOf(coin)).toBe('pool'); expect(coin.pool!.pool.quoteMint.toBase58()).toBe(SOLC.mint); expect(coin.pool!.base).toBeGreaterThan(0n); expect(coin.pool!.quote).toBeGreaterThan(0n);
    const lp = await c.conn.getTokenSupply(coin.pool!.pool.lpMint); console.log(`pool: ${coin.pool!.base} coins, ${coin.pool!.quote} SOLC; LP supply left ${lp.value.amount} of ${coin.pool!.pool.lpSupply}`); expect(Number(lp.value.amount)).toBeLessThan(1000);
  }, 120_000);
  it('keeps trading on PumpSwap in SOL and SOLC', async () => { await trade(alice, 'buy', 'SOL', 300_000_000n); await trade(alice, 'buy', 'SOLC', (await held(alice, SOLC.mint)) / 4n); await trade(alice, 'sell', 'SOLC', (await held(alice, mint)) / 3n); await trade(alice, 'sell', 'SOL', await held(alice, mint)); }, 120_000);
  it('burns PumpSwap fees too', async () => { const { burned } = await burnRun(); expect(burned).toBeGreaterThan(0n); }, 150_000);
  it('turns the fees of a SOL-paired coin into burned SOLC', async () => {
    const S = sdk().PUMP_SDK; const m = Keypair.generate(); const me = whale.publicKey; const BN = (await import('bn.js')).default; const shares = [{ address: me, shareBps: 5000 }, { address: new PublicKey(burn), shareBps: 5000 }]; const T22 = new PublicKey(TOKEN_2022_PROGRAM_ID);
    await c.send([await S.createV2Instruction({ mint: m.publicKey, name: 'Sol Coin', symbol: 'SOLP', uri: 'https://x.io', creator: me, user: me, mayhemMode: false })], [whale, m]); await c.send([ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), await S.createFeeSharingConfig({ creator: me, mint: m.publicKey, pool: null }), await S.updateFeeShares({ authority: me, mint: m.publicKey, currentShareholders: [me], newShareholders: shares, bondingCurveComplete: false })], [whale]);
    const hops = [{ venue: 'curve' as const, baseMint: m.publicKey, quoteMint: PublicKey.default, baseTokenProgram: T22, quoteTokenProgram: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') }]; await c.send([ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...(await S.multiHopSwapInstructions({ user: me, hops, side: 'buy', amountIn: new BN(20e9), minAmountOut: new BN(1) }))], [whale]);
    expect(await registerCoin(deps, m.publicKey.toBase58(), 'Sol Coin', 'SOLP')).toMatchObject({ currency: 'SOL', burnBps: 5000 }); const { burned, t } = await burnRun(); expect(BigInt(t.feesSol)).toBeGreaterThan(0n); expect(BigInt(t.bought)).toBeGreaterThan(0n); expect(burned).toBeGreaterThanOrEqual(BigInt(t.bought)); expect((await api.burnHistory()).items.map((x) => x.kind)).toEqual(expect.arrayContaining(['fee', 'swap', 'burn']));
  }, 180_000);
  it('lists it as graduated', async () => { await db.admin.query('update classicpad.launches set market_at = null'); expect((await api.tokens({ filter: 'graduated' })).tokens.map((t) => t.mint)).toContain(mint); expect((await api.token(mint)).poolAddress).toBeTruthy(); }, 60_000);
});
