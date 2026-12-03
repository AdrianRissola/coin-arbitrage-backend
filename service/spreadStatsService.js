const ArbitrageStat = require('../model/ArbitrageStat');
const ArbitrageCoverage = require('../model/ArbitrageCoverage');
const { binKey, marketKey } = require('./spreadStatsConfig');

const sideCounters = (field, counts) =>
	Object.fromEntries(
		Object.entries(counts).map(([market, count]) => [`${field}.${marketKey(market)}`, count])
	);

const coverageOp = (bucket, coverage, tickMs) => ({
	updateOne: {
		filter: { ticker: coverage.ticker, bucket },
		update: {
			$inc: {
				ticks: coverage.ticks,
				...sideCounters('ask', coverage.ask),
				...sideCounters('bid', coverage.bid),
			},
			...(Number.isFinite(tickMs) && { $max: { tickMs } }),
		},
		upsert: true,
	},
});

const statOp = (bucket, pair) => {
	const inc = {
		episodes: pair.episodes,
		sumSkewMs: pair.sumSkewMs,
		sumAgeMs: pair.sumAgeMs,
	};
	pair.bins.forEach((count, index) => {
		if (!count) return;
		inc[`bins.${binKey(index)}`] = count;
		inc[`sums.${binKey(index)}`] = pair.binSums[index];
	});
	return {
		updateOne: {
			filter: {
				ticker: pair.ticker,
				buyMarket: pair.buyMarket,
				sellMarket: pair.sellMarket,
				bucket,
			},
			update: {
				$inc: inc,
				$max: { maxPct: pair.maxPct, maxRunSamples: pair.maxRunSamples },
				$set: {
					lastBuyAsk: pair.lastBuyAsk,
					lastSellBid: pair.lastSellBid,
					buySize: pair.buySize,
					sellSize: pair.sellSize,
				},
			},
			upsert: true,
		},
	};
};

const buildOps = (snapshots, tickMs) => ({
	coverage: snapshots.flatMap(snapshot =>
		snapshot.coverage.map(coverage => coverageOp(snapshot.bucket, coverage, tickMs))
	),
	stats: snapshots.flatMap(snapshot => snapshot.pairs.map(pair => statOp(snapshot.bucket, pair))),
});

const flush = async (snapshots, { tickMs } = {}) => {
	const ops = buildOps(snapshots, tickMs);
	if (ops.coverage.length) await ArbitrageCoverage.bulkWrite(ops.coverage, { ordered: false });
	if (ops.stats.length) await ArbitrageStat.bulkWrite(ops.stats, { ordered: false });
	return { coverage: ops.coverage.length, stats: ops.stats.length };
};

module.exports = { buildOps, flush };
