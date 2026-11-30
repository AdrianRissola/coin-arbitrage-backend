const { EventEmitter } = require('node:events');
const {
	parseArgs,
	maxFramesPerSecond,
	printPlan,
	summary,
	loadRuntime,
	main,
	runSmoke,
} = require('../../../scripts/ws-smoke-test');

const originalUri = process.env.MONGO_DB_URI;
afterEach(() => {
	if (originalUri === undefined) delete process.env.MONGO_DB_URI;
	else process.env.MONGO_DB_URI = originalUri;
});

test('parses defaults and repeatable selections', () => {
	const defaults = parseArgs([]);
	expect(defaults).toMatchObject({
		run: false,
		tickers: ['BTC-USDT', 'ETH-USDT', 'SOL-USDT'],
		seconds: 12,
	});
	expect(defaults.markets.length).toBeGreaterThan(1);
	expect(
		parseArgs([
			'--run',
			'--market',
			'A',
			'--market',
			'B',
			'--tickers',
			'btc-usdt, ETH-USD',
			'--seconds',
			'5',
		])
	).toEqual({ run: true, markets: ['A', 'B'], tickers: ['BTC-USDT', 'ETH-USD'], seconds: 5 });
});
test.each([
	['--bad'],
	['--market'],
	['--tickers', ''],
	['--tickers', 'BAD'],
	['--seconds', '4'],
	['--seconds', '61'],
	['--seconds', '5.5'],
])('rejects invalid args %j', args => expect(() => parseArgs(args)).toThrow());
test('rolling second includes simultaneous frames but excludes the 1000ms boundary', () => {
	expect(maxFramesPerSecond([{ time: 1000 }, { time: 0 }, { time: 999 }, { time: 1000 }])).toBe(
		3
	);
	expect(maxFramesPerSecond([])).toBe(0);
});
test('plan and summary are deterministic', () => {
	expect(printPlan({ markets: ['A', 'B'], tickers: ['BTC-USDT'], seconds: 5 })).toContain(
		'Markets: A, B'
	);
	expect(
		summary([
			{
				name: 'A',
				connected: true,
				frames: [{ time: 0 }],
				inbound: 2,
				quotes: [{ twoSided: true }],
			},
		])
	).toContain('A | yes | 1 | 1 | 2 | 1/1');
});
test('default invocation never loads runtime or constructs a websocket client', async () => {
	const runtime = jest.fn(() => {
		throw new Error('unexpected runtime');
	});
	const output = jest.fn();
	await main([], { output, runtime });
	expect(runtime).not.toHaveBeenCalled();
	expect(output).toHaveBeenCalledWith(expect.stringContaining('DRY RUN (no connections)'));
});

test('runtime disables automatic database writes before loading models', () => {
	const mongoose = { set: jest.fn() };
	const dotenv = { config: jest.fn() };
	const load = jest.fn(name => {
		if (name === 'dotenv') return dotenv;
		if (name === 'mongoose') return mongoose;
		if (name === '../model/Market') {
			expect(mongoose.set).toHaveBeenCalledWith('autoIndex', false);
			expect(mongoose.set).toHaveBeenCalledWith('autoCreate', false);
		}
		return {};
	});
	expect(loadRuntime(load).mongoose).toBe(mongoose);
	expect(dotenv.config).toHaveBeenCalledTimes(1);
});

test('live orchestration uses injected transports sequentially and restores hooks', async () => {
	process.env.MONGO_DB_URI = 'mongodb://unit.invalid/test';
	const market = name => ({
		name,
		com: {
			api: {
				websocket: {
					host: `${name}.invalid`,
					tickers: ['BTC-USDT'],
					pathToBidPrice: ['bid'],
					pathToAskPrice: ['ask'],
					tickerPattern: { separator: '-', currencies: [] },
					policy: { maxSubscriptionsPerConnection: 1 },
				},
			},
		},
	});
	const FakeSocket = function FakeSocket() {
		EventEmitter.call(this);
	};
	Object.setPrototypeOf(FakeSocket.prototype, EventEmitter.prototype);
	FakeSocket.prototype.sendUTF = jest.fn(payload => {
		if (payload === 'failed') throw new Error('failed send');
	});
	FakeSocket.prototype.sendBytes = jest.fn();
	class FakeTransport extends EventEmitter {
		connect() {
			this.emit('connect', new FakeSocket());
		}
	}
	const manager = { setMarketsFromDB: jest.fn() };
	const mongoose = {
		connect: jest.fn().mockResolvedValue(),
		disconnect: jest.fn().mockResolvedValue(),
		connection: { name: 'test' },
	};
	const logger = { logDataByHost: jest.fn() };
	const calls = [];
	let activeSocket;
	const client = {
		close: jest.fn(async () => {
			calls.push('close');
			if (activeSocket) {
				activeSocket.emit('close', 1000, 'closed');
				activeSocket = null;
			}
		}),
		connectAndSend: jest.fn(async ([item]) => {
			calls.push(`connect ${item.name}`);
			const transport = new FakeTransport();
			transport.on('connect', socket => {
				activeSocket = socket;
				socket.sendUTF('a'.repeat(350));
				socket.sendBytes(Buffer.from('binary'));
				expect(() => socket.sendUTF('failed')).toThrow('failed send');
				logger.logDataByHost(item.com.api.websocket.host, { event: 'ack' });
				logger.logDataByHost(item.com.api.websocket.host, { bid: 10, ask: 11 });
			});
			transport.connect();
			transport.connect();
		}),
		getWebSocketConnections: () => ({
			'A.invalid': { connected: true, state: 'open' },
			'B.invalid': { connected: false, state: 'closed' },
		}),
		getAllMarketTickerStream: () => ({
			'A.invalid': {
				data: {
					tickerPrices: { 'BTC-USDT': { bid: 10, ask: 11, last: 10.5, timestamp: 900 } },
				},
			},
		}),
	};
	const runtime = {
		mongoose,
		Market: { find: jest.fn().mockResolvedValue([market('A'), market('B')]) },
		manager,
		client,
		logger,
		websocket: { client: FakeTransport, connection: FakeSocket },
		marketHelper: { getMarketPairCurrency: (item, api, ticker) => ticker },
		responseHandler: { extractNumberFromTarget: (path, frame) => frame[path[0]] },
	};
	const originalSend = FakeSocket.prototype.sendUTF;
	const originalConnect = FakeTransport.prototype.connect;
	const originalLogger = logger.logDataByHost;
	const output = jest.fn();
	const results = await runSmoke(
		{ markets: ['A', 'B', 'Missing'], tickers: ['BTC-USDT'], seconds: 5 },
		runtime,
		{ output, now: () => 1000, wait: jest.fn().mockResolvedValue() }
	);
	expect(mongoose.connect).toHaveBeenCalledWith('mongodb://unit.invalid/test', {
		serverSelectionTimeoutMS: 5000,
		autoIndex: false,
		autoCreate: false,
	});
	expect(results.map(result => result.name)).toEqual(['A', 'B', 'Missing']);
	expect(calls.filter(value => value.startsWith('connect'))).toEqual(['connect A', 'connect B']);
	expect(results[0]).toMatchObject({
		connected: true,
		inbound: 2,
		nonQuotes: ['{"event":"ack"}'],
		quotes: [{ twoSided: true, ageMs: 100 }],
	});
	expect(results[0].frames.map(frame => frame.payload.length)).toEqual([300, 6]);
	expect(results[0].events).toContain('Reconnect suppressed');
	expect(results[0].events).toContain('Connection Closed: 1000 closed');
	expect(results[2].reason).toBe('market or websocket missing');
	expect(mongoose.disconnect).toHaveBeenCalledTimes(1);
	expect(FakeSocket.prototype.sendUTF).toBe(originalSend);
	expect(FakeTransport.prototype.connect).toBe(originalConnect);
	expect(logger.logDataByHost).toBe(originalLogger);
	expect(output).toHaveBeenCalledWith(expect.stringContaining('Summary:'));
	expect(output).toHaveBeenCalledWith(expect.stringContaining('Connection Closed: 1000 closed'));
});

test.each([
	[{ maxSubscriptionsPerConnection: 1 }, 'requested tickers require multiple connections'],
	[
		{
			subscribe: {
				mode: 'replaceAll',
				batchRequest: '$'.concat('{items}'),
				item: '$'.concat('{ticker}'),
				maxItemsPerRequest: 1,
			},
		},
		'requested tickers require multiple connections',
	],
	[
		{ maxMessagesPerSecond: 0 },
		'invalid policy: wsPolicy: maxMessagesPerSecond must be a valid positive number',
	],
])('unsafe policy %j is reported without opening a socket', async (policy, reason) => {
	process.env.MONGO_DB_URI = 'mongodb://unit.invalid/test';
	const socket = { prototype: { sendUTF: jest.fn(), sendBytes: jest.fn() } };
	const transport = { prototype: { connect: jest.fn() } };
	const market = { name: 'A', com: { api: { websocket: { host: 'a.invalid', policy } } } };
	const client = { close: jest.fn(), connectAndSend: jest.fn() };
	const runtime = {
		mongoose: { connect: jest.fn(), disconnect: jest.fn(), connection: { name: 'test' } },
		Market: { find: jest.fn().mockResolvedValue([market]) },
		manager: { setMarketsFromDB: jest.fn() },
		client,
		logger: { logDataByHost: jest.fn() },
		websocket: { client: transport, connection: socket },
	};
	const results = await runSmoke(
		{ markets: ['A'], tickers: ['BTC-USDT', 'ETH-USDT'], seconds: 5 },
		runtime,
		{ output: jest.fn(), wait: jest.fn() }
	);
	expect(client.connectAndSend).not.toHaveBeenCalled();
	expect(results[0].reason).toBe(reason);
});

test('SIGINT stops before the next market and disconnects', async () => {
	process.env.MONGO_DB_URI = 'mongodb://unit.invalid/test';
	const market = { name: 'A', com: { api: { websocket: { host: 'a.invalid' } } } };
	const client = {
		close: jest.fn(),
		connectAndSend: jest.fn(),
		getWebSocketConnections: () => ({}),
		getAllMarketTickerStream: () => ({}),
	};
	const disconnect = jest.fn();
	const runtime = {
		mongoose: { connect: jest.fn(), disconnect, connection: { name: 'test' } },
		Market: { find: jest.fn().mockResolvedValue([market]) },
		manager: { setMarketsFromDB: jest.fn() },
		client,
		logger: { logDataByHost: jest.fn() },
		websocket: {
			client: { prototype: { connect: jest.fn() } },
			connection: { prototype: { sendUTF: jest.fn(), sendBytes: jest.fn() } },
		},
	};
	const listeners = process.listeners('SIGINT');
	const results = await runSmoke(
		{ markets: ['A', 'B'], tickers: ['BTC-USDT'], seconds: 5 },
		runtime,
		{ output: jest.fn(), wait: async () => process.listeners('SIGINT').at(-1)() }
	);
	expect(results.map(result => result.name)).toEqual(['A']);
	expect(client.close).toHaveBeenCalled();
	expect(disconnect).toHaveBeenCalledTimes(1);
	expect(process.listeners('SIGINT')).toEqual(listeners);
});

test('SIGINT disconnects while the market query is still pending', async () => {
	process.env.MONGO_DB_URI = 'mongodb://unit.invalid/test';
	let rejectRead;
	const pendingRead = new Promise((resolve, reject) => {
		rejectRead = reject;
	});
	const client = { close: jest.fn(), connectAndSend: jest.fn() };
	const disconnect = jest.fn(async () => rejectRead(new Error('connection closed')));
	const find = jest.fn(() => pendingRead);
	const manager = { setMarketsFromDB: jest.fn() };
	const runtime = {
		mongoose: { connect: jest.fn(), disconnect, connection: { name: 'test' } },
		Market: { find },
		manager,
		client,
		logger: { logDataByHost: jest.fn() },
		websocket: {
			client: { prototype: { connect: jest.fn() } },
			connection: { prototype: { sendUTF: jest.fn(), sendBytes: jest.fn() } },
		},
	};
	const listeners = process.listeners('SIGINT');
	const running = runSmoke({ markets: ['A'], tickers: ['BTC-USDT'], seconds: 5 }, runtime, {
		output: jest.fn(),
	});
	await Promise.resolve();
	expect(find).toHaveBeenCalledTimes(1);
	process.listeners('SIGINT').at(-1)();
	await expect(running).resolves.toEqual([]);
	expect(client.close).toHaveBeenCalledWith({ allMarkets: true });
	expect(disconnect).toHaveBeenCalledTimes(1);
	expect(manager.setMarketsFromDB).not.toHaveBeenCalled();
	expect(client.connectAndSend).not.toHaveBeenCalled();
	expect(process.listeners('SIGINT')).toEqual(listeners);
});

test('SIGINT while closing a previous market never starts a new connection', async () => {
	process.env.MONGO_DB_URI = 'mongodb://unit.invalid/test';
	let finishClose;
	const firstClose = new Promise(resolve => {
		finishClose = resolve;
	});
	let notifyClose;
	const closeStarted = new Promise(resolve => {
		notifyClose = resolve;
	});
	const client = {
		close: jest.fn().mockImplementationOnce(() => {
			notifyClose();
			return firstClose;
		}),
		connectAndSend: jest.fn(),
	};
	const disconnect = jest.fn();
	const market = { name: 'A', com: { api: { websocket: { host: 'a.invalid' } } } };
	const runtime = {
		mongoose: { connect: jest.fn(), disconnect, connection: { name: 'test' } },
		Market: { find: jest.fn().mockResolvedValue([market]) },
		manager: { setMarketsFromDB: jest.fn() },
		client,
		logger: { logDataByHost: jest.fn() },
		websocket: {
			client: { prototype: { connect: jest.fn() } },
			connection: { prototype: { sendUTF: jest.fn(), sendBytes: jest.fn() } },
		},
	};
	const running = runSmoke({ markets: ['A'], tickers: ['BTC-USDT'], seconds: 5 }, runtime, {
		output: jest.fn(),
	});
	let stopped = false;
	try {
		await closeStarted;
		expect(client.close).toHaveBeenCalledTimes(1);
		process.listeners('SIGINT').at(-1)();
		stopped = true;
		finishClose();
		await expect(running).resolves.toEqual([]);
		expect(client.connectAndSend).not.toHaveBeenCalled();
		expect(disconnect).toHaveBeenCalledTimes(1);
	} finally {
		if (!stopped) process.listeners('SIGINT').at(-1)();
		finishClose();
		await running;
	}
});

test('SIGINT cancels the active observation timer', async () => {
	jest.useFakeTimers({ doNotFake: ['performance', 'nextTick'] });
	process.env.MONGO_DB_URI = 'mongodb://unit.invalid/test';
	const market = { name: 'A', com: { api: { websocket: { host: 'a.invalid' } } } };
	let notifyConnect;
	const connected = new Promise(resolve => {
		notifyConnect = resolve;
	});
	const client = {
		close: jest.fn(),
		connectAndSend: jest.fn(() => notifyConnect()),
		getWebSocketConnections: () => ({}),
		getAllMarketTickerStream: () => ({}),
	};
	const runtime = {
		mongoose: { connect: jest.fn(), disconnect: jest.fn(), connection: { name: 'test' } },
		Market: { find: jest.fn().mockResolvedValue([market]) },
		manager: { setMarketsFromDB: jest.fn() },
		client,
		logger: { logDataByHost: jest.fn() },
		websocket: {
			client: { prototype: { connect: jest.fn() } },
			connection: { prototype: { sendUTF: jest.fn(), sendBytes: jest.fn() } },
		},
	};
	const running = runSmoke({ markets: ['A'], tickers: ['BTC-USDT'], seconds: 5 }, runtime, {
		output: jest.fn(),
	});
	let stopped = false;
	try {
		await connected;
		await Promise.resolve();
		expect(client.connectAndSend).toHaveBeenCalledTimes(1);
		expect(jest.getTimerCount()).toBe(1);
		process.listeners('SIGINT').at(-1)();
		stopped = true;
		await running;
		expect(jest.getTimerCount()).toBe(0);
		expect(runtime.mongoose.disconnect).toHaveBeenCalledTimes(1);
	} finally {
		if (!stopped) process.listeners('SIGINT').at(-1)();
		await running;
		jest.useRealTimers();
	}
});
