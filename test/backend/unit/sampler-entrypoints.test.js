const { setImmediate } = require('node:timers');

const deferred = () => {
	const result = {};
	result.promise = new Promise((resolve, reject) => {
		result.resolve = resolve;
		result.reject = reject;
	});
	return result;
};
const settle = () =>
	new Promise(resolve => {
		setImmediate(resolve);
	});

const load = (
	entry,
	{
		enabled = false,
		isEnabled = () => enabled,
		start = Promise.resolve(),
		stop = Promise.resolve(),
	} = {}
) => {
	jest.resetModules();
	const signals = {};
	const sampler = {
		isEnabled: jest.fn(isEnabled),
		start: jest.fn(() => start),
		stop: jest.fn(() => stop),
	};
	const markets = deferred();
	const currencies = deferred();
	const server = { listen: jest.fn() };
	const wsServer = { on: jest.fn() };
	const attachWebSocketServer = jest.fn(() => ({ wsServer, connections: [] }));
	const exit = jest.spyOn(process, 'exit').mockImplementation(() => {});
	const once = jest.spyOn(process, 'once').mockImplementation((signal, handler) => {
		signals[signal] = handler;
		return process;
	});
	const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
	jest.doMock('../../../mongo', () => ({}));
	jest.doMock('../../../repository/marketRepository', () => ({ ready: markets.promise }));
	jest.doMock('../../../repository/currencyRepository', () => ({ ready: currencies.promise }));
	jest.doMock('../../../service/arbitrageSamplerService', () => sampler);
	jest.doMock('../../../service/webSocketClientService', () => ({ getStatus: jest.fn() }));
	jest.doMock('../../../memoryMonitor', () => ({ start: jest.fn() }));
	jest.doMock('../../../index', () => ({ server }));
	jest.doMock('../../../wsServerAdapter', () => ({ attachWebSocketServer }));
	jest.doMock('../../../webSocketServerHandler', () => ({ onRequest: jest.fn() }));
	jest.isolateModules(() => {
		jest.requireActual(`../../../${entry}`);
	});
	return {
		sampler,
		markets,
		currencies,
		server,
		wsServer,
		attachWebSocketServer,
		signals,
		exit,
		once,
		errorLog,
	};
};

test.each(['sampler', 'server'])('%s waits for both repository readiness promises', async entry => {
	const pendingStart = deferred();
	const context = load(entry, { enabled: true, start: pendingStart.promise });
	expect(context.sampler.start).toHaveBeenCalledTimes(1);
	expect(context.signals).toEqual({});
	const ready = context.sampler.start.mock.calls[0][0].whenReady();
	let settled = false;
	const tracked = ready.then(value => {
		settled = true;
		return value;
	});
	context.markets.resolve('markets');
	await settle();
	expect(settled).toBe(false);
	context.currencies.resolve('currencies');
	await expect(tracked).resolves.toEqual(['markets', 'currencies']);
	pendingStart.resolve();
	await settle();
	expect(Object.keys(context.signals).sort()).toEqual(['SIGINT', 'SIGTERM']);
});

test.each([
	['sampler', 'SIGINT'],
	['sampler', 'SIGTERM'],
	['server', 'SIGINT'],
	['server', 'SIGTERM'],
])('%s awaits sampler stop on %s before exiting', async (entry, signal) => {
	const stopping = deferred();
	const context = load(entry, { enabled: true, stop: stopping.promise });
	await settle();
	const completion = context.signals[signal]();
	expect(context.sampler.stop).toHaveBeenCalledTimes(1);
	expect(context.exit).not.toHaveBeenCalled();
	stopping.resolve();
	await completion;
	expect(context.exit).toHaveBeenCalledWith(0);
});

test('standalone startup failure logs and exits with failure', async () => {
	const error = new Error('controlled startup failure');
	const context = load('sampler', { start: Promise.reject(error) });
	await settle();
	expect(context.errorLog).toHaveBeenCalledWith(error);
	expect(context.exit).toHaveBeenCalledWith(1);
	expect(context.once).not.toHaveBeenCalled();
});

test('server startup failure logs without exiting or installing signal handlers', async () => {
	const error = new Error('controlled startup failure');
	const context = load('server', { enabled: true, start: Promise.reject(error) });
	await settle();
	expect(context.errorLog).toHaveBeenCalledWith(error);
	expect(context.exit).not.toHaveBeenCalled();
	expect(context.once).not.toHaveBeenCalled();
	expect(context.server.listen).toHaveBeenCalledTimes(1);
	expect(context.attachWebSocketServer).toHaveBeenCalledWith(
		context.server,
		expect.objectContaining({ onRequest: expect.any(Function) })
	);
});

test('disabled in-process sampler leaves server startup unchanged', async () => {
	const context = load('server');
	await settle();
	expect(context.sampler.start).not.toHaveBeenCalled();
	expect(context.once).not.toHaveBeenCalled();
	expect(context.server.listen).toHaveBeenCalledTimes(1);
	expect(context.attachWebSocketServer).toHaveBeenCalledWith(
		context.server,
		expect.objectContaining({ onRequest: expect.any(Function) })
	);
});

test('server does not start the sampler when its enable flag is unset', async () => {
	const { isEnabled } = jest.requireActual('../../../service/arbitrageSamplerService');
	const original = process.env.ARBITRAGE_SAMPLER_ENABLED;
	delete process.env.ARBITRAGE_SAMPLER_ENABLED;
	try {
		const context = load('server', { isEnabled });
		await settle();
		expect(context.sampler.isEnabled).toHaveBeenCalledWith();
		expect(context.sampler.start).not.toHaveBeenCalled();
	} finally {
		if (original === undefined) delete process.env.ARBITRAGE_SAMPLER_ENABLED;
		else process.env.ARBITRAGE_SAMPLER_ENABLED = original;
	}
});
