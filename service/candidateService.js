const ArbitrageStat = require('../model/ArbitrageStat');
const ArbitrageCoverage = require('../model/ArbitrageCoverage');
const { BIN_EDGES, binKey, marketKey, minBinIndexFor } = require('./spreadStatsConfig');

const HOUR_MS = 60 * 60 * 1000;

const sumBins = (field, fromBin) => ({
	$add: BIN_EDGES.map((edge, index) => index)
		.filter(index => index >= fromBin)
		.map(index => ({ $ifNull: [`$${field}.${binKey(index)}`, 0] })),
});

const routePipeline = ({ from, to, ticker, minBin }) => [
	{ $match: { bucket: { $gte: from, $lt: to }, ...(ticker && { ticker }) } },
	{ $sort: { bucket: 1 } },
	{ $addFields: { qualHits: sumBins('bins', minBin), qualPct: sumBins('sums', minBin) } },
	{ $match: { qualHits: { $gt: 0 } } },
	{
		$group: {
			_id: { ticker: '$ticker', buyMarket: '$buyMarket', sellMarket: '$sellMarket' },
			hits: { $sum: '$qualHits' },
			pctSum: { $sum: '$qualPct' },
			maxPct: { $max: '$maxPct' },
			episodes: { $sum: '$episodes' },
			maxRunSamples: { $max: '$maxRunSamples' },
			days: { $addToSet: { $dateToString: { format: '%Y-%m-%d', date: '$bucket' } } },
			lastSeen: { $max: '$bucket' },
			lastBuyAsk: { $last: '$lastBuyAsk' },
			buySize: { $last: '$buySize' },
			sellSize: { $last: '$sellSize' },
		},
	},
	{
		$project: {
			_id: 0,
			ticker: '$_id.ticker',
			buyMarket: '$_id.buyMarket',
			sellMarket: '$_id.sellMarket',
			hits: 1,
			pctSum: 1,
			maxPct: 1,
			episodes: 1,
			maxRunSamples: 1,
			days: 1,
			lastSeen: 1,
			lastBuyAsk: 1,
			buySize: 1,
			sellSize: 1,
		},
	},
];

const evaluableTicks = (docs, buyMarket, sellMarket) => {
	const buyKey = marketKey(buyMarket);
	const sellKey = marketKey(sellMarket);
	return docs.reduce(
		(sum, doc) => sum + Math.min(doc.ask?.[buyKey] || 0, doc.bid?.[sellKey] || 0),
		0
	);
};

const byRoute = (rows, limit) => rows.slice(0, limit);

const byTicker = (rows, limit) => {
	const groups = new Map();
	rows.forEach(row => {
		if (!groups.has(row.ticker))
			groups.set(row.ticker, {
				ticker: row.ticker,
				routes: 0,
				hits: 0,
				pctWeighted: 0,
				maxPct: 0,
				score: row.score,
				bestRoute: {
					buyMarket: row.buyMarket,
					sellMarket: row.sellMarket,
					hitRate: row.hitRate,
					avgPct: row.avgPct,
				},
			});
		const group = groups.get(row.ticker);
		group.routes += 1;
		group.hits += row.hits;
		group.pctWeighted += row.avgPct * row.hits;
		group.maxPct = Math.max(group.maxPct, row.maxPct);
	});
	return Array.from(groups.values())
		.map(({ pctWeighted, ...group }) => ({ ...group, avgPct: pctWeighted / group.hits }))
		.sort(
			(a, b) => b.score - a.score || b.routes - a.routes || a.ticker.localeCompare(b.ticker)
		)
		.slice(0, limit);
};

const byMarket = (rows, limit) => {
	const groups = new Map();
	const side = (market, field, row) => {
		if (!groups.has(market))
			groups.set(market, {
				market,
				asBuyer: { routes: 0, bestScore: 0 },
				asSeller: { routes: 0, bestScore: 0 },
			});
		const entry = groups.get(market)[field];
		entry.routes += 1;
		entry.bestScore = Math.max(entry.bestScore, row.score);
	};
	rows.forEach(row => {
		side(row.buyMarket, 'asBuyer', row);
		side(row.sellMarket, 'asSeller', row);
	});
	return Array.from(groups.values())
		.map(group => ({
			...group,
			routes: group.asBuyer.routes + group.asSeller.routes,
			score: Math.max(group.asBuyer.bestScore, group.asSeller.bestScore),
		}))
		.sort(
			(a, b) => b.routes - a.routes || b.score - a.score || a.market.localeCompare(b.market)
		)
		.slice(0, limit);
};

const groupers = { route: byRoute, ticker: byTicker, market: byMarket };

// Opportunity score = hitRate x avgPct = expected gross % per evaluable tick.
// It ranks statistical persistence only; executable depth (buySize/sellSize)
// is exposed as separate evidence and intentionally not part of the score.
const getCandidates = async ({
	windowHours = 168,
	minPct = 0.1,
	minSamples = 500,
	groupBy = 'route',
	limit = 50,
	ticker,
	now = Date.now(),
} = {}) => {
	const minBin = minBinIndexFor(minPct);
	const from = new Date(now - windowHours * HOUR_MS);
	const to = new Date(now);
	const groups = await ArbitrageStat.aggregate(
		routePipeline({ from, to, ticker: ticker && ticker.toUpperCase(), minBin })
	);
	const tickers = [...new Set(groups.map(group => group.ticker))];
	const coverage = tickers.length
		? await ArbitrageCoverage.find({
				bucket: { $gte: from, $lt: to },
				ticker: { $in: tickers },
		  }).lean()
		: [];
	const coverageByTicker = new Map();
	let tickMs = null;
	coverage.forEach(doc => {
		if (!coverageByTicker.has(doc.ticker)) coverageByTicker.set(doc.ticker, []);
		coverageByTicker.get(doc.ticker).push(doc);
		if (Number.isFinite(doc.tickMs)) tickMs = Math.max(tickMs || 0, doc.tickMs);
	});

	const rows = groups
		.map(group => {
			const { ticker: rowTicker, buyMarket, sellMarket } = group;
			const evaluable = evaluableTicks(
				coverageByTicker.get(rowTicker) || [],
				buyMarket,
				sellMarket
			);
			const hitRate = evaluable ? group.hits / evaluable : null;
			const avgPct = group.pctSum / group.hits;
			const bothSizes =
				Number.isFinite(group.buySize) && Number.isFinite(group.sellSize);
			const lastQty = bothSizes ? Math.min(group.buySize, group.sellSize) : null;
			return {
				ticker: rowTicker,
				buyMarket,
				sellMarket,
				evaluable,
				hits: group.hits,
				hitRate,
				avgPct,
				maxPct: group.maxPct,
				episodes: group.episodes,
				maxRunSamples: group.maxRunSamples,
				...(tickMs && { maxRunSeconds: (group.maxRunSamples * tickMs) / 1000 }),
				activeDays: group.days.length,
				lastSeen: group.lastSeen,
				lastBuyAsk: group.lastBuyAsk ?? null,
				buySize: group.buySize ?? null,
				sellSize: group.sellSize ?? null,
				lastQty,
				lastInputNotional:
					lastQty !== null && Number.isFinite(group.lastBuyAsk)
						? lastQty * group.lastBuyAsk
						: null,
				score: hitRate === null ? 0 : hitRate * avgPct,
			};
		})
		.filter(row => row.evaluable > 0 && row.evaluable >= minSamples)
		.sort(
			(a, b) =>
				b.score - a.score ||
				b.hits - a.hits ||
				a.ticker.localeCompare(b.ticker) ||
				a.buyMarket.localeCompare(b.buyMarket) ||
				a.sellMarket.localeCompare(b.sellMarket)
		);

	return {
		meta: {
			windowHours,
			groupBy,
			effectivePct: BIN_EDGES[minBin],
			minSamples,
			tickMs,
			from,
			to,
			routes: rows.length,
		},
		candidates: groupers[groupBy](rows, limit),
	};
};

const bucketMsFromEnv = () => {
	const minutes = Number(process.env.SAMPLER_BUCKET_MINUTES);
	return (Number.isInteger(minutes) && minutes > 0 ? minutes : 15) * 60 * 1000;
};

const getRouteStats = async ({
	ticker,
	buyMarket,
	sellMarket,
	windowHours = 72,
	now = Date.now(),
} = {}) => {
	const from = new Date(now - windowHours * HOUR_MS);
	const to = new Date(now);
	const [stats, coverage] = await Promise.all([
		ArbitrageStat.find({ ticker, buyMarket, sellMarket, bucket: { $gte: from, $lt: to } })
			.sort({ bucket: 1 })
			.lean(),
		ArbitrageCoverage.find({ ticker, bucket: { $gte: from, $lt: to } })
			.sort({ bucket: 1 })
			.lean(),
	]);

	const bucketMs = bucketMsFromEnv();
	const buyKey = marketKey(buyMarket);
	const sellKey = marketKey(sellMarket);
	let tickMs = null;
	coverage.forEach(doc => {
		if (Number.isFinite(doc.tickMs)) tickMs = Math.max(tickMs || 0, doc.tickMs);
	});

	const statsByBucket = new Map(stats.map(doc => [doc.bucket.getTime(), doc]));
	const coverageByBucket = new Map(coverage.map(doc => [doc.bucket.getTime(), doc]));
	const bucketTimes = [
		...new Set([...statsByBucket.keys(), ...coverageByBucket.keys()]),
	].sort((a, b) => a - b);

	const buckets = bucketTimes.map(start => {
		const stat = statsByBucket.get(start) || null;
		const cover = coverageByBucket.get(start) || null;
		const entry = { bucket: new Date(start), stats: null, coverage: null };
		if (cover) {
			const expectedTicks = tickMs ? Math.round(bucketMs / tickMs) : null;
			const evaluableTicks = Math.min(cover.ask?.[buyKey] || 0, cover.bid?.[sellKey] || 0);
			entry.coverage = {
				ticks: cover.ticks,
				evaluableTicks,
				expectedTicks,
				completeness: expectedTicks ? Math.min(1, cover.ticks / expectedTicks) : null,
				partial: start + bucketMs > now,
			};
		}
		if (stat) {
			const bothSizes =
				Number.isFinite(stat.buySize) && Number.isFinite(stat.sellSize);
			const lastQty = bothSizes ? Math.min(stat.buySize, stat.sellSize) : null;
			entry.stats = {
				bins: stat.bins,
				sums: stat.sums,
				hits: BIN_EDGES.reduce((sum, _, i) => sum + (stat.bins?.[binKey(i)] || 0), 0),
				maxPct: stat.maxPct,
				episodes: stat.episodes,
				maxRunSamples: stat.maxRunSamples,
				lastBuyAsk: stat.lastBuyAsk,
				lastSellBid: stat.lastSellBid,
				buySize: stat.buySize ?? null,
				sellSize: stat.sellSize ?? null,
				lastQty,
				lastInputNotional:
					lastQty !== null && Number.isFinite(stat.lastBuyAsk)
						? lastQty * stat.lastBuyAsk
						: null,
			};
		}
		return entry;
	});

	return {
		meta: {
			ticker,
			buyMarket,
			sellMarket,
			windowHours,
			from,
			to,
			bucketMs,
			tickMs,
			binEdges: BIN_EDGES,
			statsBuckets: stats.length,
			coverageBuckets: coverage.length,
		},
		buckets,
	};
};

module.exports = { getCandidates, getRouteStats };
