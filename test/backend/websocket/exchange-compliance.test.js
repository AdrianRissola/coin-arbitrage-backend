const config = require('../../../config/exchangeWebsocketPolicies.json');
const marketHelper = require('../../../marketHelper');
const { resolvePolicy } = require('../../../service/wsPolicy');
const { renderTemplate } = require('../../../service/wsTemplates');
const { deliver } = require('../support/ws-runtime.cjs');
const {
	createSimulation,
	isControl,
	marketFor,
	matchesBatch,
	matchingTickers,
	pathObject,
	requestedFor,
	setPath,
} = require('../support/ws-compliance.cjs');

const entries = Object.entries(config.markets);
let simulation;
beforeEach(() => {
	jest.useFakeTimers({ now: 1700000000000, doNotFake: ['performance', 'nextTick'] });
	jest.spyOn(console, 'log').mockImplementation(() => {});
	jest.spyOn(Math, 'random').mockReturnValue(0.5);
});
afterEach(async () => {
	try {
		await simulation?.context.module.close({ allMarkets: true });
		expect(jest.getTimerCount()).toBe(0);
	} finally {
		simulation = null;
		jest.useRealTimers();
	}
});

const subscriptions = (socket, policy) =>
	socket.frames.filter(frame => !isControl(policy, frame.payload));
const withinLimit = (frames, duration, limit) => {
	if (limit == null) return;
	frames.forEach(frame => {
		expect(
			frames.filter(other => other.time >= frame.time && other.time < frame.time + duration)
				.length
		).toBeLessThanOrEqual(limit);
	});
};
const settle = (duration, stepMs = 250) =>
	Array.from({ length: Math.ceil(duration / stepMs) }, (_, index) =>
		Math.min(stepMs, duration - index * stepMs)
	).reduce((previous, delay) => previous.then(() => simulation.step(delay)), Promise.resolve());

test.each(entries)('%s policy meets its documented static limits', (name, entry) => {
	const market = marketFor(name, entry);
	const { websocket } = market.com.api;
	const policy = resolvePolicy(websocket);
	const { documented } = entry;
	if (documented.messagesPerSecond != null)
		expect(policy.maxMessagesPerSecond).toBeLessThanOrEqual(documented.messagesPerSecond * 0.6);
	if (documented.messagesPerMinute != null)
		expect(policy.maxMessagesPerMinute).toBeLessThanOrEqual(documented.messagesPerMinute * 0.6);
	if (documented.subscribeRequestsPerHour != null)
		expect(policy.maxRequestsPerHour).toBeLessThanOrEqual(
			documented.subscribeRequestsPerHour * 0.9
		);
	if (documented.maxSubscriptionsPerConnection != null)
		expect(policy.maxSubscriptionsPerConnection).toBeLessThanOrEqual(
			documented.maxSubscriptionsPerConnection
		);
	else if (
		Object.prototype.hasOwnProperty.call(documented, 'maxSubscriptionsPerConnection') &&
		policy.subscribe.mode === 'batch'
	)
		expect(policy.maxSubscriptionsPerConnection).toBeGreaterThan(0);
	if (documented.maxItemsPerRequest != null)
		expect(policy.subscribe.maxItemsPerRequest).toBeLessThanOrEqual(
			documented.maxItemsPerRequest
		);
	if (documented.maxBytesPerRequest != null)
		expect(policy.subscribe.maxBytesPerRequest).toBeLessThanOrEqual(
			documented.maxBytesPerRequest
		);
	if (documented.postConnectDelayMs != null)
		expect(policy.postConnectDelayMs).toBeGreaterThanOrEqual(documented.postConnectDelayMs);
	if (documented.heartbeat?.kind === 'client') {
		expect(policy.heartbeat?.message).toEqual(expect.any(String));
		expect(policy.heartbeat.intervalSeconds).toBeLessThanOrEqual(
			documented.heartbeat.everySecondsAtMost
		);
	}
	if (documented.heartbeat?.kind === 'reply') expect(policy.heartbeat?.reply).not.toBeNull();
	if (documented.replaceSemantics) expect(policy.subscribe.mode).toBe('replaceAll');
	let attempts = documented.connectionAttempts;
	if (!attempts && documented.connectionsPerMinute)
		attempts = { count: documented.connectionsPerMinute, windowSeconds: 60 };
	if (!attempts && documented.connectionsPerSecond)
		attempts = { count: documented.connectionsPerSecond, windowSeconds: 1 };
	if (attempts) {
		const interval = Math.min(
			policy.minConnectIntervalMs,
			policy.reconnect.baseDelayMs * (1 - policy.reconnect.jitterRatio)
		);
		expect(Math.ceil((attempts.windowSeconds * 1000) / interval)).toBeLessThanOrEqual(
			attempts.count * 0.9
		);
	}
});

test.each(
	entries.flatMap(([name, entry]) => [
		[name, false, entry],
		[name, true, entry],
	])
)('%s subscribes its watchlist (all=%s) within documented limits', async (name, all, entry) => {
	const market = marketFor(name, entry);
	const requested = requestedFor(market, all);
	const available = market.com.api.websocket.tickers;
	const tickers = [
		...new Set(
			requested
				.map(ticker => ticker.toUpperCase())
				.filter(ticker => available.includes(ticker))
		),
	];
	simulation = await createSimulation(market, requested);
	await settle(all ? 120000 : 30000);
	const { policy, sockets, context } = simulation;
	const cap = policy.maxSubscriptionsPerConnection || tickers.length;
	expect(sockets).toHaveLength(Math.ceil(tickers.length / cap));
	const attemptTimes = context.clients.map(client => client.attemptedAt);
	attemptTimes
		.slice(1)
		.forEach((time, index) =>
			expect(time - attemptTimes[index]).toBeGreaterThanOrEqual(policy.minConnectIntervalMs)
		);
	sockets.forEach((socket, index) => {
		const assigned = tickers.slice(index * cap, (index + 1) * cap);
		const frames = subscriptions(socket, policy);
		const seen = [];
		if (policy.subscribe.mode === 'implicit') {
			expect(frames).toEqual([]);
			const target = context.clients[index].connect.mock.calls[0][0];
			assigned.forEach(ticker =>
				expect(target).toContain(
					marketHelper.getMarketPairCurrency(market, 'websocket', ticker)
				)
			);
			seen.push(...assigned);
		}
		if (entry.documented.subscribeWithinSecondsOfConnect != null)
			expect(frames[0].time - attemptTimes[index]).toBeLessThanOrEqual(
				entry.documented.subscribeWithinSecondsOfConnect * 1000
			);
		socket.frames.forEach(frame => {
			if (frame.payload.trim().startsWith('[') || frame.payload.trim().startsWith('{'))
				expect(() => JSON.parse(frame.payload)).not.toThrow();
		});
		withinLimit(socket.frames, 1000, entry.documented.messagesPerSecond);
		withinLimit(socket.frames, 60000, entry.documented.messagesPerMinute);
		frames.forEach(frame => {
			const matches = matchingTickers(market, policy, frame.payload, tickers);
			expect(matches.length).toBeGreaterThan(0);
			if (policy.subscribe.mode !== 'perTicker')
				expect(matchesBatch(market, policy, frame.payload, matches)).toBe(true);
			if (policy.subscribe.maxItemsPerRequest != null)
				expect(matches.length).toBeLessThanOrEqual(policy.subscribe.maxItemsPerRequest);
			if (entry.documented.maxBytesPerRequest != null)
				expect(Buffer.byteLength(frame.payload)).toBeLessThanOrEqual(
					entry.documented.maxBytesPerRequest
				);
			if (policy.subscribe.maxBytesPerRequest != null)
				expect(Buffer.byteLength(frame.payload)).toBeLessThanOrEqual(
					policy.subscribe.maxBytesPerRequest
				);
			if (entry.documented.requestRequiresTimeField)
				expect(JSON.parse(frame.payload).time).toBe(Math.floor(frame.time / 1000));
			seen.push(...matches);
		});
		expect(seen.sort()).toEqual([...assigned].sort());
		if (entry.documented.maxSubscriptionsPerConnection != null)
			expect(seen.length).toBeLessThanOrEqual(entry.documented.maxSubscriptionsPerConnection);
	});
});

test.each(entries)('%s uses per-connection backoff for six reconnects', async (name, entry) => {
	const market = marketFor(name, entry);
	const tickers = requestedFor(market, false);
	simulation = await createSimulation(market, tickers);
	await settle(30000);
	const { context, policy, sockets } = simulation;
	let socket = sockets[0];
	const started = Date.now();
	await Array.from({ length: 6 }, (_, index) => index).reduce(
		(previous, failure) =>
			previous.then(async () => {
				const expected = Math.round(
					Math.min(
						policy.reconnect.maxDelayMs,
						policy.reconnect.baseDelayMs * policy.reconnect.factor ** failure
					)
				);
				const before = context.clients.length;
				socket.close();
				await simulation.step(expected - 1);
				expect(context.clients).toHaveLength(before);
				await simulation.step(1);
				expect(context.clients).toHaveLength(before + 1);
				socket = sockets.at(-1);
				await settle(10000);
				const cap = policy.maxSubscriptionsPerConnection || tickers.length;
				const replayed = subscriptions(socket, policy).flatMap(frame =>
					matchingTickers(market, policy, frame.payload, tickers)
				);
				if (policy.subscribe.mode === 'implicit') expect(replayed).toEqual([]);
				else expect(replayed.sort()).toEqual(tickers.slice(0, cap).sort());
			}),
		Promise.resolve()
	);
	expect(Date.now() - started).toBeLessThan(3600000);
	if (entry.documented.subscribeRequestsPerHour != null)
		sockets.forEach(item =>
			expect(subscriptions(item, policy).length).toBeLessThanOrEqual(
				entry.documented.subscribeRequestsPerHour
			)
		);
});

test.each(entries.filter(([, entry]) => entry.documented.heartbeat?.kind === 'client'))(
	'%s keeps heartbeats within the documented interval and respects idle mode',
	async (name, entry) => {
		const market = marketFor(name, entry);
		simulation = await createSimulation(market, requestedFor(market, false).slice(0, 1));
		await simulation.step(600000);
		const { sockets, policy } = simulation;
		const socket = sockets[0];
		const heartbeatTimes = socket.frames
			.filter(frame => isControl(policy, frame.payload))
			.map(frame => frame.time);
		expect(heartbeatTimes.length).toBeGreaterThan(1);
		heartbeatTimes
			.slice(1)
			.forEach((time, index) =>
				expect(time - heartbeatTimes[index]).toBeLessThanOrEqual(
					entry.documented.heartbeat.everySecondsAtMost * 1000
				)
			);
		const before = heartbeatTimes.length;
		await Array.from({ length: 12 }).reduce(
			previous =>
				previous.then(async () => {
					await deliver(socket, 'pong');
					await simulation.step(policy.heartbeat.intervalSeconds * 500);
				}),
			Promise.resolve()
		);
		const after = socket.frames.filter(frame => isControl(policy, frame.payload)).length;
		if (policy.heartbeat.onlyWhenIdle) expect(after).toBe(before);
		else expect(after).toBeGreaterThan(before);
	}
);

test.each(entries.filter(([, entry]) => entry.documented.heartbeat?.kind === 'reply'))(
	'%s replies promptly while subscription traffic is saturated',
	async (name, entry) => {
		const market = marketFor(name, entry);
		simulation = await createSimulation(market, requestedFor(market, true));
		const { policy, sockets } = simulation;
		await simulation.step(policy.postConnectDelayMs);
		const socket = sockets[0];
		const { reply } = policy.heartbeat;
		const value = 4321;
		const frame = pathObject(reply.matchPath, reply.matchValue);
		setPath(frame, reply.echoPath, value);
		const initial = subscriptions(socket, policy).length;
		expect(initial).toBeLessThan(
			Math.ceil(requestedFor(market, true).length / policy.subscribe.maxItemsPerRequest)
		);
		const start = Date.now();
		await deliver(socket, frame);
		const expected = renderTemplate(reply.template, { echoId: value });
		const result = socket.frames.find(item => item.payload === expected);
		expect(result).toBeDefined();
		expect(result.time - start).toBeLessThanOrEqual(
			entry.documented.heartbeat.replyWithinSeconds * 1000
		);
	}
);

test.each(entries.filter(([, entry]) => entry.documented.replaceSemantics))(
	'%s coalesces additions into one complete replacement',
	async (name, entry) => {
		const market = marketFor(name, entry);
		const tickers = requestedFor(market, true);
		expect(tickers.length).toBeGreaterThanOrEqual(3);
		simulation = await createSimulation(market, tickers.slice(0, 1));
		const { context, sockets, policy } = simulation;
		await context.module.connectAndSend([market], [tickers[1]]);
		await context.module.connectAndSend([market], [tickers[2]]);
		await simulation.step(policy.coalesceMs + 2000);
		const frames = subscriptions(sockets[0], policy);
		expect(frames).toHaveLength(2);
		expect(matchingTickers(market, policy, frames[0].payload, tickers)).toEqual(
			tickers.slice(0, 1)
		);
		expect(matchingTickers(market, policy, frames[1].payload, tickers)).toEqual(
			tickers.slice(0, 3)
		);
	}
);
