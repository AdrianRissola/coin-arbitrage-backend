const Market = require('./model/Market');
const marketHelper = require('./marketHelper');

let marketsFromDB = null;
let availableTickers = null;
let availableCurrencies = null;

exports.setMarketsFromDB = markets => {
	marketsFromDB =
		markets &&
		markets
			.filter(market => !market || market.enabled !== false)
			.map(market => (market && market.toObject ? market.toObject() : market));
};

const getMarketByName = name => {
	let marketFound = null;
	for (let i = 0; i < marketsFromDB.length; i += 1) {
		if (marketsFromDB[i].name.toUpperCase() === name.toUpperCase()) {
			marketFound = marketsFromDB[i];
			break;
		}
	}
	return marketFound;
};

const supports = (market, api) => {
	let result = false;
	if (api === 'rest')
		result =
			market.com &&
			market.com.api &&
			market.com.api.rest &&
			market.com.api.rest.base &&
			market.com.api.rest.tickerPath &&
			market.com.api.rest.pathToPrice;
	if (api === 'websocket') {
		const websocket = market?.com?.api?.websocket;
		const implicit = websocket?.policy?.subscribe?.mode === 'implicit';
		result =
			websocket &&
			websocket.host &&
			websocket.url &&
			(websocket.tickerRequest || implicit) &&
			(websocket.pathToPrice || websocket.feed);
	}
	return result;
};

exports.getMarketsByNames = async (names, api) => {
	const markets = [];
	for (let i = 0; i < names.length; i += 1) {
		const foundMarket = getMarketByName(names[i]);
		if (foundMarket && (supports(foundMarket, api) || !api)) markets.push(foundMarket);
	}
	return markets;
};

exports.getMarketByWebsocketHost = websocketHost => {
	let marketFound = null;
	for (let i = 0; i < marketsFromDB.length; i += 1) {
		if (
			marketsFromDB[i].com.api.websocket &&
			marketsFromDB[i].com.api.websocket.host &&
			marketsFromDB[i].com.api.websocket.host.toUpperCase() === websocketHost.toUpperCase()
		) {
			marketFound = marketsFromDB[i];
			break;
		}
	}
	return marketFound;
};

exports.getWebsocketHosts = (marketsNames, ticker) => {
	const markets = this.getMarketsWithWebsocket(
		typeof ticker === 'string' ? [ticker] : ticker,
		marketsNames
	);

	const websocketHosts = [];
	markets.forEach(market => {
		websocketHosts.push(market.com.api.websocket.host);
	});

	return websocketHosts;
};

exports.getMarketByName = name => {
	let markets = null;
	if (!marketsFromDB) {
		Market.find({}).then(result => {
			console.log('no markets from db, reloaded:', result.length);
			// mongoose.connection.close
			markets = getMarketByName(name);
		});
	} else {
		markets = getMarketByName(name);
	}
	return markets;
};

exports.loadMarketsFromDB = async () => {
	await Market.find({}).then(result => {
		this.setMarketsFromDB(result);
		console.log('markets reloaded from db:', result.length);
		// mongoose.connection.close
		return result;
	});
};

exports.getMarketTickerName = (marketName, ticker) => {
	const market = getMarketByName(marketName);
	if (!market.com.api.rest.tickers.includes(ticker.toUpperCase())) return undefined;
	return marketHelper.getMarketPairCurrency(market, 'rest', ticker.toUpperCase());
};

exports.getAllMarkets = api => marketsFromDB.filter(market => supports(market, api) || !api);

exports.getAllMarketsByTicker = ticker => {
	const markets = marketsFromDB.filter(
		market =>
			market.com.api.rest &&
			market.com.api.rest.tickers &&
			market.com.api.rest.tickers.includes(ticker.toUpperCase())
	);
	console.log('getAllMarketsByTicker', ticker, markets.map(market => market.name));
	return markets;
};

exports.setAvailableTickers = tickers => {
	availableTickers = tickers;
};

exports.setAvailableCurrencies = currencies => {
	availableCurrencies = currencies;
};

exports.getAvailableCurrencies = () => availableCurrencies;

exports.getAvailableCurrenciesByType = type =>
	availableCurrencies.filter(currency => currency[type]);

exports.getAllAvailableTickers = () => {
	const pairCurrencies = [];
	availableCurrencies?.forEach(ac => {
		availableCurrencies.forEach(ac2 => {
			const pairCurrencyName = ac.symbol.concat('-').concat(ac2.symbol);
			if (
				ac.symbol !== ac2.symbol &&
				ac.base &&
				ac2.quote &&
				!pairCurrencies.some(pc => pc.name === pairCurrencyName)
			) {
				const pairCurrency = {
					name: ac.symbol.concat('-').concat(ac2.symbol),
					description: ac.name.concat(' - ').concat(ac2.name),
				};
				pairCurrencies.push(pairCurrency);
			}
		});
	});
	pairCurrencies.sort();
	return pairCurrencies;
};

exports.getAllAvailableTickersByCurrency = currency => {
	const pairCurrencies = [];
	availableCurrencies.forEach(ac => {
		const pairCurrencyName = ac.symbol.concat('-').concat(currency.symbol);
		if (ac.symbol !== currency.symbol) {
			if (
				ac.base &&
				currency.quote &&
				!pairCurrencies.some(pc => pc.name === pairCurrencyName)
			) {
				const pairCurrency = {
					name: ac.symbol.concat('-').concat(currency.symbol),
					description: ac.name.concat(' - ').concat(currency.name),
				};
				pairCurrencies.push(pairCurrency);
			}
			if (
				ac.quote &&
				currency.base &&
				!pairCurrencies.some(pc => pc.name === pairCurrencyName)
			) {
				const pairCurrency = {
					name: currency.symbol.concat('-').concat(ac.symbol),
					description: currency.name.concat(' - ').concat(ac.name),
				};
				pairCurrencies.push(pairCurrency);
			}
		}
	});
	return pairCurrencies.sort();
};

exports.getAllAvailableTickersByApi = api =>
	availableTickers ? availableTickers.filter(at => at[api]) : null;

exports.getAllAvailableTickerNamesByApi = api => {
	const tickerNames = [];
	if (availableTickers) {
		availableTickers.forEach(at => {
			if (at[api]) tickerNames.push(at.name);
		});
	}
	return tickerNames;
};

const hasAtLeastOneTicker = (market, api, tickers) =>
	tickers.some(ticker => market.com.api[api].tickers.includes(ticker.toUpperCase()));

const hasWebsocket = (market, tickers) =>
	!!(
		market?.com?.api?.websocket &&
		market.com.api.websocket.tickers &&
		hasAtLeastOneTicker(market, 'websocket', tickers) &&
		market.com.api.websocket.host &&
		market.com.api.websocket.url &&
		(market.com.api.websocket.tickerRequest ||
			market.com.api.websocket.policy?.subscribe?.mode === 'implicit')
	);

exports.getMarketsWithWebsocket = (tickers, marketNames) => {
	let marketsWithWebsockets = null;
	if (marketsFromDB)
		marketsWithWebsockets = marketsFromDB.filter(market => {
			let marketNameFound = null;
			if (marketNames)
				marketNameFound = marketNames.find(
					marketName => marketName.toUpperCase() === market.name.toUpperCase()
				);
			return hasWebsocket(market, tickers) && (marketNameFound || !marketNames);
		});
	return marketsWithWebsockets;
};
