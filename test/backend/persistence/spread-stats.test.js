const { makePersistence } = require('../support/persistence.cjs');
const ArbitrageStat = require('../../../model/ArbitrageStat');
const ArbitrageCoverage = require('../../../model/ArbitrageCoverage');
const { retentionSeconds } = require('../../../service/spreadStatsConfig');
const { flush } = require('../../../service/spreadStatsService');
const { getCandidates } = require('../../../service/candidateService');

makePersistence();

const NOW = Date.parse('2024-01-10T00:00:00.000Z');
const A1 = new Date('2024-01-09T10:00:00.000Z');
const A2 = new Date('2024-01-09T22:00:00.000Z');
const A3 = new Date('2024-01-08T09:00:00.000Z');
const A4 = new Date('2024-01-09T03:00:00.000Z');
const E1 = new Date('2024-01-09T12:00:00.000Z');

const bins = (...entries) => {
	const counts = [0, 0, 0, 0, 0, 0, 0];
	const sums = [0, 0, 0, 0, 0, 0, 0];
	entries.forEach(([index, count, sum]) => {
		counts[index] = count;
		sums[index] = sum;
	});
	return { bins: counts, binSums: sums, hits: counts.reduce((a, b) => a + b, 0) };
};
const pair = (ticker, buyMarket, sellMarket, entries, extras) => ({
	ticker,
	buyMarket,
	sellMarket,
	...bins(...entries),
	maxPct: 0,
	episodes: 0,
	maxRunSamples: 0,
	sumSkewMs: 0,
	sumAgeMs: 0,
	lastBuyAsk: 100,
	lastSellBid: 101,
	...extras,
});
const full = ticker => ({
	ticker,
	ticks: 180,
	ask: { Alpha: 180, Beta: 180, 'Gate.io': 90 },
	bid: { Alpha: 180, Beta: 180, 'Gate.io': 90 },
});
const seed = () =>
	flush(
		[
			{
				bucket: A3,
				coverage: [full('BTC-USDT')],
				pairs: [
					pair('BTC-USDT', 'Alpha', 'Beta', [[1, 6, 0.9]], {
						maxPct: 0.15,
						episodes: 1,
						maxRunSamples: 2,
					}),
				],
			},
			{ bucket: A4, coverage: [full('BTC-USDT')], pairs: [] },
			{
				bucket: A1,
				coverage: [full('BTC-USDT')],
				pairs: [
					pair('BTC-USDT', 'Alpha', 'Beta', [[1, 10, 1.5]], {
						maxPct: 0.19,
						episodes: 2,
						maxRunSamples: 4,
					}),
					pair('BTC-USDT', 'Beta', 'Alpha', [[0, 3, 0.15]], {
						maxPct: 0.06,
						episodes: 1,
						maxRunSamples: 3,
					}),
					pair('BTC-USDT', 'Alpha', 'Gate.io', [[2, 9, 2]], {
						maxPct: 0.3,
						episodes: 3,
						maxRunSamples: 5,
					}),
				],
			},
			{
				bucket: A2,
				coverage: [full('BTC-USDT')],
				pairs: [
					pair(
						'BTC-USDT',
						'Alpha',
						'Beta',
						[
							[0, 20, 1.2],
							[4, 5, 2.5],
						],
						{ maxPct: 0.5, episodes: 1, maxRunSamples: 6 }
					),
				],
			},
			{
				bucket: E1,
				coverage: [full('ETH-USDT')],
				pairs: [
					pair('ETH-USDT', 'Alpha', 'Beta', [[3, 18, 5.4]], {
						maxPct: 0.35,
						episodes: 1,
						maxRunSamples: 18,
					}),
				],
			},
		],
		{ tickMs: 5000 }
	);
const route = row => `${row.ticker}:${row.buyMarket}>${row.sellMarket}`;
const options = (overrides = {}) => ({
	now: NOW,
	windowHours: 48,
	minSamples: 100,
	...overrides,
});

beforeAll(async () => {
	await ArbitrageStat.createIndexes();
	await ArbitrageCoverage.createIndexes();
});
beforeEach(async () => {
	await ArbitrageStat.deleteMany({});
	await ArbitrageCoverage.deleteMany({});
});

test('both collections carry a unique upsert key and a TTL index from the configured retention', async () => {
	const stat = await ArbitrageStat.collection.indexes();
	const coverage = await ArbitrageCoverage.collection.indexes();
	[stat, coverage].forEach(indexes => {
		const ttl = indexes.find(index => index.key.bucket === 1 && !index.key.ticker);
		expect(ttl.expireAfterSeconds).toBe(retentionSeconds());
	});
	expect(stat.some(index => index.unique && index.key.sellMarket === 1)).toBe(true);
	expect(coverage.some(index => index.unique && index.key.ticker === 1)).toBe(true);
});

test('flushing twice is additive for counters, maximal for maxima and writes safe market keys', async () => {
	const snapshot = {
		bucket: A1,
		coverage: [
			{ ticker: 'BTC-USDT', ticks: 180, ask: { 'Gate.io': 170 }, bid: { Alpha: 179 } },
		],
		pairs: [
			pair(
				'BTC-USDT',
				'Alpha',
				'Gate.io',
				[
					[0, 2, 0.11],
					[2, 1, 0.25],
				],
				{
					maxPct: 0.25,
					episodes: 2,
					maxRunSamples: 2,
					sumSkewMs: 300,
					sumAgeMs: 900,
					lastBuyAsk: 100,
					lastSellBid: 100.25,
				}
			),
		],
	};
	await flush([snapshot], { tickMs: 5000 });
	await flush(
		[
			{
				...snapshot,
				pairs: [
					{ ...snapshot.pairs[0], maxPct: 0.1, maxRunSamples: 7, lastSellBid: 100.1 },
				],
			},
		],
		{ tickMs: 5000 }
	);
	const stat = await ArbitrageStat.find({}).lean();
	expect(stat).toHaveLength(1);
	expect(stat[0]).toMatchObject({
		ticker: 'BTC-USDT',
		buyMarket: 'Alpha',
		sellMarket: 'Gate.io',
		bucket: A1,
		bins: { b0: 4, b2: 2 },
		maxPct: 0.25,
		episodes: 4,
		maxRunSamples: 7,
		sumSkewMs: 600,
		sumAgeMs: 1800,
		lastBuyAsk: 100,
		lastSellBid: 100.1,
	});
	expect(stat[0].sums.b0).toBeCloseTo(0.22, 10);
	expect(stat[0].sums.b2).toBeCloseTo(0.5, 10);
	expect(stat[0].bins.b1).toBeUndefined();
	const coverage = await ArbitrageCoverage.find({}).lean();
	expect(coverage).toHaveLength(1);
	expect(coverage[0]).toMatchObject({
		ticker: 'BTC-USDT',
		bucket: A1,
		ticks: 360,
		tickMs: 5000,
		ask: { Gate_io: 340 },
		bid: { Alpha: 358 },
	});
});

test('the unique key rejects a duplicate stat document', async () => {
	await flush([
		{ bucket: A1, coverage: [], pairs: [pair('BTC-USDT', 'Alpha', 'Beta', [[0, 1, 0.05]])] },
	]);
	await expect(
		ArbitrageStat.collection.insertOne({
			ticker: 'BTC-USDT',
			buyMarket: 'Alpha',
			sellMarket: 'Beta',
			bucket: A1,
		})
	).rejects.toMatchObject({ code: 11000 });
});

test('routes are ranked by hit rate times average spread using only evaluable coverage', async () => {
	await seed();
	const { candidates, meta } = await getCandidates(options({ minPct: 0.1, ticker: 'btc-usdt' }));
	expect(candidates.map(route)).toEqual(['BTC-USDT:Alpha>Beta', 'BTC-USDT:Alpha>Gate.io']);
	const [alphaBeta, alphaGate] = candidates;
	expect(alphaBeta).toMatchObject({
		evaluable: 720,
		hits: 21,
		maxPct: 0.5,
		episodes: 4,
		maxRunSamples: 6,
		maxRunSeconds: 30,
		activeDays: 2,
		lastSeen: A2,
	});
	expect(alphaBeta.hitRate).toBeCloseTo(21 / 720, 10);
	expect(alphaBeta.avgPct).toBeCloseTo(4.9 / 21, 10);
	expect(alphaBeta.score).toBeCloseTo(4.9 / 720, 10);
	expect(alphaGate).toMatchObject({
		evaluable: 360,
		hits: 9,
		maxPct: 0.3,
		episodes: 3,
		maxRunSamples: 5,
		activeDays: 1,
		lastSeen: A1,
	});
	expect(alphaGate.hitRate).toBeCloseTo(0.025, 10);
	expect(alphaGate.avgPct).toBeCloseTo(2 / 9, 10);
	expect(alphaGate.score).toBeCloseTo(2 / 360, 10);
	expect(meta).toMatchObject({
		windowHours: 48,
		effectivePct: 0.1,
		minSamples: 100,
		tickMs: 5000,
		groupBy: 'route',
		routes: 2,
	});
});

test('a lower threshold admits weaker spreads and recomputes hits and averages from the bins', async () => {
	await seed();
	const { candidates, meta } = await getCandidates(options({ minPct: 0.05, ticker: 'BTC-USDT' }));
	expect(candidates.map(route)).toEqual([
		'BTC-USDT:Alpha>Beta',
		'BTC-USDT:Alpha>Gate.io',
		'BTC-USDT:Beta>Alpha',
	]);
	expect(candidates[0].hits).toBe(41);
	expect(candidates[0].avgPct).toBeCloseTo(6.1 / 41, 10);
	expect(candidates[0].score).toBeCloseTo(6.1 / 720, 10);
	expect(candidates[2]).toMatchObject({ hits: 3, evaluable: 720 });
	expect(candidates[2].avgPct).toBeCloseTo(0.05, 10);
	expect(meta.effectivePct).toBe(0.05);
});

test('a threshold between edges snaps up and is reported as the effective threshold', async () => {
	await seed();
	const { candidates, meta } = await getCandidates(options({ minPct: 0.25, ticker: 'BTC-USDT' }));
	expect(meta.effectivePct).toBe(0.3);
	expect(candidates.map(route)).toEqual(['BTC-USDT:Alpha>Beta']);
	expect(candidates[0]).toMatchObject({ hits: 5, episodes: 1, maxRunSamples: 6, activeDays: 1 });
	expect(candidates[0].avgPct).toBeCloseTo(0.5, 10);
});

test('routes with too few evaluable ticks are not ranked', async () => {
	await seed();
	const { candidates } = await getCandidates(
		options({ minPct: 0.1, ticker: 'BTC-USDT', minSamples: 400 })
	);
	expect(candidates.map(route)).toEqual(['BTC-USDT:Alpha>Beta']);
});

test('only buckets inside the window contribute to hits and denominators', async () => {
	await seed();
	const { candidates } = await getCandidates(
		options({ minPct: 0.1, windowHours: 12, ticker: 'BTC-USDT' })
	);
	expect(candidates.map(route)).toEqual(['BTC-USDT:Alpha>Beta']);
	expect(candidates[0]).toMatchObject({ hits: 5, evaluable: 180, lastSeen: A2 });
});

test('grouping by ticker summarises routes and names the best route', async () => {
	await seed();
	const { candidates } = await getCandidates(options({ minPct: 0.1, groupBy: 'ticker' }));
	expect(candidates.map(row => row.ticker)).toEqual(['ETH-USDT', 'BTC-USDT']);
	const [eth, btc] = candidates;
	expect(eth).toMatchObject({ routes: 1, hits: 18, maxPct: 0.35 });
	expect(eth.score).toBeCloseTo(5.4 / 180, 10);
	expect(eth.avgPct).toBeCloseTo(0.3, 10);
	expect(btc).toMatchObject({
		routes: 2,
		hits: 30,
		maxPct: 0.5,
		bestRoute: { buyMarket: 'Alpha', sellMarket: 'Beta' },
	});
	expect(btc.avgPct).toBeCloseTo(0.23, 10);
	expect(btc.score).toBeCloseTo(4.9 / 720, 10);
});

test('grouping by market counts qualifying routes per side', async () => {
	await seed();
	const { candidates } = await getCandidates(options({ minPct: 0.1, groupBy: 'market' }));
	expect(candidates.map(row => [row.market, row.routes])).toEqual([
		['Alpha', 3],
		['Beta', 2],
		['Gate.io', 1],
	]);
	const alpha = candidates[0];
	expect(alpha.asBuyer.routes).toBe(3);
	expect(alpha.asSeller.routes).toBe(0);
	expect(alpha.score).toBeCloseTo(5.4 / 180, 10);
	expect(candidates[2].asSeller.bestScore).toBeCloseTo(2 / 360, 10);
});

test('limit trims the ranked output and an empty window returns no candidates', async () => {
	await seed();
	const limited = await getCandidates(options({ minPct: 0.1, limit: 1 }));
	expect(limited.candidates.map(route)).toEqual(['ETH-USDT:Alpha>Beta']);
	expect(limited.meta.routes).toBe(3);
	const empty = await getCandidates(options({ now: Date.parse('2030-01-01T00:00:00.000Z') }));
	expect(empty.candidates).toEqual([]);
	expect(empty.meta).toMatchObject({ routes: 0, tickMs: null });
});
