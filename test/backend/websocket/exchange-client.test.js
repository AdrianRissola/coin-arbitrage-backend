const {
	captureTimers,
	connection,
	deliver,
	exchangeMarket: makeMarket,
	loadExchange,
} = require('../support/ws-runtime.cjs');
const { now } = require('../support/b2-fixtures.cjs');

let clock;
let context;
let market;
let log;
const exchangeMarket = (name, overrides = {}) =>
	makeMarket(name, {
		policy: {
			maxMessagesPerSecond: 100,
			minConnectIntervalMs: 0,
			coalesceMs: 0,
			reconnect: { jitterRatio: 0 },
		},
		...overrides,
	});
const quote = last => ({ bid: null, ask: null, last, timestamp: Date.now() });
const open = async (overrides = {}, tickers = ['BTC-USDT']) => {
	market = exchangeMarket('Alpha', overrides);
	context.manager.setMarketsFromDB([market]);
	await context.module.connectAndSend([market], tickers);
	const socket = connection('alpha.invalid');
	context.clients[0].emit('connect', socket);
	return socket;
};
beforeEach(() => {
	jest.useFakeTimers({ now: new Date(now), doNotFake: ['performance'] });
	log = jest.spyOn(console, 'log').mockImplementation(() => {});
	clock = captureTimers();
	context = loadExchange();
});
afterEach(async () => {
	try {
		await context?.module.close({ allMarkets: true });
		expect(clock?.timeouts.size).toBe(0);
		expect(clock?.intervals.size).toBe(0);
	} finally {
		clock?.close();
		jest.useRealTimers();
	}
});

const multiTickers = ['BTC-USDT', 'ETH-USD', 'LTC-USDT', 'XRP-USDT'];
const multiPayloads = tickers => tickers.map(ticker => `{"symbol":"${ticker}"}`);
const multiMarkets = [
	['plain', { tickers: multiTickers }],
	['queue', { tickers: multiTickers, pathToTicker: [], pathToSubscriptionId: ['id'] }],
];
const acknowledge = (socket, overrides, count, start = 1) => {
	if (overrides.pathToSubscriptionId)
		return Array.from({ length: count }, (_, index) => index + start).reduce(
			(previous, id) => previous.then(() => deliver(socket, { id })),
			Promise.resolve()
		);
	return Promise.resolve();
};
const reconnect = async socket => {
	socket.close();
	const [timer] = clock.timeouts.keys();
	expect(timer.delay).toBe(30000);
	await clock.run(timer);
	const next = connection('alpha.invalid');
	context.clients[1].emit('connect', next);
	return next;
};

test.each(multiMarkets)(
	'%s fresh connection subscribes all requested tickers',
	async (kind, config) => {
		const socket = await open(config, multiTickers.slice(0, 3));
		await acknowledge(socket, config, 3);
		expect(socket.sent).toEqual(multiPayloads(multiTickers.slice(0, 3)));
	}
);

test.each(multiMarkets)('%s reconnect restores all requested tickers', async (kind, config) => {
	const socket = await open(config, multiTickers.slice(0, 3));
	await acknowledge(socket, config, 3);
	const next = await reconnect(socket);
	await acknowledge(next, config, 3);
	expect(next.sent).toEqual(multiPayloads(multiTickers.slice(0, 3)));
});

test.each(multiMarkets)(
	'%s later ticker request is additive through reconnect',
	async (kind, config) => {
		const socket = await open(config, multiTickers.slice(0, 3));
		await acknowledge(socket, config, 3);
		await context.module.connectAndSend([market], [multiTickers[3]]);
		await acknowledge(socket, config, 1, 4);
		expect(socket.sent).toContain(multiPayloads([multiTickers[3]])[0]);
		const next = await reconnect(socket);
		await acknowledge(next, config, 4);
		expect(next.sent).toEqual(multiPayloads(multiTickers));
	}
);

test.each(multiMarkets)(
	'%s requests during a pending connection are retained',
	async (kind, config) => {
		market = exchangeMarket('Alpha', config);
		context.manager.setMarketsFromDB([market]);
		await context.module.connectAndSend([market], multiTickers.slice(0, 3));
		await context.module.connectAndSend([market], [multiTickers[3]]);
		const socket = connection('alpha.invalid');
		context.clients[0].emit('connect', socket);
		await acknowledge(socket, config, 4);
		expect(socket.sent).toEqual(multiPayloads(multiTickers));
	}
);

test.each(multiMarkets)('%s explicit stop forgets requested tickers', async (kind, config) => {
	await open(config, multiTickers.slice(0, 3));
	await context.module.close({ allMarkets: true });
	await context.module.connectAndSend([market], [multiTickers[3]]);
	const socket = connection('alpha.invalid');
	context.clients[1].emit('connect', socket);
	await acknowledge(socket, config, 1);
	expect(socket.sent).toEqual(multiPayloads([multiTickers[3]]));
});

test('overlapping requests retain each host selection and ticker', async () => {
	const alpha = exchangeMarket('Alpha');
	const beta = exchangeMarket('Beta');
	context.manager.setMarketsFromDB([alpha, beta]);
	await Promise.all([
		context.module.connectAndSend([alpha], ['BTC-USDT']),
		context.module.connectAndSend([beta], ['ETH-USD']),
	]);
	const alphaSocket = connection('alpha.invalid');
	const betaSocket = connection('beta.invalid');
	context.clients[0].emit('connect', alphaSocket);
	context.clients[1].emit('connect', betaSocket);
	expect(alphaSocket.sent).toEqual(['{"symbol":"BTC-USDT"}']);
	expect(betaSocket.sent).toEqual(['{"symbol":"ETH-USD"}']);
});

test.each(multiMarkets)('%s reconnect deduplicates ticker case variants', async (kind, config) => {
	const socket = await open(config, ['btc-usdt', 'BTC-USDT']);
	await acknowledge(socket, config, 1);
	const next = await reconnect(socket);
	await acknowledge(next, config, 1);
	expect(next.sent).toEqual(['{"symbol":"BTC-USDT"}']);
});

test('real exchange module replaces host/ticker templates and uses UTF8 by default', async () => {
	const socket = await open();
	expect(context.clients[0].connect).toHaveBeenCalledWith('wss://alpha.invalid/feed');
	expect(socket.sent).toEqual(['{"symbol":"BTC-USDT"}']);
	expect(context.module.getWebSocketConnections()['alpha.invalid']).toMatchObject({
		connected: true,
	});
});
test('configured binary send receives the actual UTF8 Buffer', async () => {
	const socket = await open({ sendFunction: 'sendBytes' });
	expect(socket.sendUTF).not.toHaveBeenCalled();
	expect(socket.sent).toEqual([Buffer.from('{"symbol":"BTC-USDT"}')]);
});
test('market-specific symbols and casing are converted by the real helper', async () => {
	const socket = await open({
		tickerPattern: {
			separator: '/',
			prefix: 't',
			currencies: [{ symbol: 'BTC', marketSymbol: 'XBT' }],
			baseCurrencyCaseFunction: 'toLowerCase',
			quoteCurrencyCaseFunction: 'toLowerCase',
		},
	});
	expect(socket.sent).toEqual(['{"symbol":"tXBT/usdt"}']);
});
test.each(['utf8', 'binary'])(
	'%s messages use real parsing/extraction and populate stream prices',
	async type => {
		const socket = await open();
		await deliver(socket, { symbol: 'BTC-USDT', price: '80.5' }, type);
		const record = context.module.getAllMarketTickerStream()['alpha.invalid'];
		expect(record).toMatchObject({
			connected: true,
			data: {
				ticker: 'BTC-USDT',
				tickerPrices: { 'BTC-USDT': quote(80.5) },
				price: 80.5,
				timestamp: new Date(now),
			},
		});
		expect(record.rawData).toBe(
			type === 'utf8' ? '{"symbol":"BTC-USDT","price":"80.5"}' : undefined
		);
	}
);
test.each(['utf8', 'binary'])('malformed %s JSON is dropped and logged', async type => {
	const socket = await open();
	log.mockClear();
	await expect(
		deliver(socket, type === 'utf8' ? 'pong' : 'not json', type)
	).resolves.toBeUndefined();
	expect(context.module.getAllMarketTickerStream()).toEqual({});
	expect(log).toHaveBeenCalledTimes(1);
	expect(log).toHaveBeenCalledWith(
		expect.stringMatching(/^Dropped 1 unparseable frame\(s\) from alpha\.invalid:/)
	);
});
test('bad frames are throttled per host and counted since the last log', async () => {
	const socket = await open();
	log.mockClear();
	await Promise.all(Array.from({ length: 100 }, () => deliver(socket, 'pong')));
	expect(log).toHaveBeenCalledTimes(1);
	expect(log).toHaveBeenCalledWith(
		expect.stringMatching(/^Dropped 1 unparseable frame\(s\) from alpha\.invalid:/)
	);
	jest.setSystemTime(Date.now() + 60000);
	await deliver(socket, 'pong');
	expect(log).toHaveBeenCalledTimes(2);
	expect(log).toHaveBeenLastCalledWith(
		expect.stringMatching(/^Dropped 100 unparseable frame\(s\) from alpha\.invalid:/)
	);
});
test('a valid frame after an invalid frame still stores the quote', async () => {
	const socket = await open();
	await deliver(socket, 'pong');
	await deliver(socket, { symbol: 'BTC-USDT', bid: 10, ask: 11 });
	expect(
		context.module.getAllMarketTickerStream()['alpha.invalid'].data.tickerPrices['BTC-USDT']
	).toMatchObject({ bid: 10, ask: 11 });
});
test('a drop logger failure is swallowed and later valid frames still work', async () => {
	const socket = await open();
	log.mockImplementationOnce(() => {
		throw new Error('logger failed');
	});
	await expect(deliver(socket, 'pong')).resolves.toBeUndefined();
	await deliver(socket, { symbol: 'BTC-USDT', bid: 10, ask: 11 });
	expect(
		context.module.getAllMarketTickerStream()['alpha.invalid'].data.tickerPrices['BTC-USDT']
	).toMatchObject({ bid: 10, ask: 11 });
});
test('a failure while checking the current socket is swallowed', async () => {
	const socket = await open();
	Object.defineProperty(socket, 'connected', {
		configurable: true,
		get: () => {
			throw new Error('connection state unavailable');
		},
	});
	try {
		await expect(deliver(socket, 'pong')).resolves.toBeUndefined();
		expect(context.module.getAllMarketTickerStream()).toEqual({});
	} finally {
		Object.defineProperty(socket, 'connected', {
			configurable: true,
			writable: true,
			value: true,
		});
	}
});
test('drop log throttling is independent per host', async () => {
	const markets = ['Alpha', 'Beta'].map(name => exchangeMarket(name));
	context.manager.setMarketsFromDB(markets);
	await context.module.connectAndSend(markets, ['BTC-USDT']);
	const alpha = connection('alpha.invalid');
	const beta = connection('beta.invalid');
	context.clients[0].emit('connect', alpha);
	context.clients[1].emit('connect', beta);
	log.mockClear();
	await deliver(alpha, 'pong');
	await deliver(alpha, 'pong');
	await deliver(beta, 'pong');
	expect(log).toHaveBeenCalledTimes(2);
	expect(log).toHaveBeenNthCalledWith(
		1,
		expect.stringMatching(/^Dropped 1 unparseable frame\(s\) from alpha\.invalid:/)
	);
	expect(log).toHaveBeenNthCalledWith(
		2,
		expect.stringMatching(/^Dropped 1 unparseable frame\(s\) from beta\.invalid:/)
	);
});
test.each([0, null, undefined, 'not a price'])(
	'invalid price %p is swallowed without adding a stream record',
	async price => {
		const socket = await open();
		await deliver(socket, { symbol: 'BTC-USDT', price });
		expect(context.module.getAllMarketTickerStream()).toEqual({});
	}
);
test('unsupported message types do not parse their invalid payload', async () => {
	const socket = await open();
	await deliver(socket, 'not json', 'ping');
	expect(context.module.getAllMarketTickerStream()).toEqual({});
});
test('availability predicate failure is swallowed by the existing message catch', async () => {
	const socket = await open({ isAvailablePairCurrencyFn: { code: '() => false' } });
	log.mockClear();
	await deliver(socket, { symbol: 'BTC-USDT', price: 80 });
	expect(context.module.getAllMarketTickerStream()).toEqual({});
	expect(log).toHaveBeenCalledWith(expect.stringContaining('is not available'));
	expect(log.mock.calls.filter(([line]) => String(line).startsWith('Dropped '))).toEqual([]);
});
test('missing symbol is swallowed rather than inventing a ticker', async () => {
	const socket = await open();
	await deliver(socket, { price: 80 });
	expect(context.module.getAllMarketTickerStream()).toEqual({});
});
test('subscription-ID acknowledgements retain independent ticker-price associations', async () => {
	const socket = await open({ pathToTicker: [], pathToSubscriptionId: ['id'] });
	await deliver(socket, { id: 7 });
	await deliver(socket, { id: 7, price: 80 });
	await context.module.connectAndSend([market], ['ETH-USD']);
	await deliver(socket, { id: 9 });
	await deliver(socket, { id: 9, price: 100 });
	await deliver(socket, { id: 7, price: 81 });
	expect(context.module.getAllMarketTickerStream()['alpha.invalid'].data).toMatchObject({
		ticker: 'ETH-USD',
		tickerPrices: { 'BTC-USDT': quote(81), 'ETH-USD': quote(100) },
		subscriptionId: { 7: 'BTC-USDT', 9: 'ETH-USD' },
	});
	expect(context.clients).toHaveLength(1);
});
test.each(['utf8', 'binary'])(
	'ID queue drains unique requests through %s confirmations without advancing on old prices',
	async type => {
		const socket = await open({ pathToTicker: [], pathToSubscriptionId: ['id'] }, [
			'BTC-USDT',
			'ETH-USD',
			'BTC-USDT',
		]);
		expect(socket.sent).toEqual(['{"symbol":"BTC-USDT"}']);
		await deliver(socket, { id: 7 }, type);
		expect(socket.sent).toEqual(['{"symbol":"BTC-USDT"}', '{"symbol":"ETH-USD"}']);
		await deliver(socket, { id: 7, price: 81 }, type);
		expect(socket.sent).toHaveLength(2);
		await deliver(socket, { id: 9, price: 100 }, type);
		expect(socket.sent).toHaveLength(2);
		await deliver(socket, { id: 7, price: 82 }, type);
		await deliver(socket, { id: 9, price: 101 }, type);
		expect(socket.sent).toHaveLength(2);
		expect(
			context.module.getAllMarketTickerStream()['alpha.invalid'].data.tickerPrices
		).toEqual({
			'BTC-USDT': quote(82),
			'ETH-USD': quote(101),
		});
	}
);
test('additional ID requests wait for the outstanding subscription confirmation', async () => {
	const socket = await open({ pathToTicker: [], pathToSubscriptionId: ['id'] });
	await context.module.connectAndSend([market], ['ETH-USD']);
	expect(socket.sent).toEqual(['{"symbol":"BTC-USDT"}']);
	await deliver(socket, { heartbeat: true });
	expect(socket.sent).toHaveLength(1);
	await deliver(socket, { id: 7, price: 80 });
	expect(socket.sent).toEqual(['{"symbol":"BTC-USDT"}', '{"symbol":"ETH-USD"}']);
	await deliver(socket, { id: 9, price: 100 });
	expect(context.module.getAllMarketTickerStream()['alpha.invalid'].data.tickerPrices).toEqual({
		'BTC-USDT': quote(80),
		'ETH-USD': quote(100),
	});
});
test.each([[['LTC-USDT', 'BTC-USDT', 'ETH-USD']], [['BTC-USDT', 'LTC-USDT', 'ETH-USD']]])(
	'unsupported entries in ID queue %j do not block supported tickers',
	async tickers => {
		const socket = await open({ pathToTicker: [], pathToSubscriptionId: ['id'] }, tickers);
		expect(socket.sent).toEqual(['{"symbol":"BTC-USDT"}']);
		await deliver(socket, { id: 7 });
		expect(socket.sent).toEqual(['{"symbol":"BTC-USDT"}', '{"symbol":"ETH-USD"}']);
	}
);
test('ID queues and reused numeric IDs are independent across exchange hosts', async () => {
	const markets = ['Alpha', 'Beta'].map(name =>
		exchangeMarket(name, { pathToTicker: [], pathToSubscriptionId: ['id'] })
	);
	context.manager.setMarketsFromDB(markets);
	await context.module.connectAndSend(markets, ['BTC-USDT', 'ETH-USD']);
	const alpha = connection('alpha.invalid');
	const beta = connection('beta.invalid');
	context.clients[0].emit('connect', alpha);
	context.clients[1].emit('connect', beta);
	await deliver(alpha, { id: 7 });
	expect(alpha.sent).toEqual(['{"symbol":"BTC-USDT"}', '{"symbol":"ETH-USD"}']);
	expect(beta.sent).toEqual(['{"symbol":"BTC-USDT"}']);
	await deliver(beta, { id: 7 });
	expect(beta.sent).toEqual(['{"symbol":"BTC-USDT"}', '{"symbol":"ETH-USD"}']);
});
test('reconnect restores confirmed and unconfirmed ID requests and resets old ID mappings', async () => {
	const first = await open({ pathToTicker: [], pathToSubscriptionId: ['id'] }, [
		'BTC-USDT',
		'ETH-USD',
		'BTC-USDT',
	]);
	await deliver(first, { id: 7 });
	first.close();
	await clock.run([...clock.timeouts.keys()][0]);
	const second = connection('alpha.invalid');
	context.clients[1].emit('connect', second);
	expect(second.sent).toEqual(['{"symbol":"BTC-USDT"}']);
	await deliver(second, { id: 7, price: 100 });
	expect(second.sent).toEqual(['{"symbol":"BTC-USDT"}', '{"symbol":"ETH-USD"}']);
	expect(context.module.getAllMarketTickerStream()['alpha.invalid'].data.tickerPrices).toEqual({
		'BTC-USDT': quote(100),
	});
});
test('explicit close-all discards abandoned ID requests before a fresh connection', async () => {
	await open({ pathToTicker: [], pathToSubscriptionId: ['id'] }, ['BTC-USDT', 'ETH-USD']);
	await context.module.close({ allMarkets: true });
	await context.module.connectAndSend([market], ['ETH-USD']);
	const socket = connection('alpha.invalid');
	context.clients[1].emit('connect', socket);
	await deliver(socket, { id: 7 });
	expect(socket.sent).toEqual(['{"symbol":"ETH-USD"}']);
});
test('an unknown subscription ID is swallowed without creating a price record', async () => {
	const socket = await open({ pathToTicker: [], pathToSubscriptionId: ['id'] });
	await deliver(socket, { price: 80 });
	expect(context.module.getAllMarketTickerStream()).toEqual({});
});
test('repeated host connects do not construct a second client while connecting or open', async () => {
	market = exchangeMarket();
	context.manager.setMarketsFromDB([market]);
	await context.module.connectAndSend([market], ['BTC-USDT']);
	await context.module.connectAndSend([market], ['BTC-USDT']);
	const socket = connection('alpha.invalid');
	context.clients[0].emit('connect', socket);
	await context.module.connectAndSend([market], ['BTC-USDT']);
	expect(context.clients).toHaveLength(1);
	expect(socket.sent).toEqual(['{"symbol":"BTC-USDT"}']);
});
test('unsupported ticker sends no subscription but still opens its configured host', async () => {
	const socket = await open({}, ['LTC-USDT']);
	expect(socket.sent).toEqual([]);
	expect(context.clients[0].connect).toHaveBeenCalledTimes(1);
});
test('ping cadence is frequency minus one second and disconnected ticks cancel it', async () => {
	const socket = await open({ pingFrequencyInSeconds: 3 });
	const [timer] = clock.intervals.keys();
	expect(timer.delay).toBe(2000);
	await clock.run(timer);
	expect(socket.sent.at(-1)).toBe('ping');
	socket.connected = false;
	await clock.run(timer);
	expect(clock.intervals.size).toBe(0);
});
test.each([
	[0.5, 1000],
	[1, 1000],
	[1.5, 1000],
	[2, 1000],
	[3, 2000],
	[30, 29000],
])('%s-second pings schedule a bounded %sms interval', async (frequency, delay) => {
	const socket = await open({ pingFrequencyInSeconds: frequency });
	const [timer] = clock.intervals.keys();
	expect(timer.delay).toBe(delay);
	expect(socket.sent).toEqual(['{"symbol":"BTC-USDT"}']);
	await clock.run(timer);
	expect(socket.sent).toEqual(['{"symbol":"BTC-USDT"}', 'ping']);
	await context.module.close({ allMarkets: true });
	expect(clock.intervals.size).toBe(0);
});
test.each([undefined, null, 0])('ping frequency %p leaves heartbeats disabled', async frequency => {
	await open({ pingFrequencyInSeconds: frequency });
	expect(clock.intervals.size).toBe(0);
});
test('error invalidates every cached ticker and recovery restores only fresh quotes', async () => {
	const socket = await open();
	await deliver(socket, { symbol: 'BTC-USDT', price: 80 });
	await deliver(socket, { symbol: 'ETH-USD', price: 90 });
	socket.emit('error', new Error('controlled error'));
	expect(context.module.getAllMarketTickerStream()['alpha.invalid']).toMatchObject({
		connected: false,
		data: { price: null, tickerPrices: null },
	});
	await deliver(socket, { symbol: 'BTC-USDT', price: 100 });
	expect(context.module.getAllMarketTickerStream()['alpha.invalid']).toMatchObject({
		connected: true,
		data: { tickerPrices: { 'BTC-USDT': quote(100) } },
	});
	expect(context.module.getMarketTickerStream(null, 'ETH-USD')).toEqual({});
});

test.each([
	{ symbol: 'BTC-USDT' },
	{ symbol: 'BTC-USDT', price: 'bad' },
	{ symbol: 'BTC-USDT', error: 'rate limit' },
])('a %j frame without a valid requested price removes the stored quote', async frame => {
	const socket = await open();
	await deliver(socket, { symbol: 'BTC-USDT', price: 80 });
	await deliver(socket, frame);
	expect(context.module.getMarketTickerStream(null, 'BTC-USDT')).toEqual({});
	expect(context.module.getAllMarketTickerStream()['alpha.invalid'].data.tickerPrices).toEqual(
		{}
	);
});

test('an unattributable price cannot overwrite the requested ticker quote', async () => {
	const socket = await open();
	await deliver(socket, { symbol: 'BTC-USDT', price: 80 });
	await deliver(socket, { price: 90 });
	expect(context.module.getAllMarketTickerStream()['alpha.invalid'].data).toMatchObject({
		ticker: 'BTC-USDT',
		price: 80,
		tickerPrices: { 'BTC-USDT': quote(80) },
	});
	expect(
		context.module.getAllMarketTickerStream()['alpha.invalid'].data.tickerPrices.null
	).toBeUndefined();
});

const bybitLike = {
	pathToTicker: ['data', 's'],
	pathToTickerAlternates: [['data', 'symbol']],
	pathToBidPrice: ['data', 'b'],
	pathToAskPrice: ['data', 'a'],
	pathToPrice: ['data', 'lastPrice'],
	quoteTtlMs: 5000,
};

test('an alternate ticker path attributes a frame that lacks the primary field', async () => {
	const socket = await open(bybitLike);
	await deliver(socket, { data: { symbol: 'BTC-USDT', lastPrice: '50' } });
	expect(
		context.module.getAllMarketTickerStream()['alpha.invalid'].data.tickerPrices['BTC-USDT']
	).toMatchObject({ last: 50 });
});

test('a supplementary-channel frame merges missing fields from a fresh quote', async () => {
	const socket = await open(bybitLike);
	await deliver(socket, { data: { s: 'BTC-USDT', b: '10', a: '11' } });
	await deliver(socket, { data: { symbol: 'BTC-USDT', lastPrice: '10.5' } });
	expect(
		context.module.getAllMarketTickerStream()['alpha.invalid'].data.tickerPrices['BTC-USDT']
	).toMatchObject({ bid: 10, ask: 11, last: 10.5 });
});

test('missing fields are not merged once the stored quote exceeds its TTL', async () => {
	const socket = await open(bybitLike);
	await deliver(socket, { data: { s: 'BTC-USDT', b: '10', a: '11' } });
	jest.setSystemTime(Date.now() + 6000);
	await deliver(socket, { data: { symbol: 'BTC-USDT', lastPrice: '10.5' } });
	expect(
		context.module.getAllMarketTickerStream()['alpha.invalid'].data.tickerPrices['BTC-USDT']
	).toMatchObject({ bid: null, ask: null, last: 10.5 });
});

test('a frame failing every ticker path is dropped without storing a quote', async () => {
	const socket = await open(bybitLike);
	await deliver(socket, { data: { x: 'BTC-USDT', lastPrice: '50' } });
	expect(context.module.getAllMarketTickerStream()).toEqual({});
});

test('a wrong-ticker price does not replace or clear the requested ticker quote', async () => {
	const socket = await open({}, ['BTC-USDT', 'ETH-USD']);
	await deliver(socket, { symbol: 'BTC-USDT', price: 80 });
	await deliver(socket, { symbol: 'ETH-USD', price: 90 });
	expect(context.module.getMarketTickerStream(null, 'BTC-USDT')['alpha.invalid'].data.price).toBe(
		80
	);
	expect(context.module.getMarketTickerStream(null, 'ETH-USD')['alpha.invalid'].data.price).toBe(
		90
	);
});

test('explicit stop invalidates quotes before the asynchronous close event', async () => {
	const socket = await open();
	await deliver(socket, { symbol: 'BTC-USDT', price: 80 });
	socket.close.mockImplementation(() => {});
	await context.module.close({ markets: ['Alpha'] });
	expect(context.module.getAllMarketTickerStream()['alpha.invalid']).toMatchObject({
		connected: false,
		data: { price: null, tickerPrices: null },
	});
	await deliver(socket, { symbol: 'BTC-USDT', price: 1 });
	expect(context.module.getMarketTickerStream(null, 'BTC-USDT')).toEqual({});
});

test('retired connection callbacks cannot corrupt a replacement or schedule retries', async () => {
	const first = await open();
	await deliver(first, { symbol: 'BTC-USDT', price: 80 });
	first.close();
	await clock.run([...clock.timeouts.keys()][0]);
	const next = connection('alpha.invalid');
	context.clients[1].emit('connect', next);
	await deliver(next, { symbol: 'BTC-USDT', price: 100 });
	first.emit('error', new Error('late retired error'));
	first.emit('close');
	await deliver(first, { symbol: 'BTC-USDT', price: 1 });
	expect(context.module.getMarketTickerStream(null, 'BTC-USDT')['alpha.invalid'].data.price).toBe(
		100
	);
	expect(clock.timeouts.size).toBe(0);
});

test.each(['error', 'close'])(
	'a %s during message delivery cannot restore invalidated quotes',
	async event => {
		const socket = await open();
		await deliver(socket, { symbol: 'BTC-USDT', price: 80 });
		const pending = deliver(socket, { symbol: 'BTC-USDT', price: 1 });
		if (event === 'close') socket.close();
		else socket.emit('error', new Error('error during delivery'));
		await pending;
		expect(context.module.getAllMarketTickerStream()['alpha.invalid']).toMatchObject({
			connected: false,
			data: { price: null, tickerPrices: null },
		});
	}
);
test('close clears stream prices/ping, schedules one 30-second retry and close-all cancels it', async () => {
	const socket = await open({ pingFrequencyInSeconds: 3 });
	await deliver(socket, { symbol: 'BTC-USDT', price: 80 });
	socket.close();
	socket.emit('close');
	expect(context.module.getAllMarketTickerStream()['alpha.invalid']).toMatchObject({
		connected: false,
		data: { price: null, tickerPrices: null },
	});
	expect(clock.intervals.size).toBe(0);
	expect([...clock.timeouts.keys()].map(timer => timer.delay)).toEqual([30000]);
	await context.module.close({ allMarkets: true });
	expect(clock.timeouts.size).toBe(0);
});
test('failed hosts retry independently without reconnecting healthy hosts', async () => {
	const markets = [exchangeMarket('Alpha'), exchangeMarket('Beta')];
	context.manager.setMarketsFromDB(markets);
	await context.module.connectAndSend(markets, ['BTC-USDT']);
	const healthy = connection('beta.invalid');
	context.clients[1].emit('connect', healthy);
	context.clients[0].emit('connectFailed', new Error('controlled dial failure'));
	context.clients[0].emit('connectFailed', new Error('duplicate failure'));
	expect(clock.timeouts.size).toBe(1);
	await clock.run([...clock.timeouts.keys()][0]);
	expect(context.clients).toHaveLength(3);
	expect(context.clients[2].connect).toHaveBeenCalledWith('wss://alpha.invalid/feed');
	expect(healthy.close).not.toHaveBeenCalled();
});
test('synchronous connect exceptions enter the same bounded retry path', async () => {
	market = exchangeMarket();
	context.manager.setMarketsFromDB([market]);
	context.failNextConnect(new Error('controlled synchronous dial failure'));
	await context.module.connectAndSend([market], ['BTC-USDT']);
	expect(context.module.getWebSocketConnections()['alpha.invalid']).toMatchObject({
		connected: false,
		closeDescription: 'Error: controlled synchronous dial failure',
	});
	const [timer] = clock.timeouts.keys();
	expect(timer.delay).toBe(30000);
	await clock.run(timer);
	expect(context.clients).toHaveLength(2);
});
test('selective close stops the selected market and its heartbeat once', async () => {
	const socket = await open({ pingFrequencyInSeconds: 3 });
	await context.module.close({ markets: ['alpha', 'ALPHA'] });
	expect(socket.close).toHaveBeenCalledTimes(1);
	expect(clock.intervals.size).toBe(0);
	expect(clock.timeouts.size).toBe(0);
});

test('selective close preserves other markets and their heartbeats', async () => {
	const markets = ['Alpha', 'Beta'].map(name =>
		exchangeMarket(name, { pingFrequencyInSeconds: 3 })
	);
	context.manager.setMarketsFromDB(markets);
	await context.module.connectAndSend(markets, ['BTC-USDT']);
	const sockets = markets.map((entry, index) => {
		const socket = connection(entry.com.api.websocket.host);
		context.clients[index].emit('connect', socket);
		return socket;
	});
	await context.module.close({ markets: ['Alpha'] });
	expect(sockets[0].close).toHaveBeenCalledTimes(1);
	expect(sockets[1].close).not.toHaveBeenCalled();
	expect(clock.intervals.size).toBe(1);
	expect(clock.timeouts.size).toBe(0);
});

test('selective close aborts pending dials and ignores their late callbacks', async () => {
	market = exchangeMarket();
	context.manager.setMarketsFromDB([market]);
	await context.module.connectAndSend([market], ['BTC-USDT']);
	const client = context.clients[0];
	const status = await context.module.close({ markets: ['Alpha'] });
	expect(client.abort).toHaveBeenCalledTimes(1);
	expect(status['alpha.invalid']).toMatchObject({ connected: false, state: 'closed' });
	client.emit('connectFailed', new Error('late failure after abort'));
	const late = connection('alpha.invalid');
	client.emit('connect', late);
	expect(late.close).toHaveBeenCalledTimes(1);
	expect(late.sent).toEqual([]);
	expect(clock.timeouts.size).toBe(0);
	expect(clock.intervals.size).toBe(0);
});

test('selective close cancels a retry and permits an explicit fresh open', async () => {
	const first = await open();
	first.close();
	expect(clock.timeouts.size).toBe(1);
	await context.module.close({ markets: ['Alpha'] });
	expect(clock.timeouts.size).toBe(0);
	await context.module.connectAndSend([market], ['BTC-USDT']);
	const next = connection('alpha.invalid');
	context.clients[1].emit('connect', next);
	expect(next.sent).toEqual(['{"symbol":"BTC-USDT"}']);
	expect(next.close).not.toHaveBeenCalled();
});

test('empty or unknown selections do not close active markets', async () => {
	const socket = await open();
	await context.module.close({ markets: [] });
	await context.module.close({ markets: ['Missing'] });
	expect(socket.close).not.toHaveBeenCalled();
});
test('stream lookup filters market names and ticker case without scalar failures', async () => {
	const socket = await open();
	await deliver(socket, { symbol: 'BTC-USDT', price: 80 });
	expect(Object.keys(context.module.getMarketTickerStream(['ALPHA'], 'btc-usdt'))).toEqual([
		'alpha.invalid',
	]);
	expect(context.module.getMarketTickerStream(['Missing'], 'BTC-USDT')).toEqual({});
	expect(context.module.getMarketTickerStream([], 'BTC-USDT')).toEqual({});
	expect(context.module.getMarketTickerStream(null, 'ETH-USD')).toEqual({});
});

test('an earlier ticker retains its own price, raw frame and timestamp after another quote', async () => {
	const socket = await open();
	await deliver(socket, { symbol: 'BTC-USDT', price: 80 });
	await context.module.connectAndSend([market], ['ETH-USD']);
	jest.setSystemTime(new Date(new Date(now).getTime() + 1000));
	await deliver(socket, { symbol: 'ETH-USD', price: 100 });
	const earlier = context.module.getMarketTickerStream(null, 'BTC-USDT')['alpha.invalid'];
	expect(earlier).toMatchObject({
		rawData: '{"symbol":"BTC-USDT","price":80}',
		data: {
			ticker: 'BTC-USDT',
			price: 80,
			timestamp: new Date(now),
			marketTicker: { symbol: 'BTC-USDT', price: 80 },
		},
	});
	expect(context.module.getMarketTickerStream(null, 'ETH-USD')['alpha.invalid'].data.price).toBe(
		100
	);
	expect(context.module.getAllMarketTickerStream()['alpha.invalid'].data.price).toBe(100);
});
