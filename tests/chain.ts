// Local fork of Solana mainnet (Surfpool): the real Pump and PumpSwap programs and the real SOLC, with free pretend SOL.
// It only ever reads from mainnet. Nothing is sent there.
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Connection, Keypair, PublicKey, TransactionMessage, VersionedTransaction, type TransactionInstruction } from '@solana/web3.js';
import { createHandler, type MakeDeps } from '../server/router';
import type { Env } from '../server/env';
const require = createRequire(import.meta.url);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startChain() {
  const { Surfnet } = require('@solana/surfpool');
  const net = Surfnet.startWithConfig({ remoteRpcUrl: process.env.FORK_RPC_URL ?? 'https://api.mainnet-beta.solana.com', offline: false, blockProductionMode: 'clock', slotTimeMs: 200 });
  const conn = new Connection(net.rpcUrl, 'confirmed');
  const fund = (k: PublicKey | string, sol: number) => net.fundSol(typeof k === 'string' ? k : k.toBase58(), Math.round(sol * 1e9));
  async function send(ixs: TransactionInstruction[], signers: Keypair[]): Promise<string> {
    const { blockhash } = await conn.getLatestBlockhash();
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: signers[0].publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message()); tx.sign(signers);
    const sig = await conn.sendTransaction(tx); await finalized(sig); return sig;
  }
  async function finalized(sig: string) { for (let i = 0; i < 200; i++) { const s = (await conn.getSignatureStatuses([sig])).value[0]; if (s?.err) throw new Error(JSON.stringify(s.err)); if (s?.confirmationStatus === 'finalized') return; await sleep(150); } throw new Error('not finalized'); }
  const payer = Keypair.generate(); fund(payer.publicKey, 100); await sleep(1500);
  return { net, url: net.rpcUrl as string, conn, fund, send, finalized, payer, stop: () => net.stop() };
}
export type TestChain = Awaited<ReturnType<typeof startChain>>;

/** Serves the production handler over real HTTP, shaped the way Vercel shapes requests. */
export async function serve(makeDeps: MakeDeps, env: () => Env): Promise<{ url: string; server: Server }> {
  const handler = createHandler(makeDeps, env);
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c)).on('end', () => {
      const u = new URL(req.url!, 'http://x'); const raw = Buffer.concat(chunks).toString('utf8');
      Object.assign(req, { query: Object.fromEntries(u.searchParams) });
      Object.defineProperty(req, 'body', { configurable: true, get() { if (!raw) return undefined; try { return JSON.parse(raw); } catch { throw new Error('Invalid JSON'); } } });
      Object.assign(res, { status(n: number) { res.statusCode = n; return res; } });
      void handler(req as never, res as never);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}
