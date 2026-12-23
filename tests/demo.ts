// The whole product on this computer with SAMPLE data: real API and database, pretend chain. For looking at the site, never for deployment.
//   npm run demo          (then: npm run dev)          EMPTY=1 shows it before the first launch
import { Keypair, VersionedTransaction } from '@solana/web3.js';
import { base58Encode } from '../shared/encoding';
import { createHash, randomBytes } from 'node:crypto';
import { burnWallet, createBurnWallet } from '../server/burnwallet';
import type { Deps } from '../server/launch';
import * as P from '../shared/pump';
import { startPg } from './pg'; import { fakeChain, key, png, splitAccount, tableAccount, testEnv } from './fixtures';
import { createHandler } from '../server/router'; import { createServer } from 'node:http';
const db = await startPg(); const env = testEnv({ dbSecret: 'd'.repeat(40), apiUrl: 'https://classicpad.io' }); const chain = fakeChain(); const d = { env, db: db.db, rpc: chain.rpc } as Deps;
const burn = (await createBurnWallet(db.db, env)).address; const table = key(); await db.db.burnTable(table); await burnWallet(db.db, true); chain.m.set(table, tableAccount());
if (!process.env.EMPTY) {
  const names: [string, string, number][] = [['Sample Pine', 'PINE', 61], ['Sample Granite', 'GRNT', 34], ['Sample Lake', 'LAKE', 12], ['Sample Summit', 'SMMT', 100], ['Sample Seal', 'SEALS', 4]]; const day = 86400e3;
  for (const [i, [name, ticker, pc]] of names.entries()) {
    const mint = key(); const l = await db.db.launchInsert({ launch_hash: createHash('sha256').update(randomBytes(9)).digest('hex'), kind: 'community', network: 'localnet', creator_wallet: key(), name, ticker, description: 'Sample data for previewing the site.', image_url: `/sample-${i}.png`, metadata_uri: `https://x/${mint}`, expires_at: new Date(Date.now() + 1e6).toISOString() });
    await db.db.launchMove(l.id, ['prepared'], { state: 'built', mint }); await db.db.launchMove(l.id, ['built'], { state: 'submitted', signature: key() + mint.slice(0, 44) }); await db.db.launchMove(l.id, ['submitted'], { state: 'verified', verified_at: new Date().toISOString(), launched_at: new Date(Date.now() - (i + 0.2) * day * 0.7).toISOString() });
    chain.addCoin(mint, pc === 100 ? { pool: [206_900_000_000_000n, 9_000_000_000_000n] } : { sold: (793_100_000_000_000n * BigInt(pc)) / 100n }); chain.m.set(P.sharingConfigAddress(mint), splitAccount(mint, [[key(), 5000], [burn, 5000]]));
    await db.db.participantAdd({ mint, name, ticker, source: 'classicpad', currency: 'SOLC', burn_bps: 5000 }); await db.db.participantsPending([{ mint, pending: String(3_100_000 * (i + 2)) }]);
    for (let k = 0; k < 3; k++) {
      const at = new Date(Date.now() - (i * 5 + k * 3 + 1) * 3600e3).toISOString(); const amount = String(Math.round(1e6 * (180 + pc * 9.31 + k * 77.7) * (pc === 100 ? 6 : 1))); await db.db.receiptsAdd([{ signature: key() + key(), mint, currency: 'SOLC', amount, slot: 1, at }]);
      const r = await db.db.engineReady('burn'); const t = await db.db.engineBegin({ kind: 'burn', signature: key() + key(), signed_tx: '', last_valid_block_height: 1, amount_in: r.amount, receipts: r.receipts, swaps: r.swaps }); await db.db.engineFinish(t.id, true, null, new Date(Date.parse(at) + 40e3).toISOString(), null);
    }
  }
}
// Whatever is signed "lands" at once, so launching and trading can be tried end to end.
const seen = new Map<string, unknown>(); chain.rpc.getSignatureStatus = async (s) => (seen.has(s) ? { err: null, confirmationStatus: 'finalized' } : null); chain.rpc.getTransaction = async (s) => (seen.get(s) as never) ?? null;
chain.rpc.send = async (b64) => { const v = VersionedTransaction.deserialize(Buffer.from(b64, 'base64')); const sig = base58Encode(v.signatures[0]); const me = v.message.staticAccountKeys[0].toBase58(); if (v.message.header.numRequiredSignatures === 2) { const mint = v.message.staticAccountKeys[1].toBase58(); chain.addCoin(mint, { creator: P.sharingConfigAddress(mint) }); chain.m.set(P.sharingConfigAddress(mint), splitAccount(mint, [[me, 5000], [burn, 5000]])); } seen.set(sig, { slot: 1, blockTime: Math.floor(Date.now() / 1000), transaction: [b64, 'base64'], meta: { err: null, fee: 1, preBalances: [], postBalances: [] } }); return sig; };
if (process.env.WALLET) { chain.wallets.set(process.env.WALLET, 10e9); }
const handler = createHandler(() => d, () => env); void png; void Keypair;
createServer((req, res) => { const ch: Buffer[] = []; req.on('data', (c) => ch.push(c)).on('end', () => { const u = new URL(req.url!, 'http://x'); const raw = Buffer.concat(ch).toString(); delete req.headers.origin; Object.assign(req, { query: Object.fromEntries(u.searchParams) }); Object.defineProperty(req, 'body', { get: () => (raw ? JSON.parse(raw) : undefined) }); Object.assign(res, { status(n: number) { res.statusCode = n; return res; } }); void handler(req as never, res as never); }); }).listen(8787, () => console.log('sample API on 8787'));
