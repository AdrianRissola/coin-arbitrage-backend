const {
	BIN_EDGES,
	binIndex,
	binKey,
	marketKey,
	minBinIndexFor,
	retentionSeconds,
} = require('../../../service/spreadStatsConfig');

test('bin edges are the documented ascending gross-percentage boundaries', () => {
	expect(BIN_EDGES).toEqual([0.05, 0.1, 0.2, 0.3, 0.5, 1, 2]);
	expect(BIN_EDGES.map((edge, index) => binKey(index))).toEqual([
		'b0',
		'b1',
		'b2',
		'b3',
		'b4',
		'b5',
		'b6',
	]);
});

test.each([
	[-1, -1],
	[0, -1],
	[0.049, -1],
	[0.05, 0],
	[0.0999, 0],
	[0.1, 1],
	[0.2, 2],
	[0.3, 3],
	[0.5, 4],
	[1, 5],
	[1.99, 5],
	[2, 6],
	[50, 6],
])('a gross spread of %p falls in bin %p', (pct, expected) => {
	expect(binIndex(pct)).toBe(expected);
});

test.each([
	[0.01, 0],
	[0.05, 0],
	[0.06, 1],
	[0.1, 1],
	[0.25, 3],
	[2, 6],
	[5, 6],
])('a requested threshold of %p snaps up to bin %p', (pct, expected) => {
	expect(minBinIndexFor(pct)).toBe(expected);
});

test.each([
	['Gate.io', 'Gate_io'],
	['Crypto.com', 'Crypto_com'],
	['Bitstamp', 'Bitstamp'],
	['odd$name here', 'odd_name_here'],
])('market %p becomes the Mongo-safe key %p', (name, expected) => {
	expect(marketKey(name)).toBe(expected);
});

test.each([
	[{}, 14],
	[{ STATS_RETENTION_DAYS: '30' }, 30],
	[{ STATS_RETENTION_DAYS: '0.5' }, 0.5],
	[{ STATS_RETENTION_DAYS: '0' }, 14],
	[{ STATS_RETENTION_DAYS: '-3' }, 14],
	[{ STATS_RETENTION_DAYS: 'abc' }, 14],
])('retention for %j is %p days', (env, days) => {
	expect(retentionSeconds(env)).toBe(days * 24 * 60 * 60);
});
