const toMarketPriceStreamDto = (marketTickerStream, ticker) => {
	const quote = marketTickerStream.data.tickerPrices[ticker.toUpperCase()];
	const scalar = quote && typeof quote === 'object' ? quote : { price: quote };
	const ttl = marketTickerStream.data.market.com?.api?.websocket?.quoteTtlMs;
	return {
		market: marketTickerStream.data.market.name,
		price: scalar.last ?? scalar.price ?? null,
		...(scalar.bid && { bid: scalar.bid }),
		...(scalar.ask && { ask: scalar.ask }),
		...(scalar.bidSize && { bidSize: scalar.bidSize }),
		...(scalar.askSize && { askSize: scalar.askSize }),
		...(scalar.timestamp && { timestamp: scalar.timestamp }),
		...(ttl && scalar.timestamp && { stale: Date.now() - scalar.timestamp > ttl }),
		...(marketTickerStream.connected === false && { connected: false }),
	};
};

exports.toMarketPricesStreamDto = (marketTickersStream, ticker) => {
	const marketTickersStreamDto = [];
	Object.keys(marketTickersStream).forEach(key => {
		const { tickerPrices } = marketTickersStream[key].data;
		if (tickerPrices && tickerPrices[ticker.toUpperCase()])
			marketTickersStreamDto.push(toMarketPriceStreamDto(marketTickersStream[key], ticker));
	});
	return marketTickersStreamDto;
};

const toConnectionDto = connection => ({
	connected: connection.connected,
	closeDescription: connection.closeDescription,
	state: connection.state,
	// config: connection.config
});

exports.toConnectionsDto = connections => {
	const connectionDto = {};
	Object.keys(connections).forEach(key => {
		connectionDto[key] = toConnectionDto(connections[key]);
	});
	return connectionDto;
};

const getWebsocketTickers = market =>
	market?.com?.api?.websocket?.tickers ? market.com.api.websocket.tickers : [];

const { DEFAULT_TICKERS } = require('./service/samplerWatchlist');
const SAMPLER_TICKERS = new Set(DEFAULT_TICKERS);

const getFeedType = websocket => {
	if (!websocket) return null;
	return websocket.feed?.type === 'book' || websocket.quoteSemantics === 'book'
		? 'book'
		: 'ticker';
};

const getSubscription = websocket => {
	if (!websocket) return null;
	const mode = websocket.subscribe?.mode || 'perTicker';
	const cap = websocket.policy?.maxSubscriptionsPerConnection;
	const tickers = Array.isArray(websocket.tickers) ? websocket.tickers.length : 0;
	const shards = cap && tickers ? Math.max(1, Math.ceil(tickers / cap)) : 1;
	return { mode, shards };
};

const getSamplerCoverage = websocket =>
	(websocket?.tickers || []).filter(ticker => SAMPLER_TICKERS.has(ticker)).length;

const getTickerRestEndpoint = market =>
	market &&
	market.com &&
	market.com.api &&
	market.com.api.rest &&
	market.com.api.rest.base &&
	market.com.api.rest.tickerPath
		? market.com.api.rest.base.concat(market.com.api.rest.tickerPath)
		: null;

const toMarketDto = market => ({
	name: market.name,
	website: market.website,
	tickers: {
		rest: [],
		websocket: getWebsocketTickers(market),
	},
	tickerRestEndpoint: getTickerRestEndpoint(market),
	feed: getFeedType(market?.com?.api?.websocket),
	subscription: getSubscription(market?.com?.api?.websocket),
	samplerCoverage: getSamplerCoverage(market?.com?.api?.websocket),
	type: market.type,
	...(market.referenceOnly && { referenceOnly: true }),
});

exports.toMarketsDto = markets => {
	const marketsDto = [];
	markets.forEach(market => {
		marketsDto.push(toMarketDto(market));
	});
	return marketsDto;
};
