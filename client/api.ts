// Typed, framework-free client for every public endpoint.
import type { BurnHistoryResponse, BurnStats, ApiErrorBody, BuildRequest, BuildResponse, Currency, ErrorCode, LaunchProgress, PairResponse, PrepareRequest, PrepareResponse, QuoteResponse, Side, StatusResponse, TokenFilter, TokenListResponse, TokenSort, TokenView, TradeBuildResponse, TradeRequest, TradeSendRequest, TradeStatusResponse } from '../shared/api-types.js';

export class ClassicPadError extends Error {
  constructor(public code: ErrorCode | 'offline' | 'timeout', message: string, public status = 0, public fields?: Record<string, string>) { super(message); }
}
export function createApi(baseUrl = '', fetcher: typeof fetch = (...a) => fetch(...a)) {
  async function call<T>(path: string, json?: unknown, timeoutMs = 30_000): Promise<T> {
    let r: Response;
    try { r = await fetcher(`${baseUrl}/api/${path}`, { method: json === undefined ? 'GET' : 'POST', headers: json === undefined ? undefined : { 'Content-Type': 'application/json' }, body: json === undefined ? undefined : JSON.stringify(json), signal: AbortSignal.timeout(timeoutMs) }); } 
    catch (e) { const t = (e as Error).name === 'TimeoutError'; throw new ClassicPadError(t ? 'timeout' : 'offline', t ? 'The server took too long to answer.' : 'The server cannot be reached right now.'); }
    const body = (await r.json().catch(() => null)) as (T & Partial<ApiErrorBody>) | null;
    if (!r.ok || !body) throw new ClassicPadError(body?.error ?? 'offline', body?.message ?? 'The server cannot be reached right now.', r.status, body?.fields);
    return body;
  }
  const qs = (o: Record<string, string | number | undefined>) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== '') p.set(k, String(v)); const s = p.toString(); return s ? `?${s}` : ''; };
  return {
    status: () => call<StatusResponse>('status'),
    pair: () => call<PairResponse>('pair'),
    prepare: (b: PrepareRequest) => call<PrepareResponse>('launch/prepare', b),
    build: (b: BuildRequest) => call<BuildResponse>('launch/build', b),
    submit: (launchId: string, transaction: string) => call<LaunchProgress>('launch/submit', { launchId, transaction }),
    progress: (launchId: string) => call<LaunchProgress>('launch/progress', { launchId }),
    recover: (mint: string) => call<LaunchProgress>('launch/recover', { mint }),
    quote: (o: { mint: string; side: Side; currency: Currency; amount: string; slippageBps?: number }) => call<QuoteResponse>(`quote${qs(o)}`),
    tradeBuild: (b: TradeRequest) => call<TradeBuildResponse>('trade/build', b),
    tradeSend: (b: TradeSendRequest) => call<TradeStatusResponse>('trade/send', b),
    tradeStatus: (signature: string) => call<TradeStatusResponse>(`trade/status${qs({ signature })}`),
    tokens: (o: { sort?: TokenSort; filter?: TokenFilter; search?: string; limit?: number; offset?: number } = {}) => call<TokenListResponse>(`tokens${qs(o)}`),
    burns: () => call<BurnStats>('burns'),
    burnHistory: (o: { limit?: number; offset?: number } = {}) => call<BurnHistoryResponse>(`burns/history${qs(o)}`),
    token: (mint: string) => call<TokenView>(`tokens/${encodeURIComponent(mint)}`),
  };
}
export type ClassicPadApi = ReturnType<typeof createApi>;
