// Loads the official Pump SDK and turns our raw account data into what it expects.
import { createRequire } from 'node:module';
import { AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction, type AccountInfo, type TransactionInstruction } from '@solana/web3.js';
import type { Account } from './rpc.js';

const require = createRequire(import.meta.url);
// The SDK's ESM build fails under Node ("Named export 'BN' not found"), so its CommonJS build is loaded.
let core: typeof import('@pump-fun/pump-sdk') | null = null; let swap: typeof import('@pump-fun/pump-sdk/swap') | null = null;
export const sdk = () => (core ??= require('@pump-fun/pump-sdk') as typeof import('@pump-fun/pump-sdk'));
export const amm = () => (swap ??= require('@pump-fun/pump-sdk/swap') as typeof import('@pump-fun/pump-sdk/swap'));
export const BN = require('bn.js') as typeof import('bn.js');
export type Big = InstanceType<typeof BN>;
export const bn = (v: bigint): Big => new BN(v.toString());
export const big = (v: Big): bigint => BigInt(v.toString());
export const info = (a: Account): AccountInfo<Buffer> => ({ data: Buffer.from(a.data), owner: new PublicKey(a.owner), lamports: a.lamports, executable: a.executable, rentEpoch: 0 });

export function compile(payer: string, blockhash: string, ixs: TransactionInstruction[], o: { units: number; microLamports: number; table?: { address: string; entries: readonly string[] } }): VersionedTransaction {
  const budget = [ComputeBudgetProgram.setComputeUnitLimit({ units: o.units }), ...(o.microLamports > 0 ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: o.microLamports })] : [])];
  return new VersionedTransaction(new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: blockhash, instructions: [...budget, ...ixs] }).compileToV0Message(o.table ? [new AddressLookupTableAccount({ key: new PublicKey(o.table.address), state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: o.table.entries.map((a) => new PublicKey(a)) } })] : []));
}
