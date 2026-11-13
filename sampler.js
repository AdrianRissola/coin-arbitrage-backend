require('./mongo');
const sampler = require('./service/arbitrageSamplerService');

sampler
	.start({
		whenReady: () =>
			Promise.all([
				require('./repository/marketRepository').ready,
				require('./repository/currencyRepository').ready,
			]),
	})
	.then(() => {
		const stop = async () => {
			await sampler.stop();
			process.exit(0);
		};
		process.once('SIGINT', stop);
		process.once('SIGTERM', stop);
	})
	.catch(error => {
		console.error(error);
		process.exit(1);
	});
