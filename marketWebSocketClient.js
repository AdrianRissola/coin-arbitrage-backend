const WebSocketClient = require('websocket').client;
const marketsDBmanager = require('./marketsDBmanager');
const marketApiResponseHandler = require('./marketApiResponseHandler');
const dtoConverter = require('./dtoConverter');
const logHelper = require('./logHelper');
const marketHelper = require('./marketHelper');
const zlib = require('zlib');
const protobufDecoder = require('./protobufDecoder');
const logger = require('./logger');
const { resolvePolicy } = require('./service/wsPolicy');
const { createTemplateContext, renderTemplate } = require('./service/wsTemplates');
const { planPayloads } = require('./service/wsSubscriptionPlanner');
const { createOutbound, sendWsMessage } = require('./service/wsOutbound');
const { computeReconnectDelay } = require('./service/wsReconnect');
const { fetchConnectToken, renderConnectUrl } = require('./service/wsConnectAuth');
const { processBookFrame } = require('./service/localOrderBook');

const HOST_PLACEHOLDER = '$'.concat('{host}');
const TICKER_PLACEHOLDER = '$'.concat('{ticker}');
const ITEMS_PLACEHOLDER = '$'.concat('{items}');
const webSocketConnections = {};
const marketHostToMessage = {};
const marketHostToTickerStreams = {};
const marketHosts = {};
const marketHostToLastAttempt = {};
const droppedFrames = new Map();

const reportDroppedFrame = (host, error) => {
	let state = droppedFrames.get(host);
	if (!state) {
		state = { count: 0, lastLoggedAt: null };
		droppedFrames.set(host, state);
	}
	state.count += 1;
	const now = Date.now();
	if (state.lastLoggedAt === null || now - state.lastLoggedAt >= 60000) {
		console.log(
			`Dropped ${state.count} unparseable frame(s) from ${host}: ${
				error?.message || String(error)
			}`
		);
		state.count = 0;
		state.lastLoggedAt = now;
	}
};

const getSubscriptionId = (market, messageResponse) => {
	let subscriptionId = null;
	const { pathToSubscriptionId } = market.com.api.websocket;
	if (pathToSubscriptionId && pathToSubscriptionId.length > 0) {
		try {
			subscriptionId = marketApiResponseHandler.extractNumberFromTarget(
				market.com.api.websocket.pathToSubscriptionId,
				messageResponse,
				{ valueType: 'number' }
			);
		} catch (error) {
			subscriptionId = null;
		}
	}
	return subscriptionId;
};

const putSubscriptionId = (shard, market, messageResponse) => {
	if (
		market.com.api.websocket.pathToSubscriptionId &&
		market.com.api.websocket.pathToSubscriptionId.length > 0
	) {
		const queue = shard.queue;
		if (
			queue &&
			queue.pendingTicker &&
			messageResponse &&
			messageResponse.event === 'error'
		) {
			console.log(
				`Subscription rejected by ${market.name} for ${queue.pendingTicker}: ${messageResponse.msg}`
			);
			queue.tickers.shift();
			queue.pendingTicker = null;
			queue.pendingSent = false;
			return true;
		}
		const subscriptionId = getSubscriptionId(market, messageResponse);
		if (subscriptionId) {
			if (!shard.subscriptionIds[subscriptionId] && shard.queue.pendingSent)
				shard.subscriptionIds[subscriptionId] = shard.connection.currentTickerSubscription;
			if (
				queue &&
				queue.pendingTicker &&
				shard.subscriptionIds[subscriptionId] === queue.pendingTicker
			) {
				queue.tickers.shift();
				queue.pendingTicker = null;
				queue.pendingSent = false;
				return true;
			}
		}
	}
	return false;
};

const extractSide = (path, messageResponse, marketTickerName) => {
	if (!path || path.length === 0) return null;
	try {
		const value = marketApiResponseHandler.extractNumberFromTarget(path, messageResponse, {
			marketTickerName,
			valueType: 'number',
		});
		return typeof value === 'number' && !Number.isNaN(value) && value > 0 ? value : null;
	} catch (error) {
		return null;
	}
};

const getQuote = (market, messageResponse, appTicker) => {
	const { websocket } = market.com.api;
	const marketTickerName = marketHelper.getMarketPairCurrency(
		market,
		'websocket',
		appTicker || market.tickerRequest.toUpperCase()
	);
	const eventTime = extractSide(websocket.pathToTimestamp, messageResponse, marketTickerName);
	const bidSize = extractSide(websocket.pathToBidSize, messageResponse, marketTickerName);
	const askSize = extractSide(websocket.pathToAskSize, messageResponse, marketTickerName);
	return {
		bid: extractSide(websocket.pathToBidPrice, messageResponse, marketTickerName),
		ask: extractSide(websocket.pathToAskPrice, messageResponse, marketTickerName),
		...(bidSize !== null && { bidSize }),
		...(askSize !== null && { askSize }),
		last: extractSide(websocket.pathToPrice, messageResponse, marketTickerName),
		timestamp: eventTime || Date.now(),
	};
};

const getAppTicker = (market, messageResponse, shard) => {
	let appTicker = null;
	const { pathToTicker, pathToTickerAlternates } = market.com.api.websocket;
	const paths = [pathToTicker, ...(pathToTickerAlternates || [])].filter(
		path => path && path.length > 0
	);
	if (paths.length > 0) {
		let primaryError = null;
		for (const path of paths) {
			try {
				const marketTicker = marketApiResponseHandler.extractNumberFromTarget(
					path,
					messageResponse,
					{
						valueType: 'string',
						tickerKeyIndex: market.com.api.websocket.tickerKeyIndex,
					}
				);
				appTicker = marketHelper.getAppTicker(market, 'websocket', marketTicker);
				break;
			} catch (error) {
				if (!primaryError) primaryError = error;
			}
		}
		if (!appTicker && primaryError) throw primaryError;
	} else if (market.com.api.websocket.pathToSubscriptionId)
		appTicker = shard.subscriptionIds[getSubscriptionId(market, messageResponse)];
	else if (shard.hostState.policy.subscribe.mode === 'implicit')
		appTicker = shard.assigned.size === 1 ? [...shard.assigned][0] : null;
	// if (!appTicker) console.log('appTicker not found:', market.name, messageResponse);
	return appTicker;
};

const invalidateTickerQuote = (host, appTicker) => {
	const stream = marketHostToMessage[host];
	if (stream?.data?.tickerPrices) delete stream.data.tickerPrices[appTicker];
	if (marketHostToTickerStreams[host]) delete marketHostToTickerStreams[host][appTicker];
	if (stream?.data?.ticker === appTicker) {
		stream.data.price = null;
		stream.data.marketTicker = null;
	}
};

const putMessage = (connection, rawMessage, parsedMessage, market, shard) => {
	if (Array.isArray(parsedMessage) && parsedMessage[1] === 'hb') return;
	const appTicker = getAppTicker(market, parsedMessage, shard);
	if (!appTicker || !shard.assigned.has(appTicker)) return;
	const host = connection.socket.servername;
	const { websocket } = market.com.api;
	const quote =
		websocket.feed?.type === 'book'
			? processBookFrame(shard, appTicker, parsedMessage, websocket.feed) ||
				getQuote(market, parsedMessage, appTicker)
			: getQuote(market, parsedMessage, appTicker);
	const subscriptionId = getSubscriptionId(market, parsedMessage);

	const { quoteTtlMs } = market.com.api.websocket;
	const previous = marketHostToMessage[host]?.data?.tickerPrices?.[appTicker];
	if (previous && quoteTtlMs && Date.now() - previous.timestamp <= quoteTtlMs) {
		if (quote.bid === null) quote.bid = previous.bid;
		if (quote.ask === null) quote.ask = previous.ask;
		if (quote.bidSize === undefined) quote.bidSize = previous.bidSize;
		if (quote.askSize === undefined) quote.askSize = previous.askSize;
		if (quote.last === null) quote.last = previous.last;
	}

	if (
		(!quote.bid && !quote.ask && !quote.last) ||
		!marketHelper.isAvailablePairCurrencyByMarket(parsedMessage, market)
	) {
		if (appTicker) invalidateTickerQuote(host, appTicker);
		return;
	}
	if (!marketHostToMessage[connection.socket.servername])
		marketHostToMessage[connection.socket.servername] = {};
	marketHostToMessage[connection.socket.servername].connected = connection.connected;
	marketHostToMessage[connection.socket.servername].rawData = rawMessage.utf8Data;
	if (!marketHostToMessage[connection.socket.servername].data)
		marketHostToMessage[connection.socket.servername].data = {};
	marketHostToMessage[connection.socket.servername].data.market = market;
	if (!marketHostToMessage[connection.socket.servername].data.subscriptionId)
		marketHostToMessage[connection.socket.servername].data.subscriptionId = {};
	if (subscriptionId != null)
		marketHostToMessage[connection.socket.servername].data.subscriptionId[subscriptionId] =
			appTicker || shard.subscriptionIds[subscriptionId];
	const { tickerPrices } = marketHostToMessage[connection.socket.servername].data;
	if (!tickerPrices) marketHostToMessage[connection.socket.servername].data.tickerPrices = {};
	marketHostToMessage[connection.socket.servername].data.tickerPrices[appTicker] = quote;
	marketHostToMessage[connection.socket.servername].data.ticker =
		connection.currentTickerSubscription;
	marketHostToMessage[connection.socket.servername].data.marketTicker = parsedMessage;
	marketHostToMessage[connection.socket.servername].data.price =
		quote.last || quote.ask || quote.bid;
	marketHostToMessage[connection.socket.servername].data.timestamp = new Date();
	const stream = marketHostToMessage[connection.socket.servername];
	if (!marketHostToTickerStreams[connection.socket.servername])
		marketHostToTickerStreams[connection.socket.servername] = {};
	marketHostToTickerStreams[connection.socket.servername][appTicker] = {
		...stream,
		data: { ...stream.data, ticker: appTicker },
	};
};

const invalidateMarketStream = host => {
	delete marketHostToTickerStreams[host];
	const stream = marketHostToMessage[host];
	if (!stream) return;
	stream.connected = false;
	if (stream.data) {
		stream.data.price = null;
		stream.data.tickerPrices = null;
	}
};

const refreshStatus = hostState => {
	const connected = hostState.shards.find(shard => shard.connection?.connected);
	if (connected) webSocketConnections[hostState.host] = connected.connection;
	else {
		const connecting = hostState.shards.some(shard => shard.client || shard.waiting);
		webSocketConnections[hostState.host] = {
			connected: false,
			state: connecting ? 'connecting' : 'closed',
			closeDescription: connecting ? 'connecting' : hostState.closeDescription,
		};
	}
	Object.assign(hostState.market, { connected: !!connected });
};

const invalidateShard = shard => {
	const { hostState } = shard;
	if (hostState.shards.length === 1) {
		invalidateMarketStream(hostState.host);
		return;
	}
	shard.assigned.forEach(ticker => invalidateTickerQuote(hostState.host, ticker));
	const stream = marketHostToMessage[hostState.host];
	if (stream)
		stream.connected = hostState.shards.some(
			other => other !== shard && other.connection?.connected
		);
};

const enqueueSubscriptions = (shard, tickers) => {
	if (!tickers.length || !shard.connection?.connected) return 0;
	const { hostState } = shard;
	const { market, policy } = hostState;
	const websocket = market.com.api.websocket;
	const marketTickers = tickers.map(ticker =>
		marketHelper.getMarketPairCurrency(market, 'websocket', ticker)
	);
	const skipped = new Set();
	const factories = [];
	const payloads = planPayloads({
		websocket,
		policy,
		marketTickers,
		context: shard.context,
		onSkipped: ticker => skipped.add(ticker),
		onPayload: (payload, render) => factories.push(render),
	});
	const included = tickers.filter((ticker, index) => !skipped.has(marketTickers[index]));
	included.forEach(ticker => shard.sent.add(ticker));
	payloads.forEach((payload, index) => {
		const ticker =
			policy.subscribe.mode === 'perTicker' ? included[index] : included[included.length - 1];
		shard.outbound.enqueue(payload, { kind: 'subscribe', ticker, render: factories[index] });
	});
	return payloads.length;
};

const subscribeNext = shard => {
	if (!shard.connection?.connected || shard.queue.pendingTicker || !shard.queue.tickers.length)
		return;
	while (shard.queue.tickers.length && !shard.queue.pendingTicker) {
		const ticker = shard.queue.tickers[0];
		shard.queue.pendingTicker = ticker;
		shard.queue.pendingSent = false;
		if (!enqueueSubscriptions(shard, [ticker])) {
			shard.queue.pendingTicker = null;
			shard.queue.tickers.shift();
		}
	}
};

const planSubscriptions = (shard, initial = false) => {
	if (!shard.connection?.connected || shard.subscriptionStartTimer) return;
	const unsent = [...shard.assigned].filter(ticker => !shard.sent.has(ticker));
	if (!unsent.length) return;
	if (!initial && shard.hostState.policy.coalesceMs > 0) {
		if (!shard.coalesceTimer)
			shard.coalesceTimer = setTimeout(() => {
				shard.coalesceTimer = null;
				planSubscriptions(shard, true);
			}, shard.hostState.policy.coalesceMs);
		return;
	}
	const websocket = shard.hostState.market.com.api.websocket;
	if (websocket.pathToSubscriptionId?.length) {
		const queued = new Set(shard.queue.tickers);
		unsent.forEach(ticker => {
			if (!queued.has(ticker)) shard.queue.tickers.push(ticker);
		});
		subscribeNext(shard);
		return;
	}
	if (shard.hostState.policy.subscribe.mode === 'implicit') {
		unsent.forEach(ticker => shard.sent.add(ticker));
		return;
	}
	const tickers =
		shard.hostState.policy.subscribe.mode === 'replaceAll' ? [...shard.assigned] : unsent;
	enqueueSubscriptions(shard, tickers);
};

const valueAt = (value, path) => path.reduce((current, key) => current?.[key], value);

const verboseWs = () => process.env.LOG_VERBOSE_WS === 'true';

const startHeartbeat = shard => {
	const { heartbeat } = shard.hostState.policy;
	if (!heartbeat || heartbeat.intervalSeconds === null) return;
	let lastCount = shard.inboundCount;
	shard.heartbeatTimer = setInterval(() => {
		if (!shard.connection?.connected) {
			clearInterval(shard.heartbeatTimer);
			shard.heartbeatTimer = null;
			return;
		}
		const idle = lastCount === shard.inboundCount;
		lastCount = shard.inboundCount;
		if (heartbeat.onlyWhenIdle && !idle) return;
		shard.outbound.enqueue(renderTemplate(heartbeat.message, shard.context.next()), {
			kind: 'control',
			sendFunction: heartbeat.sendFunction,
		});
		if (verboseWs())
			console.log(`[hb] ${shard.hostState.host} ping enqueued (idle=${idle})`);
	}, heartbeat.intervalSeconds * 1000);
};

const cleanupShard = shard => {
	if (shard.heartbeatTimer) clearInterval(shard.heartbeatTimer);
	if (shard.coalesceTimer) clearTimeout(shard.coalesceTimer);
	if (shard.subscriptionStartTimer) clearTimeout(shard.subscriptionStartTimer);
	shard.heartbeatTimer = null;
	shard.coalesceTimer = null;
	shard.subscriptionStartTimer = null;
	shard.outbound?.close();
	shard.outbound = null;
};

let queueConnect;
const scheduleReconnect = (shard, error) => {
	const { hostState } = shard;
	if (!hostState.active || shard.reconnectTimer) return;
	const lifetimeMs = shard.connectedAt === null ? 0 : Date.now() - shard.connectedAt;
	if (lifetimeMs >= hostState.policy.reconnect.stableAfterMs) shard.failures = 0;
	const delay = computeReconnectDelay({
		policy: hostState.policy.reconnect,
		failures: shard.failures,
		lifetimeMs,
		error,
	});
	shard.failures += 1;
	shard.connectedAt = null;
	console.log(
		`Reconnecting ${hostState.host} (shard ${shard.index}) in ${delay} ms after ${shard.failures} consecutive short-lived connection(s)`
	);
	shard.reconnectTimer = setTimeout(() => {
		shard.reconnectTimer = null;
		queueConnect(shard);
	}, delay);
};

const handleConnection = (shard, connection) => {
	const { hostState } = shard;
	const { market, policy } = hostState;
	const acceptsMessages = () =>
		hostState.active && shard.connection === connection && connection.connected;
	shard.context = createTemplateContext();
	shard.sent = new Set();
	shard.subscriptionIds = {};
	shard.books = new Map();
	shard.queue = { tickers: [], pendingTicker: null, pendingSent: false };
	shard.inboundCount = 0;
	shard.echoMissingLogged = false;
	shard.lastInboundAt = Date.now();
	shard.outbound = createOutbound({
		policy,
		send: (payload, options) => {
			if (!acceptsMessages()) return;
			const actual = options.render ? options.render(Date.now()) : payload;
			const maxBytes = policy.subscribe.maxBytesPerRequest;
			if (
				options.kind === 'subscribe' &&
				maxBytes &&
				Buffer.byteLength(actual, 'utf8') > maxBytes
			) {
				console.log('Subscription payload exceeds configured byte limit');
				return;
			}
			if (options.ticker) {
				Object.assign(market, { tickerRequest: options.ticker });
				connection.currentTickerSubscription = options.ticker;
				if (shard.queue.pendingTicker === options.ticker) shard.queue.pendingSent = true;
			}
			sendWsMessage(
				connection,
				options.sendFunction || market.com.api.websocket.sendFunction,
				actual
			);
		},
	});
	startHeartbeat(shard);
	console.log(`Connection OK: ${hostState.host}`);
	connection.on('error', error => {
		if (shard.connection !== connection) return;
		invalidateShard(shard);
		console.log(`Connection Error: ${hostState.host} - ${JSON.stringify(error)}`);
	});
	connection.on('close', () => {
		if (shard.connection !== connection) return;
		console.log(
			'Connection Closed:',
			hostState.host,
			'. closeDescription:',
			connection.closeDescription,
			'. closeReasonCode:',
			connection.closeReasonCode
		);
		cleanupShard(shard);
		shard.connection = null;
		invalidateShard(shard);
		hostState.closeDescription = connection.closeDescription;
		refreshStatus(hostState);
		scheduleReconnect(shard);
	});
	connection.on('message', async message => {
		try {
			if (!acceptsMessages()) return;
			shard.inboundCount += 1;
			shard.lastInboundAt = Date.now();
			if (
				message.type === 'utf8' &&
				policy?.heartbeat?.message === 'ping' &&
				message.utf8Data === 'pong'
			)
				return;
			let parsedMessage;
			try {
				if (message.type === 'utf8') parsedMessage = JSON.parse(message.utf8Data);
				else if (message.type === 'binary') {
					const raw = Buffer.from(message.binaryData);
					const buffer =
						market.com.api.websocket.compression === 'gzip' ? zlib.gunzipSync(raw) : raw;
					parsedMessage = market.com.api.websocket.protobuf
						? protobufDecoder.decodeAggreBookTicker(buffer)
						: JSON.parse(buffer.toString());
				} else return;
			} catch (error) {
				try {
					reportDroppedFrame(hostState.host, error);
				} catch (loggingError) {
					return;
				}
				return;
			}
			logger.logDataByHost(hostState.host, parsedMessage);
			const reply = policy.heartbeat?.reply;
			if (
				reply &&
				(reply.matchValue === null
					? valueAt(parsedMessage, reply.matchPath) != null
					: String(valueAt(parsedMessage, reply.matchPath)) === reply.matchValue)
			) {
				const echoId = valueAt(parsedMessage, reply.echoPath);
				if (reply.template.includes('$'.concat('{echoId}')) && echoId == null) {
					if (!shard.echoMissingLogged) {
						console.log(
							`WebSocket heartbeat reply missing echo value for ${hostState.host}`
						);
						shard.echoMissingLogged = true;
					}
					return;
				}
				shard.outbound.enqueue(
					renderTemplate(reply.template, {
						...shard.context.next(),
						echoId,
					}),
					{ kind: 'control', sendFunction: policy.heartbeat.sendFunction }
				);
				if (verboseWs())
					console.log(`[hb] ${hostState.host} replied to server heartbeat`);
				return;
			}
			const foundMmarket = marketsDBmanager.getMarketByWebsocketHost(hostState.host);
			if (putSubscriptionId(shard, foundMmarket, parsedMessage)) subscribeNext(shard);
			if (!acceptsMessages()) return;
			putMessage(connection, message, parsedMessage, market, shard);
			logHelper.logMarketTickerStream(marketHostToMessage);
		} catch (error) {
			// console.log(error.description);
		}
	});
	if (policy.postConnectDelayMs)
		shard.subscriptionStartTimer = setTimeout(() => {
			shard.subscriptionStartTimer = null;
			planSubscriptions(shard, true);
		}, policy.postConnectDelayMs);
	else planSubscriptions(shard, true);
};

const connectShard = shard => {
	const { hostState } = shard;
	if (!hostState.active || shard.client || shard.connection?.connected) return;
	const { market, host } = hostState;
	hostState.lastAttemptAt = Date.now();
	marketHostToLastAttempt[host] = hostState.lastAttemptAt;
	const client = new WebSocketClient();
	shard.client = client;
	refreshStatus(hostState);
	const failed = error => {
		if (!hostState.active || shard.client !== client) return;
		console.log(`connectFailed for: ${host} ${error.toString()}`);
		shard.client = null;
		hostState.closeDescription = error.toString();
		refreshStatus(hostState);
		scheduleReconnect(shard, error);
	};
	client.on('connectFailed', failed);
	client.on('connect', connection => {
		if (!hostState.active || shard.client !== client) {
			connection.close();
			return;
		}
		shard.client = null;
		shard.connection = connection;
		shard.connectedAt = Date.now();
		refreshStatus(hostState);
		handleConnection(shard, connection);
	});
	const { url: urlTemplate, connectAuth } = market.com.api.websocket;
	let url = urlTemplate.replace(HOST_PLACEHOLDER, host);
	if (url.includes(TICKER_PLACEHOLDER) || url.includes(ITEMS_PLACEHOLDER)) {
		const assigned = [...shard.assigned];
		const marketTickers = assigned.map(ticker =>
			marketHelper.getMarketPairCurrency(market, 'websocket', ticker)
		);
		const missing = assigned.find((ticker, index) => !marketTickers[index]);
		if (missing) {
			shard.client = null;
			hostState.closeDescription = `no market symbol for ${missing}`;
			refreshStatus(hostState);
			return;
		}
		url = url
			.replace(TICKER_PLACEHOLDER, marketTickers[0])
			.replace(ITEMS_PLACEHOLDER, marketTickers.join(','));
	}
	console.log(`connecting to: ${market.name} with url: ${url}`);
	const start = target => {
		if (!hostState.active || shard.client !== client) return;
		try {
			client.connect(target);
		} catch (error) {
			failed(error);
		}
	};
	if (!connectAuth) start(url);
	else
		fetchConnectToken(connectAuth).then(
			token => start(renderConnectUrl(url, token)),
			error => failed(error)
		);
};

const drainConnectQueue = hostState => {
	if (hostState.connectTimer) clearTimeout(hostState.connectTimer);
	hostState.connectTimer = null;
	if (!hostState.active || !hostState.connectQueue.length) return;
	const delay =
		hostState.lastAttemptAt === null
			? 0
			: Math.max(
					0,
					hostState.lastAttemptAt + hostState.policy.minConnectIntervalMs - Date.now()
			  );
	if (delay) {
		hostState.connectTimer = setTimeout(() => drainConnectQueue(hostState), delay);
		return;
	}
	const shard = hostState.connectQueue.shift();
	shard.waiting = false;
	connectShard(shard);
	if (hostState.connectQueue.length) drainConnectQueue(hostState);
};

queueConnect = shard => {
	if (!shard.hostState.active || shard.waiting || shard.client || shard.connection?.connected)
		return;
	shard.waiting = true;
	shard.hostState.connectQueue.push(shard);
	refreshStatus(shard.hostState);
	drainConnectQueue(shard.hostState);
};

exports.getMarketTickerStream = (marketsNames, ticker) => {
	const result = {};

	let websocketHosts = null;
	if (marketsNames) websocketHosts = marketsDBmanager.getWebsocketHosts(marketsNames, ticker);

	Object.keys(marketHostToMessage).forEach(host => {
		const stream = marketHostToTickerStreams[host]?.[ticker.toUpperCase()];
		if (
			(!websocketHosts || websocketHosts.includes(host)) &&
			stream &&
			marketHostToMessage[host].data.tickerPrices?.[ticker.toUpperCase()] &&
			marketHostToMessage[host].connected
		)
			result[host] = stream;
	});

	return result;
};

exports.getAllMarketTickerStream = () => marketHostToMessage;

exports.getWebSocketConnections = () => dtoConverter.toConnectionsDto(webSocketConnections);

const stopMarketConnection = host => {
	const hostState = marketHosts[host];
	if (!hostState) return;
	hostState.active = false;
	invalidateMarketStream(host);
	if (hostState.connectTimer) clearTimeout(hostState.connectTimer);
	hostState.shards.forEach(shard => {
		if (shard.reconnectTimer) clearTimeout(shard.reconnectTimer);
		cleanupShard(shard);
		const client = shard.client;
		const connection = shard.connection;
		shard.client = null;
		shard.connection = null;
		if (client) client.abort();
		if (connection?.connected) connection.close();
	});
	Object.assign(hostState.market, { connected: false });
	delete marketHosts[host];
	webSocketConnections[host] = {
		connected: false,
		state: 'closed',
		closeDescription: 'closed by request',
	};
};

const createShard = hostState => {
	const shard = {
		hostState,
		index: hostState.shards.length,
		assigned: new Set(),
		sent: new Set(),
		connection: null,
		client: null,
		outbound: null,
		context: null,
		queue: { tickers: [], pendingTicker: null, pendingSent: false },
		subscriptionIds: {},
		failures: 0,
		connectedAt: null,
		lastInboundAt: null,
		reconnectTimer: null,
		coalesceTimer: null,
		heartbeatTimer: null,
		subscriptionStartTimer: null,
		waiting: false,
	};
	hostState.shards.push(shard);
	return shard;
};

exports.connectAndSend = async (markets, tickers) => {
	markets.forEach(market => {
		const websocket = market.com.api.websocket;
		const { host } = websocket;
		let policy;
		try {
			policy = resolvePolicy(websocket);
		} catch (error) {
			console.log(`wsPolicy invalid for ${host}: ${error.message}`);
			stopMarketConnection(host);
			Object.assign(market, { connected: false });
			webSocketConnections[host] = {
				connected: false,
				state: 'closed',
				closeDescription: `invalid policy: ${error.message}`,
			};
			return;
		}
		let hostState = marketHosts[host];
		if (!hostState) {
			hostState = {
				host,
				market,
				policy,
				requested: new Set(),
				shards: [],
				connectQueue: [],
				connectTimer: null,
				lastAttemptAt: marketHostToLastAttempt[host] ?? null,
				active: true,
			};
			marketHosts[host] = hostState;
			createShard(hostState);
		}
		Object.assign(market, {
			connected: hostState.shards.some(shard => shard.connection?.connected),
			tickerRequest: tickers[0],
		});
		const limit = Math.min(
			hostState.policy.maxSubscriptionsPerConnection || Infinity,
			hostState.policy.subscribe.mode === 'replaceAll'
				? hostState.policy.subscribe.maxItemsPerRequest || Infinity
				: Infinity
		);
		const unsupported = [];
		tickers.forEach(value => {
			const ticker = value.toUpperCase();
			if (!websocket.tickers.includes(ticker)) {
				unsupported.push(ticker);
				return;
			}
			if (hostState.requested.has(ticker)) return;
			hostState.requested.add(ticker);
			const shard =
				hostState.shards.find(
					candidate =>
						candidate.assigned.size < limit &&
						(hostState.policy.subscribe.mode !== 'implicit' ||
							(!candidate.connection && !candidate.client && !candidate.reconnectTimer))
				) || createShard(hostState);
			shard.assigned.add(ticker);
			planSubscriptions(shard);
		});
		if (unsupported.length)
			console.log(
				`${host} does not support ${unsupported.length} ticker(s): ${unsupported.slice(0, 10).join(',')}${unsupported.length > 10 ? ', …' : ''}`
			);
		hostState.shards.forEach(shard => {
			if (!shard.connection && !shard.client && !shard.reconnectTimer) queueConnect(shard);
		});
	});
	return Object.keys(webSocketConnections).length > 0
		? dtoConverter.toConnectionsDto(webSocketConnections)
		: 'connecting';
};

exports.close = async websocketsActions => {
	let hosts = Object.keys(webSocketConnections);
	if (!websocketsActions.allMarkets) {
		const markets = await marketsDBmanager.getMarketsByNames(
			websocketsActions.markets || [],
			'websocket'
		);
		hosts = markets.map(market => market.com.api.websocket.host);
	}
	hosts.forEach(host => {
		stopMarketConnection(host);
	});
	return dtoConverter.toConnectionsDto(webSocketConnections);
};

exports.computeReconnectDelay = computeReconnectDelay;
