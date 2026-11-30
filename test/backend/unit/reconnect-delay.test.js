const { computeReconnectDelay } = require('../../../service/wsReconnect');
const { DEFAULT_POLICY } = require('../../../service/wsPolicy');

const policy = DEFAULT_POLICY.reconnect;
const delay = (failures, options = {}) =>
	computeReconnectDelay({ policy, failures, random: () => 0.5, ...options });

test('retries exponentially and caps the base delay', () => {
	expect([0, 1, 2, 3, 4, 5, 6].map(failures => delay(failures))).toEqual([
		30000, 60000, 120000, 240000, 480000, 900000, 900000,
	]);
});

test('jitter covers its configured bounds', () => {
	expect(delay(0, { random: () => 0 })).toBe(24000);
	expect(delay(0, { random: () => 1 })).toBe(36000);
});

test('a stable connection resets backoff', () => {
	expect(delay(5, { lifetimeMs: 60000 })).toBe(30000);
	expect(delay(5, { lifetimeMs: 59999 })).toBe(900000);
});

test.each([429, 418])('status %s applies cooldown and Retry-After', status => {
	expect(delay(0, { error: `Server responded with a non-101 status: ${status}` })).toBe(600000);
	expect(delay(0, { error: `status: ${status}\r\nRetry-After: 1200` })).toBe(1200000);
});

test.each([403, 451])('status %s applies maximum delay', status => {
	expect(delay(0, { error: `Server responded with a non-101 status: ${status}` })).toBe(900000);
});
