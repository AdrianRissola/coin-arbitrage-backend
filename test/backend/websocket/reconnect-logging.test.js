const { connection, exchangeMarket, loadExchange } = require('../support/ws-runtime.cjs');

let context;
let log;

const start = async () => {
	const market = exchangeMarket('Alpha');
	context.manager.setMarketsFromDB([market]);
	await context.module.connectAndSend([market], ['BTC-USDT']);
};
const connect = index => {
	const socket = connection('alpha.invalid');
	context.clients[index].emit('connect', socket);
	return socket;
};
beforeEach(() => {
	jest.useFakeTimers({ now: 1700000000000, doNotFake: ['performance', 'nextTick'] });
	log = jest.spyOn(console, 'log').mockImplementation(() => {});
	jest.spyOn(Math, 'random').mockReturnValue(0.5);
	context = loadExchange();
});
afterEach(async () => {
	try {
		await context.module.close({ allMarkets: true });
		expect(jest.getTimerCount()).toBe(0);
	} finally {
		jest.useRealTimers();
		jest.restoreAllMocks();
	}
});

test('a current socket close logs its description and code as separate arguments', async () => {
	await start();
	const socket = connect(0);
	Object.assign(socket, { closeDescription: 'remote maintenance', closeReasonCode: 1012 });
	log.mockClear();
	socket.close();
	expect(log.mock.calls).toEqual([
		[
			'Connection Closed:',
			'alpha.invalid',
			'. closeDescription:',
			'remote maintenance',
			'. closeReasonCode:',
			1012,
		],
		[
			'Reconnecting alpha.invalid (shard 0) in 30000 ms after 1 consecutive short-lived connection(s)',
		],
	]);
});

test('a stale socket close does not log or disturb its replacement', async () => {
	await start();
	const stale = connect(0);
	stale.close();
	jest.advanceTimersByTime(30000);
	connect(1);
	log.mockClear();
	stale.emit('close');
	expect(log).not.toHaveBeenCalled();
	expect(context.module.getWebSocketConnections()['alpha.invalid'].connected).toBe(true);
	expect(jest.getTimerCount()).toBe(0);
});

test('reconnect logging shows consecutive short-lived closes backing off', async () => {
	await start();
	const first = connect(0);
	log.mockClear();
	first.close();
	expect(log).toHaveBeenCalledWith(
		'Reconnecting alpha.invalid (shard 0) in 30000 ms after 1 consecutive short-lived connection(s)'
	);
	jest.advanceTimersByTime(30000);
	const second = connect(1);
	log.mockClear();
	second.close();
	expect(log).toHaveBeenCalledWith(
		'Reconnecting alpha.invalid (shard 0) in 60000 ms after 2 consecutive short-lived connection(s)'
	);
	expect(log.mock.calls.filter(call => String(call[0]).startsWith('Reconnecting '))).toHaveLength(
		1
	);
});

test('reconnect logging uses the shard index and preserves other connections', async () => {
	const market = exchangeMarket('Alpha', {
		policy: { maxSubscriptionsPerConnection: 1, minConnectIntervalMs: 0 },
	});
	context.manager.setMarketsFromDB([market]);
	await context.module.connectAndSend([market], ['BTC-USDT', 'ETH-USD']);
	connect(0);
	const second = connect(1);
	log.mockClear();
	second.close();
	expect(log).toHaveBeenCalledWith(
		'Reconnecting alpha.invalid (shard 1) in 30000 ms after 1 consecutive short-lived connection(s)'
	);
	expect(context.module.getWebSocketConnections()['alpha.invalid'].connected).toBe(true);
});

test('a stable connection resets the failure count in the retry log', async () => {
	await start();
	connect(0).close();
	jest.advanceTimersByTime(30000);
	const stable = connect(1);
	jest.advanceTimersByTime(60000);
	log.mockClear();
	stable.close();
	expect(log).toHaveBeenCalledWith(
		'Reconnecting alpha.invalid (shard 0) in 30000 ms after 1 consecutive short-lived connection(s)'
	);
});

test('connection failures retain their error log and report the planned retry', async () => {
	await start();
	log.mockClear();
	context.clients[0].emit('connectFailed', new Error('controlled failure'));
	context.clients[0].emit('connectFailed', new Error('duplicate failure'));
	expect(log.mock.calls).toEqual([
		['connectFailed for: alpha.invalid Error: controlled failure'],
		[
			'Reconnecting alpha.invalid (shard 0) in 30000 ms after 1 consecutive short-lived connection(s)',
		],
	]);
});
