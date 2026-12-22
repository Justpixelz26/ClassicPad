import { createPublicKey, verify as edVerify } from 'node:crypto';
import type { VersionedTransaction } from '@solana/web3.js';
/** True only when every required signature is present and genuinely signs this exact message. */
export function signaturesValid(tx: VersionedTransaction): boolean {
  const msg = Buffer.from(tx.message.serialize()); const n = tx.message.header.numRequiredSignatures;
  if (tx.signatures.length !== n) return false;
  return tx.signatures.every((sig, i) => {
    try { return edVerify(null, msg, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(tx.message.staticAccountKeys[i].toBytes()).toString('base64url') }, format: 'jwk' }), Buffer.from(sig)); } catch { return false; }
  });
}
