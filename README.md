# Coin Arbitrage Backend

Node.js/Express service that collects cryptocurrency prices from several exchanges, compares them and reports price differences ("arbitrage opportunities") over REST and WebSocket. It is the backend of [coin-arbitrage-frontend](https://github.com/AdrianRissola/coin-arbitrage-frontend).

This is a personal project. It reports price differences only: it does not place orders and does not guarantee that any reported difference is profitable.

## Architecture

- `server.js` starts the HTTP server (`PORT`, default `3001`) and attaches the WebSocket server.
- `index.js` builds the Express app and loads `mongo.js`, which connects to MongoDB with Mongoose.
- `routes/arbitragesRouter.js`, `controller/` and `service/` implement the REST API.
- `webSocketServerHandler.js` accepts browser connections whose `Origin` is listed in the allowed-origins environment variable and streams data to them every second.
- `marketWebSocketClient.js` and `service/webSocketClientService.js` keep the WebSocket connections to the exchanges. Which exchanges, URLs, subscription messages and symbol formats are used comes from `Market` documents stored in MongoDB (`model/Market.js`).
- `Currency` documents (`model/Currency.js`) define the base and quote currencies from which the available pairs (for example `BTC-USDT`) are generated.
- `repository/` and `marketsDBmanager.js` read and cache markets and currencies; `model/Arbitrage.js` stores recorded opportunities.

### Arbitrage model

For a ticker, each pair of exchanges is compared by buying at the Ask and selling at the Bid. A spread requires `sell Bid > buy Ask`; there is no fallback to Last. The gross profit percentage is `(sellBid - buyAsk) / buyAsk * 100`. The calculation (`service/arbitrageService.js`) does not include trading or withdrawal fees, slippage, order-book depth or liquidity, transfer times or exchange limits. Treat results as an indication of price differences, not as achievable profit.

## REST API

Defined in `routes/arbitragesRouter.js` (the root path `/` returns an HTML summary):

| Method | Path |
|---|---|
| GET | `/coin-arbitrage/crypto/markets` |
| GET | `/coin-arbitrage/crypto/markets/:ticker` |
| GET | `/coin-arbitrage/crypto/markets/tickers/:ticker/prices` |
| GET | `/coin-arbitrage/crypto/markets/:market/tickers/:ticker` |
| GET | `/coin-arbitrage/crypto/available-tickers` |
| POST | `/coin-arbitrage/crypto/markets` |
| POST | `/coin-arbitrage/crypto/currency` |
| GET | `/coin-arbitrage/crypto/current-arbitrages` (query: `ticker`, optional `markets`, `minProfitPercentage`, `top`) |
| GET | `/coin-arbitrage/crypto/historical-arbitrages` (query: `tickers` array, for example `?tickers[]=BTC-USDT&tickers[]=ETH-USDT`) |
| GET | `/coin-arbitrage/crypto/arbitrage-candidates` (query: optional `window`, `minPct`, `minSamples`, `groupBy`, `limit`, `ticker`) |
| POST | `/coin-arbitrage/crypto/arbitrages` |
| POST, GET | `/coin-arbitrage/crypto/markets/tickers/websockets` |

Several POST endpoints write to the database; `POST .../markets/tickers/websockets` opens exchange connections. The endpoints have no authentication in this repository. Do not expose them publicly as they are. `POST .../currency` also queries the CoinGecko search API to validate a currency.

## WebSocket protocol

Clients send JSON text messages with a `channel` and a `ticker`:

```json
{ "channel": "arbitrage", "ticker": "BTC-USDT" }
```

| Channel | Ticker | Behaviour |
|---|---|---|
| `arbitrage` | a pair such as `BTC-USDT` | current arbitrage opportunities for that pair, sent every second |
| `bestArbitrage` | `ALL` | best opportunities across all available pairs, sent every second |
| `Markets` | not needed (the frontend sends none) | market connection status, sent every second as a message with `channel: "markets"` |

Channel names are case sensitive (note `Markets`). Messages that are not valid JSON get a list of error messages back; the handler does not otherwise reject messages with missing fields. Connections from origins that are not allowed are rejected.

## Local setup

Requirements: Node.js and npm (no supported version range is declared in `package.json`), and a MongoDB instance you can freely use for local development.

```sh
npm ci
cp .env.example .env
```

`.env.example` contains only loopback placeholders. Edit the copy (`.env`) if your MongoDB is elsewhere; never commit it. `.gitignore` excludes `.env` and every `.env.*` file except `.env.example`.

| Variable | Used for |
|---|---|
| `MONGO_DB_URI` | database used when `NODE_ENV` is not `test` |
| `MONGO_DB_URI_TEST` | database used when `NODE_ENV=test` (keep it different from the development database) |
| `LOCAL_ALLOWED_ORIGINS` | JSON array of allowed WebSocket origins when `NODE_ENV` is not `production` |
| `PROD_ALLOWED_ORIGINS` | JSON array of allowed WebSocket origins when `NODE_ENV=production` |
| `PORT` | optional HTTP port, default `3001` |

### Database prerequisites

An empty database is not enough to get prices. The service builds its list of exchanges and pairs from the `Market` and `Currency` collections, so documents following `model/Market.js` and `model/Currency.js` must exist (they can be created with `POST /coin-arbitrage/crypto/markets` and `POST /coin-arbitrage/crypto/currency`, or inserted directly). This repository does not provide a supported seed command. `test/testHelper.js` contains legacy fixtures and `mongo.js` contains a `restoreDB` helper that calls `deleteMany`; do not copy or run that code against a database you care about.

Creating database documents does not by itself open exchange connections. Outbound WebSocket connections to the public price feeds of the configured exchanges are triggered by client subscriptions, `POST /coin-arbitrage/crypto/markets/tickers/websockets` or the sampler.

### Run

```sh
npm run dev     # NODE_ENV=development, restarts with nodemon
npm start       # NODE_ENV=production; requires PROD_ALLOWED_ORIGINS
```

`npm start` is what the `Procfile` runs.

## Exchange WebSocket compliance policies

Exchange limits and source links are recorded in `config/exchangeWebsocketPolicies.json`, with a `verifiedOn` date. Policies live in each market document at `com.api.websocket.policy`. Defaults are `maxMessagesPerSecond: 3`, `maxMessagesPerMinute: null`, `maxRequestsPerHour: null`, `postConnectDelayMs: 0`, `minConnectIntervalMs: 3000`, `coalesceMs: 250` and `maxSubscriptionsPerConnection: null`. `subscribe.mode` defaults to `perTicker`; `batch` and `replaceAll` require `batchRequest` and `item` templates. `subscribe.separator` defaults to `,`, while `maxItemsPerRequest` and `maxBytesPerRequest` default to `null`. The byte limit also applies to `perTicker` payloads. Subscription-ID acknowledgement feeds require `perTicker`. Templates can use per-connection `${id}`, `${nonce}`, `${time}` and `${uuid}` values in addition to `${ticker}` or `${items}`.

The optional `heartbeat` sets a `message` and `intervalSeconds`, or a reply rule (`matchPath`, `matchValue`, `template`, `echoPath`) without a periodic message. `onlyWhenIdle` defaults to `false` and `sendFunction` defaults to the subscription send function. Legacy `pingFrequencyInSeconds` still works. Control messages bypass pacing after the post-connect delay but count against the token bucket and per-second and per-minute windows; the hourly budget counts subscriptions only. `reconnect` defaults are `baseDelayMs: 30000`, `factor: 2`, `maxDelayMs: 900000`, `jitterRatio: 0.2`, `stableAfterMs: 60000` and `rateLimitCooldownMs: 600000`.

Run `npm run policies:apply` for a read-only dry run. Use `npm run policies:apply -- --apply` to write, optionally adding `--market <name>` or `--config <path>`. An apply backs up affected documents under `backups/` before updating only configured WebSocket fields. Restart the service or refresh its market cache after applying. Bitstamp and Gate.io publish no numeric subscribe rate limit; Crypto.com's session subscription cap is unpublished. The Upbit policy chooses the Singapore region; change host and supported tickers together when selecting another region.

## Arbitrage candidate analytics

The sampler observes gross Ask-to-Bid spreads over time to identify routes worth further investigation. It keeps sparse per-route, per-bucket statistics in `arbitragestats`, including a seven-bin gross-percentage histogram (`[0.05,0.1)`, `[0.1,0.2)`, `[0.2,0.3)`, `[0.3,0.5)`, `[0.5,1)`, `[1,2)`, `[2,inf)`) and per-bin sums. `arbitragecoverages` stores per-ticker, per-bucket denominators with per-market fresh Ask and Bid counters. Both collections have a TTL index on `bucket`, driven by `STATS_RETENTION_DAYS`; changing retention later requires `collMod` or recreating the TTL index.

Run **exactly one sampler per database**: two samplers double-count. Use `npm run sampler` for the standalone process, or set `ARBITRAGE_SAMPLER_ENABLED=true` to run it inside the server. Start in shadow mode (`SAMPLER_PERSIST=false`) and use the `estDocsPerHour` log lines to estimate storage before setting `SAMPLER_PERSIST=true`.

| Variable | Default | Purpose |
|---|---|---|
| `ARBITRAGE_SAMPLER_ENABLED` | `false` | enable the in-process sampler; the standalone command ignores this flag |
| `SAMPLER_PERSIST` | `false` | write bucket statistics and coverage instead of shadow logging |
| `SAMPLER_TICKERS` | empty | comma-separated watchlist; empty uses the built-in 27-ticker default |
| `SAMPLER_INTERVAL_MS` | `5000` | sampling interval in milliseconds |
| `SAMPLER_BUCKET_MINUTES` | `15` | bucket duration in minutes |
| `SAMPLER_MIN_RECORD_PCT` | `0.05` | minimum gross percentage to record |
| `SAMPLER_MAX_SKEW_MS` | `2000` | maximum timestamp skew between a route's quotes |
| `SAMPLER_MAX_QUOTE_AGE_MS` | `60000` | maximum quote age in milliseconds; `0` disables the age limit |
| `STATS_RETENTION_DAYS` | `14` | TTL retention in days |

`GET /coin-arbitrage/crypto/arbitrage-candidates` accepts `window` in hours (integer 1–336, default 168), `minPct` (greater than 0 and at most 2, default 0.1), `minSamples` (positive integer, default 500), `groupBy` (`route`, `ticker` or `market`, default `route`), `limit` (integer 1–500, default 50) and optional `ticker`. The response contains `meta` (`windowHours`, `groupBy`, `effectivePct`, `minSamples`, `tickMs`, `from`, `to`, `routes`) and `candidates`. Route rows contain `ticker`, `buyMarket`, `sellMarket`, `evaluable`, `hits`, `hitRate`, `avgPct`, `maxPct`, `episodes`, `maxRunSamples`, `maxRunSeconds` when the tick interval is known, `activeDays`, `lastSeen` and `score`. Ticker and market grouping return summaries instead of route rows.

`hitRate = hits / evaluable`, where `evaluable` is the sum across buckets of `min(fresh Ask ticks of the buy market, fresh Bid ticks of the sell market)`. `avgPct` is the mean gross percentage of hit ticks at or above the threshold; `score = hitRate * avgPct`. `minPct` snaps up to a histogram edge, returned as `meta.effectivePct`. `episodes` and `maxRun*` are measured at `SAMPLER_MIN_RECORD_PCT` regardless of `minPct`; runs crossing bucket boundaries are counted once and are approximate.

Flushes are at-most-once: a failed flush drops the bucket. Coverage is written before statistics, so a partial failure can only understate hit rates. The figures exclude fees, slippage, depth, transfer time, withdrawal status and pre-funded balances. Persistent spreads can reflect illiquidity, suspended withdrawals or stablecoin depegs. Mixed timestamp sources make skew filtering approximate; quotes older than `SAMPLER_MAX_QUOTE_AGE_MS` are ignored when timestamps are available. Exchange subscription limits and geo-blocks (such as HTTP 451) appear as missing coverage; sleeping hosts create gaps that coverage makes harmless. The exchange WebSocket client replays the entire requested ticker set after every reconnect.

## Tests

```sh
npm run test:security
```

`test:security` uses only Node's built-in test runner (`node --test`), which requires Node 18 or newer. It was verified with Node v25.2.1 and npm 11.6.2; that is the tested environment, not a supported-version guarantee, and the legacy dependencies may not support every Node version. It loads `mongo.js` in an isolated VM with mocked dependencies, makes no network or database calls, and checks that a successful mocked startup does not dump environment variables or synthetic credentials. It does not prove that every error message is free of sensitive data.

`npm test` and `npm run test2` run the legacy Jest suite. Those tests import the application, connect to the configured MongoDB and delete documents from the `Market` and `AvailableTicker` collections during setup, so do not use them as routine verification and never point them at data you want to keep.

## Known limitations

- Dependencies are old (for example `nodemon` 1.x, Jest 28, Mongoose 6) and were not updated; no `npm audit` review has been done.
- The legacy tests are destructive and depend on a live database.
- Production hardening has not been completed: there is no authentication or rate limiting on the REST API, and CORS is only applied through the allowed-origin variables. Review before exposing it.
- There is no lint or build script, although ESLint and Prettier configuration files exist.

## Project milestones

A selection of existing commits (see the full history on GitHub; this list is not a complete changelog):

| Commit | Change |
|---|---|
| [`4f68a6c`](https://github.com/AdrianRissola/coin-arbitrage-backend/commit/4f68a6c) | first REST endpoints with Express, MongoDB and Axios |
| [`0595ff5`](https://github.com/AdrianRissola/coin-arbitrage-backend/commit/0595ff5) | multiple tickers with multiple connections |
| [`253415c`](https://github.com/AdrianRissola/coin-arbitrage-backend/commit/253415c) | endpoint to register a new currency |
| [`caa6494`](https://github.com/AdrianRissola/coin-arbitrage-backend/commit/caa6494) | binary WebSocket payload support |

The related frontend repository is [coin-arbitrage-frontend](https://github.com/AdrianRissola/coin-arbitrage-frontend).
