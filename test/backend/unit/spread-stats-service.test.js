const ArbitrageStat = require('../../../model/ArbitrageStat');
const ArbitrageCoverage = require('../../../model/ArbitrageCoverage');
const { buildOps, flush } = require('../../../service/spreadStatsService');

const bucket = new Date('2024-01-02T03:00:00.000Z');
const snapshot = () => ({
	bucket,
	coverage: [
		{
			ticker: 'BTC-USDT',
			ticks: 180,
			ask: { 'Gate.io': 170, Alpha: 180 },
			bid: { Alpha: 179 },
		},
	],
	pairs: [
		{
			ticker: 'BTC-USDT',
			buyMarket: 'Alpha',
			sellMarket: 'Gate.io',
			bins: [2, 0, 1, 0, 0, 0, 0],
			binSums: [0.11, 0, 0.25, 0, 0, 0, 0],
			hits: 3,
			maxPct: 0.25,
			episodes: 2,
			maxRunSamples: 2,
			sumSkewMs: 300,
			sumAgeMs: 900,
			lastBuyAsk: 100,
			lastSellBid: 100.25,
			buySize: 1.5,
			sellSize: 2.5,
		},
	],
});

test('coverage operations additively upsert ticks and per-side counters under safe market keys', () => {
	const { coverage } = buildOps([snapshot()], 5000);
	expect(coverage).toEqual([
		{
			updateOne: {
				filter: { ticker: 'BTC-USDT', bucket },
				update: {
					$inc: { ticks: 180, 'ask.Gate_io': 170, 'ask.Alpha': 180, 'bid.Alpha': 179 },
					$max: { tickMs: 5000 },
				},
				upsert: true,
			},
		},
	]);
});

test('coverage operations omit the tick interval when it is unknown', () => {
	const [operation] = buildOps([snapshot()]).coverage;
	expect(operation.updateOne.update).toEqual({
		$inc: { ticks: 180, 'ask.Gate_io': 170, 'ask.Alpha': 180, 'bid.Alpha': 179 },
	});
});

test('stat operations increment only populated bins with their matching sums', () => {
	const { stats } = buildOps([snapshot()], 5000);
	expect(stats).toEqual([
		{
			updateOne: {
				filter: {
					ticker: 'BTC-USDT',
					buyMarket: 'Alpha',
					sellMarket: 'Gate.io',
					bucket,
				},
				update: {
					$inc: {
						episodes: 2,
						sumSkewMs: 300,
						sumAgeMs: 900,
						'bins.b0': 2,
						'sums.b0': 0.11,
						'bins.b2': 1,
						'sums.b2': 0.25,
					},
					$max: { maxPct: 0.25, maxRunSamples: 2 },
					$set: { lastBuyAsk: 100, lastSellBid: 100.25, buySize: 1.5, sellSize: 2.5 },
				},
				upsert: true,
			},
		},
	]);
});

test('multiple buckets produce one operation per document', () => {
	const later = { ...snapshot(), bucket: new Date('2024-01-02T03:15:00.000Z') };
	const ops = buildOps([snapshot(), later], 5000);
	expect(ops.coverage.map(op => op.updateOne.filter.bucket)).toEqual([bucket, later.bucket]);
	expect(ops.stats).toHaveLength(2);
});

test('flush writes coverage before stats, unordered, and reports the counts', async () => {
	const calls = [];
	jest.spyOn(ArbitrageCoverage, 'bulkWrite').mockImplementation(async (ops, options) => {
		calls.push(['coverage', ops.length, options]);
	});
	jest.spyOn(ArbitrageStat, 'bulkWrite').mockImplementation(async (ops, options) => {
		calls.push(['stats', ops.length, options]);
	});
	await expect(flush([snapshot()], { tickMs: 5000 })).resolves.toEqual({
		coverage: 1,
		stats: 1,
	});
	expect(calls).toEqual([
		['coverage', 1, { ordered: false }],
		['stats', 1, { ordered: false }],
	]);
});

test('flush with nothing to write performs no database call', async () => {
	const coverageWrite = jest.spyOn(ArbitrageCoverage, 'bulkWrite');
	const statWrite = jest.spyOn(ArbitrageStat, 'bulkWrite');
	await expect(flush([])).resolves.toEqual({ coverage: 0, stats: 0 });
	await expect(flush([{ bucket, coverage: [], pairs: [] }], { tickMs: 5000 })).resolves.toEqual({
		coverage: 0,
		stats: 0,
	});
	expect(coverageWrite).not.toHaveBeenCalled();
	expect(statWrite).not.toHaveBeenCalled();
});

test('a coverage failure propagates and prevents stats from being written without a denominator', async () => {
	const error = new Error('controlled coverage failure');
	jest.spyOn(ArbitrageCoverage, 'bulkWrite').mockRejectedValue(error);
	const statWrite = jest.spyOn(ArbitrageStat, 'bulkWrite');
	await expect(flush([snapshot()])).rejects.toBe(error);
	expect(statWrite).not.toHaveBeenCalled();
});
