// The one pair ClassicPad launches and trades against. Pinned in code on purpose: neither an environment variable nor the
// API can point the launchpad at a different token.
export const BRAND = { name: 'ClassicPad', ticker: 'CPAD', domain: 'classicpad.io', tagline: 'Every launch supports the original.' } as const;

export const SOLC_MINT = '9Dhqtqn6CbMobNBcEZVDD6MUNJjsxdx4RNrtKWAUSoLC';
export const SOLC_DECIMALS = 6;
export const SOL_DECIMALS = 9;
export const COIN_DECIMALS = 6;

/** What a trader pays with on a buy and receives on a sell. Coins are always paired with SOLC; SOL is routed through SOLC in one instruction. */
export type Currency = 'SOL' | 'SOLC';
export type Side = 'buy' | 'sell';
/** Where a coin trades: its Pump bonding curve, or its PumpSwap pool after graduation. */
export type Venue = 'curve' | 'pool';
export const currencyDecimals = (c: Currency) => (c === 'SOL' ? SOL_DECIMALS : SOLC_DECIMALS);
