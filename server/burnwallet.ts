// The wallet that burns SOLC. Its key is made here, on the server, and stored encrypted: the database holds only the
// sealed key, and the password for it is derived from DB_SECRET, which exists only in the server's settings. Neither
// place alone can open it. It is never logged, returned by an endpoint or sent to a browser.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { Keypair } from '@solana/web3.js';
import type { Db } from './db.js';
import type { Env } from './env.js';

const sealKey = (env: Env) => Buffer.from(hkdfSync('sha256', env.dbSecret!, 'classicpad', 'burn wallet v1', 32));
export function seal(env: Env, secret: Uint8Array): string { const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', sealKey(env), iv); const body = Buffer.concat([c.update(secret), c.final()]); return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64'); }
export function unseal(env: Env, sealed: string): Uint8Array { const b = Buffer.from(sealed, 'base64'); const d = createDecipheriv('aes-256-gcm', sealKey(env), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return new Uint8Array(Buffer.concat([d.update(b.subarray(28)), d.final()])); }

export interface BurnWallet { address: string; table: string | null }
const cache = new WeakMap<Db, { at: number; value: BurnWallet }>();
/** Public facts only. Null until the wallet has been created. */
export async function burnWallet(db: Db, fresh = false): Promise<BurnWallet | null> {
  const hit = cache.get(db); if (hit && !fresh && hit.value.table) return hit.value;
  const r = await db.burnWallet(); if (!r) return null;
  const value = { address: r.address, table: r.launch_table }; cache.set(db, { at: Date.now(), value }); return value;
}
export async function createBurnWallet(db: Db, env: Env): Promise<BurnWallet> {
  const existing = await burnWallet(db, true); if (existing) return existing;
  const kp = Keypair.generate(); const sealed = seal(env, kp.secretKey);
  if (!Keypair.fromSecretKey(unseal(env, sealed)).publicKey.equals(kp.publicKey)) throw new Error('burn wallet self-test failed');
  await db.burnWalletInit(kp.publicKey.toBase58(), sealed);
  return (await burnWallet(db, true))!;
}
export async function burnSigner(db: Db, env: Env): Promise<Keypair | null> {
  const r = await db.burnWallet(); if (!r) return null;
  const kp = Keypair.fromSecretKey(unseal(env, r.sealed));
  if (kp.publicKey.toBase58() !== r.address) throw new Error('burn wallet key does not match its address');
  return kp;
}
