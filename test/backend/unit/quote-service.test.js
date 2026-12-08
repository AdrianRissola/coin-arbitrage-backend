const client = require('../../../marketWebSocketClient');
const { getFreshQuotes, getQuotes } = require('../../../service/quoteService');

const entry = (name, stored, { connected = true, ttl, semantics } = {}) => ({
	connected,
	data: {
		market: {
			name,
			com: { api: { websocket: { quoteTtlMs: ttl, quoteSemantics: semantics } } },
		},
		tickerPrices: { 'BTC-USDT': stored },
	},
});

test('returns only connected fresh bid or ask quotes, preserving timestamps and uppercasing ticker', () => {
	jest.spyOn(client, 'getAllMarketTickerStream').mockReturnValue({
		disconnected: entry(
			'Offline',
			{ bid: 99, ask: 100, timestamp: 1000 },
			{ connected: false }
		),
		stale: entry('Stale', { bid: 90, ask: 91, timestamp: 899 }, { ttl: 100 }),
		fresh: entry('Fresh', { bid: 80, ask: 81, timestamp: 900 }, { ttl: 100 }),
		bidOnly: entry('Bid', { bid: 82, timestamp: 950 }, { ttl: 100 }),
		askOnly: entry('Ask', { ask: 83, timestamp: 950 }, { ttl: 100 }),
		lastOnly: entry('Last', { last: 84, timestamp: 950 }, { ttl: 100 }),
		scalar: entry('Scalar', 85),
		zero: entry('Zero', { bid: 0, ask: 0 }),
	});
	expect(getFreshQuotes('btc-usdt', 1000)).toEqual([
		{ platform: 'Fresh', bid: 80, ask: 81, timestamp: 900, ticker: 'BTC-USDT' },
		{ platform: 'Bid', bid: 82, ask: undefined, timestamp: 950, ticker: 'BTC-USDT' },
		{ platform: 'Ask', bid: undefined, ask: 83, timestamp: 950, ticker: 'BTC-USDT' },
	]);
});

test('missing timestamp or TTL retains the current non-expiring quote semantics', () => {
	jest.spyOn(client, 'getAllMarketTickerStream').mockReturnValue({
		noTimestamp: entry('No timestamp', { bid: 80 }, { ttl: 100 }),
		noTtl: entry('No TTL', { ask: 81, timestamp: 1 }),
		zeroTtl: entry('Zero TTL', { bid: 82, timestamp: 1 }, { ttl: 0 }),
	});
	expect(getFreshQuotes('BTC-USDT', 1000)).toEqual([
		{
			platform: 'No timestamp',
			bid: 80,
			ask: undefined,
			timestamp: undefined,
			ticker: 'BTC-USDT',
		},
		{ platform: 'No TTL', bid: undefined, ask: 81, timestamp: 1, ticker: 'BTC-USDT' },
		{ platform: 'Zero TTL', bid: 82, ask: undefined, timestamp: 1, ticker: 'BTC-USDT' },
	]);
});

test('defaults the freshness clock to Date.now', () => {
	jest.spyOn(Date, 'now').mockReturnValue(1000);
	jest.spyOn(client, 'getAllMarketTickerStream').mockReturnValue({
		stale: entry('Stale', { bid: 90, timestamp: 899 }, { ttl: 100 }),
		fresh: entry('Fresh', { bid: 80, timestamp: 900 }, { ttl: 100 }),
	});
	expect(getFreshQuotes('BTC-USDT')).toEqual([
		{ platform: 'Fresh', bid: 80, ask: undefined, timestamp: 900, ticker: 'BTC-USDT' },
	]);
});

test.each([{}, undefined, null])('empty or missing stream %p returns no quotes', stream => {
	jest.spyOn(client, 'getAllMarketTickerStream').mockReturnValue(stream);
	expect(getFreshQuotes('BTC-USDT')).toEqual([]);
});

test('getQuotes keeps expired quotes and exposes each exchange TTL, unlike getFreshQuotes', () => {
	jest.spyOn(client, 'getAllMarketTickerStream').mockReturnValue({
		stale: entry('Stale', { bid: 90, ask: 91, timestamp: 899 }, { ttl: 100 }),
		fresh: entry('Fresh', { bid: 80, ask: 81, timestamp: 900 }, { ttl: 100 }),
		noTtl: entry('No TTL', { bid: 70, ask: 71, timestamp: 1 }),
		offline: entry('Offline', { bid: 1, ask: 2, timestamp: 1 }, { connected: false }),
	});
	expect(getQuotes('btc-usdt', 1000).map(quote => [quote.platform, quote.ttlMs])).toEqual([
		['Stale', 100],
		['Fresh', 100],
		['No TTL', undefined],
	]);
	expect(getFreshQuotes('btc-usdt', 1000).map(quote => quote.platform)).toEqual([
		'Fresh',
		'No TTL',
	]);
});

test('book-driven quotes never expire by TTL and expose their semantics', () => {
	jest.spyOn(client, 'getAllMarketTickerStream').mockReturnValue({
		book: entry('Book', { bid: 90, ask: 91, timestamp: 1 }, { ttl: 100, semantics: 'book' }),
		trade: entry('Trade', { bid: 80, ask: 81, timestamp: 1 }, { ttl: 100 }),
	});
	expect(getFreshQuotes('btc-usdt', 100000).map(quote => quote.platform)).toEqual(['Book']);
	expect(getQuotes('btc-usdt', 100000)).toEqual([
		expect.objectContaining({ platform: 'Book', semantics: 'book', ttlMs: 100 }),
		expect.objectContaining({ platform: 'Trade', ttlMs: 100 }),
	]);
	expect(getQuotes('btc-usdt', 100000)[1].semantics).toBeUndefined();
});
