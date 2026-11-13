const { resolvePolicy } = require('../../../service/wsPolicy');
const { createOutbound } = require('../../../service/wsOutbound');

let outbound;
let sent;
let log;
const setup = policy => {
	sent = [];
	outbound = createOutbound({
		policy: resolvePolicy({ policy }),
		send: (payload, options) => sent.push({ payload, kind: options.kind, time: Date.now() }),
	});
};
beforeEach(() => {
	jest.useFakeTimers({ now: 0, doNotFake: ['performance', 'nextTick'] });
	log = jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
	outbound?.close();
	expect(jest.getTimerCount()).toBe(0);
	jest.useRealTimers();
});

test('a burst never exceeds the rate in any rolling second', () => {
	setup({ maxMessagesPerSecond: 3 });
	for (let index = 0; index < 50; index += 1)
		outbound.enqueue(String(index), { kind: 'subscribe' });
	jest.advanceTimersByTime(20000);
	expect(sent).toHaveLength(50);
	sent.forEach(entry => {
		expect(
			sent.filter(other => other.time >= entry.time && other.time < entry.time + 1000).length
		).toBeLessThanOrEqual(3);
	});
});

test('fractional rates are paced without accumulating extra capacity', () => {
	setup({ maxMessagesPerSecond: 0.5 });
	outbound.enqueue('a', { kind: 'subscribe' });
	outbound.enqueue('b', { kind: 'subscribe' });
	jest.advanceTimersByTime(1999);
	expect(sent.map(entry => entry.payload)).toEqual(['a']);
	jest.advanceTimersByTime(1);
	expect(sent.map(entry => entry.time)).toEqual([0, 2000]);
});

test('control is immediate over the minute budget and delays later subscriptions', () => {
	setup({ maxMessagesPerSecond: 10, maxMessagesPerMinute: 2 });
	outbound.enqueue('a', { kind: 'subscribe' });
	outbound.enqueue('b', { kind: 'control' });
	outbound.enqueue('c', { kind: 'control' });
	outbound.enqueue('d', { kind: 'subscribe' });
	expect(sent.map(entry => entry.payload)).toEqual(['a', 'b', 'c']);
	jest.advanceTimersByTime(59999);
	expect(sent).toHaveLength(3);
	jest.advanceTimersByTime(1);
	expect(sent.map(entry => entry.time)).toEqual([0, 0, 0, 60000]);
});

test('hourly budget blocks subscriptions but not controls and logs once', () => {
	setup({ maxMessagesPerSecond: 10, maxRequestsPerHour: 1 });
	outbound.enqueue('a', { kind: 'subscribe' });
	outbound.enqueue('b', { kind: 'subscribe' });
	outbound.enqueue('c', { kind: 'subscribe' });
	outbound.enqueue('ping', { kind: 'control' });
	expect(sent.map(entry => entry.payload)).toEqual(['a', 'ping']);
	expect(log).toHaveBeenCalledTimes(1);
	jest.advanceTimersByTime(3600000);
	expect(sent.map(entry => entry.payload)).toEqual(['a', 'ping', 'b']);
});

test('post-connect delay and control priority apply to queued payloads', () => {
	setup({ maxMessagesPerSecond: 10, postConnectDelayMs: 500 });
	outbound.enqueue('subscribe', { kind: 'subscribe' });
	outbound.enqueue('control', { kind: 'control' });
	expect(outbound.pending()).toBe(2);
	jest.advanceTimersByTime(499);
	expect(sent).toEqual([]);
	jest.advanceTimersByTime(1);
	expect(sent.map(entry => entry.payload)).toEqual(['control', 'subscribe']);
});

test('controls bypass the token bucket and second window, but consume both budgets', () => {
	setup({ maxMessagesPerSecond: 1 });
	outbound.enqueue('a', { kind: 'subscribe' });
	outbound.enqueue('b', { kind: 'subscribe' });
	outbound.enqueue('ping', { kind: 'control' });
	expect(sent.map(entry => entry.payload)).toEqual(['a', 'ping']);
	jest.advanceTimersByTime(1999);
	expect(sent).toHaveLength(2);
	jest.advanceTimersByTime(1);
	expect(sent.map(entry => entry.payload)).toEqual(['a', 'ping', 'b']);
});

test('controls do not count against the hourly subscription budget', () => {
	setup({ maxMessagesPerSecond: 10, maxRequestsPerHour: 1 });
	outbound.enqueue('ping', { kind: 'control' });
	outbound.enqueue('a', { kind: 'subscribe' });
	outbound.enqueue('b', { kind: 'subscribe' });
	outbound.enqueue('ping2', { kind: 'control' });
	expect(sent.map(entry => entry.payload)).toEqual(['ping', 'a', 'ping2']);
	jest.advanceTimersByTime(3600000);
	expect(sent.map(entry => entry.payload)).toEqual(['ping', 'a', 'ping2', 'b']);
});

test('heartbeats over an hour leave the full hourly subscription budget available', () => {
	setup({ maxMessagesPerSecond: 1000, maxRequestsPerHour: 200 });
	for (let index = 0; index < 143; index += 1) {
		jest.advanceTimersByTime(25000);
		outbound.enqueue(`ping${index}`, { kind: 'control' });
	}
	for (let index = 0; index < 200; index += 1)
		outbound.enqueue(`subscription${index}`, { kind: 'subscribe' });
	expect(sent.filter(entry => entry.kind === 'subscribe')).toHaveLength(200);
	outbound.enqueue('extra', { kind: 'subscribe' });
	expect(outbound.pending()).toBe(1);
	jest.advanceTimersByTime(25000);
	outbound.enqueue('ping143', { kind: 'control' });
	expect(sent.filter(entry => entry.kind === 'control')).toHaveLength(144);
	expect(sent.filter(entry => entry.kind === 'subscribe')).toHaveLength(200);
	expect(outbound.pending()).toBe(1);
	jest.advanceTimersByTime(3575000);
	expect(sent.at(-1).payload).toBe('extra');
});

test('combined stream permits only controls to exceed the subscription rate', () => {
	setup({ maxMessagesPerSecond: 2 });
	for (let index = 0; index < 20; index += 1)
		outbound.enqueue(String(index), { kind: 'subscribe' });
	for (let index = 0; index < 5; index += 1) {
		jest.advanceTimersByTime(300);
		outbound.enqueue(`ping${index}`, { kind: 'control' });
	}
	jest.advanceTimersByTime(15000);
	expect(sent.filter(entry => entry.kind === 'subscribe')).toHaveLength(20);
	sent.forEach(entry => {
		const window = sent.filter(
			other => other.time >= entry.time && other.time < entry.time + 1000
		);
		const controls = window.filter(other => other.kind === 'control').length;
		expect(window.length).toBeLessThanOrEqual(2 + controls);
	});
});
test('close drops the queue and cancels its sole timer', () => {
	setup({ postConnectDelayMs: 500 });
	outbound.enqueue('a', { kind: 'subscribe' });
	outbound.enqueue('b', { kind: 'control' });
	expect(jest.getTimerCount()).toBe(1);
	outbound.close();
	expect(outbound.pending()).toBe(0);
	expect(jest.getTimerCount()).toBe(0);
	jest.advanceTimersByTime(1000);
	expect(sent).toEqual([]);
});

test('send exceptions are logged and do not escape', () => {
	outbound = createOutbound({
		policy: resolvePolicy({}),
		send: () => {
			throw new Error('controlled failure');
		},
	});
	expect(() => outbound.enqueue('a', { kind: 'subscribe' })).not.toThrow();
	expect(log).toHaveBeenCalledTimes(1);
});
