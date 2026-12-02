const marketWebSocketClient = require('../marketWebSocketClient');

exports.getFreshQuotes = (ticker, now = Date.now()) => {
	const stream = marketWebSocketClient.getAllMarketTickerStream();
	const marketPrices = [];
	if (stream) {
		Object.keys(stream).forEach(host => {
			if (stream[host].connected) {
				const stored = stream[host].data.tickerPrices[ticker.toUpperCase()];
				const quote = stored && typeof stored === 'object' ? stored : { price: stored };
				const ttl = stream[host].data.market.com?.api?.websocket?.quoteTtlMs;
				if (
					stored &&
					(quote.bid || quote.ask) &&
					(!ttl || !quote.timestamp || now - quote.timestamp <= ttl)
				)
					marketPrices.push({
						platform: stream[host].data.market.name,
						bid: quote.bid,
						ask: quote.ask,
						bidSize: quote.bidSize,
						askSize: quote.askSize,
						timestamp: quote.timestamp,
						ticker: ticker.toUpperCase(),
					});
			}
		});
	}
	return marketPrices;
};
