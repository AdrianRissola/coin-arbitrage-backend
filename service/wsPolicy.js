const { validateConnectAuth } = require('./wsConnectAuth');

const DEFAULT_POLICY = Object.freeze({
	maxMessagesPerSecond: 3,
	maxMessagesPerMinute: null,
	maxRequestsPerHour: null,
	postConnectDelayMs: 0,
	minConnectIntervalMs: 3000,
	coalesceMs: 250,
	maxSubscriptionsPerConnection: null,
	subscribe: Object.freeze({
		mode: 'perTicker',
		batchRequest: null,
		item: null,
		separator: ',',
		maxItemsPerRequest: null,
		maxBytesPerRequest: null,
	}),
	heartbeat: null,
	reconnect: Object.freeze({
		baseDelayMs: 30000,
		factor: 2,
		maxDelayMs: 900000,
		jitterRatio: 0.2,
		stableAfterMs: 60000,
		rateLimitCooldownMs: 600000,
	}),
});

const object = value => (value?.toObject ? value.toObject() : value || {});
const number = (value, field, { integer = false, positive = false, nullable = false } = {}) => {
	if (nullable && value === null) return null;
	if (
		typeof value !== 'number' ||
		!Number.isFinite(value) ||
		value < 0 ||
		(positive && value === 0) ||
		(integer && !Number.isInteger(value))
	)
		throw new Error(`wsPolicy: ${field} must be a valid ${positive ? 'positive ' : ''}number`);
	return value;
};
const merge = (defaults, input) =>
	Object.fromEntries(
		Object.entries(defaults).map(([key, value]) => [
			key,
			input[key] === undefined ? value : input[key],
		])
	);
const string = (value, field) => {
	if (typeof value !== 'string') throw new Error(`wsPolicy: ${field} must be a string`);
	return value;
};

const resolvePolicy = websocket => {
	validateConnectAuth(websocket);
	if (websocket.compression != null && websocket.compression !== 'gzip')
		throw new Error('wsPolicy: compression must be gzip');
	const input = object(websocket.policy);
	const policy = merge(DEFAULT_POLICY, input);
	const subscribe = merge(DEFAULT_POLICY.subscribe, object(input.subscribe));
	const reconnect = merge(DEFAULT_POLICY.reconnect, object(input.reconnect));
	number(policy.maxMessagesPerSecond, 'maxMessagesPerSecond', { positive: true });
	['maxMessagesPerMinute', 'maxRequestsPerHour', 'maxSubscriptionsPerConnection'].forEach(key =>
		number(policy[key], key, { positive: true, integer: true, nullable: true })
	);
	['postConnectDelayMs', 'minConnectIntervalMs', 'coalesceMs'].forEach(key =>
		number(policy[key], key)
	);
	if (!['perTicker', 'batch', 'replaceAll', 'implicit'].includes(subscribe.mode))
		throw new Error('wsPolicy: subscribe.mode is invalid');
	const urlHasTicker = websocket.url?.includes?.('$'.concat('{ticker}'));
	const urlHasItems = websocket.url?.includes?.('$'.concat('{items}'));
	if (subscribe.mode === 'implicit') {
		if (!urlHasTicker && !urlHasItems)
			throw new Error('wsPolicy: subscribe.mode implicit requires a URL ticker placeholder');
		if (urlHasTicker && policy.maxSubscriptionsPerConnection !== 1)
			throw new Error(
				'wsPolicy: subscribe.mode implicit requires maxSubscriptionsPerConnection 1'
			);
	}
	if ((urlHasTicker || urlHasItems) && subscribe.mode !== 'implicit')
		throw new Error('wsPolicy: a URL ticker placeholder requires subscribe.mode implicit');
	if (websocket.pathToSubscriptionId?.length && subscribe.mode !== 'perTicker')
		throw new Error('wsPolicy: subscribe.mode must be perTicker for subscription ID feeds');
	['maxItemsPerRequest', 'maxBytesPerRequest'].forEach(key =>
		number(subscribe[key], `subscribe.${key}`, {
			positive: true,
			integer: true,
			nullable: true,
		})
	);
	string(subscribe.separator, 'subscribe.separator');
	if (['batch', 'replaceAll'].includes(subscribe.mode)) {
		if (
			typeof subscribe.batchRequest !== 'string' ||
			!subscribe.batchRequest.includes('$'.concat('{items}'))
		)
			throw new Error('wsPolicy: subscribe.batchRequest requires an items placeholder');
		if (typeof subscribe.item !== 'string' || !subscribe.item.includes('$'.concat('{ticker}')))
			throw new Error('wsPolicy: subscribe.item requires a ticker placeholder');
	}
	Object.keys(reconnect).forEach(key => number(reconnect[key], `reconnect.${key}`));
	if (reconnect.factor < 1) throw new Error('wsPolicy: reconnect.factor must be at least 1');
	if (reconnect.jitterRatio > 1)
		throw new Error('wsPolicy: reconnect.jitterRatio must be at most 1');
	if (reconnect.maxDelayMs < reconnect.baseDelayMs)
		throw new Error('wsPolicy: reconnect.maxDelayMs must be at least baseDelayMs');
	let heartbeat = null;
	if (input.heartbeat != null) {
		const raw = object(input.heartbeat);
		const hasMessage = raw.message != null;
		const hasInterval = raw.intervalSeconds != null;
		if (hasMessage !== hasInterval)
			throw new Error(
				'wsPolicy: heartbeat.message and heartbeat.intervalSeconds must both be present'
			);
		if (hasMessage) {
			string(raw.message, 'heartbeat.message');
			number(raw.intervalSeconds, 'heartbeat.intervalSeconds', { positive: true });
		}
		if (raw.onlyWhenIdle !== undefined && typeof raw.onlyWhenIdle !== 'boolean')
			throw new Error('wsPolicy: heartbeat.onlyWhenIdle must be a boolean');
		if (raw.sendFunction !== undefined) string(raw.sendFunction, 'heartbeat.sendFunction');
		let reply = null;
		if (raw.reply != null) {
			const value = object(raw.reply);
			if (!Array.isArray(value.matchPath) || !Array.isArray(value.echoPath))
				throw new Error('wsPolicy: heartbeat.reply paths must be arrays');
			reply = Object.freeze({
				matchPath: Object.freeze([...value.matchPath]),
				matchValue:
					value.matchValue == null
						? null
						: string(value.matchValue, 'heartbeat.reply.matchValue'),
				template: string(value.template, 'heartbeat.reply.template'),
				echoPath: Object.freeze([...value.echoPath]),
			});
		}
		if (!hasMessage && !reply)
			throw new Error('wsPolicy: heartbeat requires a message and interval or a reply');
		heartbeat = Object.freeze({
			message: hasMessage ? raw.message : null,
			intervalSeconds: hasInterval ? raw.intervalSeconds : null,
			onlyWhenIdle: raw.onlyWhenIdle || false,
			sendFunction: raw.sendFunction || websocket.sendFunction || 'sendUTF',
			reply,
			legacy: false,
		});
	} else if (
		typeof websocket.pingFrequencyInSeconds === 'number' &&
		websocket.pingFrequencyInSeconds > 0
	) {
		heartbeat = Object.freeze({
			message: 'ping',
			intervalSeconds: Math.max(1, websocket.pingFrequencyInSeconds - 1),
			onlyWhenIdle: false,
			sendFunction: 'sendUTF',
			reply: null,
			legacy: true,
		});
	}
	return Object.freeze({
		...policy,
		subscribe: Object.freeze(subscribe),
		reconnect: Object.freeze(reconnect),
		heartbeat,
	});
};

module.exports = { DEFAULT_POLICY, resolvePolicy };
