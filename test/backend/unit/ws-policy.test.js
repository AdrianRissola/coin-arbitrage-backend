const Market = require('../../../model/Market');
const { DEFAULT_POLICY, resolvePolicy } = require('../../../service/wsPolicy');
const manager = require('../../../marketsDBmanager');

const variable = name => '$'.concat(`{${name}}`);

test('default policy and its nested values are immutable', () => {
	const policy = resolvePolicy({});
	expect(policy).toEqual(DEFAULT_POLICY);
	expect(Object.isFrozen(policy)).toBe(true);
	expect(Object.isFrozen(policy.subscribe)).toBe(true);
	expect(Object.isFrozen(policy.reconnect)).toBe(true);
});

test('nested overrides merge with defaults', () => {
	const policy = resolvePolicy({
		policy: {
			maxMessagesPerSecond: 0.5,
			subscribe: {
				mode: 'batch',
				item: variable('ticker'),
				batchRequest: `[${variable('items')}]`,
			},
			reconnect: { factor: 3 },
		},
	});
	expect(policy).toMatchObject({
		maxMessagesPerSecond: 0.5,
		maxMessagesPerMinute: null,
		subscribe: { mode: 'batch', separator: ',', maxItemsPerRequest: null },
		reconnect: { factor: 3, baseDelayMs: 30000 },
	});
});

test.each([
	[{ maxMessagesPerSecond: -1 }, 'maxMessagesPerSecond'],
	[{ maxMessagesPerSecond: Infinity }, 'maxMessagesPerSecond'],
	[{ maxMessagesPerSecond: 0 }, 'maxMessagesPerSecond'],
	[{ maxMessagesPerMinute: 1.5 }, 'maxMessagesPerMinute'],
	[{ maxRequestsPerHour: -1 }, 'maxRequestsPerHour'],
	[{ maxSubscriptionsPerConnection: 0 }, 'maxSubscriptionsPerConnection'],
	[{ postConnectDelayMs: -1 }, 'postConnectDelayMs'],
	[{ coalesceMs: NaN }, 'coalesceMs'],
	[{ subscribe: { mode: 'unknown' } }, 'subscribe.mode'],
	[{ subscribe: { mode: 'batch', item: variable('ticker') } }, 'subscribe.batchRequest'],
	[
		{ subscribe: { mode: 'replaceAll', batchRequest: variable('items'), item: 'fixed' } },
		'subscribe.item',
	],
	[{ reconnect: { jitterRatio: 2 } }, 'reconnect.jitterRatio'],
	[{ heartbeat: { message: 'ping', intervalSeconds: 0 } }, 'heartbeat.intervalSeconds'],
])('invalid policy %j identifies %s', (policy, field) => {
	expect(() => resolvePolicy({ policy })).toThrow(`wsPolicy: ${field}`);
});

test.each([
	[3, 2],
	[1.5, 1],
	[1, 1],
	[0.5, 1],
])('legacy ping frequency %s maps to %s seconds', (frequency, intervalSeconds) => {
	expect(resolvePolicy({ pingFrequencyInSeconds: frequency }).heartbeat).toMatchObject({
		message: 'ping',
		intervalSeconds,
		onlyWhenIdle: false,
		sendFunction: 'sendUTF',
		legacy: true,
	});
});

test.each([null, undefined, 0, -1])('legacy ping frequency %p is disabled', frequency => {
	expect(resolvePolicy({ pingFrequencyInSeconds: frequency }).heartbeat).toBeNull();
});

test.each(['batch', 'replaceAll'])('id-acknowledged feeds reject %s mode', mode => {
	expect(() =>
		resolvePolicy({
			pathToSubscriptionId: ['id'],
			policy: {
				subscribe: { mode, item: variable('ticker'), batchRequest: variable('items') },
			},
		})
	).toThrow('wsPolicy: subscribe.mode must be perTicker');
});

const reply = { matchPath: ['method'], matchValue: 'ping', template: 'pong', echoPath: ['id'] };
test('reply-only heartbeat needs no interval', () => {
	expect(resolvePolicy({ policy: { heartbeat: { reply } } }).heartbeat).toMatchObject({
		message: null,
		intervalSeconds: null,
		reply,
	});
});

test.each([
	{},
	{ message: 'ping' },
	{ intervalSeconds: 1 },
	{ message: 'ping', reply },
	{ intervalSeconds: 1, reply },
	{ message: 'ping', intervalSeconds: 0 },
	{ message: 1, intervalSeconds: 1 },
])('incomplete or invalid heartbeat %j is rejected', heartbeat => {
	expect(() => resolvePolicy({ policy: { heartbeat } })).toThrow('wsPolicy: heartbeat');
});

test('periodic heartbeat can include an optional reply', () => {
	expect(
		resolvePolicy({ policy: { heartbeat: { message: 'ping', intervalSeconds: 1, reply } } })
			.heartbeat
	).toMatchObject({ message: 'ping', intervalSeconds: 1, reply });
});
test('hydrated market policy survives the manager loading path', () => {
	const document = Market.hydrate({
		name: 'Example',
		com: {
			api: {
				websocket: {
					host: 'example.invalid',
					policy: {
						maxMessagesPerSecond: 2,
						subscribe: {
							mode: 'batch',
							item: variable('ticker'),
							batchRequest: variable('items'),
						},
						heartbeat: {
							message: 'ping',
							intervalSeconds: 10,
							reply: {
								matchPath: ['type'],
								matchValue: 'ping',
								template: variable('echoId'),
								echoPath: ['id'],
							},
						},
					},
				},
			},
		},
	});
	manager.setMarketsFromDB([document]);
	const loaded = manager.getMarketByWebsocketHost('example.invalid');
	expect(resolvePolicy(loaded.com.api.websocket)).toMatchObject({
		maxMessagesPerSecond: 2,
		subscribe: { mode: 'batch' },
		heartbeat: { reply: { matchPath: ['type'], echoPath: ['id'] } },
	});
	expect(loaded.com.api.websocket.policy).not.toHaveProperty('_id');
});

test('compression only accepts gzip and a heartbeat reply may omit matchValue', () => {
	expect(() => resolvePolicy({ compression: 'gzip' })).not.toThrow();
	expect(() => resolvePolicy({ compression: 'brotli' })).toThrow(/compression/);
	const presence = { matchPath: ['ping'], template: 'pong', echoPath: ['ping'] };
	expect(resolvePolicy({ policy: { heartbeat: { reply: presence } } }).heartbeat.reply).toEqual({
		...presence,
		matchValue: null,
	});
});
