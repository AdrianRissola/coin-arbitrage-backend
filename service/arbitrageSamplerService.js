const defaultManager = require('../marketsDBmanager');
const defaultClientService = require('./webSocketClientService');
const defaultQuotes = require('./quoteService');
const defaultStats = require('./spreadStatsService');
const { SpreadAggregator } = require('./spreadAggregator');

const HOUR_MS = 60 * 60 * 1000;

const DEFAULT_TICKERS = [
	'BTC-USDT',
	'ETH-USDT',
	'SOL-USDT',
	'XRP-USDT',
	'ADA-USDT',
	'DOGE-USDT',
	'LTC-USDT',
	'DOT-USDT',
	'AVAX-USDT',
	'LINK-USDT',
	'MATIC-USDT',
	'UNI-USDT',
	'ATOM-USDT',
	'BCH-USDT',
	'TRX-USDT',
	'BNB-USDT',
	'BTC-USDC',
	'ETH-USDC',
	'SOL-USDC',
	'BTC-USD',
	'ETH-USD',
	'SOL-USD',
	'XRP-USD',
	'ADA-USD',
	'DOGE-USD',
	'LTC-USD',
	'ETH-BTC',
];

const numberFrom = (env, name, fallback, { integer = false, min = 0 } = {}) => {
	const raw = env[name];
	if (raw === undefined || raw === '') return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value)))
		throw new Error(`${name} must be ${integer ? 'an integer' : 'a number'} >= ${min}`);
	return value;
};

const isEnabled = (env = process.env) => env.ARBITRAGE_SAMPLER_ENABLED === 'true';

const parseConfig = (env = process.env) => {
	const tickers = env.SAMPLER_TICKERS
		? env.SAMPLER_TICKERS.split(',')
				.map(ticker => ticker.trim().toUpperCase())
				.filter(Boolean)
		: DEFAULT_TICKERS;
	return {
		persist: env.SAMPLER_PERSIST === 'true',
		tickers: [...new Set(tickers)],
		intervalMs: numberFrom(env, 'SAMPLER_INTERVAL_MS', 5000, { integer: true, min: 100 }),
		bucketMs:
			numberFrom(env, 'SAMPLER_BUCKET_MINUTES', 15, { integer: true, min: 1 }) * 60 * 1000,
		minRecordPct: numberFrom(env, 'SAMPLER_MIN_RECORD_PCT', 0.05, { min: 0.000001 }),
		maxSkewMs: numberFrom(env, 'SAMPLER_MAX_SKEW_MS', 2000, { integer: true, min: 0 }),
		maxQuoteAgeMs: numberFrom(env, 'SAMPLER_MAX_QUOTE_AGE_MS', 60000, {
			integer: true,
			min: 0,
		}),
	};
};

const hasBidAsk = market =>
	market?.com?.api?.websocket?.pathToBidPrice?.length > 0 &&
	market?.com?.api?.websocket?.pathToAskPrice?.length > 0;

const resolveWatchlist = (tickers, manager) => {
	const kept = [];
	const dropped = [];
	tickers.forEach(ticker => {
		const markets = (manager.getMarketsWithWebsocket([ticker]) || []).filter(hasBidAsk);
		if (markets.length >= 2) kept.push(ticker);
		else dropped.push(ticker);
	});
	return { kept, dropped };
};

const countDocs = snapshots =>
	snapshots.reduce(
		(total, snapshot) => ({
			coverage: total.coverage + snapshot.coverage.length,
			pairs: total.pairs + snapshot.pairs.length,
		}),
		{ coverage: 0, pairs: 0 }
	);

const isFresh = (quote, nowMs, maxQuoteAgeMs) =>
	!maxQuoteAgeMs ||
	typeof quote.timestamp !== 'number' ||
	!Number.isFinite(quote.timestamp) ||
	nowMs - quote.timestamp <= maxQuoteAgeMs;

const createSampler = ({
	env = process.env,
	manager = defaultManager,
	clientService = defaultClientService,
	quotes = defaultQuotes,
	stats = defaultStats,
	whenReady = () => Promise.resolve(),
	clock = { now: () => Date.now(), setInterval, clearInterval },
	log = (...args) => console.log(...args),
} = {}) => {
	const config = parseConfig(env);
	const aggregator = new SpreadAggregator({
		bucketMs: config.bucketMs,
		minRecordPct: config.minRecordPct,
		maxSkewMs: config.maxSkewMs,
	});
	let watchlist = [];
	let dropped = [];
	let timer = null;
	let inflight = null;
	let ticks = 0;

	const settle = async snapshots => {
		const counts = countDocs(snapshots);
		const perBucket = (counts.coverage + counts.pairs) / snapshots.length;
		const perHour = Math.round(perBucket * (HOUR_MS / config.bucketMs));
		try {
			if (config.persist) await stats.flush(snapshots, { tickMs: config.intervalMs });
			log(
				`[sampler] ${config.persist ? 'persisted' : 'shadow'} ${
					snapshots.length
				} bucket(s):`,
				`pairDocs=${counts.pairs} coverageDocs=${counts.coverage} estDocsPerHour=${perHour}`
			);
		} catch (error) {
			log(`[sampler] flush failed, ${snapshots.length} bucket(s) dropped: ${error}`);
		}
	};

	const flushCompleted = nowMs => {
		if (inflight) return;
		const snapshots = aggregator.collectCompleted(nowMs);
		if (!snapshots.length) return;
		inflight = settle(snapshots).finally(() => {
			inflight = null;
		});
	};

	const tick = () => {
		const nowMs = clock.now();
		watchlist.forEach(ticker => {
			try {
				const fresh = quotes
					.getFreshQuotes(ticker, nowMs)
					.filter(quote => isFresh(quote, nowMs, config.maxQuoteAgeMs));
				aggregator.record(ticker, nowMs, fresh);
			} catch (error) {
				log(`[sampler] tick failed for ${ticker}: ${error}`);
			}
		});
		ticks += 1;
		flushCompleted(nowMs);
	};

	const start = async () => {
		if (timer) throw new Error('The sampler is already running');
		await whenReady();
		const resolved = resolveWatchlist(config.tickers, manager);
		watchlist = resolved.kept;
		dropped = resolved.dropped;
		if (dropped.length)
			log(`[sampler] dropped tickers without two bid/ask markets: ${dropped.join(', ')}`);
		if (!watchlist.length)
			throw new Error('No sampler ticker is supported by two bid/ask markets');
		await clientService.openAndSend({ tickers: watchlist });
		timer = clock.setInterval(tick, config.intervalMs);
		log(
			`[sampler] started: ${watchlist.length} tickers, every ${config.intervalMs} ms,`,
			`${config.bucketMs / 60000} min buckets, persist=${config.persist}`
		);
	};

	const stop = async () => {
		if (timer) {
			clock.clearInterval(timer);
			timer = null;
		}
		await inflight;
		const remaining = aggregator.drainAll();
		if (remaining.length) await settle(remaining);
	};

	const status = () => ({
		running: !!timer,
		watchlist,
		dropped,
		ticks,
		pending: aggregator.pendingDocs(),
		config,
	});

	return { start, stop, tick, status };
};

let current = null;
const start = async options => {
	if (current) throw new Error('The sampler is already running');
	const sampler = createSampler(options);
	await sampler.start();
	current = sampler;
	return sampler;
};
const stop = async () => {
	if (!current) return;
	const sampler = current;
	current = null;
	await sampler.stop();
};

module.exports = {
	DEFAULT_TICKERS,
	createSampler,
	isEnabled,
	parseConfig,
	resolveWatchlist,
	start,
	stop,
};
