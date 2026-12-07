jest.mock('../../../marketWebSocketClient', () => ({
	getAllMarketTickerStream: jest.fn(),
	getWebSocketConnections: jest.fn(),
	connectAndSend: jest.fn(),
	close: jest.fn(),
}));

const client = require('../../../marketWebSocketClient');
const manager = require('../../../marketsDBmanager');
const server = require('../../../service/webSocketServerService');
const clientService = require('../../../service/webSocketClientService');
const seed = require('../../fixtures/contracts/v1/seed.json');
const { market, clone, now } = require('../support/b2-fixtures.cjs');

const quote = (last, bid, ask) => ({ bid, ask, last });
const stream = () => ({
	alpha: {
		connected: true,
		data: {
			market: { name: 'Alpha' },
			tickerPrices: {
				'BTC-USDT': quote(77, 79, 80),
				'ETH-USD': quote(77, 79, 80),
			},
		},
	},
	beta: {
		connected: true,
		data: {
			market: { name: 'Beta' },
			tickerPrices: {
				'BTC-USDT': quote(130, 125, 126),
				'ETH-USD': quote(105, 100, 101),
			},
		},
	},
	offline: {
		connected: false,
		data: { market: { name: 'Offline' }, tickerPrices: { 'BTC-USDT': 1000 } },
	},
	zero: { connected: true, data: { market: { name: 'Zero' }, tickerPrices: { 'BTC-USDT': 0 } } },
});
const expectedArbitrage = {
	transactions: [
		{ type: 'BUY', market: 'Alpha', pair: 'BTC-USDT', price: 80 },
		{ type: 'SELL', market: 'Beta', pair: 'BTC-USDT', price: 125 },
	],
	profitPerUnit: 45,
	profitPercentage: 56.25,
	date: new Date(now),
};

beforeEach(() => {
	jest.useFakeTimers({ now: new Date(now), doNotFake: ['performance'] });
	jest.spyOn(console, 'log').mockImplementation(() => {});
	jest.spyOn(console, 'error').mockImplementation(() => {});
	client.getAllMarketTickerStream.mockReset().mockReturnValue(stream());
	client.getWebSocketConnections.mockReset().mockReturnValue({});
	client.connectAndSend.mockReset().mockResolvedValue({ opened: true });
	client.close.mockReset().mockResolvedValue({ closed: true });
	manager.setMarketsFromDB([market()]);
	manager.setAvailableCurrencies(clone(seed.currencies));
	manager.setAvailableTickers(clone(seed.legacyTickers));
});
afterEach(() => {
	expect(jest.getTimerCount()).toBe(0);
	jest.useRealTimers();
});

test('stream DTO uses real helpers: uppercase key, nonzero prices and even a disconnected quote', async () => {
	await expect(server.streamAllMarketPrices('btc-usdt')).resolves.toEqual({
		'BTC-USDT': [
			{ market: 'Alpha', price: 77, bid: 79, ask: 80 },
			{ market: 'Beta', price: 130, bid: 125, ask: 126 },
			{ market: 'Offline', price: 1000, connected: false },
		],
	});
});

test('single-ticker channel calculates literal profits from connected quotes, not the disconnected DTO price', async () => {
	const result = await server.getArbitrageChannelInfo('btc-usdt');
	expect(result).toEqual({
		ticker: 'btc-usdt',
		channel: 'arbitrage',
		marketPrices: {
			'BTC-USDT': [
				{ market: 'Alpha', price: 77, bid: 79, ask: 80 },
				{ market: 'Beta', price: 130, bid: 125, ask: 126 },
				{ market: 'Offline', price: 1000, connected: false },
			],
		},
		arbitrages: { 'BTC-USDT': { 'Alpha-Beta': expectedArbitrage } },
	});
});

test('single-ticker channel keeps Last for display but does not arbitrate with Last-only quotes', async () => {
	const data = stream();
	data.alpha.data.tickerPrices['BTC-USDT'] = { last: 80 };
	data.beta.data.tickerPrices['BTC-USDT'] = { last: 125 };
	client.getAllMarketTickerStream.mockReturnValue(data);

	await expect(server.getArbitrageChannelInfo('BTC-USDT')).resolves.toEqual({
		ticker: 'BTC-USDT',
		channel: 'arbitrage',
		marketPrices: {
			'BTC-USDT': [
				{ market: 'Alpha', price: 80 },
				{ market: 'Beta', price: 125 },
				{ market: 'Offline', price: 1000, connected: false },
			],
		},
		arbitrages: null,
		message: 'No arbitrage available for: BTC-USDT',
	});
});

test('pair-map keys sort market names without rewriting financial BUY/SELL orientation', async () => {
	const data = stream();
	data.alpha.data.market.name = 'Zulu';
	client.getAllMarketTickerStream.mockReturnValue(data);
	const result = await server.getArbitrageChannelInfo('BTC-USDT');
	expect(result.arbitrages['BTC-USDT']['Beta-Zulu'].transactions).toEqual([
		{ type: 'BUY', market: 'Zulu', pair: 'BTC-USDT', price: 80 },
		{ type: 'SELL', market: 'Beta', pair: 'BTC-USDT', price: 125 },
	]);
});

test('three-price stream ordering selects the independent 45/25/20 profit literals', async () => {
	const data = stream();
	data.beta.data.tickerPrices['BTC-USDT'] = quote(100, 100, 100);
	data.gamma = {
		connected: true,
		data: { market: { name: 'Gamma' }, tickerPrices: { 'BTC-USDT': quote(125, 125, 125) } },
	};
	client.getAllMarketTickerStream.mockReturnValue(data);
	const result = await server.getArbitrageChannelInfo('BTC-USDT');
	const values = result.arbitrages['BTC-USDT'];
	expect(Object.keys(values)).toEqual(['Alpha-Gamma', 'Beta-Gamma', 'Alpha-Beta']);
	expect(
		Object.values(values).map(value => [value.profitPerUnit, value.profitPercentage])
	).toEqual([
		[45, 56.25],
		[25, 25],
		[20, 25],
	]);
});

const nowMs = Date.parse(now);
const timed = (quoteValue, timestamp) => ({ ...quoteValue, timestamp });

test('live channel marks, without hiding, an arbitrage whose quotes are not simultaneous', async () => {
	const data = stream();
	data.alpha.data.tickerPrices['BTC-USDT'] = timed(quote(77, 79, 80), nowMs - 3000);
	data.beta.data.tickerPrices['BTC-USDT'] = timed(quote(130, 125, 126), nowMs);
	client.getAllMarketTickerStream.mockReturnValue(data);
	const result = await server.getArbitrageChannelInfo('BTC-USDT');
	expect(result.arbitrages['BTC-USDT']['Alpha-Beta']).toEqual({
		...expectedArbitrage,
		evaluable: false,
		skewMs: 3000,
	});
});

test('live channel leaves simultaneous arbitrages unchanged, including the skew limit itself', async () => {
	const data = stream();
	data.alpha.data.tickerPrices['BTC-USDT'] = timed(quote(77, 79, 80), nowMs - 2000);
	data.beta.data.tickerPrices['BTC-USDT'] = timed(quote(130, 125, 126), nowMs);
	client.getAllMarketTickerStream.mockReturnValue(data);
	const result = await server.getArbitrageChannelInfo('BTC-USDT');
	expect(result.arbitrages['BTC-USDT']['Alpha-Beta']).toEqual(expectedArbitrage);
});

test('live channel drops quotes older than the sampler maximum age', async () => {
	const data = stream();
	data.alpha.data.tickerPrices['BTC-USDT'] = timed(quote(77, 79, 80), nowMs - 60001);
	data.beta.data.tickerPrices['BTC-USDT'] = timed(quote(130, 125, 126), nowMs);
	client.getAllMarketTickerStream.mockReturnValue(data);
	const result = await server.getArbitrageChannelInfo('BTC-USDT');
	expect(result.arbitrages).toBeNull();
	expect(result.message).toBe('No arbitrage available for: BTC-USDT');
});

test('live channel applies the sampler spread floor, keeping a spread exactly at it', async () => {
	const data = stream();
	data.alpha.data.tickerPrices['BTC-USDT'] = quote(10000, 9999, 10000);
	data.beta.data.tickerPrices['BTC-USDT'] = quote(10004, 10004, 10005);
	client.getAllMarketTickerStream.mockReturnValue(data);
	expect((await server.getArbitrageChannelInfo('BTC-USDT')).arbitrages['BTC-USDT']).toEqual({});
	data.beta.data.tickerPrices['BTC-USDT'] = quote(10005, 10005, 10006);
	const result = await server.getArbitrageChannelInfo('BTC-USDT');
	expect(Object.keys(result.arbitrages['BTC-USDT'])).toEqual(['Alpha-Beta']);
});

test('equal Ask and Bid stream quotes produce no arbitrage', async () => {
	const data = stream();
	data.beta.data.tickerPrices['BTC-USDT'] = quote(80, 79, 80);
	client.getAllMarketTickerStream.mockReturnValue(data);
	const result = await server.getArbitrageChannelInfo('BTC-USDT');
	expect(result.arbitrages['BTC-USDT']).toEqual({});
});

test('no or one connected quote retains null arbitrages and a no-data channel message', async () => {
	client.getAllMarketTickerStream.mockReturnValue({
		alpha: {
			connected: true,
			data: { market: { name: 'Alpha' }, tickerPrices: { 'BTC-USDT': 80 } },
		},
	});
	await expect(server.getArbitrageChannelInfo('BTC-USDT')).resolves.toEqual({
		ticker: 'BTC-USDT',
		channel: 'arbitrage',
		arbitrages: null,
		marketPrices: { 'BTC-USDT': [{ market: 'Alpha', price: 80 }] },
		message: 'No arbitrage available for: BTC-USDT',
	});
});

test('empty stream map gives a valid empty single-ticker channel', async () => {
	client.getAllMarketTickerStream.mockReturnValue({});
	await expect(server.getArbitrageChannelInfo('BTC-USDT')).resolves.toMatchObject({
		arbitrages: null,
		marketPrices: { 'BTC-USDT': [] },
		message: 'No arbitrage available for: BTC-USDT',
	});
});

test.each([null, undefined])(
	'missing stream map %p retains the DTO Object.keys TypeError',
	async data => {
		client.getAllMarketTickerStream.mockReturnValue(data);
		await expect(server.getArbitrageChannelInfo('BTC-USDT')).rejects.toThrow(TypeError);
	}
);

test('status channel uses actual connection flags and close descriptions without dropping undefined text', async () => {
	client.getWebSocketConnections.mockReturnValue({
		alpha: { connected: true },
		beta: { connected: false, closeDescription: 'controlled close' },
		gamma: { connected: false },
	});
	await expect(server.getMarketsChannelInfo()).resolves.toEqual({
		connectedMarkets: ['alpha'],
		disconnectedMarkets: ['beta - controlled close', 'gamma - undefined'],
	});
});

test('client-service open uses real manager ticker/market selection and returns the connector response', async () => {
	manager.setMarketsFromDB([market(), market('Beta')]);
	await expect(
		clientService.openAndSend({ markets: ['ALPHA'], tickers: ['btc-usdt'] })
	).resolves.toEqual({ opened: true });
	expect(client.connectAndSend).toHaveBeenCalledWith([market()], ['btc-usdt']);
});

test('an empty selected list is still passed to the lower-level connector', async () => {
	await clientService.openAndSend({ markets: ['missing'], tickers: ['BTC-USDT'] });
	expect(client.connectAndSend).toHaveBeenCalledWith([], ['BTC-USDT']);
});

test('uninitialised market state retains its current .markets TypeError before connecting', async () => {
	manager.setMarketsFromDB(null);
	await expect(clientService.openAndSend({ tickers: ['BTC-USDT'] })).rejects.toThrow(TypeError);
	expect(client.connectAndSend).not.toHaveBeenCalled();
});

test('close and status preserve lower-level arguments and response identities', async () => {
	const actions = { markets: ['Alpha'] };
	const status = { alpha: { connected: true } };
	client.getWebSocketConnections.mockReturnValue(status);
	await expect(clientService.close(actions)).resolves.toEqual({ closed: true });
	expect(client.close).toHaveBeenCalledWith(actions);
	expect(clientService.getStatus()).toBe(status);
});

test('connector rejection propagates without opening any real connection', async () => {
	const error = new Error('controlled connector failure');
	client.connectAndSend.mockRejectedValue(error);
	await expect(clientService.openAndSend({ tickers: ['BTC-USDT'] })).rejects.toBe(error);
});
