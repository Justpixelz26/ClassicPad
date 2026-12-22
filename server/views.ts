import type { TokenView } from '../shared/api-types.js';
import { SOLC, canonicalPoolAddress } from '../shared/pump.js';
import type { TokenRow } from './db.js';
import { pumpUrl } from './launch.js';
const EMPTY = { status: null, priceSolc: null, priceUsd: null, marketCapSolc: null, marketCapUsd: null, volume1hUsd: null, volume24hUsd: null, priceChange24hPct: null, bondingProgressPct: null, liquiditySolc: null };
export const tokenView = (t: TokenRow): TokenView => ({
  mint: t.mint!, kind: t.kind, name: t.name, ticker: t.ticker, description: t.description, imageUrl: t.image_url, website: t.website, x: t.x, telegram: t.telegram,
  creatorWallet: t.creator_wallet, createdAt: t.launched_at!, launchSignature: t.signature!, pumpUrl: pumpUrl(t.mint!), chartUrl: `https://dexscreener.com/solana/${t.mint}`,
  pair: { symbol: 'SOLC', mint: SOLC.mint }, poolAddress: t.market?.status === 'graduated' ? canonicalPoolAddress(t.mint!, SOLC.mint) : null,
  market: { ...(t.market ?? EMPTY), updatedAt: t.market_at },
});
