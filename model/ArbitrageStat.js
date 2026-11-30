const mongoose = require('mongoose');
const { BIN_EDGES, binKey, retentionSeconds } = require('../service/spreadStatsConfig');

const { model } = mongoose;

const counters = () =>
	Object.fromEntries(BIN_EDGES.map((edge, index) => [binKey(index), { type: Number }]));

const arbitrageStatSchema = new mongoose.Schema(
	{
		ticker: String,
		buyMarket: String,
		sellMarket: String,
		bucket: Date,
		bins: counters(),
		sums: counters(),
		maxPct: Number,
		episodes: Number,
		maxRunSamples: Number,
		sumSkewMs: Number,
		sumAgeMs: Number,
		lastBuyAsk: Number,
		lastSellBid: Number,
		buySize: Number,
		sellSize: Number,
	},
	{ versionKey: false }
);

arbitrageStatSchema.index({ ticker: 1, buyMarket: 1, sellMarket: 1, bucket: 1 }, { unique: true });
arbitrageStatSchema.index({ bucket: 1 }, { expireAfterSeconds: retentionSeconds() });

const ArbitrageStat = model('ArbitrageStat', arbitrageStatSchema);

module.exports = ArbitrageStat;
