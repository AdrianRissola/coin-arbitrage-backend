const { SpreadAggregator, BIN_EDGES } = require('../../../service/spreadAggregator');

const BUCKET = 60000;
const T0 = 1700000040000;
const quote = (platform, bid, ask, timestamp = T0) => ({
	platform,
	ticker: 'BTC-USDT',
	bid,
	ask,
	timestamp,
});
const twoMarkets = (sellBid, ask = 10000) => [quote('A', 9990, ask), quote('B', sellBid, 11000)];
const pairOf = (snapshot, buyMarket, sellMarket) =>
	snapshot.pairs.find(pair => pair.buyMarket === buyMarket && pair.sellMarket === sellMarket);
const aggregator = (options = {}) => new SpreadAggregator({ bucketMs: BUCKET, ...options });

test('the bucket start is the UTC floor of the tick time and the snapshot exposes it as a Date', () => {
	const agg = aggregator();
	agg.record('BTC-USDT', T0 + 5000, twoMarkets(10050));
	const [snapshot] = agg.drainAll();
	expect(snapshot.bucket).toEqual(new Date(T0));
	expect(T0 % BUCKET).toBe(0);
});

test.each([
	[10004, null],
	[10005, 0],
	[10010, 1],
	[10020, 2],
	[10030, 3],
	[10050, 4],
	[10100, 5],
	[10200, 6],
	[10400, 6],
])('a sell Bid of %p against an Ask of 10000 lands in bin %p', (sellBid, bin) => {
	const agg = aggregator();
	agg.record('BTC-USDT', T0, twoMarkets(sellBid));
	const [snapshot] = agg.drainAll();
	const pair = pairOf(snapshot, 'A', 'B');
	if (bin === null) {
		expect(pair).toBeUndefined();
		return;
	}
	const expected = BIN_EDGES.map((edge, index) => (index === bin ? 1 : 0));
	expect(pair.bins).toEqual(expected);
	expect(pair.hits).toBe(1);
});

test('only spreads from the minimum recording edge upward are recorded', () => {
	const agg = aggregator({ minRecordPct: 0.1 });
	agg.record('BTC-USDT', T0, twoMarkets(10007));
	agg.record('BTC-USDT', T0 + 5000, twoMarkets(10010));
	const [snapshot] = agg.drainAll();
	const pair = pairOf(snapshot, 'A', 'B');
	expect(pair.hits).toBe(1);
	expect(pair.bins).toEqual([0, 1, 0, 0, 0, 0, 0]);
	expect(snapshot.coverage[0].ticks).toBe(2);
});

test('negative and sub-threshold spreads create coverage but no pair documents', () => {
	const agg = aggregator();
	agg.record('BTC-USDT', T0, [quote('A', 99, 100), quote('B', 98, 99)]);
	const [snapshot] = agg.drainAll();
	expect(snapshot.pairs).toEqual([]);
	expect(snapshot.coverage).toEqual([
		{ ticker: 'BTC-USDT', ticks: 1, ask: { A: 1, B: 1 }, bid: { A: 1, B: 1 } },
	]);
});

test('coverage counts ticks per ticker and per market side, including one-sided and empty ticks', () => {
	const agg = aggregator();
	agg.record('BTC-USDT', T0, [quote('A', 9990, 10000), quote('B', null, 10010)]);
	agg.record('BTC-USDT', T0 + 5000, [quote('A', 9990, 10000), quote('B', 9980, null)]);
	agg.record('BTC-USDT', T0 + 10000, []);
	agg.record('ETH-USDT', T0 + 10000, [quote('A', 1, 2)]);
	const [snapshot] = agg.drainAll();
	expect(snapshot.coverage).toEqual([
		{ ticker: 'BTC-USDT', ticks: 3, ask: { A: 2, B: 1 }, bid: { A: 2, B: 1 } },
		{ ticker: 'ETH-USDT', ticks: 1, ask: { A: 1 }, bid: { A: 1 } },
	]);
});

test('a route accumulates sums, maxima, skew, age and the latest quotes', () => {
	const agg = aggregator({ maxSkewMs: 5000 });
	agg.record('BTC-USDT', T0 + 2000, [
		quote('A', 9990, 10000, T0 + 1000),
		quote('B', 10100, 11000, T0 + 1500),
	]);
	agg.record('BTC-USDT', T0 + 7000, [
		quote('A', 9990, 10000, T0 + 4000),
		quote('B', 10050, 11000, T0 + 6000),
	]);
	const [snapshot] = agg.drainAll();
	const pair = pairOf(snapshot, 'A', 'B');
	expect(pair).toMatchObject({
		ticker: 'BTC-USDT',
		hits: 2,
		binSums: [0, 0, 0, 0, 0.5, 1, 0],
		maxPct: 1,
		episodes: 1,
		maxRunSamples: 2,
		sumSkewMs: 500 + 2000,
		sumAgeMs: 1000 + 3000,
		lastBuyAsk: 10000,
		lastSellBid: 10050,
	});
	expect(pair.bins).toEqual([0, 0, 0, 0, 1, 1, 0]);
});

test('the latest hitting tick records its executable sizes per side', () => {
	const agg = aggregator();
	agg.record('BTC-USDT', T0, [
		{ ...quote('A', 9990, 10000), askSize: 3 },
		{ ...quote('B', 10050, 11000), bidSize: 1.5 },
	]);
	agg.record('BTC-USDT', T0 + 5000, [
		{ ...quote('A', 9990, 10000), askSize: 7 },
		{ ...quote('B', 10050, 11000) },
	]);
	const [snapshot] = agg.drainAll();
	expect(pairOf(snapshot, 'A', 'B')).toMatchObject({ buySize: 7, sellSize: null });
});

test('consecutive hitting ticks form one episode and a gap starts a new one', () => {
	const agg = aggregator();
	[true, true, true, false, true, true].forEach((hit, index) =>
		agg.record('BTC-USDT', T0 + index * 5000, twoMarkets(hit ? 10050 : 10000))
	);
	const [snapshot] = agg.drainAll();
	const pair = pairOf(snapshot, 'A', 'B');
	expect(pair).toMatchObject({ hits: 5, episodes: 2, maxRunSamples: 3 });
});

test('an episode that crosses a bucket boundary is counted once but its run keeps growing', () => {
	const agg = aggregator();
	agg.record('BTC-USDT', T0 + 50000, twoMarkets(10050));
	agg.record('BTC-USDT', T0 + 55000, twoMarkets(10050));
	agg.record('BTC-USDT', T0 + 60000, twoMarkets(10050));
	agg.record('BTC-USDT', T0 + 65000, twoMarkets(10050));
	const [first, second] = agg.drainAll();
	expect(pairOf(first, 'A', 'B')).toMatchObject({ hits: 2, episodes: 1, maxRunSamples: 2 });
	expect(pairOf(second, 'A', 'B')).toMatchObject({ hits: 2, episodes: 0, maxRunSamples: 4 });
});

test('a tick where the route is absent ends its run', () => {
	const agg = aggregator();
	agg.record('BTC-USDT', T0, twoMarkets(10050));
	agg.record('BTC-USDT', T0 + 5000, []);
	agg.record('BTC-USDT', T0 + 10000, twoMarkets(10050));
	const [snapshot] = agg.drainAll();
	expect(pairOf(snapshot, 'A', 'B')).toMatchObject({ episodes: 2, maxRunSamples: 1 });
});

test('runs are tracked per ticker and another ticker never ends them', () => {
	const agg = aggregator();
	const eth = [{ ...quote('A', 1, 1), ticker: 'ETH-USDT' }];
	agg.record('BTC-USDT', T0, twoMarkets(10050));
	agg.record('ETH-USDT', T0 + 1000, eth);
	agg.record('BTC-USDT', T0 + 5000, twoMarkets(10050));
	const [snapshot] = agg.drainAll();
	expect(pairOf(snapshot, 'A', 'B')).toMatchObject({ episodes: 1, maxRunSamples: 2 });
});

test('skewed pairs count as coverage but not as hits, and break the run', () => {
	const agg = aggregator({ maxSkewMs: 1000 });
	agg.record('BTC-USDT', T0, [quote('A', 9990, 10000, T0), quote('B', 10050, 11000, T0)]);
	agg.record('BTC-USDT', T0 + 5000, [
		quote('A', 9990, 10000, T0),
		quote('B', 10050, 11000, T0 + 5000),
	]);
	agg.record('BTC-USDT', T0 + 10000, [
		quote('A', 9990, 10000, T0 + 10000),
		quote('B', 10050, 11000, T0 + 10000),
	]);
	const [snapshot] = agg.drainAll();
	expect(pairOf(snapshot, 'A', 'B')).toMatchObject({ hits: 2, episodes: 2, maxRunSamples: 1 });
	expect(snapshot.coverage[0]).toMatchObject({ ticks: 3, ask: { A: 3, B: 3 } });
});

test('both directions are tracked independently', () => {
	const agg = aggregator();
	agg.record('BTC-USDT', T0, [quote('A', 10050, 11000), quote('B', 9990, 10000)]);
	const [snapshot] = agg.drainAll();
	expect(snapshot.pairs.map(pair => [pair.buyMarket, pair.sellMarket])).toEqual([['B', 'A']]);
});

test('collectCompleted waits for the bucket to close, returns each bucket once, in order', () => {
	const agg = aggregator();
	agg.record('BTC-USDT', T0 + 61000, twoMarkets(10050));
	agg.record('BTC-USDT', T0 + 1000, twoMarkets(10050));
	expect(agg.collectCompleted(T0 + BUCKET - 1)).toEqual([]);
	const closedFirst = agg.collectCompleted(T0 + BUCKET);
	expect(closedFirst.map(snapshot => snapshot.bucket.getTime())).toEqual([T0]);
	expect(agg.collectCompleted(T0 + BUCKET)).toEqual([]);
	const rest = agg.collectCompleted(T0 + 2 * BUCKET);
	expect(rest.map(snapshot => snapshot.bucket.getTime())).toEqual([T0 + BUCKET]);
	expect(agg.pendingDocs()).toEqual({ coverage: 0, pairs: 0 });
});

test('drainAll returns open buckets sorted and empties the aggregator', () => {
	const agg = aggregator();
	agg.record('BTC-USDT', T0 + 61000, twoMarkets(10050));
	agg.record('BTC-USDT', T0 + 1000, twoMarkets(10050));
	expect(agg.pendingDocs()).toEqual({ coverage: 2, pairs: 2 });
	const drained = agg.drainAll();
	expect(drained.map(snapshot => snapshot.bucket.getTime())).toEqual([T0, T0 + BUCKET]);
	expect(drained[0].pairs).toHaveLength(1);
	expect(agg.drainAll()).toEqual([]);
});

test('invalid configuration is rejected', () => {
	expect(() => new SpreadAggregator({ minRecordPct: 0.07 })).toThrow(/minRecordPct/);
	expect(() => new SpreadAggregator({ bucketMs: 0 })).toThrow(/bucketMs/);
	expect(() => new SpreadAggregator({ bucketMs: 1.5 })).toThrow(/bucketMs/);
});
