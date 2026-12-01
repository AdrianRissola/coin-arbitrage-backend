const arbitrageService = require('../service/arbitrageService');
const candidateService = require('../service/candidateService');
const marketService = require('../service/marketService');
const Arbitrage = require('../model/Arbitrage');
const errorHelper = require('../errorHelper');

const validateArbitrageRequest = (request, next) => {
	if (request.query.markets && request.query.markets.split(',').length < 2) {
		next(errorHelper.errors.BAD_REQUEST('more than one market is mandatory'));
		return false;
	}
	if (!request.query.ticker) {
		next(errorHelper.errors.BAD_REQUEST('ticker is mandatory'));
		return false;
	}
	return true;
};

exports.getArbitrages = async (request, response, next) => {
	if (validateArbitrageRequest(request, next)) {
		const markets = request.query.markets ? request.query.markets.split(',') : null;
		try {
			const marketPrices = await marketService.getMarketPrices(markets, request.query.ticker);
			const arbitrages = arbitrageService.calculateArbitrages(
				marketPrices,
				Number(request.query.minProfitPercentage),
				Number(request.query.top)
			);
			response.json(arbitrages);
		} catch (err) {
			console.error(err);
			next(err);
		}
	}
};

exports.getAllHistoricalArbitrages = async (request, response) => {
	const { tickers } = request.query;
	const result = await arbitrageService.getByTickerOrderByDateDesc(tickers);
	response.json(result);
};

exports.getArbitrageCandidates = async (request, response, next) => {
	const { window, minPct, minSamples, groupBy, limit, ticker } = request.query;
	const number = (value, fallback) =>
		value === undefined
			? fallback
			: typeof value === 'string' && value.trim()
			? Number(value)
			: NaN;
	const windowHours = number(window, 168);
	const minimumPct = number(minPct, 0.1);
	const minimumSamples = number(minSamples, 500);
	const grouping = groupBy === undefined ? 'route' : groupBy;
	const maximum = number(limit, 50);
	let error;
	if (!Number.isInteger(windowHours) || windowHours < 1 || windowHours > 336)
		error = 'window must be an integer between 1 and 336 hours';
	else if (!Number.isFinite(minimumPct) || minimumPct <= 0 || minimumPct > 2)
		error = 'minPct must be a number greater than 0 and at most 2';
	else if (!Number.isInteger(minimumSamples) || minimumSamples < 1)
		error = 'minSamples must be a positive integer';
	else if (typeof grouping !== 'string' || !['route', 'ticker', 'market'].includes(grouping))
		error = 'groupBy must be one of: route, ticker, market';
	else if (!Number.isInteger(maximum) || maximum < 1 || maximum > 500)
		error = 'limit must be an integer between 1 and 500';
	else if (ticker !== undefined && (typeof ticker !== 'string' || !ticker.trim()))
		error = 'ticker must be a non-empty string';
	if (error) {
		next(errorHelper.errors.BAD_REQUEST(error));
		return;
	}
	try {
		response.json(
			await candidateService.getCandidates({
				windowHours,
				minPct: minimumPct,
				minSamples: minimumSamples,
				groupBy: grouping,
				limit: maximum,
				ticker: ticker?.trim(),
			})
		);
	} catch (err) {
		console.error(err);
		next(err);
	}
};

exports.saveArbitrage = (request, response, next) => {
	if (!request.body) {
		return response.status(400).json({
			error: 'invalid request',
		});
	}
	const arbitrage = new Arbitrage(request.body);
	return arbitrage
		.save()
		.then(result => {
			console.log('arbitrage saved:', result._id);
			// loadMarketsFromDB()
			response.json(result);
		})
		.catch(err => {
			console.error(err);
			next(err);
		});
};
