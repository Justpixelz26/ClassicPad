// Typed access to the cp_* database functions. One transport in production (Supabase REST), another in tests (direct Postgres).
import type { LaunchKind, LaunchState, MarketView } from '../shared/api-types.js';
import type { Env } from './env.js';

export type Call = (fn: string, args: Record<string, unknown>) => Promise<any>;
export class DbError extends Error { constructor(message: string, public code?: string) { super(message); } }
export interface Launch {
  id: string; launch_hash: string; kind: LaunchKind; network: string; creator_wallet: string; name: string; ticker: string; description: string;
  website: string | null; x: string | null; telegram: string | null; image_url: string; metadata_uri: string;
  state: LaunchState; mint: string | null; message_hash: string | null; last_valid_block_height: number | null; signature: string | null; signed_tx: string | null; fail_reason: string | null;
  expires_at: string; created_at: string; first_submitted_at: string | null; verified_at: string | null; launched_at: string | null; market: MarketView | null; market_at: string | null;
}
export type TokenRow = Launch;

export class Db {
  constructor(private call: Call) {}
  rate(key: string, capacity: number, refill: number): Promise<boolean> { return this.call('cp_rate', { p_key: key, p_capacity: capacity, p_refill: refill }); }
  kvGet<T>(key: string): Promise<T | null> { return this.call('cp_kv_get', { p_key: key }); }
  kvSet(key: string, value: unknown): Promise<void> { return this.call('cp_kv_set', { p_key: key, p_value: value }); }
  lease(key: string, seconds: number): Promise<boolean> { return this.call('cp_lease', { p_key: key, p_seconds: seconds }); }
  assetPut(id: string, type: string, body: Uint8Array): Promise<void> { return this.call('cp_asset_put', { p_id: id, p_type: type, p_b64: Buffer.from(body).toString('base64') }); }
  assetGet(id: string): Promise<{ type: string; b64: string } | null> { return this.call('cp_asset_get', { p_id: id }); }
  launchInsert(row: Partial<Launch>): Promise<Launch> { return this.call('cp_launch_insert', { p_row: row }); }
  launchGet(by: 'hash' | 'mint' | 'signature', val: string): Promise<Launch | null> { return this.call('cp_launch_get', { p_by: by, p_val: val }); }
  launchMove(id: string, from: LaunchState[], patch: Partial<Launch>, signature: string | null = null): Promise<Launch | null> { return this.call('cp_launch_move', { p_id: id, p_from: from, p_patch: patch, p_signature: signature }); }
  launchesOpen(limit: number): Promise<Launch[]> { return this.call('cp_launch_open', { p_limit: limit }); }
  tokensDue(limit: number): Promise<TokenRow[]> { return this.call('cp_tokens_due', { p_limit: limit }); }
  async tokensUpdate(rows: { mint: string; market: MarketView }[]): Promise<void> { if (rows.length) await this.call('cp_tokens_update', { p_rows: rows }); }
  tokens(o: { mint?: string | null; search?: string | null; sort: string; filter?: string; limit: number; offset: number }): Promise<{ total: number; tokens: TokenRow[] }> { return this.call('cp_tokens', { p_mint: o.mint ?? null, p_search: o.search ?? null, p_sort: o.sort, p_filter: o.filter ?? 'all', p_limit: o.limit, p_offset: o.offset }); }
  audit(actor: string, action: string, detail: unknown): Promise<void> { return this.call('cp_audit', { p_actor: actor, p_action: action, p_detail: detail }); }
}

export function supabaseCall(env: Pick<Env, 'supabaseUrl' | 'supabaseKey' | 'dbSecret'>): Call {
  return async (fn, args) => {
    const r = await fetch(`${env.supabaseUrl}/rest/v1/rpc/${fn}`, {
      method: 'POST', headers: { apikey: env.supabaseKey!, Authorization: `Bearer ${env.supabaseKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_secret: env.dbSecret, ...args }), signal: AbortSignal.timeout(10_000),
    });
    const t = await r.text();
    if (!r.ok) { let code: string | undefined; let msg = ''; try { const j = JSON.parse(t); code = j.code; msg = j.message; } catch { /* not JSON */ } throw new DbError(`${fn} http ${r.status}: ${String(msg).slice(0, 160)}`, code); }
    return t ? JSON.parse(t) : null;
  };
}
