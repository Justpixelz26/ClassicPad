import type { BurnEntry, TokenView } from '../shared/api-types.js';
import { SOLC, canonicalPoolAddress } from '../shared/pump.js';
import type { HistoryRow, TokenRow } from './db.js';
import { explorerTx, tokenAmountOf } from './format.js';
import { SOL_DECIMALS, SOLC_DECIMALS } from '../shared/pair.js';
import { pumpUrl } from './launch.js';
const EMPTY = { status: null, priceSolc: null, priceUsd: null, marketCapSolc: null, marketCapUsd: null, volume1hUsd: null, volume24hUsd: null, priceChange24hPct: null, bondingProgressPct: null, liquiditySolc: null };
export const solcAmount = (raw: string) => tokenAmountOf(BigInt(raw.split('.')[0]), SOLC_DECIMALS, 'SOLC');
export const solAmount = (raw: string) => tokenAmountOf(BigInt(raw.split('.')[0]), SOL_DECIMALS, 'SOL');
export const burnEntry = (r: HistoryRow): BurnEntry => ({ kind: r.kind, status: r.state === 'confirmed' ? 'confirmed' : 'pending', signature: r.signature, explorerUrl: explorerTx(r.signature), amount: r.currency === 'SOL' ? solAmount(r.amount) : solcAmount(r.amount), bought: r.bought ? solcAmount(r.bought) : null, coin: r.mint ? { mint: r.mint, ticker: r.ticker! } : null, at: r.at });
type CoinBurn = { burnBps: number; verifiedAt: string; burned: string };
export const tokenView = (t: TokenRow, b?: CoinBurn): TokenView => ({
  burn: b ? { burnBps: b.burnBps, verifiedAt: b.verifiedAt, burned: solcAmount(b.burned) } : null,
  mint: t.mint!, kind: t.kind, name: t.name, ticker: t.ticker, description: t.description, imageUrl: t.image_url, website: t.website, x: t.x, telegram: t.telegram,
  creatorWallet: t.creator_wallet, createdAt: t.launched_at!, launchSignature: t.signature!, pumpUrl: pumpUrl(t.mint!), chartUrl: `https://dexscreener.com/solana/${t.mint}`,
  pair: { symbol: 'SOLC', mint: SOLC.mint }, poolAddress: t.market?.status === 'graduated' ? canonicalPoolAddress(t.mint!, SOLC.mint) : null,
  market: { ...(t.market ?? EMPTY), updatedAt: t.market_at },
});
