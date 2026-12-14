const zlib = require('zlib');
const Market = require('../../../model/Market');
const { connection, deliver, exchangeMarket, loadExchange } = require('../support/ws-runtime.cjs');

const echo = '$'.concat('{echoId}');

const withExchange = async (overrides, run) => {
	jest.useFakeTimers({ now: 1700000000000, doNotFake: ['performance', 'nextTick'] });
	jest.spyOn(console, 'log').mockImplementation(() => {});
	const context = loadExchange();
	const market = Market.hydrate(exchangeMarket('Alpha', overrides));
	try {
		context.manager.setMarketsFromDB([market]);
		await context.module.connectAndSend([market], ['BTC-USDT']);
		const socket = connection('alpha.invalid');
		context.clients[0].emit('connect', socket);
		await run({ socket, stream: () => context.module.getAllMarketTickerStream() });
	} finally {
		await context.module.close({ allMarkets: true });
		expect(jest.getTimerCount()).toBe(0);
		jest.useRealTimers();
	}
};

test('gzip binary frames are inflated before parsing', async () => {
	await withExchange({ compression: 'gzip' }, async ({ socket, stream }) => {
		const frame = zlib.gzipSync(JSON.stringify({ symbol: 'BTC-USDT', bid: 10, ask: 11 }));
		await deliver(socket, frame, 'binary');
		expect(stream()['alpha.invalid'].data.tickerPrices['BTC-USDT']).toMatchObject({
			bid: 10,
			ask: 11,
		});
	});
});

test('a corrupt gzip frame is dropped without rejecting', async () => {
	await withExchange({ compression: 'gzip' }, async ({ socket, stream }) => {
		await expect(deliver(socket, 'not gzip', 'binary')).resolves.toBeUndefined();
		expect(stream()).toEqual({});
	});
});

test('without the compression flag binary frames stay plain JSON', async () => {
	await withExchange({}, async ({ socket, stream }) => {
		await deliver(socket, JSON.stringify({ symbol: 'BTC-USDT', bid: 10, ask: 11 }), 'binary');
		expect(stream()['alpha.invalid'].data.tickerPrices['BTC-USDT']).toMatchObject({ bid: 10 });
	});
});

test('a reply without matchValue answers any frame carrying the match field with its echo', async () => {
	const policy = {
		heartbeat: {
			reply: {
				matchPath: ['ping'],
				template: `{"pong":${echo}}`,
				echoPath: ['ping'],
			},
		},
	};
	await withExchange({ policy }, async ({ socket }) => {
		await deliver(socket, { ping: 1797281942860 });
		expect(socket.sent).toContain('{"pong":1797281942860}');
		const answered = socket.sent.length;
		await deliver(socket, { symbol: 'BTC-USDT', bid: 10, ask: 11 });
		expect(socket.sent).toHaveLength(answered);
	});
});
