const axios = require('axios');

const TOKEN_PLACEHOLDER = '$'.concat('{token}');
const DEFAULT_TIMEOUT_MS = 5000;

const fetchConnectToken = async connectAuth => {
	const { request, tokenPath, timeoutMs } = connectAuth;
	const response = await axios({
		method: request.method || 'POST',
		url: request.url,
		timeout: timeoutMs || DEFAULT_TIMEOUT_MS,
	});
	const token = tokenPath.reduce((value, key) => value?.[key], response.data);
	if (typeof token !== 'string' || !token)
		throw new Error(`connectAuth: no token at ${tokenPath.join('.')} in the response`);
	return token;
};

const renderConnectUrl = (url, token) => url.replace(TOKEN_PLACEHOLDER, encodeURIComponent(token));

const validateConnectAuth = websocket => {
	const connectAuth = websocket.connectAuth?.toObject
		? websocket.connectAuth.toObject()
		: websocket.connectAuth;
	if (connectAuth == null) return null;
	const { request, tokenPath, timeoutMs } = connectAuth;
	if (typeof request?.url !== 'string' || !request.url.startsWith('https://'))
		throw new Error('connectAuth: request.url must be an https URL');
	if (request.method != null && !['GET', 'POST'].includes(request.method))
		throw new Error('connectAuth: request.method must be GET or POST');
	if (!Array.isArray(tokenPath) || !tokenPath.length)
		throw new Error('connectAuth: tokenPath must be a non-empty array');
	if (timeoutMs != null && !(Number.isFinite(timeoutMs) && timeoutMs > 0))
		throw new Error('connectAuth: timeoutMs must be a positive number');
	if (typeof websocket.url !== 'string' || !websocket.url.includes(TOKEN_PLACEHOLDER))
		throw new Error('connectAuth: websocket.url requires a token placeholder');
	return connectAuth;
};

module.exports = { fetchConnectToken, renderConnectUrl, validateConnectAuth };
