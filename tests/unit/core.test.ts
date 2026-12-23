import { beforeEach, describe, expect, it } from 'vitest';
import { isListed, newCoinCurve, newCoinState, pairProblem, snapshot, solcPriceSol, coinPriceSolc } from '../../server/chain';
import { configProblems, readEnv } from '../../server/env';
import { cleanPng } from '../../server/png';
import { parseAmount, parseSlippage, quoteTrade } from '../../server/quote';
import { big, bn } from '../../server/sdk';
import { toBaseUnits } from '../../client/trade';
import { cleanText, cleanUrl, isWallet, sanitizeToken } from '../../shared/input';
import * as P from '../../shared/pump';
import { PublicKey } from '@solana/web3.js';
import { fakeChain, key, mintAccount, png, pngUrl, type FakeChain } from '../fixtures';

let c: FakeChain; beforeEach(() => { c = fakeChain(); });
const read = async (mint?: string) => { const r = await snapshot(c.rpc, mint ? [mint] : []); return { solc: r.solc, coin: r.coins[0]! }; };

describe('SOLC as a pair', () => {
  it('is accepted as a graduated Pump coin', async () => { const { solc } = await read(); expect(pairProblem(solc)).toBeNull(); expect(isListed(solc)).toBe(false); expect(solcPriceSol(solc)).toBeCloseTo(0.00001, 12); expect(newCoinCurve(solc).depth).toBe(1); });
  it('opens a new curve that raises what 85 SOL buys of SOLC', async () => {
    const { solc } = await read(); const curve = newCoinCurve(solc);
    // independent arithmetic: Pump's 30 SOL seed raises 30 * 793.1 / 279.9 SOL; that buys SOLC on its pool; scale the result back to a seed
    const raiseSol = (30_000_000_000n * 793_100_000_000_000n) / 279_900_000_000_000n; const raiseSolc = (raiseSol * 60_000_000_000_000n) / (600_000_000_000n + raiseSol);
    expect(big(curve.virtualQuoteReserves)).toBe((raiseSolc * 279_900_000_000_000n) / 793_100_000_000_000n);
  });
  it('is refused whenever Pump would refuse it or the token looks unsafe', async () => {
    const no = async (why: RegExp) => expect(pairProblem((await read()).solc)).toMatch(why);
    c.m.set(P.SOLC.mint, mintAccount(1n, { ext: [18, 1] })); await no(/transfer fee/); c.m.set(P.SOLC.mint, mintAccount(1n, { ext: [14] })); await no(/hook/); c.m.set(P.SOLC.mint, mintAccount(1n, { authority: true })); await no(/authority/); c.m.set(P.SOLC.mint, mintAccount(1n, { decimals: 9 })); await no(/decimals/);
    c.m.set(P.SOLC.mint, mintAccount(1n)); c.setSolcCurve({ isMayhemMode: true }); await no(/refuse/); c.setSolcCurve(); c.setGlobal({ maxCurveDepth: 0 }); await no(/refuse/);
  });
  it('keeps working if Pump adds SOLC to its own list', async () => { c.setGlobal({ whitelistedQuoteMints: [new PublicKey(P.SOLC.mint)], initialVirtualQuoteReserves: bn(2_000_000_000_000n) }); const { solc } = await read(); expect(isListed(solc)).toBe(true); expect(pairProblem(solc)).toBeNull(); expect(big(newCoinCurve(solc).virtualQuoteReserves)).toBe(2_000_000_000_000n); });
  it('fails closed when SOLC cannot be read', async () => { c.m.set(P.SOLC.pool, null); await expect(read()).rejects.toMatchObject({ code: 'chain_unavailable' }); });
});

describe('quotes', () => {
  const q = async (mint: string, side: 'buy' | 'sell', currency: 'SOL' | 'SOLC', amountIn: bigint, slippageBps = 500) => { const { solc, coin } = await read(mint); return quoteTrade(solc, coin, { side, currency, amountIn, slippageBps, ticker: 'ABC' }); };
  it('SOLC buy on the curve equals the constant product after 1.25% in fees', async () => {
    const m = key(); c.addCoin(m); const r = await q(m, 'buy', 'SOLC', 1_000_000_000n); // 1,000 SOLC
    const net = (1_000_000_000n * 10_000n) / 10_125n; const want = (net * 1_073_000_000_000_000n) / (2_800_000_000_000n + net); expect(Math.abs(Number(r.amountOut - want)) / Number(want)).toBeLessThan(1e-6);
    expect(r.view).toMatchObject({ venue: 'curve', route: ['SOLC', 'ABC'], fees: { protocolBps: 95, creatorBps: 30, lpBps: 0, totalPct: 1.25 }, completesCurve: false }); expect(r.minOut).toBe((r.amountOut * 9500n) / 10_000n);
  });
  it('SOL buy goes through SOLC and charges each fee once', async () => {
    const m = key(); c.addCoin(m); const r = await q(m, 'buy', 'SOL', 100_000_000n); expect(r.view.route).toEqual(['SOL', 'SOLC', 'ABC']); expect(r.view.fees).toMatchObject({ protocolBps: 5, creatorBps: 30 });
    const solNet = (100_000_000n * 10_000n) / 10_005n; const solc = (solNet * 60_000_000_000_000n) / (600_000_000_000n + solNet); const net = (solc * 10_000n) / 10_030n; const want = (net * 1_073_000_000_000_000n) / (2_800_000_000_000n + net); expect(Math.abs(Number(r.amountOut - want)) / Number(want)).toBeLessThan(1e-6);
  });
  it('a round trip always loses, on the curve and on PumpSwap, in either currency', async () => {
    for (const pool of [false, true]) for (const cur of ['SOL', 'SOLC'] as const) { const m = key(); c.addCoin(m, pool ? { pool: [206_900_000_000_000n, 8_000_000_000_000n] } : { sold: 100_000_000_000_000n }); const spend = cur === 'SOL' ? 50_000_000n : 5_000_000_000n; const b = await q(m, 'buy', cur, spend); const s = await q(m, 'sell', cur, b.amountOut); expect(b.venue).toBe(pool ? 'pool' : 'curve'); expect(s.amountOut).toBeLessThan(spend); expect(s.amountOut).toBeGreaterThan((spend * 90n) / 100n); }
  });
  it('shows bigger price impact for bigger trades, and near zero for tiny ones', async () => { const m = key(); c.addCoin(m); const a = (await q(m, 'buy', 'SOLC', 1_000_000n)).view.priceImpactPct; const b = (await q(m, 'buy', 'SOLC', 280_000_000_000n)).view.priceImpactPct; expect(a).toBeLessThan(0.1); expect(b).toBeGreaterThan(8); expect(b).toBeLessThan(10); });
  it('flags the buy that finishes the curve and continues at the pool-to-be price', async () => { const m = key(); c.addCoin(m, { sold: 790_000_000_000_000n }); const r = await q(m, 'buy', 'SOLC', 2_000_000_000_000n); expect(r.view.completesCurve).toBe(true); expect(r.amountOut).toBeGreaterThan(3_100_000_000_000n); });
  it('pauses while a coin is migrating and refuses dust', async () => { const m = key(); c.addCoin(m, { sold: 793_100_000_000_000n, complete: true }); await expect(q(m, 'buy', 'SOL', 1_000_000n)).rejects.toMatchObject({ code: 'migrating' }); const k = key(); c.addCoin(k); await expect(q(k, 'sell', 'SOL', 1n)).rejects.toMatchObject({ code: 'amount_too_small' }); });
  it('prices a first buy on a coin that does not exist yet exactly like the curve Pump will open', async () => { const { solc } = await read(); const m = key(); const w = key(); const before = quoteTrade(solc, newCoinState(solc, m, w), { side: 'buy', currency: 'SOL', amountIn: 1_000_000_000n, slippageBps: 1500 }); c.addCoin(m, { creator: w, vq: big(newCoinCurve(solc).virtualQuoteReserves) }); expect((await q(m, 'buy', 'SOL', 1_000_000_000n)).amountOut).toBe(before.amountOut); });
  it('ignores coins that are not paired with SOLC', async () => { const m = key(); c.addCoin(m, { quote: key() }); expect((await snapshot(c.rpc, [m, key()])).coins).toEqual([null, null]); });
  it('prices a graduated coin from its pool, not its emptied curve', async () => { const m = key(); c.addCoin(m, { pool: [200_000_000_000_000n, 8_000_000_000_000n] }); expect(coinPriceSolc((await read(m)).coin)).toBeCloseTo(0.04, 10); });
});

describe('amounts', () => {
  it('parses base units strictly', () => { expect(parseAmount('1000000')).toBe(1_000_000n); for (const v of ['0', '-1', '1.5', '1e9', '', ' 1', 5, null, '99999999999999999999']) expect(() => parseAmount(v), String(v)).toThrow(); expect(parseSlippage(undefined)).toBe(500); for (const v of ['0', '5001', 'x', '1.5']) expect(() => parseSlippage(v)).toThrow(); });
  it('converts typed amounts without rounding', () => { expect(toBaseUnits('1.5', 9)).toBe('1500000000'); expect(toBaseUnits('.000001', 6)).toBe('1'); expect(toBaseUnits('0.1', 6)).toBe('100000'); for (const v of ['', '.', '0', '1.0000001', 'abc', '-1', '1,5']) expect(toBaseUnits(v, 6), v).toBeNull(); });
});

describe('input', () => {
  const base = { name: 'Good Coin', ticker: 'GOOD', description: 'x' };
  it('cleans text and links', () => { expect(cleanText('a\u202eb\u200bc\u0000<script>', 32)).toBe('a b c script'); expect(cleanUrl('example.com')).toBe('https://example.com/'); for (const u of ['http://a.com', 'javascript:alert(1)', 'https://u:p@a.com', 'https://localhost']) expect(cleanUrl(u), u).toBeNull(); expect(sanitizeToken({ ...base, name: '😀'.repeat(9) }).errors.name).toMatch(/too long/); });
  it('reserves ClassicPad\'s own names and the SOLC ticker', () => { for (const name of ['ClassicPad', 'Classic Pad 2', 'ＣＬＡＳＳＩＣＰＡＤ']) expect(sanitizeToken({ ...base, name }).errors.name, name).toMatch(/reserved/); for (const ticker of ['cpad', 'SOLC']) expect(sanitizeToken({ ...base, ticker }).errors.ticker).toMatch(/reserved/); expect(sanitizeToken({ ...base, name: 'ClassicPad', ticker: 'CPAD' }, { official: true }).errors).toEqual({}); expect(sanitizeToken({ ...base, name: 'Duck Classic' }).errors).toEqual({}); });
  it('tells wallets from program addresses', () => { expect(isWallet(key())).toBe(true); expect(isWallet(P.PUMP_GLOBAL)).toBe(false); });
  it('accepts real PNGs, strips hidden data, refuses everything else', () => { const dirty = png(64, 64, [['tEXt', Buffer.from('Comment\0secret')]]); expect(Buffer.from(cleanPng(pngUrl(Buffer.concat([dirty, Buffer.from('<script>')])))!).equals(png(64, 64))).toBe(true); const bad = png(); bad[40] ^= 1; for (const b of [bad, png(32, 32), Buffer.from('GIF89a')]) expect(cleanPng(pngUrl(b))).toBeNull(); });
});

describe('configuration', () => {
  it('is closed by default', () => { const e = readEnv({}); expect(e).toMatchObject({ launchEnabled: false, tradingEnabled: false, network: 'mainnet-beta' }); expect(configProblems(e)).toEqual(['no_database', 'no_rpc', 'no_api_url']); });
  it('ignores weak secrets and malformed values, and never runs localnet on Vercel', () => expect(readEnv({ ADMIN_API_TOKEN: 'short', DB_SECRET: 'x', LAUNCH_ENABLED: 'TRUE', SOLANA_NETWORK: 'localnet', VERCEL: '1', PUBLIC_API_URL: 'http://a.com', PRIORITY_FEE_MICROLAMPORTS: '1e99' })).toMatchObject({ adminToken: null, dbSecret: null, launchEnabled: false, network: 'mainnet-beta', apiUrl: null, priorityMicroLamports: 5_000_000 }));
  it('allows the site itself plus listed origins', () => expect(readEnv({ SITE_URL: 'https://classicpad.io/', ALLOWED_ORIGINS: 'https://a.vercel.app/, ' }).allowedOrigins).toEqual(['https://classicpad.io', 'https://a.vercel.app']));
});

