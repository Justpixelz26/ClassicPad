// The whole API over real HTTP with a real database, against a scripted chain that can time out, refuse and lie.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { Keypair, SystemProgram, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { createApi, type ClassicPadApi } from '../../client/api';
import { buildLaunch, signLaunchWithDevBuy, startLaunch } from '../../client/launch';
import { buildTrade, checkBuiltTrade, signAndSendTrade } from '../../client/trade';
import type { ConnectedWallet } from '../../client/wallet';
import { base58Encode, bytesToBase64 } from '../../shared/encoding';
import { SOLC, sharingConfigAddress, TOKEN_2022_PROGRAM_ID, ata, checkTradeTransaction } from '../../shared/pump';
import type { Env } from '../../server/env';
import type { Deps } from '../../server/launch';
import { clearUsdCache, pairView, refreshMarkets } from '../../server/market';
import { clearReadinessCache } from '../../server/readiness';
import { RpcFailure } from '../../server/rpc';
import { serve } from '../chain';
import { startPg, type TestPg } from '../pg';
import { createBurnWallet, burnWallet } from '../../server/burnwallet';
import { TOKEN, splitAccount, tableAccount, fakeChain, key, pngUrl, testEnv, tokenAccount, type FakeChain } from '../fixtures';

let t: TestPg; let server: Server; let base: string; let api: ClassicPadApi; let env: Env; let chain: FakeChain; let n = 0; let burn = ''; const table = key();
const kp = Keypair.generate(); const me = kp.publicKey.toBase58();
beforeAll(async () => { t = await startPg(); ({ server, url: base } = await serve(() => ({ env, db: t.db, rpc: chain.rpc }) as Deps, () => env)); });
beforeEach(async () => { await t.reset(); env = testEnv({ dbSecret: 'd'.repeat(40) }); chain = fakeChain(); burn = (await createBurnWallet(t.db, env)).address; await t.db.burnTable(table); await burnWallet(t.db, true); chain.m.set(table, tableAccount()); chain.wallets.set(me, 10e9); clearReadinessCache(); clearUsdCache(); n++; api = createApi(base, (u, i) => fetch(u, { ...i, headers: { ...(i?.headers as object), 'x-real-ip': `10.1.0.${n}` } })); });
afterAll(async () => { server.close(); await t.stop(); });
const wallet = (edit?: (tx: VersionedTransaction) => VersionedTransaction): ConnectedWallet => { const sign = async (tx: VersionedTransaction) => { const x = edit ? edit(tx) : tx; x.sign([kp]); return x; }; return { id: 'phantom', address: me, signTransaction: sign, signAllTransactions: async (l) => Promise.all(l.map(sign)), disconnect: async () => undefined }; };
async function signed() { const s = await startLaunch(api, me, TOKEN, pngUrl()); const { tx } = await buildLaunch(api, s); tx.sign([kp, s.mint]); return { s, id: s.prepared.launchId, tx, b64: bytesToBase64(tx.serialize()), sig: base58Encode(tx.signatures[0]), mint: s.mint.publicKey.toBase58() }; }
/** Makes the scripted chain show the launch as finalized. */
function land(x: { tx: VersionedTransaction; mint: string }, o: object = {}) { const { split, ...rest } = o as { split?: null | ReturnType<typeof splitAccount> }; chain.addCoin(x.mint, { creator: split === null ? me : sharingConfigAddress(x.mint), ...rest }); if (split !== null) chain.m.set(sharingConfigAddress(x.mint), split ?? splitAccount(x.mint, [[me, 5000], [burn, 5000]])); chain.s.status = { err: null, confirmationStatus: 'finalized' }; chain.s.tx = { slot: 1, blockTime: 1_798_000_000, transaction: [Buffer.from(x.tx.serialize()).toString('base64'), 'base64'], meta: { err: null, fee: 1, preBalances: [], postBalances: [] } }; }
const launched = async (o: object = {}) => { const x = await signed(); land(x, o); expect((await api.submit(x.id, x.b64)).state).toBe('verified'); chain.s.status = null; chain.s.sends = []; return x; };

describe('launch', () => {
  it('goes from form to a listed SOLC-paired coin', async () => {
    const x = await launched(); expect(await api.progress(x.id)).toMatchObject({ state: 'verified', nextAction: 'done', pumpUrl: `https://pump.fun/coin/${x.mint}` });
    const tok = await api.token(x.mint); expect(tok).toMatchObject({ name: TOKEN.name, creatorWallet: me, pair: { symbol: 'SOLC', mint: SOLC.mint }, market: { status: 'live', bondingProgressPct: 0 } }); expect(tok.market.priceSolc).toBeGreaterThan(0);
    const meta = await (await fetch(base + new URL(x.s.prepared.metadataUri).pathname)).json(); expect(meta).toMatchObject({ name: TOKEN.name, symbol: TOKEN.ticker, createdOn: 'https://classicpad.io' }); expect((await fetch(base + new URL(meta.image).pathname)).headers.get('content-type')).toBe('image/png');
  });
  it('refuses to list a coin whose on-chain pair is not SOLC', async () => { const x = await signed(); land(x, { quote: key() }); expect(await api.submit(x.id, x.b64)).toMatchObject({ state: 'failed', nextAction: 'start_over' }); expect((await api.tokens()).total).toBe(0); });
  it('keeps a launch bound after a timeout and only resends identical bytes', async () => { const x = await signed(); chain.s.sendError = new RpcFailure('sendTransaction: TimeoutError', false); expect(await api.submit(x.id, x.b64)).toMatchObject({ state: 'submitted', signature: x.sig }); chain.s.sendError = null; await api.progress(x.id); expect(new Set(chain.s.sends).size).toBe(1); await expect(api.build({ launchId: x.id, mint: key() })).rejects.toMatchObject({ code: 'already_submitted' }); });
  it('allows a rebuild only once the first attempt is provably dead', async () => { const x = await signed(); await api.submit(x.id, x.b64); chain.s.height = 270; expect((await api.progress(x.id)).state).toBe('submitted'); chain.s.height = 271; expect((await api.progress(x.id)).state).toBe('expired'); expect((await api.build({ launchId: x.id, mint: key() })).transaction).toBeTruthy(); });
  it('rejects forged, foreign and edited transactions', async () => {
    const x = await signed(); const y = await signed(); const edit = (f: (tx: VersionedTransaction) => void) => { const c = VersionedTransaction.deserialize(x.tx.serialize()); f(c); return bytesToBase64(c.serialize()); }; const no = (b: string, code: string) => expect(api.submit(x.id, b)).rejects.toMatchObject({ code });
    await no(edit((c) => { c.signatures[0] = new Uint8Array(64).fill(9); }), 'bad_signature'); await no(y.b64, 'transaction_rejected'); await no('AAAA', 'transaction_rejected'); await no(edit((c) => { c.message.compiledInstructions[0].data[1] ^= 1; c.sign([kp, x.s.mint]); }), 'wallet_modified_transaction'); expect(chain.s.sends).toHaveLength(0);
  });
  it('stops launches that cost too much or that the wallet cannot pay for', async () => { chain.s.cost = 60_000_000; await expect(signed()).rejects.toMatchObject({ code: 'cost_too_high' }); chain.s.cost = 20_000_000; chain.wallets.set(me, 5_000_000); chain.s.sim = { err: { x: 1 } }; await expect(signed()).rejects.toMatchObject({ code: 'insufficient_funds' }); });
  it('closes when switched off, paused, or when SOLC stops qualifying', async () => {
    env.launchEnabled = false; await expect(signed()).rejects.toMatchObject({ code: 'launches_closed' }); expect((await api.status())).toMatchObject({ launches: { open: false, reasons: ['launch_disabled'] }, trading: { open: true } }); env.launchEnabled = true;
    await t.db.kvSet('launch_paused', true); await expect(signed()).rejects.toMatchObject({ code: 'launches_closed' }); await t.db.kvSet('launch_paused', false); chain.setSolcCurve({ isMayhemMode: true }); clearReadinessCache(); await expect(signed()).rejects.toMatchObject({ code: 'launches_closed' });
  });
});

describe('fee split', () => {
  it('is disclosed before signing and claimed only after it is read back from the chain', async () => {
    const s = await startLaunch(api, me, TOKEN, pngUrl()); const { built } = await buildLaunch(api, s, undefined, { wallet: burn }); expect(built.split).toEqual({ creatorBps: 5000, burnBps: 5000, burnWallet: burn, launchTable: table }); await expect(buildLaunch(api, s, undefined, { wallet: key() })).rejects.toMatchObject({ code: 'transaction_rejected' });
    expect(await t.db.participants(10)).toHaveLength(0); const x = await launched(); expect((await api.token(x.mint)).burn).toMatchObject({ burnBps: 5000, burned: { ui: 0, symbol: 'SOLC' } }); expect((await api.burns()).participants).toBe(1);
  });
  it('refuses to list a coin without a locked 50% share', async () => {
    for (const split of [null, 'short', 'open'] as const) { const x = await signed(); land(x, { split: split === null ? null : split === 'short' ? splitAccount(x.mint, [[me, 6000], [burn, 4000]]) : splitAccount(x.mint, [[me, 5000], [burn, 5000]], { locked: false }) }); expect((await api.submit(x.id, x.b64)).state).toBe('failed'); }
    expect((await api.burns()).participants).toBe(0);
  });
  it('keeps launches closed without a burn wallet or with a wrong launch table', async () => {
    chain.m.set(table, tableAccount([key()])); clearReadinessCache(); await expect(signed()).rejects.toMatchObject({ code: 'launches_closed' }); chain.m.set(table, tableAccount(undefined, false)); clearReadinessCache(); await expect(signed()).rejects.toMatchObject({ code: 'launches_closed' });

  });
});

describe('first buy with the launch', () => {
  it('signs both at once and sends the buy only after the coin is live', async () => {
    for (const currency of ['SOL', 'SOLC'] as const) {
      chain.m.set(ata(me, SOLC.mint, TOKEN_2022_PROGRAM_ID), tokenAccount(10n ** 12n)); chain.s.status = null; chain.s.sends = [];
      const s = await startLaunch(api, me, TOKEN, pngUrl()); const { built, tx } = await buildLaunch(api, s, { currency, amount: '100000000' }); expect(built.devBuy!.quote).toMatchObject({ slippageBps: 1500, venue: 'curve' });
      const order: number[] = []; const send = chain.rpc.send; chain.rpc.send = async (b) => { order.push(VersionedTransaction.deserialize(Buffer.from(b, 'base64')).message.header.numRequiredSignatures); land({ tx: VersionedTransaction.deserialize(Buffer.from(chain.s.sends[0] ?? b, 'base64')), mint: s.mint.publicKey.toBase58() }); return send(b); };
      const r = await signLaunchWithDevBuy(api, s, wallet(), built, tx, undefined, 10); expect(r.launch.state).toBe('verified'); expect(r.devBuy.sent?.status).toBe('pending'); expect(order).toEqual([2, 1]);
    }
  });
  it('never sends the buy when the launch does not land', async () => { const s = await startLaunch(api, me, TOKEN, pngUrl()); const { built, tx } = await buildLaunch(api, s, { currency: 'SOL', amount: '100000000' }); chain.s.status = { err: { x: 1 }, confirmationStatus: 'finalized' }; const r = await signLaunchWithDevBuy(api, s, wallet(), built, tx, undefined, 10); expect(r.launch.state).toBe('expired'); expect(r.devBuy.error).toMatch(/not sent/); expect(chain.s.sends).toHaveLength(1); });
  it('caps the first buy at 5 SOL of value in either currency', async () => { const s = await startLaunch(api, me, TOKEN, pngUrl()); await expect(buildLaunch(api, s, { currency: 'SOL', amount: '5000000001' })).rejects.toMatchObject({ code: 'invalid_input' }); await expect(buildLaunch(api, s, { currency: 'SOLC', amount: '500001000000' })).rejects.toMatchObject({ code: 'invalid_input' }); await expect(buildLaunch(api, s, { currency: 'SOLC', amount: '1000000' })).rejects.toMatchObject({ code: 'insufficient_funds' }); });
});

describe('trading', () => {
  it('quotes, builds, signs and relays buys and sells in SOL and SOLC, on the curve and on PumpSwap', async () => {
    for (const o of [{}, { pool: [206_900_000_000_000n, 8_000_000_000_000n] as [bigint, bigint] }]) {
      const mint = key(); chain.addCoin(mint, o); chain.m.set(ata(me, mint, TOKEN_2022_PROGRAM_ID), tokenAccount(10n ** 15n)); chain.m.set(ata(me, SOLC.mint, TOKEN_2022_PROGRAM_ID), tokenAccount(10n ** 12n));
      for (const side of ['buy', 'sell'] as const) for (const currency of ['SOL', 'SOLC'] as const) { const r = { wallet: me, mint, side, currency, amount: '100000000' }; const q = await api.quote(r); const b = await buildTrade(api, r); expect(b.quote).toEqual(q); expect(b.terms.venue).toBe('pool' in o ? 'pool' : 'curve'); expect((await signAndSendTrade(api, wallet(), b)).status).toBe('pending'); }
    }
    expect(chain.s.sends).toHaveLength(8);
  });
  it('explains what went wrong in plain words', async () => {
    const mint = key(); chain.addCoin(mint); const r = { wallet: me, mint, side: 'buy' as const, currency: 'SOL' as const, amount: '100000000' }; const fails = (code: string) => expect(api.tradeBuild(r)).rejects.toMatchObject({ code });
    chain.s.sim = { err: { InstructionError: [5, { Custom: 6004 }] }, logs: ['AnchorError ... Error Code: ExceededSlippage'] }; await fails('price_moved'); chain.s.sim = { err: { InstructionError: [1, { Custom: 1 }] }, logs: ['Transfer: insufficient lamports 1, need 2'] }; await fails('insufficient_funds'); chain.s.sim = { err: { x: 1 } }; await fails('network_rejected');
    chain.s.sim = null; await expect(api.tradeBuild({ ...r, side: 'sell' })).rejects.toMatchObject({ code: 'insufficient_funds' }); await expect(api.tradeBuild({ ...r, currency: 'SOLC' })).rejects.toMatchObject({ code: 'insufficient_funds' });
    await expect(api.quote({ ...r, mint: key() })).rejects.toMatchObject({ code: 'not_solc_pair' }); const other = key(); chain.addCoin(other, { quote: key() }); await expect(api.quote({ ...r, mint: other })).rejects.toMatchObject({ code: 'not_solc_pair' }); await expect(api.quote({ ...r, mint: SOLC.mint })).rejects.toMatchObject({ code: 'bad_request' }); await expect(api.quote({ ...r, amount: '1.5' })).rejects.toMatchObject({ code: 'bad_request' });
  });
  it('relays nothing but the exact trade', async () => {
    const mint = key(); chain.addCoin(mint); const b = await buildTrade(api, { wallet: me, mint, side: 'buy', currency: 'SOL', amount: '100000000' }); const sign = (tx: VersionedTransaction, k = kp) => { tx.sign([k]); return bytesToBase64(tx.serialize()); }; const tx = () => VersionedTransaction.deserialize(Buffer.from(b.transaction, 'base64')); const no = (transaction: string, code: string, terms = b.terms) => expect(api.tradeSend({ transaction, terms })).rejects.toMatchObject({ code });
    await no(b.transaction, 'bad_signature'); await no(sign(tx()), 'transaction_rejected', { ...b.terms, minOut: '1' }); await no(sign(tx()), 'transaction_rejected', { ...b.terms, currency: 'SOLC' });
    const drain = new VersionedTransaction(new TransactionMessage({ payerKey: kp.publicKey, recentBlockhash: key(), instructions: [SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: new PublicKey(key()), lamports: 1 })] }).compileToV0Message()); await no(sign(drain), 'transaction_rejected'); expect(chain.s.sends).toHaveLength(0);
  });
  it('lets the browser catch a server that swaps the trade', async () => { const mint = key(); chain.addCoin(mint); const r = { wallet: me, mint, side: 'buy' as const, currency: 'SOL' as const, amount: '100000000' }; const b = await api.tradeBuild(r); expect(() => checkBuiltTrade(b, r)).not.toThrow(); expect(() => checkBuiltTrade(b, { ...r, mint: key() })).toThrow(/different/); expect(() => checkBuiltTrade({ ...b, terms: { ...b.terms, minOut: '1' } }, r)).toThrow(/different/); expect(() => checkBuiltTrade({ ...b, terms: { ...b.terms, minOut: '1' }, quote: { ...b.quote, minOut: { ...b.quote.minOut, raw: '1' } } }, r)).toThrow(/swap step/); expect(checkTradeTransaction).toBeTypeOf('function'); });
  it('reports an expired approval, and treats a timeout as pending', async () => { const mint = key(); chain.addCoin(mint); const b = await buildTrade(api, { wallet: me, mint, side: 'buy', currency: 'SOL', amount: '100000000' }); chain.s.sendError = new RpcFailure('sendTransaction: Blockhash not found', true); await expect(signAndSendTrade(api, wallet(), b)).rejects.toMatchObject({ code: 'trade_expired' }); chain.s.sendError = new RpcFailure('TimeoutError', false); const s = await signAndSendTrade(api, wallet(), b); expect(s.status).toBe('pending'); chain.s.status = { err: null, confirmationStatus: 'confirmed' }; expect((await api.tradeStatus(s.signature)).status).toBe('confirmed'); chain.s.status = { err: { x: 1 }, confirmationStatus: 'confirmed' }; expect((await api.tradeStatus(s.signature)).status).toBe('failed'); });
  it('has its own switch: quotes stay available while trading is closed', async () => { env.tradingEnabled = false; const mint = key(); chain.addCoin(mint); const r = { wallet: me, mint, side: 'buy' as const, currency: 'SOL' as const, amount: '100000000' }; expect((await api.quote(r)).venue).toBe('curve'); await expect(api.tradeBuild(r)).rejects.toMatchObject({ code: 'trading_closed' }); });
});

describe('market data', () => {
  it('values coins in SOLC and USD and follows a coin through graduation', async () => {
    const x = await launched(); const main = { ...env, network: 'mainnet-beta' as const }; const d = { env: main, db: t.db, rpc: chain.rpc } as Deps; const get = async (u: string) => (u.includes('/pairs/') ? { pairs: [{ baseToken: { address: SOLC.mint }, priceUsd: '0.002' }] } : [{ chainId: 'solana', baseToken: { address: x.mint }, volume: { h1: 12, h24: 340 }, priceChange: { h24: -4.5 }, liquidity: { usd: 10 } }, { chainId: 'solana', baseToken: { address: SOLC.mint }, volume: { h1: 1e9, h24: 1e9 } }]);
    const row = async () => (await t.db.tokens({ mint: x.mint, sort: 'newest', limit: 1, offset: 0 })).tokens; const fresh = async () => { const r = await row(); r[0].market_at = null; await refreshMarkets(d, r, get); return r[0].market!; };
    const live = await fresh(); expect(live).toMatchObject({ status: 'live', volume1hUsd: 12, volume24hUsd: 340, priceChange24hPct: -4.5 }); expect(live.marketCapUsd! / live.marketCapSolc!).toBeCloseTo(0.002, 9); expect(live.marketCapSolc).toBeCloseTo((2_800_000 * 1e9) / 1_073_000_000, 0);
    chain.addCoin(x.mint, { sold: 793_100_000_000_000n, complete: true }); expect(await fresh()).toMatchObject({ status: 'migrating', bondingProgressPct: 100 }); chain.addCoin(x.mint, { pool: [206_900_000_000_000n, 10_000_000_000_000n] }); expect(await fresh()).toMatchObject({ status: 'graduated', bondingProgressPct: 100, liquiditySolc: 10_000_000 });
    expect((await api.tokens({ filter: 'graduated' })).tokens[0]).toMatchObject({ mint: x.mint, poolAddress: expect.any(String) }); expect((await api.tokens({ filter: 'live' })).total).toBe(0);
    const p = await pairView(d, get); expect(p).toMatchObject({ eligible: true, admittedAs: 'pump_coin', priceUsd: 0.002, decimals: 6 }); expect(p.newCoin!.raiseToGraduateSolc).toBeGreaterThan(p.newCoin!.startMarketCapSolc * 2);
  });
  it('keeps the last known numbers when DexScreener or the chain is down', async () => { const x = await launched(); const d = { env: { ...env, network: 'mainnet-beta' }, db: t.db, rpc: chain.rpc } as Deps; const r = (await t.db.tokens({ mint: x.mint, sort: 'newest', limit: 1, offset: 0 })).tokens; r[0].market = { ...r[0].market!, volume24hUsd: 77 }; r[0].market_at = null; await refreshMarkets(d, r, async () => { throw new Error('down'); }); expect(r[0].market).toMatchObject({ volume24hUsd: 77, status: 'live', priceUsd: null }); chain.rpc.getAccounts = async () => { throw new RpcFailure('down', false); }; expect((await api.tokens()).total).toBe(1); });
});

describe('http surface', () => {
  const post = (path: string, body: string, h: Record<string, string> = {}) => fetch(`${base}/api/${path}`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-real-ip': `10.2.0.${n}`, ...h } });
  it('answers the separate website and no other', async () => { const pre = await fetch(`${base}/api/trade/build`, { method: 'OPTIONS', headers: { origin: 'https://classicpad.io' } }); expect([pre.status, pre.headers.get('access-control-allow-origin')]).toEqual([204, 'https://classicpad.io']); expect((await fetch(`${base}/api/trade/build`, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } })).status).toBe(403); expect((await post('launch/recover', '{}', { origin: 'https://evil.example' })).status).toBe(403); const ok = await post('launch/recover', '{}', { origin: 'https://classicpad.io' }); expect([ok.status, ok.headers.get('access-control-allow-origin')]).toEqual([400, 'https://classicpad.io']); });
  it('refuses wrong methods, types, sizes and bodies', async () => { expect((await fetch(`${base}/api/launch/build`)).status).toBe(405); expect((await fetch(`${base}/api/impact`)).status).toBe(404); expect((await post('launch/recover', '{}', { 'content-type': 'text/plain;application/json' })).status).toBe(415); expect((await post('launch/recover', '{bad')).status).toBe(400); expect((await post('launch/recover', JSON.stringify({ a: 'x'.repeat(9000) }))).status).toBe(413); });
  it('protects admin and cron', async () => { expect((await post('admin/pause', '{}')).status).toBe(401); expect((await fetch(`${base}/api/cron/run`)).status).toBe(401); const r = await fetch(`${base}/api/cron/run`, { headers: { authorization: `Bearer ${'c'.repeat(40)}` } }); expect(await r.json()).toMatchObject({ launches: { moved: 0 }, markets: { refreshed: 0 } }); });
  it('accepts a schedule ticket once, for its own job, and never an old one', async () => { const run = (k: string, job = 'run') => fetch(`${base}/api/cron/${job}`, { headers: { 'x-cron-ticket': k } }).then((r) => r.status); const add = async (when: string) => { const k = [...Array(64)].map(() => Math.floor(Math.random() * 16).toString(16)).join(''); await t.admin.query(`insert into classicpad.tickets values ($1, 'run', now() + interval '${when}')`, [k]); return k; }; const a = await add('1 minute'); expect(await run(a, 'burn')).toBe(401); expect(await run(a)).toBe(200); expect(await run(a)).toBe(401); expect(await run(await add('-1 minute'))).toBe(401); });
  it('never leaks internal errors or the RPC key', async () => { chain.rpc.getAccounts = async () => { throw new Error('https://rpc.example/?api-key=SECRET'); }; const r = await fetch(`${base}/api/pair`); expect(r.status).toBe(500); expect(await r.text()).not.toContain('SECRET'); });
});
