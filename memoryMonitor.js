const readSetting = (value, fallback) => {
	if (value === undefined || value === null || String(value).trim() === '') return fallback;
	const number = Number(value);
	return Number.isFinite(number) && number >= 0 ? number : fallback;
};

exports.start = ({
	env = process.env,
	log = (...args) => console.log(...args),
	getCounters = () => ({}),
	memoryUsage = () => process.memoryUsage(),
	uptime = () => process.uptime(),
} = {}) => {
	const interval = readSetting(env.MEMORY_LOG_INTERVAL_MS, 60000);
	if (interval === 0) return null;
	const warnMb = readSetting(env.MEMORY_WARN_MB, 400);
	const tick = () => {
		try {
			const { rss, heapUsed, heapTotal, external, arrayBuffers } = memoryUsage();
			const mb = bytes => (bytes / 1024 / 1024).toFixed(1);
			const prefix =
				warnMb > 0 && rss / 1024 / 1024 >= warnMb ? '[memory][WARN]' : '[memory]';
			const counters = Object.entries(getCounters())
				.map(([key, value]) => ` ${key}=${String(value)}`)
				.join('');
			log(
				`${prefix} rss=${mb(rss)}MB heapUsed=${mb(heapUsed)}MB heapTotal=${mb(
					heapTotal
				)}MB external=${mb(external)}MB arrayBuffers=${mb(
					arrayBuffers
				)}MB uptime=${Math.floor(uptime())}s${counters}`
			);
		} catch (error) {
			return false;
		}
		return true;
	};
	tick();
	const timer = setInterval(tick, interval);
	timer.unref();
	return timer;
};
