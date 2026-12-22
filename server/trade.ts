// Buying and selling SOLC-paired coins. The server never holds funds or keys: it builds an unsigned transaction, proves it
// is exactly the requested trade, dry-runs it, and later relays the signed copy after checking it again.
import { PublicKey, VersionedTransaction, type TransactionInstruction } from '@solana/web3.js';
import type { QuoteResponse, TradeBuildResponse, TradeStatusResponse, TradeTerms } from '../shared/api-types.js';
import { base58Encode } from '../shared/encoding.js';
import { isPubkey, isSignature, isWallet } from '../shared/input.js';
import type { Currency, Side } from '../shared/pair.js';
import { MAX_TRANSACTION_BYTES, SOLC, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, WSOL_MINT, ata, checkTradeTransaction, tokenAmount, type TradeSpec } from '../shared/pump.js';
import { snapshot, type CoinState, type SolcState } from './chain.js';
import { ApiError } from './errors.js';
import { explorerTx } from './format.js';
import type { Deps } from './launch.js';
import { parseAmount, parseSlippage, quoteTrade, type Quoted } from './quote.js';
import { RpcFailure, type SimResult } from './rpc.js';
import { bn, compile, sdk } from './sdk.js';
import { signaturesValid } from './signatures.js';

export const TRADE_UNITS = 600_000;
const sideOf = (v: unknown): Side => { if (v === 'buy' || v === 'sell') return v; throw new ApiError(400, 'bad_request', 'side must be "buy" or "sell".'); };
export const currencyOf = (v: unknown): Currency => { if (v === 'SOL' || v === 'SOLC') return v; throw new ApiError(400, 'bad_request', 'currency must be "SOL" or "SOLC".'); };
const mintOf = (v: unknown): string => { if (isPubkey(v) && v !== SOLC.mint) return v; throw new ApiError(400, 'bad_request', 'Invalid coin address.'); };

async function readCoin(d: Deps, mint: string): Promise<{ solc: SolcState; coin: CoinState; ticker?: string }> {
  const [{ solc, coins }, l] = await Promise.all([snapshot(d.rpc, [mint]), d.db.launchGet('mint', mint).catch(() => null)]);
  if (!coins[0]) throw new ApiError(404, 'not_solc_pair', 'That is not a Pump.fun coin paired with SOLC.');
  return { solc, coin: coins[0], ticker: l?.ticker };
}
export async function getQuote(d: Deps, q: Record<string, unknown>): Promise<QuoteResponse> {
  const o = { side: sideOf(q.side), currency: currencyOf(q.currency), amountIn: parseAmount(q.amount), slippageBps: parseSlippage(q.slippageBps) }; const mint = mintOf(q.mint);
  const { solc, coin, ticker } = await readCoin(d, mint);
  return quoteTrade(solc, coin, { ...o, ticker }).view;
}

/** The SDK builds it; shared/pump.ts, which does not use the SDK, must agree on every byte. */
export async function tradeInstructions(s: TradeSpec): Promise<TransactionInstruction[]> {
  const T22 = new PublicKey(TOKEN_2022_PROGRAM_ID); const solc = new PublicKey(SOLC.mint);
  const coinHop = { venue: s.venue, baseMint: new PublicKey(s.mint), quoteMint: solc, baseTokenProgram: T22, quoteTokenProgram: T22 };
  const solcHop = { venue: 'pool' as const, baseMint: solc, quoteMint: new PublicKey(WSOL_MINT), baseTokenProgram: T22, quoteTokenProgram: new PublicKey(TOKEN_PROGRAM_ID) };
  const hops = s.currency === 'SOLC' ? [coinHop] : s.side === 'buy' ? [solcHop, coinHop] : [coinHop, solcHop];
  return sdk().PUMP_SDK.multiHopSwapInstructions({ user: new PublicKey(s.wallet), hops, side: s.side, amountIn: bn(s.amountIn), minAmountOut: bn(s.minOut) });
}
export async function assembleTrade(d: Deps, s: TradeSpec, q: Quoted, latest: { blockhash: string; lastValidBlockHeight: number }): Promise<TradeBuildResponse> {
  const tx = compile(s.wallet, latest.blockhash, await tradeInstructions(s), { units: TRADE_UNITS, microLamports: d.env.priorityMicroLamports });
  const bad = checkTradeTransaction(tx, s) ?? (tx.serialize().length > MAX_TRANSACTION_BYTES ? 'too large' : null);
  if (bad) { console.error('[trade] self-check failed:', bad); throw new ApiError(500, 'internal', 'The trade could not be built safely, so nothing was offered for signing.'); }
  return { transaction: Buffer.from(tx.serialize()).toString('base64'), terms: { wallet: s.wallet, mint: s.mint, side: s.side, currency: s.currency, venue: s.venue, amountIn: s.amountIn.toString(), minOut: s.minOut.toString() }, quote: q.view, lastValidBlockHeight: latest.lastValidBlockHeight };
}

/** Pump error numbers a trader can do something about. */
export function explain(err: unknown, logs: string[]): ApiError {
  const text = `${JSON.stringify(err)} ${logs.join(' ')}`;
  if (/ExceededSlippage|TooLittle|slippage/i.test(text)) return new ApiError(409, 'price_moved', 'The price moved past your slippage limit. Nothing was spent. Get a new quote.');
  if (/BondingCurveComplete/i.test(text)) return new ApiError(409, 'migrating', 'This coin just sold out its bonding curve and is moving to PumpSwap. Nothing was spent.');
  if (/insufficient (lamports|funds)|InsufficientFunds|AccountNotFound|custom program error: 0x1\b|"Custom":1\b/i.test(text)) return new ApiError(402, 'insufficient_funds', 'Your wallet does not have enough to cover this trade and its network costs.');
  return new ApiError(502, 'network_rejected', 'Solana refused a dry run of this trade. Nothing was spent. Try again.');
}

export async function buildTrade(d: Deps, body: any): Promise<TradeBuildResponse> {
  if (!isWallet(body.wallet)) throw new ApiError(400, 'bad_request', 'Connect a Solana wallet first.');
  const side = sideOf(body.side); const currency = currencyOf(body.currency); const amountIn = parseAmount(body.amount); const slippageBps = parseSlippage(body.slippageBps); const mint = mintOf(body.mint);
  const wallet: string = body.wallet;
  const [{ solc, coin, ticker }, latest] = await Promise.all([readCoin(d, mint), d.rpc.getLatestBlockhash()]);
  // Plain-language balance check first; the dry run below is the real one.
  if (!(side === 'buy' && currency === 'SOL')) {
    const [a] = await d.rpc.getAccounts([ata(wallet, side === 'buy' ? SOLC.mint : mint, TOKEN_2022_PROGRAM_ID)]);
    if (tokenAmount(a?.data) < amountIn) throw new ApiError(402, 'insufficient_funds', side === 'buy' ? 'Your wallet does not hold that much SOLC.' : 'Your wallet does not hold that many coins.');
  }
  const q = quoteTrade(solc, coin, { side, currency, amountIn, slippageBps, ticker });
  const built = await assembleTrade(d, { wallet, mint, side, currency, venue: q.venue, amountIn, minOut: q.minOut }, q, latest);
  const sim: SimResult = await d.rpc.simulate(built.transaction, [wallet]);
  if (sim.err) { console.error('[trade] simulation', JSON.stringify(sim.err), sim.logs.slice(-4).join(' | ')); throw explain(sim.err, sim.logs); }
  return built;
}

export function specFromTerms(t: Partial<TradeTerms> | undefined): TradeSpec {
  if (!t || !isWallet(t.wallet) || (t.venue !== 'curve' && t.venue !== 'pool')) throw new ApiError(400, 'bad_request', 'Missing trade terms.');
  return { wallet: t.wallet, mint: mintOf(t.mint), side: sideOf(t.side), currency: currencyOf(t.currency), venue: t.venue, amountIn: parseAmount(t.amountIn), minOut: parseAmount(t.minOut) };
}
/** Relays a signed trade. It must still be exactly the trade in `terms`, so this can never be used to send anything else. */
export async function sendTrade(d: Deps, body: any): Promise<TradeStatusResponse> {
  const spec = specFromTerms(body.terms);
  if (typeof body.transaction !== 'string' || body.transaction.length > 1700) throw new ApiError(400, 'bad_request', 'Missing transaction.');
  let tx: VersionedTransaction;
  try { tx = VersionedTransaction.deserialize(Buffer.from(body.transaction, 'base64')); } catch { throw new ApiError(400, 'transaction_rejected', 'The transaction could not be read.'); }
  const bad = checkTradeTransaction(tx, spec, true);
  if (bad) throw new ApiError(400, 'transaction_rejected', bad);
  if (!signaturesValid(tx)) throw new ApiError(400, 'bad_signature', 'The trade is not signed by the trading wallet.');
  const signature = base58Encode(tx.signatures[0]);
  try { await d.rpc.send(Buffer.from(tx.serialize()).toString('base64')); }
  catch (e) {
    const msg = (e as Error).message;
    // A definite refusal means it was not forwarded. After a timeout it may still land, so report it as pending.
    if (e instanceof RpcFailure && e.definite && !/already been processed/i.test(msg)) {
      if (/blockhash not found|block height exceeded/i.test(msg)) throw new ApiError(410, 'trade_expired', 'The approval window passed. Nothing was spent. Get a new quote.');
      throw explain(null, [msg]);
    }
  }
  return { signature, status: 'pending', reason: null, explorerUrl: explorerTx(signature) };
}
export async function tradeStatus(d: Deps, signature: unknown): Promise<TradeStatusResponse> {
  if (!isSignature(signature)) throw new ApiError(400, 'bad_request', 'Invalid signature.');
  const s = await d.rpc.getSignatureStatus(signature); const base = { signature, explorerUrl: explorerTx(signature) };
  if (!s || (!s.err && s.confirmationStatus === 'processed')) return { ...base, status: 'pending', reason: null };
  if (s.err) return { ...base, status: 'failed', reason: 'Solana rejected the trade, usually because the price moved past the slippage limit. Only the network fee was charged.' };
  return { ...base, status: s.confirmationStatus === 'finalized' ? 'finalized' : 'confirmed', reason: null };
}
