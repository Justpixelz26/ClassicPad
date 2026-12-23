// Typed contract between the ClassicPad backend and any frontend. Documented in docs/API.md.
import type { FieldErrors, TokenInput } from './input.js';
import type { Currency, Side, Venue } from './pair.js';
export type { FieldErrors, TokenInput, Currency, Side, Venue };

/** SOL amounts for launch costs. */
export interface Amount { lamports: string; sol: number }
/** Any token amount: exact base units as a decimal string, plus a number for display only. */
export interface TokenAmount { raw: string; ui: number; symbol: string }
export type Network = 'mainnet-beta' | 'localnet';
export type LaunchKind = 'community' | 'official';

export type ErrorCode =
  | 'bad_request' | 'bad_json' | 'content_type' | 'too_large' | 'invalid_input' | 'unauthorized' | 'origin' | 'not_found' | 'method'
  | 'rate_limited' | 'launches_closed' | 'trading_closed' | 'launch_expired' | 'trade_expired' | 'already_submitted' | 'mint_taken' | 'mint_locked' | 'transaction_rejected'
  | 'wallet_modified_transaction' | 'bad_signature' | 'insufficient_funds' | 'network_rejected' | 'cost_too_high'
  | 'not_solc_pair' | 'migrating' | 'price_moved' | 'amount_too_small' | 'chain_unavailable' | 'not_configured' | 'conflict' | 'internal';
export type BlockedReason = 'launch_disabled' | 'launch_paused' | 'trading_disabled' | 'no_database' | 'no_rpc' | 'no_api_url' | 'no_burn_wallet' | 'chain_check_failed';
export interface ApiErrorBody { error: ErrorCode; message: string; fields?: FieldErrors; reasons?: BlockedReason[] }

// ---- status and pair --------------------------------------------------------------------------------------
export interface StatusResponse {
  network: Network;
  launches: { open: boolean; reasons: BlockedReason[] };
  trading: { open: boolean; reasons: BlockedReason[] };
  pair: { symbol: 'SOLC'; mint: string; decimals: number };
  /** Burn engine: whether it is switched on, and the wallet anyone can check on Solana. */
  burn: { on: boolean; wallet: string | null; launchTable: string | null; creatorBps: number; burnBps: number };
}
export interface PairResponse {
  symbol: 'SOLC'; mint: string; decimals: number; tokenProgram: string; pool: string;
  /** Whether Pump accepts SOLC as a pair right now, read from the chain. */
  eligible: boolean; reason: string | null;
  /** 'pump_coin': admitted as a graduated Pump coin. 'listed': Pump has put it on its own pair list. */
  admittedAs: 'pump_coin' | 'listed' | null;
  priceSol: number | null; priceUsd: number | null; supply: TokenAmount;
  /** What a coin launched right now would look like. Moves with SOLC's price. */
  newCoin: { startMarketCapSolc: number; startMarketCapUsd: number | null; raiseToGraduateSolc: number } | null;
  updatedAt: string;
}

// ---- launch ------------------------------------------------------------------------------------------------
export interface PrepareRequest { wallet: string; token: TokenInput; image: string /* data:image/png;base64,... */; kind?: LaunchKind }
export interface PrepareResponse { launchId: string /* secret: keep in this browser only */; token: TokenInput; metadataUri: string; imageUrl: string; expiresAt: string }
export interface DevBuyRequest { currency: Currency; amount: string /* base units */; slippageBps?: number }
export interface BuildRequest { launchId: string; mint: string; devBuy?: DevBuyRequest }
export interface FeeLine { label: string; amount: Amount; note: string }
export interface BuildResponse {
  transaction: string /* base64, unsigned v0 */; mint: string; fees: FeeLine[]; total: Amount; lastValidBlockHeight: number;
  /** Optional first buy: a second transaction, signed together with the launch and sent once the coin is live. */
  devBuy: TradeBuildResponse | null;
  /** What the launch permanently writes to Pump's fee split. */
  split: { creatorBps: number; burnBps: number; burnWallet: string; launchTable: string };
}
export interface SubmitRequest { launchId: string; transaction: string /* base64, fully signed */ }
export type LaunchState = 'prepared' | 'built' | 'submitted' | 'confirmed' | 'verified' | 'expired' | 'failed';
export type NextAction = 'build_and_sign' | 'wait' | 'done' | 'start_over';
export interface LaunchProgress {
  state: LaunchState; nextAction: NextAction; message: string; mint: string | null; signature: string | null;
  /** When true a rebuild must reuse the same coin address. */
  mintLocked: boolean; pumpUrl: string | null; verifiedAt: string | null;
}

// ---- trading -------------------------------------------------------------------------------------------------
export interface QuoteResponse {
  mint: string; side: Side; currency: Currency; venue: Venue; route: string[] /* e.g. ["SOL","SOLC","ABC"] */;
  amountIn: TokenAmount; amountOut: TokenAmount; minOut: TokenAmount; slippageBps: number;
  /** Pump's own fees on this route. ClassicPad adds none. */
  fees: { protocolBps: number; creatorBps: number; lpBps: number; totalPct: number };
  priceImpactPct: number;
  /** True when this buy finishes the bonding curve. Trading then pauses until Pump migrates the coin to PumpSwap. */
  completesCurve: boolean;
}
export interface TradeRequest { wallet: string; mint: string; side: Side; currency: Currency; amount: string /* base units of what is spent */; slippageBps?: number }
/** Identifies a built trade. Send it back unchanged with the signed transaction. */
export interface TradeTerms { wallet: string; mint: string; side: Side; currency: Currency; venue: Venue; amountIn: string; minOut: string }
export interface TradeBuildResponse { transaction: string; terms: TradeTerms; quote: QuoteResponse; lastValidBlockHeight: number }
export interface TradeSendRequest { transaction: string /* base64, signed */; terms: TradeTerms }
export interface TradeStatusResponse { signature: string; status: 'pending' | 'confirmed' | 'finalized' | 'failed'; reason: string | null; explorerUrl: string }

// ---- discovery -------------------------------------------------------------------------------------------------
/** live: on the bonding curve. migrating: curve sold out, PumpSwap pool not created yet. graduated: trading on PumpSwap. */
export type TokenStatus = 'live' | 'migrating' | 'graduated';
export interface MarketView {
  status: TokenStatus | null; priceSolc: number | null; priceUsd: number | null; marketCapSolc: number | null; marketCapUsd: number | null;
  volume1hUsd: number | null; volume24hUsd: number | null; priceChange24hPct: number | null; bondingProgressPct: number | null; liquiditySolc: number | null;
}
export interface TokenView {
  mint: string; kind: LaunchKind; name: string; ticker: string; description: string; imageUrl: string; website: string | null; x: string | null; telegram: string | null;
  creatorWallet: string; createdAt: string; launchSignature: string; pumpUrl: string; chartUrl: string;
  pair: { symbol: 'SOLC'; mint: string }; poolAddress: string | null;
  /** null means "not known right now"; never show it as zero. */
  /** Set only after the coin's split was read back from Solana. `burned` counts finalized burns. */
  burn: { burnBps: number; verifiedAt: string; burned: TokenAmount } | null;
  market: MarketView & { updatedAt: string | null };
}
export type TokenSort = 'newest' | 'trending' | 'market_cap' | 'volume';
export type TokenFilter = 'all' | 'live' | 'graduated';
export interface TokenListResponse { tokens: TokenView[]; total: number; limit: number; offset: number; updatedAt: string }

// ---- burns -------------------------------------------------------------------------------------------------------
export interface BurnStats {
  wallet: string | null; engineOn: boolean; lastRunAt: string | null; lastBurnAt: string | null;
  /** Creator fees the burn wallet received. SOL is only ever received from coins paired with SOL. */
  fees: { solc: TokenAmount; sol: TokenAmount };
  bought: TokenAmount; burnedDirect: TokenAmount; burned: TokenAmount; burnCount: number; participants: number; volume24hUsd: number | null;
  /** Not burned yet: still at Pump, or already in the burn wallet. */
  pending: { solc: TokenAmount; sol: TokenAmount };
  supply: TokenAmount | null; priceUsd: number | null; updatedAt: string;
}
export interface BurnEntry { kind: 'fee' | 'swap' | 'burn'; status: 'pending' | 'confirmed'; signature: string; explorerUrl: string; amount: TokenAmount; bought: TokenAmount | null; coin: { mint: string; ticker: string } | null; at: string }
export interface BurnHistoryResponse { items: BurnEntry[]; total: number; limit: number; offset: number }
