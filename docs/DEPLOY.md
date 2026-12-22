# Deployment

1. **Repository and hosting.** Its own GitHub repository and its own Vercel project. Vercel settings come from `vercel.json`.
2. **Database.** Run `supabase/migrations/0001_classicpad.sql`. It creates only the private schema `classicpad` and functions named `cp_*`. Then store the hash of `DB_SECRET`:
   ```sql
   insert into classicpad.secrets values ('server', '<sha-256 of DB_SECRET, lowercase hex>');
   ```
3. **Environment variables.** See `.env.example`. Choose `PUBLIC_API_URL` first: it is written permanently into every coin's metadata link. Keep that address working for as long as the coins matter.
4. **Domain.** Either serve the website at `cpad.live` and forward `/api/*` to this project (then `PUBLIC_API_URL=https://cpad.live`), or give the backend its own address such as `https://api.cpad.live`.
5. **Tests.** The `mainnet-fork` job on GitHub must pass. It launches, trades, graduates and trades again on a local copy of mainnet.
6. **Dry run.** `SIMULATE_WALLET=<funded public address> npm run preflight` simulates a launch on mainnet. Nothing is signed or sent.
7. **Open.** Set `TRADING_ENABLED=true`, then `LAUNCH_ENABLED=true`, and redeploy. Start with one small real launch and one buy and sell.

**Pause launches at once, without a redeploy:** `POST /api/admin/pause` with `{"paused": true}` and `Authorization: Bearer <ADMIN_API_TOKEN>`. To stop trading, set `TRADING_ENABLED=false` and redeploy.

If SOLC stops qualifying as a Pump pair, or the RPC fails, both close by themselves. `GET /api/admin/health` says why.
