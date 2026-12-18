const { computeSpreads } = require('../../../service/spreadCalculator');

const quote = (platform, bid, ask, timestamp) => ({
	platform,
	ticker: 'BTC-USDT',
	bid,
	ask,
	timestamp,
});
const route = spread => [spread.buyMarket, spread.sellMarket];

test('every ordered cross-market pair is returned, including negative spreads', () => {
	const spreads = computeSpreads([quote('A', 99, 100), quote('B', 104, 105)]);
	expect(spreads.map(route)).toEqual([
		['A', 'B'],
		['B', 'A'],
	]);
	expect(spreads.map(spread => spread.grossPct)).toEqual([4, (100 * (99 - 105)) / 105]);
	expect(spreads[1].grossPct).toBeLessThan(0);
});

test('gross percentage is relative to the buy Ask, never the sell Bid', () => {
	const [spread] = computeSpreads([quote('A', 90, 100), quote('B', 150, 160)]);
	expect(spread).toMatchObject({
		buyMarket: 'A',
		sellMarket: 'B',
		buyAsk: 100,
		sellBid: 150,
		grossPct: 50,
		ticker: 'BTC-USDT',
	});
});

test('spreads carry the executable top-of-book sizes, null when absent', () => {
	const quotes = [
		{ ...quote('A', 99, 100), askSize: 2.5 },
		{ ...quote('B', 105, 106), bidSize: 1.5 },
	];
	const [spread] = computeSpreads(quotes);
	expect(spread).toMatchObject({ buyAskSize: 2.5, sellBidSize: 1.5 });
	const [bare] = computeSpreads([quote('A', 99, 100), quote('B', 105, 106)]);
	expect(bare).toMatchObject({ buyAskSize: null, sellBidSize: null });
});

test('a market without an Ask cannot buy and a market without a Bid cannot sell', () => {
	const spreads = computeSpreads([
		quote('OnlyAsk', null, 100),
		quote('OnlyBid', 110, null),
		quote('Both', 109, 111),
	]);
	expect(spreads.map(route)).toEqual([
		['OnlyAsk', 'OnlyBid'],
		['OnlyAsk', 'Both'],
		['Both', 'OnlyBid'],
	]);
});

test.each([[0], [-1], [NaN], [Infinity], ['100'], [null], [undefined]])(
	'%p is not a valid executable price',
	invalid => {
		expect(computeSpreads([quote('A', invalid, invalid), quote('B', 105, 105)])).toEqual([]);
	}
);

test('a market is never compared with itself', () => {
	expect(computeSpreads([quote('A', 99, 100), quote('A', 120, 121)])).toEqual([]);
});

test.each([[undefined], [null], [[]], [[quote('A', 99, 100)]], ['not an array']])(
	'insufficient input %j yields no spreads',
	input => {
		expect(computeSpreads(input)).toEqual([]);
	}
);

test('skew is the absolute timestamp difference and gates evaluability', () => {
	const quotes = [quote('A', 99, 100, 10000), quote('B', 105, 106, 13000)];
	const [buyA] = computeSpreads(quotes, { maxSkewMs: 3000 });
	expect(buyA).toMatchObject({ skewMs: 3000, evaluable: true });
	const [staleA, staleB] = computeSpreads(quotes, { maxSkewMs: 2999 });
	expect([staleA.evaluable, staleB.evaluable]).toEqual([false, false]);
	expect(staleA.grossPct).toBe(5);
});

test('a book-driven side makes timestamp skew non-evaluative: the quote is still the live book', () => {
	const book = { ...quote('A', 99, 100, 1), semantics: 'book' };
	const trade = quote('B', 105, 106, 900000);
	const spreads = computeSpreads([book, trade], { maxSkewMs: 1 });
	expect(spreads.map(spread => spread.evaluable)).toEqual([true, true]);
	const bothTrade = computeSpreads([quote('A', 99, 100, 1), quote('B', 105, 106, 900000)], {
		maxSkewMs: 1,
	});
	expect(bothTrade.map(spread => spread.evaluable)).toEqual([false, false]);
});

test('without a skew limit, or without timestamps, a spread stays evaluable', () => {
	const [unlimited] = computeSpreads([quote('A', 99, 100, 1), quote('B', 105, 106, 900000)]);
	expect(unlimited.evaluable).toBe(true);
	const [untimed] = computeSpreads([quote('A', 99, 100), quote('B', 105, 106)], {
		maxSkewMs: 1,
	});
	expect(untimed).toMatchObject({ skewMs: null, ageMs: null, evaluable: true });
});

test('age is measured from the older quote and clamped at zero for future timestamps', () => {
	const quotes = [quote('A', 99, 100, 9000), quote('B', 105, 106, 9800)];
	expect(computeSpreads(quotes, { now: 10000 })[0].ageMs).toBe(1000);
	const future = [quote('A', 99, 100, 20000), quote('B', 105, 106, 21000)];
	expect(computeSpreads(future, { now: 10000 })[0].ageMs).toBe(0);
	expect(computeSpreads(quotes)[0].ageMs).toBeNull();
});

test('a reference-only market never appears in a spread', () => {
	const spreads = computeSpreads([
		{ ...quote('A', 99, 100), referenceOnly: true },
		quote('B', 104, 105),
	]);
	expect(spreads).toEqual([]);
});
