const marketsDBmanager = require('../marketsDBmanager');
const marketWebSocketClient = require('../marketWebSocketClient');

exports.openAndSend = async websocketsActions => {
	const marketsWithWebsockets = marketsDBmanager.getMarketsWithWebsocket(
		websocketsActions.tickers,
		websocketsActions.markets
	);
	const tickers = websocketsActions.tickers;
	const tickersLabel =
		Array.isArray(tickers) && tickers.length > 5 ? `${tickers.length} tickers` : `${tickers}`;
	console.log(
		marketsWithWebsockets.length > 0
			? `Available markets with WebSockets for ${tickersLabel}: ${marketsWithWebsockets.map(m => m.name)}`
			: `There are no available markets with WebSockets for: ${tickersLabel}`
	);

	let webSocketConnections = null;
	if (marketsWithWebsockets)
		webSocketConnections = await marketWebSocketClient.connectAndSend(
			marketsWithWebsockets,
			websocketsActions.tickers
		);

	return webSocketConnections;
};

exports.close = async websocketsActions => {
	const webSocketConnections = await marketWebSocketClient.close(websocketsActions);
	return webSocketConnections;
};

exports.getStatus = () => marketWebSocketClient.getWebSocketConnections();
