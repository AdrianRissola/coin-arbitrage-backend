const samplerService = require('../../../service/arbitrageSamplerService');

const { createSampler, parseConfig, resolveWatchlist, DEFAULT_TICKERS } = samplerService;

const T0 = 1700000040000;
const BASE_ENV = {
	SAMPLER_BUCKET_MINUTES: '1',
	SAMPLER_INTERVAL_MS: '5000',
	SAMPLER_TICKERS: 'BTC-USDT,ETH-USDT',
	SAMPLER_PERSIST: 'true',
};
const market = (name, tickers, bidAsk = true) => ({
	name,
	com: {
		api: {
			websocket: {
				tickers,
				pathToBidPrice: bidAsk ? ['bid'] : [],
				pathToAskPrice: bidAsk ? ['ask'] : [],
			},
		},
	},
});
const managerFor = markets => ({
	getMarketsWithWebsocket: ([ticker]) =>
		markets.filter(entry => entry.com.api.websocket.tickers.includes(ticker)),
});
const quote = (platform, bid, ask, timestamp) => ({
	platform,
	ticker: 'BTC-USDT',
	bid,
	ask,
	timestamp,
});
const defer = () => {
	const result = {};
	result.promise = new Promise((resolve, reject) => {
		result.resolve = resolve;
		result.reject = reject;
	});
	return result;
};
const settled = () =>
	new Promise(resolve => {
		setImmediate(resolve);
	});

const build = (overrides = {}) => {
	const state = { time: T0, handler: null, interval: null, quotes: {} };
	const clock = {
		now: () => state.time,
		setInterval: jest.fn((handler, ms) => {
			state.handler = handler;
			state.interval = ms;
			return 7;
		}),
		clearInterval: jest.fn(),
	};
	const deps = {
		env: { ...BASE_ENV, ...overrides.env },
		manager: managerFor(
			overrides.markets || [
				market('Alpha', ['BTC-USDT', 'ETH-USDT']),
				market('Beta', ['BTC-USDT', 'ETH-USDT']),
				market('Gamma', ['BTC-USDT', 'ETH-USDT'], false),
			]
		),
		clientService: { openAndSend: jest.fn().mockResolvedValue({}) },
		quotes: { getFreshQuotes: jest.fn(ticker => state.quotes[ticker] || []) },
		stats: { flush: jest.fn().mockResolvedValue({ coverage: 0, stats: 0 }) },
		whenReady: jest.fn().mockResolvedValue([]),
		clock,
		log: jest.fn(),
	};
	return { state, clock, deps, sampler: createSampler(deps) };
};
const tickAt = (context, offset) => {
	context.state.time = T0 + offset;
	context.sampler.tick();
};
const hitting = (now, bid = 10050) => [
	quote('Alpha', 9990, 10000, now),
	quote('Beta', bid, 11000, now),
];

test('defaults describe the documented sampler', () => {
	const config = parseConfig({});
	expect(config).toEqual({
		persist: false,
		tickers: DEFAULT_TICKERS,
		intervalMs: 5000,
		bucketMs: 15 * 60 * 1000,
		minRecordPct: 0.05,
		maxSkewMs: 2000,
		maxQuoteAgeMs: 60000,
	});
	expect(DEFAULT_TICKERS).toHaveLength(27);
	expect(new Set(DEFAULT_TICKERS).size).toBe(27);
});

test('only the literal string true enables the sampler or persistence', () => {
	expect(samplerService.isEnabled({ ARBITRAGE_SAMPLER_ENABLED: 'true' })).toBe(true);
	expect(samplerService.isEnabled({})).toBe(false);
	['false', '1', 'TRUE', 'yes', '', undefined].forEach(value => {
		expect(samplerService.isEnabled({ ARBITRAGE_SAMPLER_ENABLED: value })).toBe(false);
		expect(parseConfig({ SAMPLER_PERSIST: value }).persist).toBe(false);
	});
	expect(parseConfig({ SAMPLER_PERSIST: 'true' }).persist).toBe(true);
});

test('environment overrides are parsed, tickers are normalised and deduplicated', () => {
	expect(
		parseConfig({
			SAMPLER_TICKERS: ' btc-usdt, ETH-USDT ,,btc-usdt',
			SAMPLER_INTERVAL_MS: '2000',
			SAMPLER_BUCKET_MINUTES: '5',
			SAMPLER_MIN_RECORD_PCT: '0.1',
			SAMPLER_MAX_SKEW_MS: '0',
			SAMPLER_MAX_QUOTE_AGE_MS: '0',
		})
	).toMatchObject({
		tickers: ['BTC-USDT', 'ETH-USDT'],
		intervalMs: 2000,
		bucketMs: 300000,
		minRecordPct: 0.1,
		maxSkewMs: 0,
		maxQuoteAgeMs: 0,
	});
});

test.each([
	['SAMPLER_INTERVAL_MS', '50'],
	['SAMPLER_INTERVAL_MS', '1500.5'],
	['SAMPLER_INTERVAL_MS', 'fast'],
	['SAMPLER_BUCKET_MINUTES', '0'],
	['SAMPLER_MIN_RECORD_PCT', '-1'],
	['SAMPLER_MAX_SKEW_MS', '-5'],
	['SAMPLER_MAX_QUOTE_AGE_MS', 'x'],
])('%s=%s is rejected loudly instead of silently defaulting', (name, value) => {
	expect(() => parseConfig({ [name]: value })).toThrow(name);
});

test('a recording threshold that is not a histogram edge is rejected at construction', () => {
	expect(() => build({ env: { SAMPLER_MIN_RECORD_PCT: '0.07' } })).toThrow(/minRecordPct/);
});

test('the watchlist keeps tickers with at least two bid/ask markets and drops the rest', () => {
	const manager = managerFor([
		market('Alpha', ['BTC-USDT', 'ETH-USDT', 'SOL-USDT']),
		market('Beta', ['BTC-USDT', 'SOL-USDT']),
		market('NoBidAsk', ['BTC-USDT', 'ETH-USDT', 'SOL-USDT'], false),
	]);
	expect(resolveWatchlist(['BTC-USDT', 'ETH-USDT', 'SOL-USDT', 'XYZ-USDT'], manager)).toEqual({
		kept: ['BTC-USDT', 'SOL-USDT'],
		dropped: ['ETH-USDT', 'XYZ-USDT'],
	});
	expect(resolveWatchlist(['BTC-USDT'], { getMarketsWithWebsocket: () => null })).toEqual({
		kept: [],
		dropped: ['BTC-USDT'],
	});
});

test('start waits for readiness, subscribes the supported tickers once and starts the interval', async () => {
	const context = build({
		env: { SAMPLER_TICKERS: 'BTC-USDT,ETH-USDT,XYZ-USDT' },
		markets: [market('Alpha', ['BTC-USDT', 'ETH-USDT']), market('Beta', ['BTC-USDT'])],
	});
	const ready = defer();
	context.deps.whenReady.mockReturnValue(ready.promise);
	const sampler = createSampler(context.deps);
	const started = sampler.start();
	await settled();
	expect(context.deps.clientService.openAndSend).not.toHaveBeenCalled();
	ready.resolve();
	await started;
	expect(context.deps.clientService.openAndSend).toHaveBeenCalledTimes(1);
	expect(context.deps.clientService.openAndSend).toHaveBeenCalledWith({ tickers: ['BTC-USDT'] });
	expect(context.clock.setInterval).toHaveBeenCalledTimes(1);
	expect(context.state.interval).toBe(5000);
	expect(sampler.status()).toMatchObject({
		running: true,
		watchlist: ['BTC-USDT'],
		dropped: ['ETH-USDT', 'XYZ-USDT'],
	});
	expect(context.deps.log).toHaveBeenCalledWith(expect.stringContaining('ETH-USDT, XYZ-USDT'));
	await expect(sampler.start()).rejects.toThrow('already running');
});

test('start fails without subscribing or ticking when no ticker is supported', async () => {
	const context = build({ markets: [market('Alpha', ['BTC-USDT'])] });
	await expect(context.sampler.start()).rejects.toThrow('two bid/ask markets');
	expect(context.deps.clientService.openAndSend).not.toHaveBeenCalled();
	expect(context.clock.setInterval).not.toHaveBeenCalled();
});

test('a failed subscription leaves the sampler stopped', async () => {
	const context = build();
	context.deps.clientService.openAndSend.mockRejectedValue(new Error('controlled'));
	await expect(context.sampler.start()).rejects.toThrow('controlled');
	expect(context.clock.setInterval).not.toHaveBeenCalled();
	expect(context.sampler.status().running).toBe(false);
});

test('ticks pass fresh quotes with the tick time and persist a closed bucket with the tick interval', async () => {
	const context = build();
	context.state.quotes['BTC-USDT'] = hitting(T0);
	await context.sampler.start();
	tickAt(context, 1000);
	tickAt(context, 6000);
	expect(context.deps.quotes.getFreshQuotes).toHaveBeenCalledWith('BTC-USDT', T0 + 1000);
	expect(context.deps.quotes.getFreshQuotes).toHaveBeenCalledWith('ETH-USDT', T0 + 1000);
	expect(context.deps.stats.flush).not.toHaveBeenCalled();
	tickAt(context, 60000);
	await settled();
	expect(context.deps.stats.flush).toHaveBeenCalledTimes(1);
	const [snapshots, options] = context.deps.stats.flush.mock.calls[0];
	expect(options).toEqual({ tickMs: 5000 });
	expect(snapshots).toHaveLength(1);
	expect(snapshots[0].bucket).toEqual(new Date(T0));
	expect(snapshots[0].coverage).toEqual([
		{ ticker: 'BTC-USDT', ticks: 2, ask: { Alpha: 2, Beta: 2 }, bid: { Alpha: 2, Beta: 2 } },
		{ ticker: 'ETH-USDT', ticks: 2, ask: {}, bid: {} },
	]);
	expect(snapshots[0].pairs).toHaveLength(1);
	expect(snapshots[0].pairs[0]).toMatchObject({
		ticker: 'BTC-USDT',
		buyMarket: 'Alpha',
		sellMarket: 'Beta',
		hits: 2,
		episodes: 1,
		maxRunSamples: 2,
	});
	expect(context.deps.log).toHaveBeenCalledWith(
		expect.stringContaining('persisted 1 bucket(s):'),
		'pairDocs=1 coverageDocs=2 estDocsPerHour=180'
	);
});

test('shadow mode computes and logs the estimate but never writes', async () => {
	const context = build({ env: { SAMPLER_PERSIST: 'false' } });
	context.state.quotes['BTC-USDT'] = hitting(T0);
	await context.sampler.start();
	tickAt(context, 1000);
	tickAt(context, 60000);
	await settled();
	expect(context.deps.stats.flush).not.toHaveBeenCalled();
	expect(context.deps.log).toHaveBeenCalledWith(
		expect.stringContaining('shadow 1 bucket(s):'),
		'pairDocs=1 coverageDocs=2 estDocsPerHour=180'
	);
});

test('quotes older than the maximum age are not counted, but quotes without a timestamp are', async () => {
	const context = build();
	context.state.quotes['BTC-USDT'] = [
		quote('Alpha', 9990, 10000, T0 + 1000 - 60001),
		quote('Beta', 10050, 11000, T0 + 1000),
		quote('Gamma', 9000, 9100, undefined),
		quote('Delta', 9000, 9100, T0 + 1000 - 60000),
	];
	await context.sampler.start();
	tickAt(context, 1000);
	await context.sampler.stop();
	const [snapshots] = context.deps.stats.flush.mock.calls[0];
	expect(snapshots[0].coverage[0]).toEqual({
		ticker: 'BTC-USDT',
		ticks: 1,
		ask: { Beta: 1, Gamma: 1, Delta: 1 },
		bid: { Beta: 1, Gamma: 1, Delta: 1 },
	});
	expect(snapshots[0].pairs.map(pair => [pair.buyMarket, pair.sellMarket])).toEqual([
		['Gamma', 'Beta'],
	]);
});

test('a disabled age limit keeps every quote', async () => {
	const context = build({
		env: { SAMPLER_MAX_QUOTE_AGE_MS: '0', SAMPLER_MAX_SKEW_MS: '99999999999999' },
	});
	context.state.quotes['BTC-USDT'] = [
		quote('Alpha', 9990, 10000, 1),
		quote('Beta', 10050, 11000, T0),
	];
	await context.sampler.start();
	tickAt(context, 1000);
	await context.sampler.stop();
	const [snapshots] = context.deps.stats.flush.mock.calls[0];
	expect(snapshots[0].coverage[0]).toMatchObject({ ask: { Alpha: 1, Beta: 1 } });
	expect(snapshots[0].pairs).toHaveLength(1);
	expect(snapshots[0].pairs[0].hits).toBe(1);
});

test('a quote failure for one ticker does not stop the others or the tick', async () => {
	const context = build();
	context.state.quotes['ETH-USDT'] = hitting(T0);
	context.deps.quotes.getFreshQuotes.mockImplementation(ticker => {
		if (ticker === 'BTC-USDT') throw new Error('controlled quote failure');
		return context.state.quotes[ticker] || [];
	});
	await context.sampler.start();
	expect(() => tickAt(context, 1000)).not.toThrow();
	expect(context.deps.log).toHaveBeenCalledWith(
		expect.stringContaining('tick failed for BTC-USDT')
	);
	await context.sampler.stop();
	const [snapshots] = context.deps.stats.flush.mock.calls[0];
	expect(snapshots[0].coverage.map(entry => entry.ticker)).toEqual(['ETH-USDT']);
	expect(context.sampler.status().ticks).toBe(1);
});

test('a flush failure is logged, drops that bucket and sampling continues', async () => {
	const context = build();
	context.state.quotes['BTC-USDT'] = hitting(T0);
	context.deps.stats.flush
		.mockRejectedValueOnce(new Error('controlled flush failure'))
		.mockResolvedValue({});
	await context.sampler.start();
	tickAt(context, 1000);
	tickAt(context, 60000);
	await settled();
	expect(context.deps.log).toHaveBeenCalledWith(expect.stringContaining('1 bucket(s) dropped'));
	tickAt(context, 65000);
	tickAt(context, 120000);
	await settled();
	expect(context.deps.stats.flush).toHaveBeenCalledTimes(2);
	expect(context.deps.stats.flush.mock.calls[1][0][0].bucket).toEqual(new Date(T0 + 60000));
});

test('a closed bucket waits while the previous flush is still in flight', async () => {
	const context = build();
	context.state.quotes['BTC-USDT'] = hitting(T0);
	const first = defer();
	context.deps.stats.flush.mockReturnValueOnce(first.promise).mockResolvedValue({});
	await context.sampler.start();
	tickAt(context, 1000);
	tickAt(context, 60000);
	tickAt(context, 120000);
	expect(context.deps.stats.flush).toHaveBeenCalledTimes(1);
	first.resolve({});
	await settled();
	tickAt(context, 125000);
	await settled();
	expect(context.deps.stats.flush).toHaveBeenCalledTimes(2);
	const [snapshots] = context.deps.stats.flush.mock.calls[1];
	expect(snapshots.map(snapshot => snapshot.bucket.getTime())).toEqual([T0 + 60000]);
});

test('stop clears the interval, waits for the in-flight flush and persists the open buckets', async () => {
	const context = build();
	context.state.quotes['BTC-USDT'] = hitting(T0);
	const first = defer();
	context.deps.stats.flush.mockReturnValueOnce(first.promise).mockResolvedValue({});
	await context.sampler.start();
	tickAt(context, 1000);
	tickAt(context, 60000);
	const stopping = context.sampler.stop();
	await settled();
	expect(context.clock.clearInterval).toHaveBeenCalledWith(7);
	expect(context.deps.stats.flush).toHaveBeenCalledTimes(1);
	first.resolve({});
	await stopping;
	expect(context.deps.stats.flush).toHaveBeenCalledTimes(2);
	expect(context.sampler.status()).toMatchObject({ running: false, pending: { coverage: 0 } });
	await context.sampler.stop();
	expect(context.deps.stats.flush).toHaveBeenCalledTimes(2);
});

test('the module-level start and stop manage a single sampler', async () => {
	const context = build();
	const running = await samplerService.start(context.deps);
	expect(running.status().running).toBe(true);
	await expect(samplerService.start(context.deps)).rejects.toThrow('already running');
	await samplerService.stop();
	expect(running.status().running).toBe(false);
	await samplerService.stop();
});
