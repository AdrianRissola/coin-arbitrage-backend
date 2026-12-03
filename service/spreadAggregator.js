const { computeSpreads, isPrice } = require('./spreadCalculator');

const { BIN_EDGES, binIndex } = require('./spreadStatsConfig');

const DEFAULT_BUCKET_MS = 15 * 60 * 1000;

const newPairStat = (ticker, spread) => ({
	ticker,
	buyMarket: spread.buyMarket,
	sellMarket: spread.sellMarket,
	bins: BIN_EDGES.map(() => 0),
	binSums: BIN_EDGES.map(() => 0),
	hits: 0,
	maxPct: 0,
	episodes: 0,
	maxRunSamples: 0,
	sumSkewMs: 0,
	sumAgeMs: 0,
	lastBuyAsk: null,
	lastSellBid: null,
	buySize: null,
	sellSize: null,
});

class SpreadAggregator {
	constructor({ bucketMs = DEFAULT_BUCKET_MS, minRecordPct = 0.05, maxSkewMs } = {}) {
		if (!BIN_EDGES.includes(minRecordPct))
			throw new Error(`minRecordPct must be one of: ${BIN_EDGES.join(', ')}`);
		if (!Number.isInteger(bucketMs) || bucketMs <= 0)
			throw new Error('bucketMs must be a positive integer');
		this.bucketMs = bucketMs;
		this.minRecordPct = minRecordPct;
		this.maxSkewMs = maxSkewMs;
		this.buckets = new Map();
		this.runs = new Map();
	}

	bucketStart(timeMs) {
		return Math.floor(timeMs / this.bucketMs) * this.bucketMs;
	}

	bucketFor(start) {
		if (!this.buckets.has(start))
			this.buckets.set(start, { coverage: new Map(), pairs: new Map() });
		return this.buckets.get(start);
	}

	record(ticker, tickTimeMs, quotes) {
		const bucket = this.bucketFor(this.bucketStart(tickTimeMs));
		if (!bucket.coverage.has(ticker))
			bucket.coverage.set(ticker, { ticker, ticks: 0, ask: {}, bid: {} });
		const coverage = bucket.coverage.get(ticker);
		coverage.ticks += 1;
		const list = Array.isArray(quotes) ? quotes : [];
		list.forEach(quote => {
			if (isPrice(quote.ask))
				coverage.ask[quote.platform] = (coverage.ask[quote.platform] || 0) + 1;
			if (isPrice(quote.bid))
				coverage.bid[quote.platform] = (coverage.bid[quote.platform] || 0) + 1;
		});

		const previous = this.runs.get(ticker) || new Map();
		const active = new Map();
		computeSpreads(list, { maxSkewMs: this.maxSkewMs, now: tickTimeMs })
			.filter(spread => spread.evaluable && spread.grossPct >= this.minRecordPct)
			.forEach(spread => {
				const key = `${ticker}|${spread.buyMarket}|${spread.sellMarket}`;
				const run = (previous.get(key) || 0) + 1;
				active.set(key, run);
				if (!bucket.pairs.has(key)) bucket.pairs.set(key, newPairStat(ticker, spread));
				const stat = bucket.pairs.get(key);
				const bin = binIndex(spread.grossPct);
				stat.bins[bin] += 1;
				stat.binSums[bin] += spread.grossPct;
				stat.hits += 1;
				stat.maxPct = Math.max(stat.maxPct, spread.grossPct);
				if (run === 1) stat.episodes += 1;
				stat.maxRunSamples = Math.max(stat.maxRunSamples, run);
				stat.sumSkewMs += spread.skewMs || 0;
				stat.sumAgeMs += spread.ageMs || 0;
				stat.lastBuyAsk = spread.buyAsk;
				stat.lastSellBid = spread.sellBid;
				stat.buySize = spread.buyAskSize;
				stat.sellSize = spread.sellBidSize;
			});
		this.runs.set(ticker, active);
	}

	snapshot(start) {
		const { coverage, pairs } = this.buckets.get(start);
		return {
			bucket: new Date(start),
			coverage: Array.from(coverage.values()),
			pairs: Array.from(pairs.values()),
		};
	}

	take(starts) {
		const snapshots = starts.sort((a, b) => a - b).map(start => this.snapshot(start));
		starts.forEach(start => this.buckets.delete(start));
		return snapshots;
	}

	collectCompleted(nowMs) {
		return this.take(
			Array.from(this.buckets.keys()).filter(start => start + this.bucketMs <= nowMs)
		);
	}

	drainAll() {
		return this.take(Array.from(this.buckets.keys()));
	}

	pendingDocs() {
		let coverage = 0;
		let pairs = 0;
		this.buckets.forEach(bucket => {
			coverage += bucket.coverage.size;
			pairs += bucket.pairs.size;
		});
		return { coverage, pairs };
	}
}

module.exports = { SpreadAggregator, BIN_EDGES, DEFAULT_BUCKET_MS };
