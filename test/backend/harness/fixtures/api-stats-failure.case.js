const { loadHttpApp } = require('../../support/http-app.cjs');
const ArbitrageStat = require('../../../../model/ArbitrageStat');
const ArbitrageCoverage = require('../../../../model/ArbitrageCoverage');

const emptyResult = () => ({ sort: () => ({ lean: () => Promise.resolve([]) }) });

test('actual HTTP route-stats failure returns JSON and a later request succeeds', async () => {
	const context = await loadHttpApp();
	const failure = new Error('B3 HTTP route-stats query rejected');
	jest.spyOn(ArbitrageStat, 'find').mockImplementationOnce(() => ({
		sort: () => ({ lean: () => Promise.reject(failure) }),
	}));
	jest.spyOn(ArbitrageCoverage, 'find').mockImplementation(emptyResult);
	const result = await context.api
		.get(
			'/coin-arbitrage/crypto/arbitrage-stats/route?ticker=BTC-USDT&buyMarket=Alpha&sellMarket=Beta'
		)
		.timeout({ deadline: 750 })
		.expect(500);
	expect(result.type).toBe('application/json');
	expect(result.body).toEqual({});
	ArbitrageStat.find.mockImplementation(emptyResult);
	const recovered = await context.api
		.get(
			'/coin-arbitrage/crypto/arbitrage-stats/route?ticker=BTC-USDT&buyMarket=Alpha&sellMarket=Beta'
		)
		.timeout({ deadline: 750 })
		.expect(200);
	expect(recovered.body.meta.ticker).toBe('BTC-USDT');
	expect(recovered.body.buckets).toEqual([]);
});
