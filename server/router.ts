// One function serves every /api route. Each route declares its method, rate limit, body size and who may call it.
import { timingSafeEqual, createHash } from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isPubkey } from '../shared/input.js';
import type { BurnStats, TokenFilter, TokenSort } from '../shared/api-types.js';
import { registerCoin, runBurn, setupOnChain } from './burn.js';
import { burnWallet, createBurnWallet } from './burnwallet.js';
import { Db, supabaseCall } from './db.js';
import { readEnv, type Env } from './env.js';
import { ApiError } from './errors.js';
import { advance, build, findLaunch, prepare, progressOf, recover, submit, type Deps } from './launch.js';
import { snapshot } from './chain.js';
import { SOLC_DECIMALS } from '../shared/pair.js';
import { tokenAmountOf } from './format.js';
import { fetchJson, pairView, refreshMarkets, refreshStalest, solcUsd } from './market.js';
import { readiness, statusBody } from './readiness.js';
import { JsonRpc, RpcFailure } from './rpc.js';
import { buildTrade, getQuote, sendTrade, tradeStatus } from './trade.js';
import { burnEntry, solAmount, solcAmount, tokenView } from './views.js';

interface Bucket { name: string; capacity: number; refill: number }
const B = {
  read: { name: 'read', capacity: 90, refill: 1.5 }, launch: { name: 'launch', capacity: 10, refill: 0.1 }, progress: { name: 'progress', capacity: 40, refill: 0.5 },
  quote: { name: 'quote', capacity: 60, refill: 2 }, trade: { name: 'trade', capacity: 30, refill: 0.5 }, admin: { name: 'admin', capacity: 20, refill: 0.2 },
} satisfies Record<string, Bucket>;

interface Ctx { req: VercelRequest; env: Env; deps: Deps; body: any; query: Record<string, string>; param: string; admin: boolean }
interface Reply { status?: number; body: unknown; cache?: string; raw?: { type: string; data: Buffer } }
interface Route { method: 'GET' | 'POST'; path: RegExp; bucket: Bucket | null; auth?: 'admin' | 'cron'; maxBody?: number; needs?: 'db' | 'chain'; run(c: Ctx): Promise<Reply> }

const tokenMatches = (req: VercelRequest, want: string | null): boolean => {
  const got = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
  if (!want || !got) return false;
  const h = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(h(got), h(want));
};
/** The live server makes its burn wallet itself the first time it runs, so nobody ever handles the key. The database keeps only the first one. */
let walletChecked = false;
export async function firstWallet(db: Db, env: Env, live = process.env.VERCEL_ENV === 'production') { if (walletChecked || !live || !env.supabaseUrl || !env.supabaseKey || !env.dbSecret) return; try { if (!(await burnWallet(db, true))) { const w = await createBurnWallet(db, env); await db.audit('server', 'burn:wallet', { address: w.address }); } walletChecked = true; } catch (e) { console.error('[burn wallet]', e instanceof Error ? e.message : e); } }
/** The database's own schedule proves itself with a one-time ticket (see migration 0003). */
const ticketValid = async (req: VercelRequest, db: Db, path: string) => { const t = String(req.headers['x-cron-ticket'] ?? ''); return /^[0-9a-f]{64}$/.test(t) && db.ticketUse(t, path.replace(/^cron\//, '')).catch(() => false); };
async function requireOpen(c: Ctx, what: 'launches' | 'trading') {
  const reasons = (await readiness(c.env, c.deps.db, c.deps.rpc))[what];
  if (reasons.length) throw new ApiError(503, what === 'launches' ? 'launches_closed' : 'trading_closed', what === 'launches' ? 'Launches are not open right now.' : 'Trading is not open right now.', { reasons });
}
const clamp = (v: string | undefined, d: number, min: number, max: number) => { const n = Number.parseInt(v ?? '', 10); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : d; };

export const ROUTES: Route[] = [
  { method: 'GET', path: /^status$/, bucket: B.read, async run(c) { await firstWallet(c.deps.db, c.env); return { body: statusBody(c.env, await readiness(c.env, c.env.dbSecret ? c.deps.db : null, c.env.rpcUrl ? c.deps.rpc : null)), cache: 'public, s-maxage=10' }; } },
  { method: 'GET', path: /^pair$/, bucket: B.read, needs: 'chain', async run(c) { return { body: await pairView(c.deps), cache: 'public, s-maxage=10, stale-while-revalidate=30' }; } },
  // ---- launch
  { method: 'POST', path: /^launch\/prepare$/, bucket: B.launch, maxBody: 1_500_000, needs: 'chain', async run(c) { await requireOpen(c, 'launches'); return { body: await prepare(c.deps, c.body, c.admin) }; } },
  { method: 'POST', path: /^launch\/build$/, bucket: B.launch, needs: 'chain', async run(c) { await requireOpen(c, 'launches'); if (c.body.devBuy) await requireOpen(c, 'trading'); return { body: await build(c.deps, c.body) }; } },
  { method: 'POST', path: /^launch\/submit$/, bucket: B.launch, needs: 'chain', async run(c) { await requireOpen(c, 'launches'); return { body: await submit(c.deps, c.body.launchId, c.body.transaction) }; } },
  { method: 'POST', path: /^launch\/progress$/, bucket: B.progress, needs: 'chain', async run(c) { return { body: progressOf(await advance(c.deps, await findLaunch(c.deps, c.body.launchId))) }; } },
  { method: 'POST', path: /^launch\/recover$/, bucket: B.progress, needs: 'chain', async run(c) { return { body: await recover(c.deps, c.body.mint) }; } },
  // ---- trading
  { method: 'GET', path: /^quote$/, bucket: B.quote, needs: 'chain', async run(c) { return { body: await getQuote(c.deps, c.query) }; } },
  { method: 'POST', path: /^trade\/build$/, bucket: B.trade, needs: 'chain', async run(c) { await requireOpen(c, 'trading'); return { body: await buildTrade(c.deps, c.body) }; } },
  { method: 'POST', path: /^trade\/send$/, bucket: B.trade, needs: 'chain', async run(c) { await requireOpen(c, 'trading'); return { body: await sendTrade(c.deps, c.body) }; } },
  { method: 'GET', path: /^trade\/status$/, bucket: B.quote, needs: 'chain', async run(c) { return { body: await tradeStatus(c.deps, c.query.signature) }; } },
  // ---- discovery
  { method: 'GET', path: /^tokens$/, bucket: B.read, needs: 'chain', async run(c) {
    const limit = clamp(c.query.limit, 24, 1, 100); const offset = clamp(c.query.offset, 0, 0, 100_000);
    const sort: TokenSort = (['newest', 'trending', 'market_cap', 'volume'] as const).find((s) => s === c.query.sort) ?? 'newest';
    const filter: TokenFilter = (['all', 'live', 'graduated'] as const).find((s) => s === c.query.filter) ?? 'all';
    await refreshStalest(c.deps).catch((e) => console.error('[market]', (e as Error).message));
    const r = await c.deps.db.tokens({ search: c.query.search?.slice(0, 64), sort, filter, limit, offset });
    await refreshMarkets(c.deps, r.tokens).catch((e) => console.error('[market]', (e as Error).message));
    const burns = await c.deps.db.burnCoins(r.tokens.map((t) => t.mint!));
    return { body: { tokens: r.tokens.map((t) => tokenView(t, burns[t.mint!])), total: r.total, limit, offset, updatedAt: new Date().toISOString() }, cache: 'public, s-maxage=10, stale-while-revalidate=30' };
  } },
  { method: 'GET', path: /^tokens\/([1-9A-HJ-NP-Za-km-z]{32,44})$/, bucket: B.read, needs: 'chain', async run(c) {
    if (!isPubkey(c.param)) throw new ApiError(400, 'bad_request', 'Invalid coin address.');
    const r = await c.deps.db.tokens({ mint: c.param, sort: 'newest', limit: 1, offset: 0 });
    if (!r.tokens[0]) throw new ApiError(404, 'not_found', 'That coin was not launched on ClassicPad.');
    await refreshMarkets(c.deps, r.tokens).catch((e) => console.error('[market]', (e as Error).message));
    return { body: tokenView(r.tokens[0], (await c.deps.db.burnCoins([c.param]))[c.param]), cache: 'public, s-maxage=5, stale-while-revalidate=15' };
  } },
  { method: 'GET', path: /^asset\/([A-Za-z0-9_-]{16,40}\.(?:png|json))$/, bucket: null, needs: 'db', async run(c) {
    const a = await c.deps.db.assetGet(c.param);
    if (!a) throw new ApiError(404, 'not_found', 'Not found.');
    return { body: null, raw: { type: a.type, data: Buffer.from(a.b64, 'base64') }, cache: 'public, max-age=31536000, s-maxage=31536000, immutable' };
  } },
  // ---- burns
  { method: 'GET', path: /^burns$/, bucket: B.read, needs: 'db', async run(c) {
    const [t, wallet, last] = await Promise.all([c.deps.db.burnTotals(), c.deps.db.burnWallet(), c.deps.db.kvGet<{ startedAt?: string }>('last_burn_run')]);
    const chain = c.env.rpcUrl ? await snapshot(c.deps.rpc).catch(() => null) : null; const usd = await solcUsd(c.deps, fetchJson);
    const plus = (a: string, b: string) => (BigInt(a) + BigInt(b)).toString();
    const body: BurnStats = {
      wallet: wallet?.address ?? null, engineOn: c.env.burn.enabled, lastRunAt: last?.startedAt ?? null, lastBurnAt: t.lastBurnAt, fees: { solc: solcAmount(t.feesSolc), sol: solAmount(t.feesSol) }, bought: solcAmount(t.bought), burnedDirect: solcAmount(t.burnedDirect), burned: solcAmount(t.burned),
      burnCount: t.burnCount, participants: t.participants, volume24hUsd: t.volume24hUsd, pending: { solc: solcAmount(plus(t.waitingSolc, t.atPumpSolc)), sol: solAmount(plus(t.waitingSol, t.atPumpSol)) },
      supply: chain ? tokenAmountOf(chain.solc.mint.supply, SOLC_DECIMALS, 'SOLC') : null, priceUsd: usd, updatedAt: new Date().toISOString(),
    };
    return { body, cache: 'public, s-maxage=20, stale-while-revalidate=60' };
  } },
  { method: 'GET', path: /^burns\/history$/, bucket: B.read, needs: 'db', async run(c) {
    const limit = clamp(c.query.limit, 25, 1, 100); const offset = clamp(c.query.offset, 0, 0, 100_000); const r = await c.deps.db.burnHistory(limit, offset);
    return { body: { items: r.items.map(burnEntry), total: r.total, limit, offset }, cache: 'public, s-maxage=20, stale-while-revalidate=60' };
  } },
  // ---- administration
  { method: 'POST', path: /^admin\/burn\/wallet$/, bucket: B.admin, auth: 'admin', needs: 'db', async run(c) { const w = await createBurnWallet(c.deps.db, c.env); await c.deps.db.audit('admin', 'burn:wallet', { address: w.address }); return { body: w }; } },
  { method: 'POST', path: /^admin\/burn\/setup$/, bucket: B.admin, auth: 'admin', needs: 'chain', async run(c) { const r = await setupOnChain(c.deps); await c.deps.db.audit('admin', 'burn:setup', r); return { body: r }; } },
  { method: 'POST', path: /^admin\/burn\/coin$/, bucket: B.admin, auth: 'admin', needs: 'chain', async run(c) {
    if (!isPubkey(c.body.mint) || typeof c.body.name !== 'string' || !/^[A-Z0-9]{2,10}$/.test(c.body.ticker ?? '')) throw new ApiError(400, 'bad_request', 'Send mint, name and ticker.');
    try { const r = await registerCoin(c.deps, c.body.mint, c.body.name.slice(0, 32), c.body.ticker); await c.deps.db.audit('admin', 'burn:coin', r); return { body: r }; } catch (e) { if (e instanceof RpcFailure) throw e; throw new ApiError(409, 'conflict', (e as Error).message); }
  } },
  { method: 'POST', path: /^admin\/burn\/pause$/, bucket: B.admin, auth: 'admin', needs: 'db', async run(c) { if (typeof c.body.paused !== 'boolean') throw new ApiError(400, 'bad_request', 'Send { "paused": true } or { "paused": false }.'); await c.deps.db.kvSet('burn_paused', c.body.paused); await c.deps.db.audit('admin', 'burn:pause', { paused: c.body.paused }); return { body: { paused: c.body.paused } }; } },
  { method: 'GET', path: /^cron\/burn$/, bucket: null, auth: 'cron', needs: 'chain', run: async (c) => ({ body: await runBurn(c.deps) }) },
  { method: 'POST', path: /^admin\/pause$/, bucket: B.admin, auth: 'admin', needs: 'db', async run(c) {
    if (typeof c.body.paused !== 'boolean') throw new ApiError(400, 'bad_request', 'Send { "paused": true } or { "paused": false }.');
    await c.deps.db.kvSet('launch_paused', c.body.paused); await c.deps.db.audit('admin', 'launch:pause', { paused: c.body.paused });
    return { body: { paused: c.body.paused } };
  } },
  { method: 'GET', path: /^admin\/health$/, bucket: B.admin, auth: 'admin', needs: 'chain', async run(c) { return { body: { ...(await readiness(c.env, c.deps.db, c.deps.rpc)), lastCron: await c.deps.db.kvGet('last_cron'), lastBurnRun: await c.deps.db.kvGet('last_burn_run'), burnPaused: await c.deps.db.kvGet('burn_paused') } }; } },
  { method: 'GET', path: /^cron\/run$/, bucket: null, auth: 'cron', needs: 'chain', run: async (c) => ({ body: await runCron(c.deps) }) },
];

/** Every step is independent and safe to repeat; one failing does not stop the others. */
export async function runCron(d: Deps): Promise<Record<string, unknown>> {
  if (!(await d.db.lease('cron', 90))) return { skipped: 'another run is in progress' };
  const deadline = (d.now ?? Date.now)() + 45_000; const out: Record<string, unknown> = { startedAt: new Date().toISOString() };
  const step = async (name: string, f: () => Promise<unknown>) => { if ((d.now ?? Date.now)() > deadline) { out[name] = 'skipped: out of time'; return; } try { out[name] = await f(); } catch (e) { out[name] = { error: (e as Error).message.slice(0, 200) }; console.error(`[cron:${name}]`, (e as Error).message); } };
  await step('launches', async () => { let n = 0; for (const l of await d.db.launchesOpen(25)) { const a = await advance(d, l).catch(() => null); if (a && a.state !== l.state) n++; } return { moved: n }; });
  await step('markets', async () => ({ refreshed: await refreshStalest(d) }));
  await d.db.kvSet('last_cron', out);
  return out;
}

/** The website may live on another domain. Only listed origins (SITE_URL and ALLOWED_ORIGINS) may call from a browser; no cookies are used. */
function cors(req: VercelRequest, res: VercelResponse, env: Env): boolean {
  const origin = req.headers.origin; res.setHeader('Vary', 'Origin');
  if (!origin || !env.allowedOrigins.includes(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); res.setHeader('Access-Control-Expose-Headers', 'Retry-After'); res.setHeader('Access-Control-Max-Age', '600');
  return true;
}
function checkOrigin(req: VercelRequest, env: Env) {
  const origin = req.headers.origin;
  if (req.method === 'GET' || !origin) return;
  let host = ''; try { host = new URL(origin).host; } catch { /* opaque origin */ }
  if (host !== (req.headers['x-forwarded-host'] ?? req.headers.host) && !env.allowedOrigins.includes(origin)) throw new ApiError(403, 'origin', 'Cross-origin request refused.');
}
const clientIp = (req: VercelRequest) => (String(req.headers['x-real-ip'] ?? '').trim() || String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || 'unknown').slice(0, 64);

const memory = new Map<string, { tokens: number; at: number }>();
export function takeMemory(key: string, b: Bucket, now = Date.now()): boolean {
  const cur = memory.get(key) ?? { tokens: b.capacity, at: now };
  const tokens = Math.min(b.capacity, cur.tokens + ((now - cur.at) / 1000) * b.refill);
  if (memory.size > 20_000) memory.clear();
  memory.set(key, { tokens: tokens < 1 ? tokens : tokens - 1, at: now });
  return tokens >= 1;
}
async function limit(db: Db | null, key: string, b: Bucket): Promise<boolean> {
  if (!takeMemory(key, { ...b, capacity: b.capacity * 2 })) return false; // cheap local guard in front of the shared one
  if (!db) return true;
  try { return await db.rate(key, b.capacity, b.refill); } catch { return takeMemory(`fallback:${key}`, b); }
}

export type MakeDeps = (env: Env) => Deps;
const liveDeps: MakeDeps = (env) => ({ env, db: new Db(supabaseCall(env)), rpc: new JsonRpc(env.rpcUrl ?? '') });

export function createHandler(makeDeps: MakeDeps = liveDeps, getEnv: () => Env = () => readEnv()) {
  return async (req: VercelRequest, res: VercelResponse): Promise<void> => {
    const send = (status: number, body: unknown, cache = 'no-store') => { res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', cache); res.status(status).end(JSON.stringify(body)); };
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      const inner = req.query?.__path;
      const path = (url.pathname.replace(/^\/api\/?/, '').replace(/^index$/, '') || (Array.isArray(inner) ? inner.join('/') : inner ?? '')).replace(/\/+$/, '');
      const env = getEnv();
      const allowed = cors(req, res, env);
      if (req.method === 'OPTIONS') { res.status(allowed ? 204 : 403).end(); return; }
      const hits = ROUTES.filter((r) => r.path.test(path));
      const route = hits.find((r) => r.method === (req.method === 'HEAD' ? 'GET' : req.method));
      if (!hits.length) throw new ApiError(404, 'not_found', 'Unknown endpoint.');
      if (!route) { res.setHeader('Allow', hits.map((r) => r.method).join(', ')); throw new ApiError(405, 'method', 'Method not allowed.'); }
      const deps = makeDeps(env); const hasDb = !!(env.supabaseUrl && env.supabaseKey && env.dbSecret);
      checkOrigin(req, env);
      if (route.bucket && !(await limit(hasDb ? deps.db : null, `${route.bucket.name}:${clientIp(req)}`, route.bucket))) { res.setHeader('Retry-After', '10'); throw new ApiError(429, 'rate_limited', 'Too many requests. Wait a few seconds and try again.'); }
      const admin = tokenMatches(req, env.adminToken);
      if (route.auth === 'admin' && !admin) throw new ApiError(401, 'unauthorized', 'Not allowed.');
      if (route.auth === 'cron' && !tokenMatches(req, env.cronSecret) && !(hasDb && (await ticketValid(req, deps.db, path)))) throw new ApiError(401, 'unauthorized', 'Not allowed.');
      if (route.needs && !hasDb) throw new ApiError(503, 'not_configured', 'This part of ClassicPad is not open yet.');
      if (route.needs === 'chain' && !env.rpcUrl) throw new ApiError(503, 'not_configured', 'The Solana connection is not configured yet.');
      let body: any;
      if (route.method === 'POST') {
        // Exact media type: "text/plain;application/json" would skip the browser's cross-origin preflight.
        if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? '').trim())) throw new ApiError(415, 'content_type', 'Send JSON.');
        let given: unknown; try { given = req.body; } catch { throw new ApiError(400, 'bad_json', 'Request body must be a JSON object.'); }
        const size = Math.max(Number(req.headers['content-length'] ?? 0), typeof given === 'string' ? given.length : JSON.stringify(given ?? null).length);
        if (size > (route.maxBody ?? 8_000)) throw new ApiError(413, 'too_large', 'Request body too large.');
        try { body = typeof given === 'string' ? JSON.parse(given) : given; } catch { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'bad_json', 'Request body must be a JSON object.');
      }
      const query = Object.fromEntries(Object.entries(req.query ?? {}).map(([k, v]) => [k, String(Array.isArray(v) ? v[0] : v ?? '')]));
      const r = await route.run({ req, env, deps, body, query, param: route.path.exec(path)?.[1] ?? '', admin });
      if (r.raw) { res.setHeader('Content-Type', r.raw.type); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Content-Security-Policy', "default-src 'none'"); res.setHeader('Cache-Control', r.cache!); res.status(200).end(req.method === 'HEAD' ? undefined : r.raw.data); return; }
      send(r.status ?? 200, r.body, r.cache);
    } catch (e) {
      if (e instanceof ApiError) return send(e.status, { error: e.code, message: e.message, ...e.extra });
      if (e instanceof RpcFailure) { console.error('[rpc]', e.message); return send(503, { error: 'chain_unavailable', message: 'Solana is not answering right now. Nothing was lost; try again in a moment.' }); }
      console.error('[api]', e instanceof Error ? e.message : e);
      send(500, { error: 'internal', message: 'Something went wrong on the server. Try again.' });
    }
  };
}
