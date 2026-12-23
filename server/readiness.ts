// Decides whether launches and trades may be offered. Fails closed: any doubt about the chain or the pair blocks both.
import type { BlockedReason, StatusResponse } from '../shared/api-types.js';
import { SOLC_DECIMALS, SOLC_MINT } from '../shared/pair.js';
import { BURN_SHARE_BPS, CREATOR_SHARE_BPS, PUMP_AMM_PROGRAM_ID, PUMP_FEE_PROGRAM_ID, PUMP_PROGRAM_ID } from '../shared/pump.js';
import { pairProblem, snapshot } from './chain.js';
import { burnWallet, type BurnWallet } from './burnwallet.js';
import { tableProblem } from './burn.js';
import type { Deps } from './launch.js';
import type { Db } from './db.js';
import { configProblems, type Env } from './env.js';
import type { Rpc } from './rpc.js';

const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
export async function chainProblems(env: Env, rpc: Rpc): Promise<string[]> {
  const [genesis, programs, snap] = await Promise.all([rpc.getGenesisHash(), rpc.getAccounts([PUMP_PROGRAM_ID, PUMP_FEE_PROGRAM_ID, PUMP_AMM_PROGRAM_ID]), snapshot(rpc)]);
  const out: string[] = [];
  if (env.network === 'mainnet-beta' && genesis !== MAINNET_GENESIS) out.push('The RPC endpoint is not on Solana mainnet.');
  ['Pump', 'Pump fee', 'PumpSwap'].forEach((n, i) => { if (!programs[i]?.executable) out.push(`${n} program is missing on this network.`); });
  const pair = pairProblem(snap.solc); if (pair) out.push(pair);
  return out;
}
let cache: { key: string; at: number; problems: string[] } | null = null;
export const clearReadinessCache = () => { cache = null; };
/** Shared problems first, then the two switches, so trading can stay open while launches are paused and the other way round. */
export async function readiness(env: Env, db: Db | null, rpc: Rpc | null): Promise<{ launches: BlockedReason[]; trading: BlockedReason[]; details: string[]; burn: BurnWallet | null }> {
  const shared = configProblems(env); let paused = false; let details: string[] = []; let burn: BurnWallet | null = null;
  if (db && !shared.includes('no_database')) { try { paused = (await db.kvGet<boolean>('launch_paused')) === true; burn = await burnWallet(db); } catch { shared.push('no_database'); } }
  if (rpc && !shared.includes('no_rpc')) {
    const key = `${env.network}|${env.rpcUrl}|${burn?.table ?? ''}`;
    if (cache?.key !== key || Date.now() - cache.at > 60_000) {
      const problems = await chainProblems(env, rpc).catch(() => ['The Solana network could not be reached.']);
      if (burn?.table) { const t = await tableProblem({ rpc } as Deps, burn.table).catch(() => 'The launch table could not be read.'); if (t) problems.push(t); }
      cache = { key, at: Date.now() - (problems.length ? 50_000 : 0), problems }; // re-check failures after 10 s
    }
    details = cache.problems;
    if (details.length) { shared.push('chain_check_failed'); console.error('[readiness]', details.join(' ')); }
  }
  return { launches: [...(env.launchEnabled ? [] : ['launch_disabled' as const]), ...(paused ? ['launch_paused' as const] : []), ...(burn?.table ? [] : ['no_burn_wallet' as const]), ...shared], trading: [...(env.tradingEnabled ? [] : ['trading_disabled' as const]), ...shared], details, burn };
}
export const statusBody = (env: Env, r: { launches: BlockedReason[]; trading: BlockedReason[]; burn: BurnWallet | null }): StatusResponse => ({
  burn: { on: env.burn.enabled, wallet: r.burn?.address ?? null, launchTable: r.burn?.table ?? null, creatorBps: CREATOR_SHARE_BPS, burnBps: BURN_SHARE_BPS },
  network: env.network, launches: { open: !r.launches.length, reasons: r.launches }, trading: { open: !r.trading.length, reasons: r.trading }, pair: { symbol: 'SOLC', mint: SOLC_MINT, decimals: SOLC_DECIMALS },
});
