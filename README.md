# ClassicPad backend

Launch, trade and discover Pump.fun coins paired with Solana Classic ($SOLC). A new ecosystem. Built on the original.

Coins are ordinary Pump.fun coins. There is no custom smart contract or bonding curve, no platform fee, and no server wallet: the backend builds unsigned transactions, the user's wallet signs them.

| Folder | What it is |
|---|---|
| `client/` | Typed library for the website: API calls, wallets, launch and trade flows |
| `shared/` | Code the browser and server both run: the SOLC pair, input rules, API types and the independent transaction checks |
| `server/`, `api/` | The backend. One Vercel function serves every `/api` route |
| `supabase/migrations/` | Database schema (private schema `classicpad`, functions `cp_*`) |
| `docs/` | [Frontend integration](docs/FRONTEND.md) · [Deployment](docs/DEPLOY.md) |

```
npm ci
npm test                   # transactions, quotes, input
npm run test:integration   # needs PostgreSQL installed locally
npm run test:chain         # needs internet: full lifecycle on a local fork of mainnet, pretend SOL
npm run preflight          # read-only go-live check with your real environment variables
```

Launches and trading are both off until `LAUNCH_ENABLED` and `TRADING_ENABLED` are set to `true`.
