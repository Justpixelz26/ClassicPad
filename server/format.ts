import type { Amount, TokenAmount } from '../shared/api-types.js';
import { LAMPORTS_PER_SOL } from '../shared/pump.js';
export function amount(l: bigint | number): Amount { const v = BigInt(l); return { lamports: v.toString(), sol: Number(v) / LAMPORTS_PER_SOL }; }
export const tokenAmountOf = (raw: bigint, decimals: number, symbol: string): TokenAmount => ({ raw: raw.toString(), ui: Number(raw) / 10 ** decimals, symbol });
export const explorerTx = (sig: string) => `https://solscan.io/tx/${sig}`;
