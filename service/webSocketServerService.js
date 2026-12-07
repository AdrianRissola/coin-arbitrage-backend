const marketWebSocketClient = require('../marketWebSocketClient');
const dtoConverter = require('../dtoConverter');
const arbitrageService = require('./arbitrageService');
const quoteService = require('./quoteService');
const quotePolicy = require('./quotePolicy');

exports.streamAllMarketPrices = async ticker => {
	const marketTickersStream = marketWebSocketClient.getAllMarketTickerStream();
	const marketPricesStreamDto = dtoConverter.toMarketPricesStreamDto(marketTickersStream, ticker);
	const tickerToMarketPrices = {};
	tickerToMarketPrices[ticker.toUpperCase()] = marketPricesStreamDto;
	return tickerToMarketPrices;
};

const formatResponse = (arbitrages, ticker) => {
	const ticketToArbitrages = {};
	const arbitragesMap = {};
	arbitrages.forEach(arbit => {
		const marketName1 = arbit.transactions[0].market;
		const marketName2 = arbit.transactions[1].market;
		const marketNames =
			marketName1 < marketName2 ? [marketName1, marketName2] : [marketName2, marketName1];
		arbitragesMap[`${marketNames[0]}-${marketNames[1]}`] = arbit;
	});
	ticketToArbitrages[ticker.toUpperCase()] = arbitragesMap;
	return ticketToArbitrages;
};

const priceComparator = (buyAsk, sellBid) => buyAsk < sellBid;

exports.getMarketStatus = async () => {
	const websocketConnections = marketWebSocketClient.getWebSocketConnections();
	const connectedMarkets = [];
	const disconnectedMarkets = [];
	Object.keys(websocketConnections).forEach(host => {
		if (websocketConnections[host].connected) connectedMarkets.push(host);
		else disconnectedMarkets.push(`${host} - ${websocketConnections[host].closeDescription}`);
	});
	return { connectedMarkets, disconnectedMarkets };
};

const getAllArbitrages = async filters => {
	const allMarketTickersStream = marketWebSocketClient.getAllMarketTickerStream();
	let arbitrages = null;
	if (allMarketTickersStream) {
		const { minRecordPct, maxSkewMs, maxQuoteAgeMs } = quotePolicy.parseQuotePolicy();
		const now = Date.now();
		arbitrages = arbitrageService.calculateArbitrages(
			quoteService
				.getFreshQuotes(filters.ticker, now)
				.filter(quote => quotePolicy.isFresh(quote, now, maxQuoteAgeMs)),
			minRecordPct,
			filters.top,
			filters.formatResponse,
			priceComparator,
			{ maxSkewMs }
		);
	}
	return arbitrages;
};

exports.getMarketsChannelInfo = async () => this.getMarketStatus();

const getArbitrageByTicker = async ticker =>
	getAllArbitrages({ ticker, formatResponse });

exports.getArbitrageChannelInfo = async ticker => {
	const arbitrageChannelInfo = {};
	const arbitrages = await getArbitrageByTicker(ticker);
	arbitrageChannelInfo.ticker = ticker;
	arbitrageChannelInfo.channel = 'arbitrage';
	arbitrageChannelInfo.marketPrices = await this.streamAllMarketPrices(ticker);
	arbitrageChannelInfo.arbitrages = arbitrages;

	if (!arbitrages || (Array.isArray(arbitrages) && arbitrages.length === 0))
		arbitrageChannelInfo.message = `No arbitrage available for: ${ticker}`;
	return arbitrageChannelInfo;
};
