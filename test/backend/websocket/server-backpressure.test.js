const { connection, deliver } = require('../support/ws-runtime.cjs');
const { deferred } = require('../support/b2-fixtures.cjs');

let service;
let socket;
let handler;
const environment = {};
beforeEach(() => {
	jest.useFakeTimers({ now: 1700000000000, doNotFake: ['performance', 'nextTick'] });
	jest.spyOn(global, 'setInterval');
	jest.spyOn(console, 'log').mockImplementation(() => {});
	['NODE_ENV', 'LOCAL_ALLOWED_ORIGINS', 'PROD_ALLOWED_ORIGINS'].forEach(key => {
		environment[key] = process.env[key];
	});
	process.env.NODE_ENV = 'test';
	process.env.LOCAL_ALLOWED_ORIGINS = '["http://local.invalid"]';
	process.env.PROD_ALLOWED_ORIGINS = '[]';
	service = {
		getArbitrageChannelInfo: jest.fn(),
		getMarketsChannelInfo: jest.fn(),
	};
	jest.doMock('../../../service/webSocketServerService', () => service);
	jest.doMock('../../../service/webSocketClientService', () => ({
		openAndSend: jest.fn().mockResolvedValue({}),
		close: jest.fn(),
	}));
	jest.doMock('../../../marketsDBmanager', () => ({ getAllAvailableTickers: () => [] }));
	jest.isolateModules(() => {
		handler = jest.requireActual('../../../webSocketServerHandler');
	});
	socket = connection('browser.invalid');
	handler.onRequest({}, { origin: 'http://local.invalid', accept: () => socket });
});
afterEach(() => {
	try {
		socket.close();
		expect(jest.getTimerCount()).toBe(0);
	} finally {
		jest.restoreAllMocks();
		jest.useRealTimers();
		Object.entries(environment).forEach(([key, value]) => {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		});
	}
});

test.each([
	[{ channel: 'arbitrage', ticker: 'BTC-USDT' }, 'getArbitrageChannelInfo'],
	[{ channel: 'Markets' }, 'getMarketsChannelInfo'],
])('%j interval skips ticks until its prior call resolves', async (request, method) => {
	const gate = deferred();
	service[method].mockReturnValueOnce(gate.promise).mockResolvedValue({});
	await deliver(socket, request);
	jest.advanceTimersByTime(5000);
	expect(service[method]).toHaveBeenCalledTimes(1);
	gate.resolve({});
	await gate.promise;
	await Promise.resolve();
	jest.advanceTimersByTime(1000);
	expect(service[method]).toHaveBeenCalledTimes(2);
	await Promise.resolve();
});

test('a rejected tick clears the interval and releases the guard', async () => {
	const gate = deferred();
	service.getArbitrageChannelInfo.mockReturnValueOnce(gate.promise).mockResolvedValue({});
	const request = { channel: 'arbitrage', ticker: 'BTC-USDT' };
	await deliver(socket, request);
	const tick = global.setInterval.mock.calls[0][0];
	jest.advanceTimersByTime(1000);
	expect(service.getArbitrageChannelInfo).toHaveBeenCalledTimes(1);
	gate.reject(new Error('controlled failure'));
	await Promise.resolve();
	await Promise.resolve();
	expect(socket.arbitrageIntervalId).toBeNull();
	expect(jest.getTimerCount()).toBe(0);
	await tick();
	expect(service.getArbitrageChannelInfo).toHaveBeenCalledTimes(2);
	await deliver(socket, request);
	jest.advanceTimersByTime(1000);
	expect(service.getArbitrageChannelInfo).toHaveBeenCalledTimes(3);
	await Promise.resolve();
});
