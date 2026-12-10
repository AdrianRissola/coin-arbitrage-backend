const numberFrom = (env, name, fallback, { integer = false, min = 0 } = {}) => {
	const raw = env[name];
	if (raw === undefined || raw === '') return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value)))
		throw new Error(`${name} must be ${integer ? 'an integer' : 'a number'} >= ${min}`);
	return value;
};

const parseQuotePolicy = (env = process.env) => ({
	minRecordPct: numberFrom(env, 'SAMPLER_MIN_RECORD_PCT', 0.05, { min: 0.000001 }),
	maxSkewMs: numberFrom(env, 'SAMPLER_MAX_SKEW_MS', 2000, { integer: true, min: 0 }),
	maxQuoteAgeMs: numberFrom(env, 'SAMPLER_MAX_QUOTE_AGE_MS', 60000, {
		integer: true,
		min: 0,
	}),
});

const isBookDriven = quote => quote.semantics === 'book';

const isFresh = (quote, nowMs, maxQuoteAgeMs) =>
	isBookDriven(quote) ||
	!maxQuoteAgeMs ||
	typeof quote.timestamp !== 'number' ||
	!Number.isFinite(quote.timestamp) ||
	nowMs - quote.timestamp <= maxQuoteAgeMs;

const isTime = value => typeof value === 'number' && Number.isFinite(value);

const describeStaleness = (quote, nowMs, { maxQuoteAgeMs } = {}) => {
	if (isBookDriven(quote) || !isTime(nowMs) || !isTime(quote.timestamp)) return null;
	const ageMs = Math.max(0, nowMs - quote.timestamp);
	const exceeded = [
		quote.ttlMs && { limit: 'ttl', limitMs: quote.ttlMs },
		maxQuoteAgeMs && { limit: 'maxAge', limitMs: maxQuoteAgeMs },
	]
		.filter(candidate => candidate && ageMs > candidate.limitMs)
		.sort((a, b) => a.limitMs - b.limitMs)[0];
	return exceeded ? { ageMs, ...exceeded } : null;
};

module.exports = { numberFrom, parseQuotePolicy, isFresh, isBookDriven, describeStaleness };
