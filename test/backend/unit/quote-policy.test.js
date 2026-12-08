const { parseQuotePolicy, isFresh, describeStaleness } = require('../../../service/quotePolicy');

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

test('book-driven quotes are always fresh and never stale: age means an unchanged book', () => {
	const book = { timestamp: 1, semantics: 'book' };
	expect(isFresh(book, 10_000_000, 100)).toBe(true);
	expect(describeStaleness(book, 10_000_000, { maxQuoteAgeMs: 100 })).toBeNull();
	expect(
		describeStaleness({ ...book, ttlMs: 10 }, 10_000_000, { maxQuoteAgeMs: 100 })
	).toBeNull();
});

test('staleness reports the tightest exceeded limit and nothing at the limit', () => {
	const policy = { maxQuoteAgeMs: 60000 };
	expect(describeStaleness({ timestamp: 0, ttlMs: 5000 }, 5000, policy)).toBeNull();
	expect(describeStaleness({ timestamp: 0, ttlMs: 5000 }, 5001, policy)).toEqual({
		ageMs: 5001,
		limit: 'ttl',
		limitMs: 5000,
	});
	expect(describeStaleness({ timestamp: 0, ttlMs: 90000 }, 61000, policy)).toEqual({
		ageMs: 61000,
		limit: 'maxAge',
		limitMs: 60000,
	});
	expect(describeStaleness({ timestamp: 0 }, 61000, policy).limit).toBe('maxAge');
});

test('staleness is silent without usable times or limits', () => {
	expect(describeStaleness({}, 1000, { maxQuoteAgeMs: 10 })).toBeNull();
	expect(describeStaleness({ timestamp: 0 }, undefined, { maxQuoteAgeMs: 10 })).toBeNull();
	expect(describeStaleness({ timestamp: 0 }, 1000, { maxQuoteAgeMs: 0 })).toBeNull();
	expect(describeStaleness({ timestamp: 5000 }, 1000, { maxQuoteAgeMs: 10 })).toBeNull();
});
