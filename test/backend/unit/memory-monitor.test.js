const perfHooks = require('perf_hooks');
const { start } = require('../../../memoryMonitor');
const { connection } = require('../support/ws-runtime.cjs');

const MB = 1024 * 1024;
const memory = {
	rss: 76 * MB,
	heapUsed: 23.2 * MB,
	heapTotal: 30.1 * MB,
	external: 20.7 * MB,
	arrayBuffers: 17.7 * MB,
};
let handles;
const startMonitor = options => {
	const handle = start({
		env: {},
		log: jest.fn(),
		memoryUsage: () => memory,
		uptime: () => 3600.9,
		eventLoopLag: () => 12,
		...options,
	});
	if (handle) handles.push(handle);
	return handle;
};
beforeEach(() => {
	jest.useFakeTimers({ doNotFake: ['performance', 'nextTick'] });
	handles = [];
});
afterEach(() => {
	try {
		handles.forEach(clearInterval);
		expect(jest.getTimerCount()).toBe(0);
	} finally {
		jest.restoreAllMocks();
		jest.useRealTimers();
	}
});

test('logs one baseline line with exact memory, uptime and counters', () => {
	const log = jest.fn();
	startMonitor({
		log,
		getCounters: () => ({
			clients: 2,
			exchanges: '14/14',
			http: 0,
			clientQueuedKB: 0,
			clientQueuedMaxKB: 0,
			stdoutQueuedKB: 0,
			stderrQueuedKB: 0,
		}),
	});
	expect(log).toHaveBeenCalledTimes(1);
	expect(log).toHaveBeenCalledWith(
		'[memory] rss=76.0MB heapUsed=23.2MB heapTotal=30.1MB external=20.7MB arrayBuffers=17.7MB uptime=3600s lagMaxMs=12 clients=2 exchanges=14/14 http=0 clientQueuedKB=0 clientQueuedMaxKB=0 stdoutQueuedKB=0 stderrQueuedKB=0'
	);
});

test('a failing lag measurement logs NA and later measurements still run', () => {
	const log = jest.fn();
	const eventLoopLag = jest
		.fn()
		.mockImplementationOnce(() => {
			throw new Error('lag failure');
		})
		.mockReturnValue(23);
	startMonitor({ log, eventLoopLag, getCounters: () => ({ clients: 2 }) });
	expect(log.mock.calls[0][0]).toContain(' uptime=3600s lagMaxMs=NA clients=2');
	jest.advanceTimersByTime(60000);
	expect(log.mock.calls[1][0]).toContain(' uptime=3600s lagMaxMs=23 clients=2');
});

test('real default event-loop lag logs an integer with fake timers', () => {
	const log = jest.fn();
	startMonitor({ log, eventLoopLag: undefined });
	expect(log.mock.calls[0][0]).toMatch(/ uptime=3600s lagMaxMs=\d+$/);
});

test('disabled and injected lag avoid histogram creation; default lag enables and resets it', () => {
	const histogram = { max: 12400000, enable: jest.fn(), reset: jest.fn() };
	const create = jest.spyOn(perfHooks, 'monitorEventLoopDelay').mockReturnValue(histogram);
	let isolatedStart;
	jest.isolateModules(() => {
		isolatedStart = jest.requireActual('../../../memoryMonitor').start;
	});
	expect(create).not.toHaveBeenCalled();
	expect(isolatedStart({ env: { MEMORY_LOG_INTERVAL_MS: '0' } })).toBeNull();
	expect(create).not.toHaveBeenCalled();
	const injected = isolatedStart({ env: {}, log: jest.fn(), eventLoopLag: () => 10 });
	handles.push(injected);
	expect(create).not.toHaveBeenCalled();
	const log = jest.fn();
	const defaultHandle = isolatedStart({
		env: {},
		log,
		memoryUsage: () => memory,
		uptime: () => 3600,
	});
	handles.push(defaultHandle);
	expect(create).toHaveBeenCalledTimes(1);
	expect(create).toHaveBeenCalledWith({ resolution: 20 });
	expect(histogram.enable).toHaveBeenCalledTimes(1);
	expect(histogram.reset).toHaveBeenCalledTimes(1);
	expect(log.mock.calls[0][0]).toContain(' uptime=3600s lagMaxMs=12');
	jest.advanceTimersByTime(60000);
	expect(histogram.reset).toHaveBeenCalledTimes(2);
});

test('a failed default histogram initialization does not suppress the memory line', () => {
	const histogram = { max: 21000000, enable: jest.fn(), reset: jest.fn() };
	jest.spyOn(perfHooks, 'monitorEventLoopDelay')
		.mockImplementationOnce(() => {
			throw new Error('histogram failure');
		})
		.mockReturnValue(histogram);
	let isolatedStart;
	jest.isolateModules(() => {
		isolatedStart = jest.requireActual('../../../memoryMonitor').start;
	});
	const log = jest.fn();
	const handle = isolatedStart({ env: {}, log, memoryUsage: () => memory, uptime: () => 3600 });
	handles.push(handle);
	expect(log.mock.calls[0][0]).toContain(' uptime=3600s lagMaxMs=NA');
	jest.advanceTimersByTime(60000);
	expect(log.mock.calls[1][0]).toContain(' uptime=3600s lagMaxMs=21');
});

test('logs once per configured interval after the baseline', () => {
	const log = jest.fn();
	startMonitor({ env: { MEMORY_LOG_INTERVAL_MS: '2000' }, log });
	jest.advanceTimersByTime(6000);
	expect(log).toHaveBeenCalledTimes(4);
});

test('zero interval disables the monitor without a log or timer', () => {
	const log = jest.fn();
	const set = jest.spyOn(global, 'setInterval');
	expect(startMonitor({ env: { MEMORY_LOG_INTERVAL_MS: '0' }, log })).toBeNull();
	expect(log).not.toHaveBeenCalled();
	expect(set).not.toHaveBeenCalled();
	expect(jest.getTimerCount()).toBe(0);
});

test.each(['abc', '-5', '', '  ', 'Infinity'])(
	'invalid interval %p falls back to 60000 ms',
	value => {
		const log = jest.fn();
		startMonitor({ env: { MEMORY_LOG_INTERVAL_MS: value }, log });
		jest.advanceTimersByTime(59999);
		expect(log).toHaveBeenCalledTimes(1);
		jest.advanceTimersByTime(1);
		expect(log).toHaveBeenCalledTimes(2);
	}
);

test.each([
	[399, '[memory]'],
	[400, '[memory][WARN]'],
	[401, '[memory][WARN]'],
])('rss %i MB uses prefix %s at the default threshold', (rss, prefix) => {
	const log = jest.fn();
	startMonitor({ log, memoryUsage: () => ({ ...memory, rss: rss * MB }) });
	expect(log.mock.calls[0][0].startsWith(`${prefix} `)).toBe(true);
});

test('zero warning threshold disables warnings', () => {
	const log = jest.fn();
	startMonitor({
		env: { MEMORY_WARN_MB: '0' },
		log,
		memoryUsage: () => ({ ...memory, rss: 900 * MB }),
	});
	expect(log.mock.calls[0][0].startsWith('[memory] rss=900.0MB')).toBe(true);
});

test.each([
	[99, '[memory]'],
	[100, '[memory][WARN]'],
])('rss %i MB uses prefix %s at a custom threshold', (rss, prefix) => {
	const log = jest.fn();
	startMonitor({
		env: { MEMORY_WARN_MB: '100' },
		log,
		memoryUsage: () => ({ ...memory, rss: rss * MB }),
	});
	expect(log.mock.calls[0][0].startsWith(`${prefix} `)).toBe(true);
});

test.each(['abc', '-5', ''])('invalid warning threshold %p uses 400 MB', value => {
	const log = jest.fn();
	startMonitor({
		env: { MEMORY_WARN_MB: value },
		log,
		memoryUsage: () => ({ ...memory, rss: 400 * MB }),
	});
	expect(log.mock.calls[0][0].startsWith('[memory][WARN] ')).toBe(true);
});

test('the interval handle is unreferenced', () => {
	const setIntervalFake = global.setInterval;
	const set = jest.spyOn(global, 'setInterval').mockImplementation((callback, interval) => {
		const handle = setIntervalFake(callback, interval);
		jest.spyOn(handle, 'unref');
		return handle;
	});
	const handle = startMonitor();
	expect(set).toHaveBeenCalledWith(expect.any(Function), 60000);
	expect(handle.unref).toHaveBeenCalledTimes(1);
});

test('a counter failure is swallowed and later ticks still run', () => {
	const log = jest.fn();
	const getCounters = jest
		.fn()
		.mockImplementationOnce(() => {
			throw new Error('counter failure');
		})
		.mockImplementationOnce(() => {
			throw new Error('counter failure');
		})
		.mockReturnValue({ clients: 1 });
	expect(() => startMonitor({ log, getCounters })).not.toThrow();
	expect(log).not.toHaveBeenCalled();
	expect(() => jest.advanceTimersByTime(60000)).not.toThrow();
	expect(log).not.toHaveBeenCalled();
	expect(() => jest.advanceTimersByTime(60000)).not.toThrow();
	expect(log).toHaveBeenCalledTimes(1);
	expect(log.mock.calls[0][0]).toContain(' clients=1');
});

test('a logging failure is swallowed and later ticks still run', () => {
	const fail = () => {
		throw new Error('log failure');
	};
	const log = jest.fn().mockImplementationOnce(fail).mockImplementationOnce(fail);
	expect(() => startMonitor({ log })).not.toThrow();
	expect(() => jest.advanceTimersByTime(60000)).not.toThrow();
	expect(() => jest.advanceTimersByTime(60000)).not.toThrow();
	expect(log).toHaveBeenCalledTimes(3);
});

test('a memory usage failure is swallowed and later ticks still run', () => {
	const log = jest.fn();
	const memoryUsage = jest
		.fn()
		.mockImplementationOnce(() => {
			throw new Error('memory failure');
		})
		.mockReturnValue(memory);
	expect(() => startMonitor({ log, memoryUsage })).not.toThrow();
	expect(log).not.toHaveBeenCalled();
	expect(() => jest.advanceTimersByTime(60000)).not.toThrow();
	expect(log).toHaveBeenCalledTimes(1);
});

test('client count reflects open browser connections and close events', () => {
	const oldMode = process.env.NODE_ENV;
	const oldOrigins = process.env.LOCAL_ALLOWED_ORIGINS;
	process.env.NODE_ENV = 'test';
	process.env.LOCAL_ALLOWED_ORIGINS = '["http://local.invalid"]';
	jest.spyOn(console, 'log').mockImplementation(() => {});
	jest.doMock('../../../service/webSocketServerService', () => ({}));
	jest.doMock('../../../service/webSocketClientService', () => ({}));
	jest.doMock('../../../marketsDBmanager', () => ({}));
	try {
		let handler;
		jest.isolateModules(() => {
			handler = jest.requireActual('../../../webSocketServerHandler');
		});
		const first = connection('browser.invalid');
		const second = connection('browser.invalid');
		const accept = socket =>
			handler.onRequest({}, { origin: 'http://local.invalid', accept: () => socket });
		expect(handler.getClientCount()).toBe(0);
		accept(first);
		expect(handler.getClientCount()).toBe(1);
		accept(second);
		expect(handler.getClientCount()).toBe(2);
		first.close();
		expect(handler.getClientCount()).toBe(1);
		second.close();
		expect(handler.getClientCount()).toBe(0);
	} finally {
		if (oldMode === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = oldMode;
		if (oldOrigins === undefined) delete process.env.LOCAL_ALLOWED_ORIGINS;
		else process.env.LOCAL_ALLOWED_ORIGINS = oldOrigins;
		jest.dontMock('../../../service/webSocketServerService');
		jest.dontMock('../../../service/webSocketClientService');
		jest.dontMock('../../../marketsDBmanager');
	}
});

test('server supplies the ordered counters without starting a real server', () => {
	const server = { listen: jest.fn() };
	const getStatus = jest.fn(() => ({
		alpha: { connected: true },
		beta: { connected: false },
		gamma: { connected: true },
	}));
	const getClientQueuedBytes = jest.fn(() => ({ total: 2560, max: 2048 }));
	const monitorStart = jest.fn();
	jest.doMock('../../../index', () => ({ server, getActiveHttpRequests: () => 4 }));
	jest.doMock('../../../webSocketServerHandler', () => ({
		getClientCount: () => 2,
		getClientQueuedBytes,
	}));
	jest.doMock('../../../service/webSocketClientService', () => ({ getStatus }));
	jest.doMock('../../../memoryMonitor', () => ({ start: monitorStart }));
	jest.doMock('../../../service/arbitrageSamplerService', () => ({
		isEnabled: () => false,
	}));
	jest.doMock('../../../wsServerAdapter', () => ({
		attachWebSocketServer: jest.fn(() => ({ wsServer: { on: jest.fn() }, connections: [] })),
	}));
	try {
		jest.isolateModules(() => {
			jest.requireActual('../../../server');
		});
		expect(server.listen).toHaveBeenCalledTimes(1);
		expect(monitorStart).toHaveBeenCalledTimes(1);
		const counters = monitorStart.mock.calls[0][0].getCounters();
		expect(counters).toEqual({
			clients: 2,
			exchanges: '2/3',
			http: 4,
			clientQueuedKB: 3,
			clientQueuedMaxKB: 2,
			stdoutQueuedKB: Math.round((process.stdout.writableLength || 0) / 1024),
			stderrQueuedKB: Math.round((process.stderr.writableLength || 0) / 1024),
		});
		expect(Object.keys(counters)).toEqual([
			'clients',
			'exchanges',
			'http',
			'clientQueuedKB',
			'clientQueuedMaxKB',
			'stdoutQueuedKB',
			'stderrQueuedKB',
		]);
	} finally {
		jest.dontMock('../../../index');
		jest.dontMock('../../../webSocketServerHandler');
		jest.dontMock('../../../service/webSocketClientService');
		jest.dontMock('../../../memoryMonitor');
		jest.dontMock('../../../service/arbitrageSamplerService');
		jest.dontMock('../../../wsServerAdapter');
	}
});
