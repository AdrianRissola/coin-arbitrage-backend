const { MARKETS } = require('../../testHelper');
const { DEFAULT_TICKERS } = require('../../../service/arbitrageSamplerService');
const { resolvePolicy } = require('../../../service/wsPolicy');
const { renderTemplate } = require('../../../service/wsTemplates');
const marketHelper = require('../../../marketHelper');
const { connection, deliver, loadExchange } = require('./ws-runtime.cjs');

const merge = (base, override) => {
	const result = { ...base };
	Object.entries(override || {}).forEach(([key, value]) => {
		result[key] =
			value && typeof value === 'object' && !Array.isArray(value)
				? merge(base?.[key] || {}, value)
				: value;
	});
	return result;
};
const marketFor = (name, entry) => {
	const seed = MARKETS.find(market => market.name === name);
	if (!seed?.com?.api?.websocket) throw new Error(`Missing seed websocket: ${name}`);
	const market = JSON.parse(JSON.stringify(seed));
	market.com.api.websocket = merge(market.com.api.websocket, entry.websocket);
	return market;
};
const requestedFor = (market, all) => {
	const available = market.com.api.websocket.tickers;
	return all ? [...available] : DEFAULT_TICKERS.filter(ticker => available.includes(ticker));
};
const setPath = (root, path, value) => {
	let current = root;
	path.forEach((part, index) => {
		if (index === path.length - 1) current[part] = value;
		else {
			if (!current[part]) current[part] = typeof path[index + 1] === 'number' ? [] : {};
			current = current[part];
		}
	});
};
const pathObject = (path, value) => {
	const root = typeof path[0] === 'number' ? [] : {};
	setPath(root, path, value);
	return root;
};
const templateRegex = template =>
	new RegExp(
		`^${template
			.split(/(\$\{[^}]+\})/)
			.map(piece =>
				piece.startsWith('$'.concat('{'))
					? '.*?'
					: piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
			)
			.join('')}$`
	);
const isControl = (policy, payload) => {
	const { heartbeat } = policy;
	if (!heartbeat) return false;
	return [heartbeat.message, heartbeat.reply?.template]
		.filter(value => typeof value === 'string')
		.some(value => templateRegex(value).test(payload));
};
const itemFor = (market, policy, ticker) => {
	const marketTicker = marketHelper.getMarketPairCurrency(market, 'websocket', ticker);
	return policy.subscribe.mode === 'perTicker'
		? renderTemplate(market.com.api.websocket.tickerRequest, { ticker: marketTicker })
		: renderTemplate(policy.subscribe.item, { ticker: marketTicker });
};
const matchingTickers = (market, policy, payload, tickers) =>
	tickers.filter(ticker => {
		const item = itemFor(market, policy, ticker);
		if (policy.subscribe.mode === 'perTicker') {
			const marketTicker = marketHelper.getMarketPairCurrency(market, 'websocket', ticker);
			const pattern = market.com.api.websocket.tickerRequest
				.split(/(\$\{[^}]+\})/)
				.map(piece => {
					if (piece === '$'.concat('{ticker}'))
						return marketTicker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
					if (/^\$\{(?:id|nonce|time)\}$/.test(piece)) return '\\d+';
					if (piece === '$'.concat('{uuid}')) return '[a-f0-9-]+';
					return piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
				})
				.join('');
			return new RegExp(`^${pattern}$`).test(payload);
		}
		const escaped = item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		return new RegExp(`(^|[^A-Za-z0-9-])${escaped}($|[^A-Za-z0-9-])`).test(payload);
	});
const matchesBatch = (market, policy, payload, tickers) => {
	const items = tickers
		.map(ticker => itemFor(market, policy, ticker))
		.join(policy.subscribe.separator);
	const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const pattern = policy.subscribe.batchRequest
		.split(/(\$\{[^}]+\})/)
		.map(piece => {
			if (piece === '$'.concat('{items}')) return escape(items);
			if (/^\$\{(?:id|nonce|time)\}$/.test(piece)) return '\\d+';
			if (piece === '$'.concat('{uuid}')) return '[a-f0-9-]+';
			return escape(piece);
		})
		.join('');
	return new RegExp(`^${pattern}$`).test(payload);
};

const createSimulation = async (market, tickers) => {
	const context = loadExchange();
	context.manager.setMarketsFromDB([market]);
	const { websocket } = market.com.api;
	const policy = resolvePolicy(websocket);
	const sockets = [];
	const connectNew = () => {
		while (sockets.length < context.clients.length) {
			const client = context.clients[sockets.length];
			const socket = connection(websocket.host);
			socket.frames = [];
			socket.ackIndex = 0;
			socket.ackId = 0;
			socket.sendUTF = jest.fn(payload => socket.frames.push({ payload, time: Date.now() }));
			socket.sendBytes = jest.fn(payload =>
				socket.frames.push({ payload: payload.toString('utf8'), time: Date.now() })
			);
			sockets.push(socket);
			client.emit('connect', socket);
		}
	};
	const acknowledge = async () => {
		if (!websocket.pathToSubscriptionId?.length) return;
		const acknowledgeSocket = async socket => {
			if (!socket.connected || socket.ackIndex >= socket.frames.length) return;
			const frame = socket.frames[socket.ackIndex];
			Object.assign(socket, { ackIndex: socket.ackIndex + 1 });
			if (!isControl(policy, frame.payload)) {
				Object.assign(socket, { ackId: socket.ackId + 1 });
				await deliver(socket, pathObject(websocket.pathToSubscriptionId, socket.ackId));
			}
			await acknowledgeSocket(socket);
		};
		await Promise.all(sockets.map(acknowledgeSocket));
	};
	const step = async milliseconds => {
		jest.advanceTimersByTime(milliseconds);
		connectNew();
		await acknowledge();
	};
	await context.module.connectAndSend([market], tickers);
	await context.module.connectAndSend([market], tickers);
	await context.module.connectAndSend([market], tickers);
	connectNew();
	await acknowledge();
	return { context, sockets, policy, websocket, connectNew, acknowledge, step };
};

module.exports = {
	createSimulation,
	isControl,
	marketFor,
	matchesBatch,
	matchingTickers,
	pathObject,
	requestedFor,
	setPath,
};
