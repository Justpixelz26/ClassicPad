// Server-only configuration. Nothing here is sent to a browser except what /api/status lists.
import type { BlockedReason, Network } from '../shared/api-types.js';

export interface Env {
  network: Network;
  /** Where this backend is publicly reachable. Written permanently into every coin's metadata link. */
  apiUrl: string | null;
  siteUrl: string | null; rpcUrl: string | null;
  supabaseUrl: string | null; supabaseKey: string | null; dbSecret: string | null;
  launchEnabled: boolean; tradingEnabled: boolean;
  burn: BurnSettings;
  priorityMicroLamports: number; computeUnitLimit: number;
  adminToken: string | null; cronSecret: string | null; allowedOrigins: string[];
}
/** SOLC amounts have 6 decimals, SOL amounts 9. */
export interface BurnSettings { enabled: boolean; minSolc: bigint; minLamports: bigint; reserveLamports: bigint; maxImpactBps: number; slippageBps: number; intervalMs: number; runMs: number }
const int = (v: string | undefined, dflt: number, min: number, max: number) => { const n = Number(v); return v && Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : dflt; };
const strong = (v: string | undefined) => (v && v.length >= 32 ? v : null); // short secrets are treated as missing
const https = (v: string | undefined) => { const t = v?.trim().replace(/\/+$/, '') ?? ''; return /^https:\/\/[a-z0-9.-]+$/i.test(t) ? t : null; };

export function readEnv(e: Record<string, string | undefined> = process.env): Env {
  const siteUrl = https(e.SITE_URL);
  return {
    // SOLC exists only on mainnet, so there is no devnet mode. "localnet" is for tests against a local fork.
    network: e.SOLANA_NETWORK === 'localnet' && !e.VERCEL ? 'localnet' : 'mainnet-beta',
    apiUrl: https(e.PUBLIC_API_URL), siteUrl, rpcUrl: e.SOLANA_RPC_URL || null,
    supabaseUrl: e.SUPABASE_URL?.replace(/\/+$/, '') || null, supabaseKey: e.SUPABASE_PUBLISHABLE_KEY || null, dbSecret: strong(e.DB_SECRET),
    launchEnabled: e.LAUNCH_ENABLED === 'true', tradingEnabled: e.TRADING_ENABLED === 'true',
    priorityMicroLamports: int(e.PRIORITY_FEE_MICROLAMPORTS, 0, 0, 5_000_000), computeUnitLimit: int(e.LAUNCH_COMPUTE_UNIT_LIMIT, 600_000, 200_000, 800_000),
    burn: {
      enabled: e.BURN_ENABLED === 'true', minSolc: BigInt(int(e.BURN_MIN_SOLC, 250, 1, 1e9)) * 1_000_000n, minLamports: BigInt(int(e.BURN_MIN_SOL_MILLI, 50, 1, 1e6)) * 1_000_000n, reserveLamports: BigInt(int(e.BURN_SOL_RESERVE_MILLI, 20, 5, 1e6)) * 1_000_000n,
      maxImpactBps: int(e.BURN_MAX_IMPACT_BPS, 200, 10, 1000), slippageBps: int(e.BURN_SLIPPAGE_BPS, 150, 10, 1000), intervalMs: int(e.BURN_INTERVAL_MINUTES, 10, 1, 1440) * 60_000, runMs: 42_000,
    },
    adminToken: strong(e.ADMIN_API_TOKEN), cronSecret: strong(e.CRON_SECRET),
    allowedOrigins: [...new Set([siteUrl, ...(e.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, ''))].filter((s): s is string => !!s))],
  };
}
/** Everything that can be decided from configuration alone. Chain checks are added in readiness.ts. */
export function configProblems(env: Env): BlockedReason[] {
  const r: BlockedReason[] = [];
  if (!env.supabaseUrl || !env.supabaseKey || !env.dbSecret) r.push('no_database');
  if (!env.rpcUrl) r.push('no_rpc');
  if (!env.apiUrl) r.push('no_api_url');
  return r;
}
