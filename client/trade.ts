// Buy and sell for a frontend: build, independently check, sign, send, track.
import { VersionedTransaction } from '@solana/web3.js';
import { base64ToBytes, bytesToBase64 } from '../shared/encoding.js';
import { checkTradeTransaction, type TradeSpec } from '../shared/pump.js';
import type { TradeBuildResponse, TradeRequest, TradeStatusResponse, TradeTerms } from '../shared/api-types.js';
import { ClassicPadError, type ClassicPadApi } from './api.js';
import type { ConnectedWallet } from './wallet.js';

const spec = (t: TradeTerms): TradeSpec => ({ ...t, amountIn: BigInt(t.amountIn), minOut: BigInt(t.minOut) });
/** Proves the server built exactly the trade that was asked for. Runs in the browser, so a compromised API cannot swap it. */
export function checkBuiltTrade(b: TradeBuildResponse, want: Pick<TradeRequest, 'wallet' | 'mint' | 'side' | 'currency' | 'amount'>): VersionedTransaction {
  const t = b.terms; const tx = VersionedTransaction.deserialize(base64ToBytes(b.transaction));
  const same = t.wallet === want.wallet && t.mint === want.mint && t.side === want.side && t.currency === want.currency && t.amountIn === want.amount && t.minOut === b.quote.minOut.raw;
  const bad = same ? checkTradeTransaction(tx, spec(t)) : 'The server returned a different trade.';
  if (bad) throw new ClassicPadError('transaction_rejected', `${bad} Nothing was signed.`);
  return tx;
}
/** Wallets may add their own fee settings or safety checks while signing. Everything else must be unchanged. */
export function checkSignedTrade(tx: VersionedTransaction, terms: TradeTerms): void {
  const bad = checkTradeTransaction(tx, spec(terms), true);
  if (bad) throw new ClassicPadError('wallet_modified_transaction', `Your wallet changed the trade (${bad}), so it was not sent.`);
}
/** Asks for a transaction. Show `quote` (amount out, minimum, fees, price impact) before calling signAndSendTrade. */
export async function buildTrade(api: ClassicPadApi, r: TradeRequest): Promise<TradeBuildResponse> { const b = await api.tradeBuild(r); checkBuiltTrade(b, r); return b; }
export async function signAndSendTrade(api: ClassicPadApi, wallet: ConnectedWallet, b: TradeBuildResponse): Promise<TradeStatusResponse> {
  if (wallet.address !== b.terms.wallet) throw new ClassicPadError('transaction_rejected', 'The connected wallet changed. Get a new quote.');
  const signed = await wallet.signTransaction(VersionedTransaction.deserialize(base64ToBytes(b.transaction)));
  checkSignedTrade(signed, b.terms);
  return api.tradeSend({ transaction: bytesToBase64(signed.serialize()), terms: b.terms });
}
/** Polls until the trade is confirmed or failed. After `timeoutMs` (about one approval window) an unseen trade has expired and spent nothing. */
export async function trackTrade(api: ClassicPadApi, signature: string, o: { intervalMs?: number; timeoutMs?: number } = {}): Promise<TradeStatusResponse> {
  const end = Date.now() + (o.timeoutMs ?? 90_000);
  for (;;) {
    const s = await api.tradeStatus(signature).catch(() => null);
    if (s && s.status !== 'pending') return s;
    if (Date.now() > end) throw new ClassicPadError('timeout', 'The trade has not appeared on Solana. Check your wallet before trying again.');
    await new Promise((r) => setTimeout(r, o.intervalMs ?? 1500));
  }
}
/** "1.5" and 9 decimals -> "1500000000". Returns null for anything that is not a positive amount. Never uses floating point. */
export function toBaseUnits(text: string, decimals: number): string | null {
  const m = /^(\d{0,12})(?:\.(\d*))?$/.exec(text.trim());
  if (!m || (!m[1] && !m[2]) || (m[2] ?? '').length > decimals) return null;
  const v = BigInt((m[1] || '0') + (m[2] ?? '').padEnd(decimals, '0'));
  return v > 0n ? v.toString() : null;
}
