const ArbitrageStat = require('../../../model/ArbitrageStat');
const ArbitrageCoverage = require('../../../model/ArbitrageCoverage');
const { getRouteStats } = require('../../../service/candidateService');

const BUCKET_MS = 15 * 60 * 1000;
const NOW = Date.parse('2024-06-01T12:00:00.000Z');
const bucket = offset => new Date(NOW - offset * BUCKET_MS);

const chain = docs => ({
	sort: jest.fn(() => ({ lean: () => Promise.resolve(docs) })),
});

const statDoc = (overrides = {}) => ({
	ticker: 'BTC-USDT',
	buyMarket: 'Alpha',
	sellMarket: 'Beta',
	bucket: bucket(1),
	bins: { b0: 10, b1: 5, b2: 2, b3: 1, b4: 0, b5: 0, b6: 0 },
	sums: { b0: 0.6, b1: 0.8, b2: 0.5, b3: 0.4, b4: 0, b5: 0, b6: 0 },
	maxPct: 0.4,
	episodes: 3,
	maxRunSamples: 7,
	sumSkewMs: 100,
	sumAgeMs: 200,
	lastBuyAsk: 100,
	lastSellBid: 100.4,
	buySize: 2,
	sellSize: 5,
	...overrides,
});

const coverageDoc = (overrides = {}) => ({
	ticker: 'BTC-USDT',
	bucket: bucket(1),
	ticks: 180,
	tickMs: 5000,
	ask: { Alpha: 180, Beta: 170 },
	bid: { Alpha: 180, Beta: 160 },
	...overrides,
});

beforeEach(() => {
	jest.spyOn(ArbitrageStat, 'find').mockReturnValue(chain([statDoc()]));
	jest.spyOn(ArbitrageCoverage, 'find').mockReturnValue(chain([coverageDoc()]));
	jest.spyOn(console, 'log').mockImplementation(() => {});
});

test('joins stats and coverage on the same bucket with completeness math', async () => {
	const result = await getRouteStats({
		ticker: 'BTC-USDT',
		buyMarket: 'Alpha',
		sellMarket: 'Beta',
		windowHours: 4,
		now: NOW,
	});
	expect(ArbitrageStat.find).toHaveBeenCalledWith({
		ticker: 'BTC-USDT',
		buyMarket: 'Alpha',
		sellMarket: 'Beta',
		bucket: { $gte: new Date(NOW - 4 * 60 * 60 * 1000), $lt: new Date(NOW) },
	});
	expect(result.meta.bucketMs).toBe(BUCKET_MS);
	expect(result.meta.tickMs).toBe(5000);
	expect(result.meta.binEdges).toEqual([0.05, 0.1, 0.2, 0.3, 0.5, 1, 2]);
	expect(result.buckets).toHaveLength(1);
	const [entry] = result.buckets;
	expect(entry.coverage).toEqual({
		ticks: 180,
		evaluableTicks: 160,
		expectedTicks: 180,
		completeness: 1,
		partial: false,
	});
	expect(entry.stats.hits).toBe(18);
	expect(entry.stats.buySize).toBe(2);
	expect(entry.stats.sellSize).toBe(5);
});

test('last-seen realizable notional uses min size times last buy ask', async () => {
	const result = await getRouteStats({
		ticker: 'BTC-USDT',
		buyMarket: 'Alpha',
		sellMarket: 'Beta',
		now: NOW,
	});
	const { stats } = result.buckets[0];
	expect(stats.lastQty).toBe(2);
	expect(stats.lastInputNotional).toBe(200);
});

test('null sizes suppress the notional instead of fabricating a one-sided value', async () => {
	ArbitrageStat.find.mockReturnValue(
		chain([statDoc({ buySize: null, lastBuyAsk: 100 })])
	);
	const result = await getRouteStats({
		ticker: 'BTC-USDT',
		buyMarket: 'Alpha',
		sellMarket: 'Beta',
		now: NOW,
	});
	const { stats } = result.buckets[0];
	expect(stats.buySize).toBeNull();
	expect(stats.lastQty).toBeNull();
	expect(stats.lastInputNotional).toBeNull();
});

test('coverage-only buckets surface explicit stats gaps', async () => {
	ArbitrageStat.find.mockReturnValue(chain([]));
	ArbitrageCoverage.find.mockReturnValue(
		chain([coverageDoc(), coverageDoc({ bucket: bucket(2), ticks: 90 })])
	);
	const result = await getRouteStats({
		ticker: 'BTC-USDT',
		buyMarket: 'Alpha',
		sellMarket: 'Beta',
		now: NOW,
	});
	expect(result.buckets).toHaveLength(2);
	expect(result.buckets[0].stats).toBeNull();
	expect(result.buckets[0].coverage.ticks).toBe(90);
	expect(result.buckets[0].coverage.completeness).toBe(0.5);
	expect(result.buckets[1].stats).toBeNull();
});

test('stats-only buckets and an in-progress trailing bucket are flagged', async () => {
	ArbitrageStat.find.mockReturnValue(chain([statDoc({ bucket: bucket(0) })]));
	ArbitrageCoverage.find.mockReturnValue(
		chain([coverageDoc({ bucket: bucket(0), ticks: 20 })])
	);
	const result = await getRouteStats({
		ticker: 'BTC-USDT',
		buyMarket: 'Alpha',
		sellMarket: 'Beta',
		now: NOW,
	});
	expect(result.buckets[0].coverage.partial).toBe(true);
	expect(result.buckets[0].coverage.completeness).toBeCloseTo(20 / 180);
});

test('market names with dots or spaces are escaped for coverage key lookup', async () => {
	ArbitrageCoverage.find.mockReturnValue(
		chain([
			coverageDoc({ ask: { 'Crypto_com': 150 }, bid: { 'MEXC_Global': 120 } }),
		])
	);
	const result = await getRouteStats({
		ticker: 'BTC-USDT',
		buyMarket: 'Crypto.com',
		sellMarket: 'MEXC Global',
		now: NOW,
	});
	expect(result.buckets[0].coverage.evaluableTicks).toBe(120);
});
