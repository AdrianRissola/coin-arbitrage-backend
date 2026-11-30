const BIN_EDGES = [0.05, 0.1, 0.2, 0.3, 0.5, 1, 2];
const DEFAULT_RETENTION_DAYS = 14;

const binIndex = pct => {
	for (let i = BIN_EDGES.length - 1; i >= 0; i -= 1) if (pct >= BIN_EDGES[i]) return i;
	return -1;
};
const binKey = index => `b${index}`;
const minBinIndexFor = pct => {
	const index = BIN_EDGES.findIndex(edge => edge >= pct);
	return index === -1 ? BIN_EDGES.length - 1 : index;
};
const marketKey = name => String(name).replace(/[.$\s]/g, '_');
const retentionSeconds = (env = process.env) => {
	const days = Number(env.STATS_RETENTION_DAYS);
	return (Number.isFinite(days) && days > 0 ? days : DEFAULT_RETENTION_DAYS) * 24 * 60 * 60;
};

module.exports = {
	BIN_EDGES,
	binIndex,
	binKey,
	minBinIndexFor,
	marketKey,
	retentionSeconds,
};
