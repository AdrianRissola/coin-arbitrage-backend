const { connection, deliver, exchangeMarket, loadExchange } = require('../support/ws-runtime.cjs');

const tickers = Array.from({ length: 8 }, (_, index) => `T${index + 1}-USD`);
const variable = name => '$'.concat(`{${name}}`);
let context;
let market;
let log;
const setup = async (policy = {}, overrides = {}, requested = tickers.slice(0, 7)) => {
	market = exchangeMarket('Alpha', {
		...overrides,
		tickers,
		policy: {
			minConnectIntervalMs: 0,
			reconnect: { jitterRatio: 0 },
			...policy,
		},
	});
	context.manager.setMarketsFromDB([market]);
	await context.module.connectAndSend([market], requested);
};
const connect = index => {
	const socket = connection('alpha.invalid');
	context.clients[index].emit('connect', socket);
	return socket;
};
beforeEach(() => {
	jest.useFakeTimers({ now: 1700000000000, doNotFake: ['performance', 'nextTick'] });
	log = jest.spyOn(console, 'log').mockImplementation(() => {});
	context = loadExchange();
});
afterEach(async () => {
	await context.module.close({ allMarkets: true });
	expect(jest.getTimerCount()).toBe(0);
	jest.useRealTimers();
});

test('seven per-ticker subscriptions are paced in rolling windows', async () => {
	await setup({ maxMessagesPerSecond: 2 });
	const socket = connect(0);
	expect(socket.sent).toHaveLength(2);
	jest.advanceTimersByTime(999);
	expect(socket.sent).toHaveLength(2);
	jest.advanceTimersByTime(2001);
	expect(socket.sent).toEqual(tickers.slice(0, 7).map(ticker => `{"symbol":"${ticker}"}`));
});

test('batch subscriptions are chunked and replayed on reconnect', async () => {
	await setup(
		{
			maxMessagesPerSecond: 10,
			subscribe: {
				mode: 'batch',
				batchRequest: `["${variable('items')}"]`,
				item: variable('ticker'),
				separator: '","',
				maxItemsPerRequest: 3,
			},
		},
		{},
		tickers
	);
	const first = connect(0);
	expect(first.sent.map(JSON.parse)).toEqual([
		tickers.slice(0, 3),
		tickers.slice(3, 6),
		tickers.slice(6, 8),
	]);
	first.close();
	jest.advanceTimersByTime(30000);
	const second = connect(1);
	expect(second.sent).toEqual(first.sent);
});

test.each(['batch', 'replaceAll'])(
	'%s subscriptions work without Array.prototype.at',
	async mode => {
		await setup(
			{
				maxMessagesPerSecond: 10,
				coalesceMs: 0,
				subscribe: {
					mode,
					batchRequest: `["${variable('items')}"]`,
					item: variable('ticker'),
					separator: '","',
					maxItemsPerRequest: 8,
				},
			},
			{},
			tickers.slice(0, 2)
		);
		const arrayPrototype = Object.getPrototypeOf([]);
		const original = Object.getOwnPropertyDescriptor(arrayPrototype, 'at');
		let socket;
		try {
			Object.defineProperty(arrayPrototype, 'at', {
				configurable: true,
				writable: true,
				value: undefined,
			});
			socket = connect(0);
		} finally {
			if (original) Object.defineProperty(arrayPrototype, 'at', original);
			else Reflect.deleteProperty(arrayPrototype, 'at');
		}
		expect(socket.sent.map(JSON.parse)).toEqual([tickers.slice(0, 2)]);
	}
);

test('replaceAll coalesces additions and sends the complete set', async () => {
	await setup(
		{
			maxMessagesPerSecond: 10,
			coalesceMs: 250,
			subscribe: {
				mode: 'replaceAll',
				batchRequest: `["${variable('items')}"]`,
				item: variable('ticker'),
				separator: '","',
				maxItemsPerRequest: 8,
			},
		},
		{},
		tickers.slice(0, 2)
	);
	const socket = connect(0);
	await context.module.connectAndSend([market], [tickers[2]]);
	await context.module.connectAndSend([market], [tickers[3]]);
	expect(socket.sent).toHaveLength(1);
	jest.advanceTimersByTime(250);
	expect(socket.sent.map(JSON.parse)).toEqual([tickers.slice(0, 2), tickers.slice(0, 4)]);
});

test('repeated requests are deduplicated before and after reconnect', async () => {
	await setup({}, {}, [tickers[0]]);
	const first = connect(0);
	await context.module.connectAndSend([market], [tickers[0], tickers[0]]);
	jest.advanceTimersByTime(250);
	expect(first.sent).toEqual([`{"symbol":"${tickers[0]}"}`]);
	first.close();
	jest.advanceTimersByTime(30000);
	const second = connect(1);
	await context.module.connectAndSend([market], [tickers[0]]);
	jest.advanceTimersByTime(250);
	expect(second.sent).toEqual(first.sent);
});

test('post-connect delay prevents all outgoing messages', async () => {
	await setup({ postConnectDelayMs: 1000 }, {}, [tickers[0]]);
	const socket = connect(0);
	jest.advanceTimersByTime(999);
	expect(socket.sent).toEqual([]);
	jest.advanceTimersByTime(1);
	expect(socket.sent).toHaveLength(1);
});

test('idle heartbeat suppression, control reply and plain text frames', async () => {
	await setup(
		{
			maxMessagesPerSecond: 10,
			heartbeat: {
				message: `{"heartbeat":${variable('id')}}`,
				intervalSeconds: 1,
				onlyWhenIdle: true,
				reply: {
					matchPath: ['type'],
					matchValue: 'ping',
					template: `{"pong":${variable('echoId')}}`,
					echoPath: ['id'],
				},
			},
		},
		{},
		[tickers[0]]
	);
	const socket = connect(0);
	await deliver(socket, 'pong');
	jest.advanceTimersByTime(1000);
	expect(socket.sent).toHaveLength(1);
	jest.advanceTimersByTime(1000);
	expect(socket.sent[1]).toBe('{"heartbeat":2}');
	await deliver(socket, { type: 'ping', id: 42 });
	expect(socket.sent[2]).toBe('{"pong":42}');
	jest.advanceTimersByTime(1000);
	expect(socket.sent).toHaveLength(3);
});

test('reply-only heartbeat skips missing echo values and starts no interval', async () => {
	await setup(
		{
			heartbeat: {
				reply: {
					matchPath: ['type'],
					matchValue: 'ping',
					template: `{"pong":${variable('echoId')}}`,
					echoPath: ['id'],
				},
			},
		},
		{},
		[tickers[0]]
	);
	const socket = connect(0);
	expect(jest.getTimerCount()).toBe(0);
	log.mockClear();
	await deliver(socket, { type: 'ping' });
	await deliver(socket, { type: 'ping', id: null });
	expect(socket.sent).toHaveLength(1);
	expect(log).toHaveBeenCalledTimes(1);
	await deliver(socket, { type: 'ping', id: 42 });
	expect(socket.sent[1]).toBe('{"pong":42}');
	expect(jest.getTimerCount()).toBe(0);
});

test('subscription time and nonce reflect the actual paced send', async () => {
	await setup(
		{
			maxMessagesPerSecond: 1,
			subscribe: {
				mode: 'batch',
				batchRequest: `{"time":${variable('time')},"nonce":${variable(
					'nonce'
				)},"items":[${variable('items')}]}`,
				item: `"${variable('ticker')}"`,
				maxItemsPerRequest: 1,
			},
		},
		{},
		tickers.slice(0, 2)
	);
	const socket = connect(0);
	expect(JSON.parse(socket.sent[0])).toMatchObject({ time: 1700000000, nonce: 1700000000000 });
	jest.advanceTimersByTime(1000);
	expect(JSON.parse(socket.sent[1])).toMatchObject({ time: 1700000001, nonce: 1700000001000 });
});

test('invalid policy is isolated from valid markets in the same request', async () => {
	const invalid = exchangeMarket('Alpha', { policy: { maxMessagesPerSecond: 0 } });
	const valid = exchangeMarket('Beta');
	context.manager.setMarketsFromDB([invalid, valid]);
	const result = await context.module.connectAndSend([invalid, valid], ['BTC-USDT']);
	expect(result['alpha.invalid']).toMatchObject({
		connected: false,
		state: 'closed',
		closeDescription: expect.stringContaining('invalid policy: wsPolicy: maxMessagesPerSecond'),
	});
	expect(context.clients).toHaveLength(1);
	const socket = connection('beta.invalid');
	context.clients[0].emit('connect', socket);
	expect(socket.sent).toEqual(['{"symbol":"BTC-USDT"}']);
	expect(context.module.getWebSocketConnections()['beta.invalid'].connected).toBe(true);
});

test('backoff grows, resets after stability and applies rate-limit cooldown', async () => {
	await setup({}, {}, [tickers[0]]);
	let socket = connect(0);
	socket.close();
	jest.advanceTimersByTime(29999);
	expect(context.clients).toHaveLength(1);
	jest.advanceTimersByTime(1);
	socket = connect(1);
	socket.close();
	jest.advanceTimersByTime(59999);
	expect(context.clients).toHaveLength(2);
	jest.advanceTimersByTime(1);
	socket = connect(2);
	jest.advanceTimersByTime(60000);
	socket.close();
	jest.advanceTimersByTime(30000);
	context.clients[3].emit(
		'connectFailed',
		new Error('Server responded with a non-101 status: 429')
	);
	jest.advanceTimersByTime(599999);
	expect(context.clients).toHaveLength(4);
	jest.advanceTimersByTime(1);
	expect(context.clients).toHaveLength(5);
});

test('shards are spaced, replayed and invalidate only their own ticker quotes', async () => {
	await setup({
		maxMessagesPerSecond: 10,
		maxSubscriptionsPerConnection: 3,
		minConnectIntervalMs: 1000,
	});
	const first = connect(0);
	jest.advanceTimersByTime(999);
	expect(context.clients).toHaveLength(1);
	jest.advanceTimersByTime(1);
	const second = connect(1);
	jest.advanceTimersByTime(1000);
	const third = connect(2);
	expect([first.sent.length, second.sent.length, third.sent.length]).toEqual([3, 3, 1]);
	expect(Object.keys(context.module.getWebSocketConnections())).toEqual(['alpha.invalid']);
	expect(context.module.getWebSocketConnections()['alpha.invalid'].connected).toBe(true);
	await Promise.all([
		deliver(first, { symbol: tickers[0], price: 10 }),
		deliver(second, { symbol: tickers[3], price: 20 }),
		deliver(third, { symbol: tickers[6], price: 30 }),
	]);
	tickers
		.filter((ticker, index) => [0, 3, 6].includes(index))
		.forEach(ticker =>
			expect(
				context.module.getMarketTickerStream(null, ticker)['alpha.invalid']
			).toBeDefined()
		);
	second.close();
	expect(context.module.getWebSocketConnections()['alpha.invalid'].connected).toBe(true);
	expect(context.module.getMarketTickerStream(null, tickers[3])).toEqual({});
	expect(context.module.getMarketTickerStream(null, tickers[0])['alpha.invalid']).toBeDefined();
	expect(context.module.getMarketTickerStream(null, tickers[6])['alpha.invalid']).toBeDefined();
	jest.advanceTimersByTime(30000);
	const replacement = connect(3);
	expect(replacement.sent).toEqual(second.sent);
});

test('queue subscription ids are isolated across shards', async () => {
	await setup(
		{ maxSubscriptionsPerConnection: 1, maxMessagesPerSecond: 10 },
		{ pathToTicker: [], pathToSubscriptionId: ['id'] },
		tickers.slice(0, 2)
	);
	const first = connect(0);
	const second = connect(1);
	await deliver(first, { id: 7 });
	await deliver(second, { id: 7 });
	await deliver(first, { id: 7, price: 10 });
	await deliver(second, { id: 7, price: 20 });
	expect(context.module.getMarketTickerStream(null, tickers[0])['alpha.invalid'].data.price).toBe(
		10
	);
	expect(context.module.getMarketTickerStream(null, tickers[1])['alpha.invalid'].data.price).toBe(
		20
	);
	second.close();
	jest.advanceTimersByTime(30000);
	const replacement = connect(2);
	await deliver(replacement, { id: 7 });
	await deliver(replacement, { id: 7, price: 30 });
	expect(context.module.getMarketTickerStream(null, tickers[0])['alpha.invalid'].data.price).toBe(
		10
	);
	expect(context.module.getMarketTickerStream(null, tickers[1])['alpha.invalid'].data.price).toBe(
		30
	);
});

test('a market without policy uses functional default settings', async () => {
	market = exchangeMarket('Alpha');
	context.manager.setMarketsFromDB([market]);
	await context.module.connectAndSend([market], ['BTC-USDT']);
	const socket = connect(0);
	expect(socket.sent).toEqual(['{"symbol":"BTC-USDT"}']);
});
