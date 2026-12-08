const marketWebSocketClient = require('../marketWebSocketClient');

const collectQuotes = (ticker, now) => {
	const stream = marketWebSocketClient.getAllMarketTickerStream();
	const entries = [];
	if (stream) {
		Object.keys(stream).forEach(host => {
			if (stream[host].connected) {
				const stored = stream[host].data.tickerPrices[ticker.toUpperCase()];
				const quote = stored && typeof stored === 'object' ? stored : { price: stored };
				const ttlMs = stream[host].data.market.com?.api?.websocket?.quoteTtlMs;
				if (stored && (quote.bid || quote.ask))
					entries.push({
						ttlMs,
						expired: !!ttlMs && !!quote.timestamp && now - quote.timestamp > ttlMs,
						quote: {
							platform: stream[host].data.market.name,
							bid: quote.bid,
							ask: quote.ask,
							bidSize: quote.bidSize,
							askSize: quote.askSize,
							timestamp: quote.timestamp,
							ticker: ticker.toUpperCase(),
						},
					});
			}
		});
	}
	return entries;
};

exports.getFreshQuotes = (ticker, now = Date.now()) =>
	collectQuotes(ticker, now)
		.filter(entry => !entry.expired)
		.map(entry => entry.quote);

exports.getQuotes = (ticker, now = Date.now()) =>
	collectQuotes(ticker, now).map(entry => ({ ...entry.quote, ttlMs: entry.ttlMs }));
