const { loadHttpApp } = require('../support/http-app.cjs');

const path = '/coin-arbitrage/crypto/arbitrage-candidates';
const getCandidates = jest.fn();
const result = { meta: { windowHours: 168 }, candidates: [{ ticker: 'BTC-USDT' }] };

beforeEach(() => {
	getCandidates.mockReset().mockResolvedValue(result);
	jest.doMock('../../../service/candidateService', () => ({ getCandidates }));
});

test('GET candidates forwards defaults and returns the service response', async () => {
	const context = await loadHttpApp();
	const response = await context.api.get(path).expect(200);
	expect(response.body).toEqual(result);
	expect(getCandidates).toHaveBeenCalledWith({
		windowHours: 168,
		minPct: 0.1,
		minSamples: 500,
		groupBy: 'route',
		limit: 50,
		ticker: undefined,
	});
});

test('GET candidates parses custom query values and trims the ticker', async () => {
	const context = await loadHttpApp();
	const response = await context.api
		.get(path)
		.query({
			window: '24',
			minPct: '0.2',
			minSamples: '100',
			groupBy: 'ticker',
			limit: '5',
			ticker: ' btc-usdt ',
		})
		.expect(200);
	expect(response.body).toEqual(result);
	expect(getCandidates).toHaveBeenCalledWith({
		windowHours: 24,
		minPct: 0.2,
		minSamples: 100,
		groupBy: 'ticker',
		limit: 5,
		ticker: 'btc-usdt',
	});
});

test.each([
	['1', '0.0001', '1', 'market', '1'],
	['336', '2', '1', 'route', '500'],
])(
	'GET candidates accepts valid boundaries',
	async (window, minPct, minSamples, groupBy, limit) => {
		const context = await loadHttpApp();
		await context.api
			.get(path)
			.query({ window, minPct, minSamples, groupBy, limit })
			.expect(200);
		expect(getCandidates).toHaveBeenCalledWith({
			windowHours: Number(window),
			minPct: Number(minPct),
			minSamples: Number(minSamples),
			groupBy,
			limit: Number(limit),
			ticker: undefined,
		});
	}
);

const windowError = 'window must be an integer between 1 and 336 hours';
const pctError = 'minPct must be a number greater than 0 and at most 2';
const samplesError = 'minSamples must be a positive integer';
const groupError = 'groupBy must be one of: route, ticker, market';
const limitError = 'limit must be an integer between 1 and 500';
const tickerError = 'ticker must be a non-empty string';
test.each([
	['window=0', windowError],
	['window=337', windowError],
	['window=1.5', windowError],
	['window=x', windowError],
	['window=', windowError],
	['window=1&window=2', windowError],
	['minPct=0', pctError],
	['minPct=-1', pctError],
	['minPct=2.01', pctError],
	['minPct=x', pctError],
	['minPct=', pctError],
	['minPct=0.1&minPct=0.2', pctError],
	['minSamples=0', samplesError],
	['minSamples=1.5', samplesError],
	['minSamples=x', samplesError],
	['minSamples=', samplesError],
	['minSamples=1&minSamples=2', samplesError],
	['groupBy=bogus', groupError],
	['groupBy=', groupError],
	['groupBy=route&groupBy=ticker', groupError],
	['limit=0', limitError],
	['limit=501', limitError],
	['limit=1.5', limitError],
	['limit=x', limitError],
	['limit=', limitError],
	['limit=1&limit=2', limitError],
	['ticker=%20%20%20', tickerError],
	['ticker=BTC-USDT&ticker=ETH-USDT', tickerError],
])('GET candidates rejects %s with the exact 400 response', async (query, description) => {
	const context = await loadHttpApp();
	const response = await context.api.get(`${path}?${query}`).expect(400);
	expect(response.body).toEqual({ error: { code: 400, message: 'BAD REQUEST', description } });
	expect(getCandidates).not.toHaveBeenCalled();
});

test('GET candidates forwards service failures to the HTTP error middleware', async () => {
	const context = await loadHttpApp();
	const error = new Error('controlled candidate query failure');
	getCandidates.mockRejectedValue(error);
	const response = await context.api.get(path).expect(500);
	expect(response.body).toEqual({});
	expect(context.errors).toContainEqual([error]);
	expect(getCandidates).toHaveBeenCalledTimes(1);
});
