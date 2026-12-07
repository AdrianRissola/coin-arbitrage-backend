const { parseQuotePolicy, isFresh } = require('../../../service/quotePolicy');

test('defaults match the documented sampler quote policy', () => {
	expect(parseQuotePolicy({})).toEqual({
		minRecordPct: 0.05,
		maxSkewMs: 2000,
		maxQuoteAgeMs: 60000,
	});
});

test('environment overrides use the sampler variable names', () => {
	expect(
		parseQuotePolicy({
			SAMPLER_MIN_RECORD_PCT: '0.1',
			SAMPLER_MAX_SKEW_MS: '500',
			SAMPLER_MAX_QUOTE_AGE_MS: '0',
		})
	).toEqual({ minRecordPct: 0.1, maxSkewMs: 500, maxQuoteAgeMs: 0 });
});

test.each([
	['SAMPLER_MAX_SKEW_MS', '1.5'],
	['SAMPLER_MAX_QUOTE_AGE_MS', '-1'],
	['SAMPLER_MIN_RECORD_PCT', '0'],
	['SAMPLER_MAX_SKEW_MS', 'abc'],
])('invalid %s=%s is rejected', (name, value) => {
	expect(() => parseQuotePolicy({ [name]: value })).toThrow(name);
});

test('freshness keeps untimed quotes, the exact age limit and disables with zero', () => {
	expect(isFresh({}, 1000, 100)).toBe(true);
	expect(isFresh({ timestamp: 900 }, 1000, 100)).toBe(true);
	expect(isFresh({ timestamp: 899 }, 1000, 100)).toBe(false);
	expect(isFresh({ timestamp: 1 }, 1000, 0)).toBe(true);
});
