const WebSocketClient = require('websocket').client;
const marketsDBmanager = require('./marketsDBmanager');
const marketApiResponseHandler = require('./marketApiResponseHandler');
const dtoConverter = require('./dtoConverter');
const logHelper = require('./logHelper');
const marketHelper = require('./marketHelper');
const protobufDecoder = require('./protobufDecoder');
const logger = require('./logger');

const RECONNECT_DELAY_IN_MS = 30000;
const HOST_PLACEHOLDER = '$'.concat('{host}');
const TICKER_PLACEHOLDER = '$'.concat('{ticker}');
const webSocketClients = {};
const connectionToPingInterval = new WeakMap();
const webSocketConnections = {};
const marketHostToMessage = {};
const marketHostToTickerStreams = {};
const marketHostToSubscriptionId = {};
const reconnectTimeouts = {};
const marketConnectionRequested = {};
const droppedFrames = new Map();
let marketsToConnect = null;
const marketToSyncSubscription = {};
let connectMarket;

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

const sendPing = connection => {
	const market = marketsDBmanager.getMarketByWebsocketHost(connection.socket.servername);
	console.log(
		'connection.socket.servername: ',
		JSON.stringify(connection.socket.servername, null, 4)
	);
	console.log('sending ping to: ', JSON.stringify(market.name, null, 4));
	const { pingFrequencyInSeconds } = market.com.api.websocket;
	if (pingFrequencyInSeconds) {
		connectionToPingInterval.set(
			connection,
			setInterval(() => {
				if (connection.connected) connection.sendUTF('ping');
				else clearInterval(connectionToPingInterval.get(connection));
			}, Math.max(1, pingFrequencyInSeconds - 1) * 1000)
		);
	}
};

const sendWsMessage = (connection, sendFunction, payload) => {
	const sendWsFunction = !sendFunction ? 'sendUTF' : sendFunction;
	const message = sendWsFunction === 'sendUTF' ? payload : Buffer.from(payload, 'utf8');
	connection[sendWsFunction](message);
};

const subscribe = market => {
	let tickerToSubscribe = null;
	const ticker = market.tickerRequest.toUpperCase();
	const availableTicker = market.com.api.websocket.tickers.filter(t => t === ticker)[0];

	if (availableTicker) {
		tickerToSubscribe = marketHelper.getMarketPairCurrency(market, 'websocket', ticker);
	}

	if (tickerToSubscribe) {
		const tickerRequest = market.com.api.websocket.tickerRequest.replace(
			TICKER_PLACEHOLDER,
			tickerToSubscribe
		);
		const connection = webSocketConnections[market.com.api.websocket.host];
		if (connection && connection.connected) {
			console.log(
				`SUBSCRIBING ${market.com.api.websocket.url.replace(
					HOST_PLACEHOLDER,
					market.com.api.websocket.host
				)}: ${tickerRequest}`
			);
			sendWsMessage(connection, market.com.api.websocket.sendFunction, tickerRequest);
			connection.currentTickerSubscription = ticker;
			return true;
		}
		console.log(
			`there is no connection for: ${market.com.api.websocket.host} when trying to subscribe: ${tickerRequest}`
		);
	} else {
		console.log(`${market.com.api.websocket.host} is not supporting ${ticker}`);
	}
	return false;
};

const getSubscriptionId = (market, messageResponse) => {
	let subscriptionId = null;
	const { pathToSubscriptionId } = market.com.api.websocket;
	if (pathToSubscriptionId && pathToSubscriptionId.length > 0)
		subscriptionId = marketApiResponseHandler.extractNumberFromTarget(
			market.com.api.websocket.pathToSubscriptionId,
			messageResponse,
			{ valueType: 'number' }
		);
	return subscriptionId;
};

const putSubscriptionId = (connection, market, messageResponse) => {
	if (
		market.com.api.websocket.pathToSubscriptionId &&
		market.com.api.websocket.pathToSubscriptionId.length > 0
	) {
		const subscriptionId = getSubscriptionId(market, messageResponse);
		if (subscriptionId) {
			if (!marketHostToSubscriptionId[connection.socket.servername])
				marketHostToSubscriptionId[connection.socket.servername] = {};
			if (!marketHostToSubscriptionId[connection.socket.servername][subscriptionId])
				marketHostToSubscriptionId[connection.socket.servername][subscriptionId] =
					connection.currentTickerSubscription;
			const queue = marketToSyncSubscription[connection.socket.servername];
			if (
				queue &&
				queue.pendingTicker &&
				marketHostToSubscriptionId[connection.socket.servername][subscriptionId] ===
					queue.pendingTicker
			) {
				queue.tickers.shift();
				queue.pendingTicker = null;
				return true;
			}
		}
	}
	return false;
};

const extractSide = (path, market, messageResponse, appTicker) => {
	if (!path || path.length === 0) return null;
	try {
		const value = marketApiResponseHandler.extractNumberFromTarget(
			path,
			messageResponse,
			{
				marketTickerName: marketHelper.getMarketPairCurrency(
					market,
					'websocket',
					appTicker || market.tickerRequest.toUpperCase()
				),
				valueType: 'number',
			}
		);
		return typeof value === 'number' && !Number.isNaN(value) && value > 0 ? value : null;
	} catch (error) {
		return null;
	}
};

const getQuote = (market, messageResponse, appTicker) => {
	const { websocket } = market.com.api;
	const eventTime = extractSide(websocket.pathToTimestamp, market, messageResponse, appTicker);
	return {
		bid: extractSide(websocket.pathToBidPrice, market, messageResponse, appTicker),
		ask: extractSide(websocket.pathToAskPrice, market, messageResponse, appTicker),
		last: extractSide(websocket.pathToPrice, market, messageResponse, appTicker),
		timestamp: eventTime || Date.now(),
	};
};

const getAppTicker = (market, messageResponse) => {
	let appTicker = null;
	const { pathToTicker } = market.com.api.websocket;
	if (pathToTicker && pathToTicker.length > 0) {
		const marketTicker = marketApiResponseHandler.extractNumberFromTarget(
			pathToTicker,
			messageResponse,
			{
				valueType: 'string',
				tickerKeyIndex: market.com.api.websocket.tickerKeyIndex,
			}
		);
		appTicker = marketHelper.getAppTicker(market, 'websocket', marketTicker);
	} else if (market.com.api.websocket.pathToSubscriptionId)
		appTicker =
			marketHostToSubscriptionId[market.com.api.websocket.host][
				getSubscriptionId(market, messageResponse)
			];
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

const putMessage = (connection, rawMessage, parsedMessage, market) => {
	const appTicker = getAppTicker(market, parsedMessage);
	const host = connection.socket.servername;
	const quote = getQuote(market, parsedMessage, appTicker);
	const subscriptionId = getSubscriptionId(market, parsedMessage);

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
			appTicker || marketHostToSubscriptionId[host]?.[subscriptionId];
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

const subscribeNext = market => {
	const { host } = market.com.api.websocket;
	const queue = marketToSyncSubscription[host];
	if (!queue || !webSocketConnections[host]?.connected) return;
	while (queue.tickers.length > 0 && !queue.pendingTicker) {
		Object.assign(market, { tickerRequest: queue.tickers[0] });
		if (subscribe(market))
			queue.pendingTicker = webSocketConnections[host].currentTickerSubscription;
		else queue.tickers.shift();
	}
};

const clearReconnectTimeout = host => {
	if (reconnectTimeouts[host]) {
		clearTimeout(reconnectTimeouts[host]);
		delete reconnectTimeouts[host];
	}
};

const scheduleReconnect = market => {
	const { host } = market.com.api.websocket;
	if (!marketConnectionRequested[host] || reconnectTimeouts[host]) return;

	reconnectTimeouts[host] = setTimeout(() => {
		delete reconnectTimeouts[host];
		connectMarket(market);
	}, RECONNECT_DELAY_IN_MS);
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

const handleConnection = (connection, market) => {
	const acceptsMessages = () =>
		webSocketConnections[connection.socket.servername] === connection &&
		marketConnectionRequested[connection.socket.servername] &&
		connection.connected;
	sendPing(connection);
	console.log(`Connection OK: ${connection.socket.servername}`);

	connection.on('error', error => {
		if (webSocketConnections[connection.socket.servername] !== connection) return;
		invalidateMarketStream(connection.socket.servername);
		console.log(`Connection Error: ${connection.socket.servername} - ${JSON.stringify(error)}`);
	});

	connection.on('close', () => {
		clearInterval(connectionToPingInterval.get(connection));
		connectionToPingInterval.delete(connection);
		if (webSocketConnections[connection.socket.servername] !== connection) return;
		Object.assign(market, { connected: false });
		invalidateMarketStream(connection.socket.servername);
		console.log(
			'Connection Closed:',
			connection.socket.servername,
			'. closeDescription:',
			connection.closeDescription,
			'. closeReasonCode:',
			connection.closeReasonCode
		);
		scheduleReconnect(market);
	});

	connection.on('message', async message => {
		try {
			if (!acceptsMessages()) return;
			if (message.type === 'utf8' || message.type === 'binary') {
				let parsedMessage = null;

				if (message.type === 'utf8') {
					parsedMessage = JSON.parse(message.utf8Data);
				}

				if (message.type === 'binary') {
					const buffer = Buffer.from(message.binaryData);
					parsedMessage = market.com.api.websocket.protobuf
						? protobufDecoder.decodeAggreBookTicker(buffer)
						: JSON.parse(buffer.toString());
				}

				const foundMmarket = marketsDBmanager.getMarketByWebsocketHost(
					connection.socket.servername
				);

				logger.logDataByHost(connection.socket.servername, parsedMessage);

				try {
					if (putSubscriptionId(connection, foundMmarket, parsedMessage))
						subscribeNext(foundMmarket);
					if (!acceptsMessages()) return;

					putMessage(connection, message, parsedMessage, market);

					logHelper.logMarketTickerStream(marketHostToMessage);
				} catch (error) {
					// console.log(error.description);
				}
			}
		} catch (error) {
			try {
				reportDroppedFrame(connection?.socket?.servername, error);
			} catch (loggingError) {
				return;
			}
		}
	});

	const queue = marketToSyncSubscription[connection.socket.servername];
	if (queue) {
		queue.pendingTicker = null;
		marketHostToSubscriptionId[connection.socket.servername] = {};
		if (!queue.tickers.length) queue.tickers.push(market.tickerRequest);
		subscribeNext(market);
	} else subscribe(market);
};

connectMarket = market => {
	const { host } = market.com.api.websocket;
	const currentConnection = webSocketConnections[host];
	if (
		currentConnection &&
		(currentConnection.connected || currentConnection.state === 'connecting')
	)
		return false;

	clearReconnectTimeout(host);
	marketConnectionRequested[host] = true;
	webSocketConnections[host] = {
		connected: false,
		closeDescription: 'connecting',
		state: 'connecting',
	};

	const marketClient = new WebSocketClient();
	webSocketClients[host] = marketClient;

	const handleConnectFailed = error => {
		if (!marketConnectionRequested[host] || webSocketClients[host] !== marketClient) return;
		console.log(`connectFailed for: ${host} ${error.toString()}`);
		Object.assign(market, { connected: false });
		if (webSocketClients[host] === marketClient) delete webSocketClients[host];
		webSocketConnections[host] = {
			connected: false,
			closeDescription: error.toString(),
			state: 'closed',
		};
		scheduleReconnect(market);
	};

	marketClient.on('connectFailed', handleConnectFailed);
	marketClient.on('connect', connection => {
		if (!marketConnectionRequested[host] || webSocketClients[host] !== marketClient) {
			connection.close();
			return;
		}
		delete webSocketClients[host];
		webSocketConnections[host] = connection;
		Object.assign(market, { connected: true });
		handleConnection(connection, market);
	});

	const url = market.com.api.websocket.url.replace(HOST_PLACEHOLDER, host);
	console.log(`connecting to: ${market.name} with url: ${url}`);
	try {
		marketClient.connect(url);
	} catch (error) {
		handleConnectFailed(error);
	}
	return true;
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
			marketHostToMessage[host].data.price &&
			marketHostToMessage[host].connected
		)
			result[host] = stream;
	});

	return result;
};

exports.getAllMarketTickerStream = () => marketHostToMessage;

exports.getWebSocketConnections = () => dtoConverter.toConnectionsDto(webSocketConnections);

const stopMarketConnection = host => {
	marketConnectionRequested[host] = false;
	invalidateMarketStream(host);
	clearReconnectTimeout(host);
	delete marketToSyncSubscription[host];
	delete marketHostToSubscriptionId[host];
	if (webSocketClients[host]) {
		webSocketClients[host].abort();
		delete webSocketClients[host];
	}
};

// const changeTickerSubscription = async (markets, tickers) => {
// 	marketsToConnect.forEach(market => {
// 		const tickerToUnsubscribe =
// 			market.com.api.websocket.availableTickersToMarketTickers[
// 				currentTickerSubscription.toUpperCase()
// 			];
// 		if (tickerToUnsubscribe) {
// 			const unsubscribeRequest = market.com.api.websocket.unsubscribeTickerRequest
// 				.replace(TICKER_PLACEHOLDER, tickerToUnsubscribe)
// 				.replace('${channelId}', marketHostToSubscriptionId[market.com.api.websocket.host]);
// 			console.log(`UNSUBSCRIBING ${market.com.api.websocket.host}: ${unsubscribeRequest}`);
// 			const connection = webSocketConnections[market.com.api.websocket.host];
// 			if (connection) connection.sendUTF(unsubscribeRequest);
// 		}
// 		market.tickerRequest = tickers[0];
// 		subscribe(market);
// 	});
// };

const addTickerSubscription = async tickers => {
	marketsToConnect.forEach(market => {
		const { host, pathToSubscriptionId } = market.com.api.websocket;
		if (pathToSubscriptionId && pathToSubscriptionId.length > 0) {
			if (!marketToSyncSubscription[host]) marketToSyncSubscription[host] = { tickers: [] };
			marketToSyncSubscription[host].tickers.push(...tickers);
			subscribeNext(market);
		} else {
			tickers.forEach(ticker => {
				Object.assign(market, { tickerRequest: ticker });
				subscribe(market);
			});
		}
	});

	// tickers.forEach(ticker => {
	// 	marketsToConnect.forEach(market => {
	// 		market.tickerRequest = ticker;
	// 		subscribe(market);
	// 	});
	// });
};

exports.connectAndSend = async (markets, tickers) => {
	marketsToConnect = markets;
	await addTickerSubscription(tickers);

	marketsToConnect.forEach(market => {
		Object.assign(market, { connected: false, tickerRequest: tickers[0] });
	});

	markets.forEach(market => connectMarket(market));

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
		const connection = webSocketConnections[host];
		if (connection?.connected) connection.close();
		else if (connection?.state === 'connecting') {
			webSocketConnections[host] = {
				connected: false,
				state: 'closed',
				closeDescription: 'closed by request',
			};
		}
	});
	return dtoConverter.toConnectionsDto(webSocketConnections);
};
