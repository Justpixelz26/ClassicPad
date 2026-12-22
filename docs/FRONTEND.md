# Frontend integration

The website needs no backend code, RPC address or secret. It talks to `/api/*` and asks the user's wallet to sign.

**Use `client/` and `shared/`.** Copy both folders into the website and import from `client/index.ts`. The only dependency is `@solana/web3.js` 1.x (add the `buffer` polyfill in Vite). If the site calls the HTTP API directly instead, it must still run the checks in `shared/pump.ts` before asking for a signature: they are what stops a compromised server from swapping a transaction.

```ts
import { createApi } from './client';
const api = createApi();                          // same domain, /api forwarded to the backend
const api = createApi('https://api.cpad.live');   // or a separate address (the site's origin must be SITE_URL or in ALLOWED_ORIGINS)
```

## Rules the interface must follow

- Every amount sent or received is a **string of base units**. SOL has 9 decimals, SOLC and all coins have 6. Convert typed text with `toBaseUnits(text, decimals)`. Use `raw` for logic and `ui` for display only.
- `null` means "not known right now". Show a dash, never zero.
- Show the quote before signing: amount out, minimum out, fees, price impact. Warn above about 5% price impact.
- Never ask for a private key or seed phrase. Keep `launchId` in the browser that started the launch.
- Hide or disable launch and trade buttons when `status()` says they are closed.

## Launch a coin

```ts
const wallet  = await connectWallet('phantom');                       // or solflare, backpack; detectWallets() lists what is installed
const image   = await imageToPng(file);                               // any picture -> 512 px PNG
const session = await startLaunch(api, wallet.address, { name, ticker, description, website, x, telegram }, image);

// without a first buy
const { built, tx } = await buildLaunch(api, session);                // show built.fees and built.total
await signAndSubmit(api, session, wallet, tx);

// or with a first buy, paid in SOL or SOLC, up to 5 SOL of value: one wallet prompt, two transactions
const { built, tx } = await buildLaunch(api, session, { currency: 'SOL', amount: toBaseUnits('0.5', 9)! });
const { launch, devBuy } = await signLaunchWithDevBuy(api, session, wallet, built, tx, onProgress);   // devBuy.error is set if only the buy failed

const done = await trackLaunch(api, session.prepared.launchId, onProgress);
```

`nextAction` tells the interface what to do: `build_and_sign`, `wait`, `done` or `start_over`. After a reload, `loadInterrupted()` returns an unfinished launch to pass to `trackLaunch`.

Limits (`LIMITS`): name 2 to 32 characters, ticker 2 to 10 letters or numbers, description up to 280, links must be https. Field problems arrive as `error.fields`. The names ClassicPad and tickers CPAD, CLASSICPAD and SOLC are reserved.

## Buy and sell

```ts
const order = { wallet: wallet.address, mint, side: 'buy', currency: 'SOL', amount: toBaseUnits('0.1', 9)!, slippageBps: 500 };
const quote = await api.quote(order);                  // live preview while typing (wait ~300 ms between keystrokes)
const trade = await buildTrade(api, order);            // builds, checks and dry-runs it
const sent  = await signAndSendTrade(api, wallet, trade);
const final = await trackTrade(api, sent.signature);   // confirmed | finalized | failed
```

`amount` is always what is spent: SOL or SOLC on a buy, coins on a sell. The same calls work before and after graduation. Any Pump coin paired with SOLC can be traded, including ones launched elsewhere. A built trade expires after about a minute; if `trade_expired` or `price_moved` comes back, build again.

## Discover

```ts
await api.tokens({ sort: 'newest' });                       // newly launched
await api.tokens({ sort: 'trending' });                     // by last hour's volume, then last 24 hours'
await api.tokens({ filter: 'graduated', sort: 'volume' });  // trading on PumpSwap
await api.tokens({ search: 'duck', limit: 24, offset: 24 });
await api.token(mint);
await api.pair();                                           // SOLC price, and the starting market cap and graduation target of a new coin
```

`sort`: `newest`, `trending`, `market_cap`, `volume`. `filter`: `all`, `live`, `graduated`. These lists hold coins launched on ClassicPad. `market.status` is `live`, `migrating` (sold out, waiting for its PumpSwap pool: disable trading) or `graduated`. Refresh lists every 15 to 30 seconds. For a price chart, embed `chartUrl` (DexScreener).

## Endpoints

| Method and path | Purpose |
|---|---|
| `GET /api/status` | Whether launches and trading are open, and why not |
| `GET /api/pair` | SOLC price, eligibility and new-coin figures |
| `POST /api/launch/prepare` · `build` · `submit` · `progress` · `recover` | Launch flow. `recover` takes only the coin address |
| `GET /api/quote` | `mint, side, currency, amount, slippageBps` |
| `POST /api/trade/build` · `POST /api/trade/send` · `GET /api/trade/status` | Trade flow |
| `GET /api/tokens` · `GET /api/tokens/:mint` | Discovery |

Exact shapes are in `shared/api-types.ts`.

## Errors

Every failure is `{ error, message, fields?, reasons? }`, and `message` is safe to show as it is. The library throws `ClassicPadError` with `code`.

| Code | What to do |
|---|---|
| `invalid_input` | Mark the fields in `fields` |
| `insufficient_funds` | Show the message |
| `price_moved`, `trade_expired` | Get a new quote |
| `migrating` | Pause trading for that coin and check again shortly |
| `launches_closed`, `trading_closed` | Show as closed |
| `launch_expired`, `mint_taken` | Start the launch again |
| `wallet_modified_transaction`, `transaction_rejected` | Nothing was sent. Offer to retry or use another wallet |
| `rate_limited`, `chain_unavailable`, `offline`, `timeout` | Wait a few seconds and retry |
