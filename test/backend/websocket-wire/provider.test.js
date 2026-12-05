const { loadWire } = require('../support/ws-wire.cjs');
const { deliver } = require('../support/ws-runtime.cjs');
const welcome = require('../../fixtures/contracts/v1/ws-welcome.json');
const arbitrage = require('../../fixtures/contracts/v1/ws-arbitrage.json');

const normaliseDates = value => {
	if (Array.isArray(value)) return value.map(normaliseDates);
	if (!value || typeof value !== 'object') return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, child]) => {
			if (key === 'timestamp') {
				expect(child).toEqual(expect.any(Number));
				return [key, 0];
			}
			if (key !== 'date') return [key, normaliseDates(child)];
			expect(child).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
			return [key, '2024-01-02T03:04:05.000Z'];
		})
	);
};

test('native HTTP upgrade executes real origin acceptance and shared welcome bytes', async () => {
	const app = await loadWire();
	const consumer = await app.open();
	expect(await consumer.next()).toEqual(welcome);
	expect(app.server.connections).toHaveLength(1);
});
test('the wire negotiates permessage-deflate with consumers', async () => {
	const app = await loadWire();
	await app.open();
	expect(app.server.connections).toHaveLength(1);
	expect(app.server.connections[0].extensions).toMatch(/permessage-deflate/);
});
test('native disallowed origin is actually rejected with HTTP 403', async () => {
	const app = await loadWire();
	await expect(app.open('http://wrong-origin.invalid')).rejects.toThrow(/403/);
	expect(app.server.connections).toHaveLength(0);
});
test('real handler, exchange parser, DTO/calculation and service serialize the shared arbitrage response', async () => {
	const app = await loadWire();
	const consumer = await app.open();
	await consumer.next();
	const timer = await consumer.subscribe({ channel: 'arbitrage', ticker: 'BTC-USDT' });
	expect(timer.delay).toBe(1000);
	await app.feed();
	const response = consumer.next();
	await app.clock.run(timer);
	expect(normaliseDates(await response)).toEqual(arbitrage);
	expect(app.saved).toEqual([]);
});
test('lowercase ticker is echoed while actual pair keys and financial transactions are uppercase', async () => {
	const app = await loadWire();
	const consumer = await app.open();
	await consumer.next();
	const timer = await consumer.subscribe({ channel: 'arbitrage', ticker: 'btc-usdt' });
	await app.feed();
	const response = consumer.next();
	await app.clock.run(timer);
	expect(normaliseDates(await response)).toEqual({ ...arbitrage, ticker: 'btc-usdt' });
});
test('native malformed JSON produces actual validation messages instead of a provider stub', async () => {
	const app = await loadWire();
	const consumer = await app.open();
	await consumer.next();
	consumer.socket.sendUTF('not json');
	expect(await consumer.next()).toEqual([
		expect.stringMatching(/^invalid json:/),
		'invalid request: channel and ticker fields are mandatory',
	]);
	expect(app.transport.clients).toHaveLength(0);
});
test('native binary messages are ignored without JSON parsing or feed startup', async () => {
	const app = await loadWire();
	const consumer = await app.open();
	await consumer.next();
	const observed = consumer.observedMessage();
	consumer.socket.sendBytes(Buffer.from('not json'));
	await observed;
	expect(app.transport.clients).toHaveLength(0);
	expect([...app.clock.intervals.keys()].filter(timer => timer.delay === 1000)).toEqual([]);
});
test('REST selective close stops only the named exchange while its browser stays connected', async () => {
	const app = await loadWire();
	const consumer = await app.open();
	await consumer.next();
	await consumer.subscribe({ channel: 'arbitrage', ticker: 'BTC-USDT' });
	await app.feed();
	const response = await app.api
		.post('/coin-arbitrage/crypto/markets/tickers/websockets')
		.send({ action: 'close', markets: ['alpha'] })
		.expect(200);
	expect(response.body['alpha.invalid'].connected).toBe(false);
	expect(response.body['beta.invalid'].connected).toBe(true);
	expect(response.body['gamma.invalid'].connected).toBe(true);
	expect(consumer.socket.connected).toBe(true);
});

test('Markets without ticker works on wire and disconnect clears its interval before owned cleanup', async () => {
	const app = await loadWire();
	const consumer = await app.open();
	await consumer.next();
	const timer = await consumer.subscribe({ channel: 'Markets' });
	const response = consumer.next();
	await app.clock.run(timer);
	expect(await response).toEqual({
		channel: 'markets',
		markets: { connectedMarkets: [], disconnectedMarkets: [] },
	});
	const closed = new Promise(resolve => {
		app.server.connections[0].once('close', resolve);
	});
	consumer.socket.close();
	await closed;
	expect(app.clock.intervals.has(timer)).toBe(false);
});
test.each([{ channel: 'arbitrage', ticker: 'BTC-USDT' }, { channel: 'Markets' }])(
	'duplicate native %j subscriptions keep one timer and preserve shared exchanges',
	async request => {
		const app = await loadWire();
		const consumer = await app.open();
		await consumer.next();
		const first = await consumer.subscribe(request);
		const second = await consumer.subscribe(request);
		expect(first).not.toBe(second);
		expect([...app.clock.intervals.keys()]).toEqual([second]);
		expect(app.transport.clients).toHaveLength(request.ticker ? 3 : 0);
		const closed = new Promise(resolve => {
			app.server.connections[0].once('close', resolve);
		});
		consumer.socket.close();
		await closed;
		expect(app.clock.intervals.size).toBe(0);
		expect(app.transport.clients.every(client => client.abort.mock.calls.length === 0)).toBe(
			true
		);
	}
);
test('empty arbitrage frames preserve the native subscription and later data resumes', async () => {
	const app = await loadWire();
	const consumer = await app.open();
	await consumer.next();
	const timer = await consumer.subscribe({ channel: 'arbitrage', ticker: 'BTC-USDT' });
	const empty = consumer.next();
	await app.clock.run(timer);
	expect(await empty).toEqual({
		channel: 'arbitrage',
		ticker: 'BTC-USDT',
		marketPrices: { 'BTC-USDT': [] },
		arbitrages: null,
		message: 'No arbitrage available for: BTC-USDT',
	});
	expect(app.saved).toEqual([]);
	expect(app.clock.intervals.has(timer)).toBe(true);
	await app.feed();
	const resumed = consumer.next();
	await app.clock.run(timer);
	expect(normaliseDates(await resumed)).toEqual(arbitrage);
	expect(app.clock.intervals.has(timer)).toBe(true);
	expect(app.saved).toEqual([]);
});
test('errors drop stale opportunities until fresh quotes recover on the same subscription', async () => {
	const app = await loadWire();
	const consumer = await app.open();
	await consumer.next();
	const timer = await consumer.subscribe({ channel: 'arbitrage', ticker: 'BTC-USDT' });
	const sockets = [];
	app.transport.clients.forEach(client => client.once('connect', socket => sockets.push(socket)));
	await app.feed();
	sockets.forEach(socket => socket.emit('error', new Error('controlled quote failure')));
	const empty = consumer.next();
	await app.clock.run(timer);
	expect((await empty).arbitrages).toBeNull();
	expect(app.clock.intervals.has(timer)).toBe(true);
	await deliver(sockets[0], { symbol: 'BTC-USDT', price: 80, bid: 79, ask: 80 });
	await deliver(sockets[1], { symbol: 'BTC-USDT', price: 100, bid: 100, ask: 100 });
	const recovered = consumer.next();
	await app.clock.run(timer);
	const frame = await recovered;
	expect(frame.arbitrages).not.toBeNull();
	const rows = Object.values(frame.arbitrages['BTC-USDT']);
	expect(rows).toHaveLength(1);
	expect(rows[0].transactions[0].pair).toBe('BTC-USDT');
	expect(app.saved).toEqual([]);
});
test('channel replacement and independent native clients preserve exact per-client intervals', async () => {
	const app = await loadWire();
	const first = await app.open();
	const second = await app.open();
	await first.next();
	await second.next();
	const one = await first.subscribe({ channel: 'arbitrage', ticker: 'BTC-USDT' });
	const two = await second.subscribe({ channel: 'arbitrage', ticker: 'ETH-USD' });
	const markets = await first.subscribe({ channel: 'Markets' });
	expect(app.clock.intervals.has(one)).toBe(false);
	expect([...app.clock.intervals.keys()]).toEqual([two, markets]);
	const closed = new Promise(resolve => {
		app.server.connections[0].once('close', resolve);
	});
	first.socket.close();
	await closed;
	expect([...app.clock.intervals.keys()]).toEqual([two]);
	expect(second.socket.connected).toBe(true);
	await app.feed();
	const response = second.next();
	await app.clock.run(two);
	expect(await response).toMatchObject({ channel: 'arbitrage', ticker: 'ETH-USD' });
	expect(app.transport.clients.every(client => client.abort.mock.calls.length === 0)).toBe(true);
});
