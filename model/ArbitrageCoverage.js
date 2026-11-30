const mongoose = require('mongoose');
const { retentionSeconds } = require('../service/spreadStatsConfig');

const { model } = mongoose;

const arbitrageCoverageSchema = new mongoose.Schema(
	{
		ticker: String,
		bucket: Date,
		ticks: Number,
		tickMs: Number,
		ask: mongoose.Schema.Types.Mixed,
		bid: mongoose.Schema.Types.Mixed,
	},
	{ versionKey: false, minimize: false }
);

arbitrageCoverageSchema.index({ ticker: 1, bucket: 1 }, { unique: true });
arbitrageCoverageSchema.index({ bucket: 1 }, { expireAfterSeconds: retentionSeconds() });

const ArbitrageCoverage = model('ArbitrageCoverage', arbitrageCoverageSchema);

module.exports = ArbitrageCoverage;
