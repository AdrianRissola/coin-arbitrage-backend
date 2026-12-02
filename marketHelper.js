const MAX_CACHED_LOOKUPS = 4096;
const lookupCaches = new WeakMap();

const getLookupCache = market => {
	let cache = lookupCaches.get(market);
	if (!cache) {
		cache = { appTicker: new Map(), marketPairCurrency: new Map(), availabilityFn: undefined };
		lookupCaches.set(market, cache);
	}
	return cache;
};

const cachedLookup = (map, key, compute) => {
	if (map.has(key)) return map.get(key);
	if (map.size >= MAX_CACHED_LOOKUPS) map.clear();
	const value = compute();
	map.set(key, value);
	return value;
};

const reversePairCurrency = (pairCurrency, isQuoteCurrencyFirst) =>
	isQuoteCurrencyFirst ? pairCurrency.split('-').reverse().join('-') : pairCurrency;

const getAppTicker = (market, api, marketTickerInfo) => {
	const { tickerTextPattern } = market.com.api[api];
	let marketTicker = tickerTextPattern
		? marketTickerInfo.replace(tickerTextPattern.replace('${ticker}', ''), '')
		: marketTickerInfo;

	const isQuoteCurrencyFirst = market.com.api[api].tickerPattern.quoteCurrencyFirst;
	marketTicker = reversePairCurrency(marketTicker, isQuoteCurrencyFirst);

	let pair = null;
	if (market.com.api[api].tickerPattern.separator) {
		pair = marketTicker.replace(market.com.api[api].tickerPattern.separator, '-');
		pair = pair.replace(market.com.api[api].tickerPattern.prefix, '');
		const [base, quote] = pair.split('-');
		const baseSymbol = market.com.api[api].tickerPattern.currencies.filter(
			c => c.marketSymbol === base
		)[0]?.symbol;
		const quoteSymbol = market.com.api[api].tickerPattern.currencies.filter(
			c => c.marketSymbol === quote
		)[0]?.symbol;
		pair = baseSymbol ? pair.replace(base, baseSymbol) : pair;
		pair = quoteSymbol ? pair.replace(quote, quoteSymbol) : pair;
	} else {
		let marketTickerUpperCase = marketTicker.toUpperCase();
		const currency = market.com.api[api].tickerPattern.currencies.filter(c =>
			marketTickerUpperCase.includes(c.marketSymbol.toUpperCase())
		)[0];
		if (currency)
			marketTickerUpperCase = marketTickerUpperCase.replace(
				currency.marketSymbol.toUpperCase(),
				currency.symbol
			);
		marketTickerUpperCase = marketTickerUpperCase.replace(
			market.com.api[api].tickerPattern.prefix,
			''
		);
		[pair] = market.com.api[api].tickers.filter(
			t => t.replace('-', '') === marketTickerUpperCase
		);
	}
	return pair;
};

exports.getAppTicker = (market, api, marketTickerInfo) =>
	cachedLookup(getLookupCache(market).appTicker, `${api}|${marketTickerInfo}`, () =>
		getAppTicker(market, api, marketTickerInfo)
	);

const getMarketPairCurrency = (market, api, pairCurrency) => {
	const isQuoteCurrencyFirst = market.com.api[api].tickerPattern.quoteCurrencyFirst;
	const fixedPairCurrency = reversePairCurrency(pairCurrency, isQuoteCurrencyFirst);
	let [base, quote] = fixedPairCurrency.split('-');
	const baseMarketSymbol = market.com.api[api].tickerPattern.currencies?.filter(
		currency => currency.symbol === base
	)[0]?.marketSymbol;

	const quoteMarketSymbol = market.com.api[api].tickerPattern.currencies?.filter(
		currency => currency.symbol === quote
	)[0]?.marketSymbol;

	base = baseMarketSymbol || base[market.com.api[api].tickerPattern.baseCurrencyCaseFunction]();
	quote =
		quoteMarketSymbol || quote[market.com.api[api].tickerPattern.quoteCurrencyCaseFunction]();
	const pattern = market.com.api[api].tickerPattern;
	const useLongSymbolSeparator =
		pattern.longSymbolSeparator &&
		(base.length >= pattern.longSymbolMinLength ||
			quote.length >= pattern.longSymbolMinLength);
	base = pattern.prefix ? pattern.prefix.concat(base) : base;
	return base.concat(useLongSymbolSeparator ? pattern.longSymbolSeparator : pattern.separator).concat(quote);
};

exports.getMarketPairCurrency = (market, api, pairCurrency) =>
	cachedLookup(getLookupCache(market).marketPairCurrency, `${api}|${pairCurrency}`, () =>
		getMarketPairCurrency(market, api, pairCurrency)
	);

const getAvailabilityFn = market => {
	const cache = getLookupCache(market);
	if (cache.availabilityFn === undefined) {
		const code =
			market.com.api.websocket.isAvailablePairCurrencyFn &&
			market.com.api.websocket.isAvailablePairCurrencyFn.code;
		// eslint-disable-next-line no-eval
		cache.availabilityFn = code ? eval(`(${code})`) : null;
	}
	return cache.availabilityFn;
};

const reportUnavailablePair = market => {
	const cache = getLookupCache(market);
	if (!cache.availabilityRejects) cache.availabilityRejects = { count: 0, lastLoggedAt: 0 };
	const rejects = cache.availabilityRejects;
	rejects.count += 1;
	const now = Date.now();
	if (now - rejects.lastLoggedAt >= 60000) {
		console.log(
			`Pair currency from ${market.name} is not available ` +
				`(${rejects.count} frame(s) rejected in the last minute)`
		);
		rejects.count = 0;
		rejects.lastLoggedAt = now;
	}
};

exports.isAvailablePairCurrencyByMarket = (parsedMessage, market) => {
	let isAvailablePairCurrencyByMarket = true;

	const isAvailablePairCurrencyFn = getAvailabilityFn(market);
	if (isAvailablePairCurrencyFn) {
		isAvailablePairCurrencyByMarket = isAvailablePairCurrencyFn(parsedMessage);
		if (!isAvailablePairCurrencyByMarket) {
			reportUnavailablePair(market);
			throw new Error(`Error: Pair currency from ${market.name} is not available`);
		}
	}

	return isAvailablePairCurrencyByMarket;
};
