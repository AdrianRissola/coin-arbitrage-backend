const computeReconnectDelay = ({
	policy,
	failures = 0,
	lifetimeMs = 0,
	error,
	random = Math.random,
}) => {
	const nextFailures = lifetimeMs >= policy.stableAfterMs ? 0 : failures;
	const base = Math.min(policy.maxDelayMs, policy.baseDelayMs * policy.factor ** nextFailures);
	let delay = base * (1 + policy.jitterRatio * (2 * random() - 1));
	const text = error ? String(error) : '';
	const status = text.match(/(?:status(?:\s+code)?\s*[:=]?\s*|HTTP\/\d(?:\.\d)?\s+)(\d{3})/i);
	const code = status && Number(status[1]);
	if (code === 403 || code === 451) return policy.maxDelayMs;
	if (code === 429 || code === 418) {
		const retry = text.match(/retry-after\s*:\s*(\d+(?:\.\d+)?)/i);
		delay = Math.max(delay, policy.rateLimitCooldownMs, retry ? Number(retry[1]) * 1000 : 0);
	}
	return Math.round(delay);
};

module.exports = { computeReconnectDelay };
