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

module.exports = { getCandidates };
