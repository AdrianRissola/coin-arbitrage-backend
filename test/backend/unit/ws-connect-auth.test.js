jest.mock('axios', () => jest.fn());

const axios = require('axios');
const Market = require('../../../model/Market');
const { resolvePolicy } = require('../../../service/wsPolicy');
const {
	fetchConnectToken,
	renderConnectUrl,
	validateConnectAuth,
} = require('../../../service/wsConnectAuth');

const placeholder = '$'.concat('{token}');
const websocket = (overrides = {}) => ({
	url: `wss://example.com/ws?token=${placeholder}`,
	connectAuth: {
		request: { method: 'POST', url: 'https://api.example.com/token' },
		tokenPath: ['data', 'token'],
		timeoutMs: 2000,
	},
	...overrides,
});

beforeEach(() => axios.mockReset());

test('the token is read from the configured response path', async () => {
	axios.mockResolvedValue({ data: { data: { token: 'abc' } } });
	await expect(fetchConnectToken(websocket().connectAuth)).resolves.toBe('abc');
	expect(axios).toHaveBeenCalledWith({
		method: 'POST',
		url: 'https://api.example.com/token',
		timeout: 2000,
	});
});

test('a response without a token fails instead of connecting without one', async () => {
	axios.mockResolvedValue({ data: { data: {} } });
	await expect(fetchConnectToken(websocket().connectAuth)).rejects.toThrow(
		/no token at data.token/
	);
});

test('a failing token request propagates its error', async () => {
	axios.mockRejectedValue(new Error('502'));
	await expect(fetchConnectToken(websocket().connectAuth)).rejects.toThrow('502');
});

test('the token is URL encoded into the connection URL', () => {
	expect(renderConnectUrl(websocket().url, 'a+b/c=')).toBe(
		'wss://example.com/ws?token=a%2Bb%2Fc%3D'
	);
});

test('a websocket without connectAuth is unaffected', () => {
	expect(validateConnectAuth({ url: 'wss://example.com' })).toBeNull();
	expect(() => resolvePolicy({ url: 'wss://example.com' })).not.toThrow();
});

test.each([
	['a non-https token URL', { request: { url: 'http://x.com' }, tokenPath: ['t'] }, /https/],
	['a missing token path', { request: { url: 'https://x.com' }, tokenPath: [] }, /tokenPath/],
	[
		'an unsupported method',
		{ request: { url: 'https://x.com', method: 'PUT' }, tokenPath: ['t'] },
		/method/,
	],
	[
		'a bad timeout',
		{ request: { url: 'https://x.com' }, tokenPath: ['t'], timeoutMs: 0 },
		/timeoutMs/,
	],
])('%s is rejected by the policy validation', (name, connectAuth, message) => {
	expect(() => resolvePolicy(websocket({ connectAuth }))).toThrow(message);
});

test('connectAuth requires a token placeholder in the websocket URL', () => {
	expect(() => resolvePolicy(websocket({ url: 'wss://example.com/ws' }))).toThrow(/placeholder/);
});

test('the Market schema keeps connectAuth', () => {
	const market = new Market({ name: 'X', com: { api: { websocket: websocket() } } });
	expect(market.com.api.websocket.connectAuth.toObject()).toEqual(websocket().connectAuth);
	expect(() => resolvePolicy(market.com.api.websocket)).not.toThrow();
});
