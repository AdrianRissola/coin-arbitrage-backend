const { isBookDriven } = require('./quotePolicy');

const isPrice = price => typeof price === 'number' && Number.isFinite(price) && price > 0;
const isTime = value => typeof value === 'number' && Number.isFinite(value);

const computeSpreads = (quotes, { maxSkewMs, now } = {}) => {
	const list = Array.isArray(quotes) ? quotes : [];
	const buyers = list.filter(quote => isPrice(quote.ask));
	const sellers = list.filter(quote => isPrice(quote.bid));
	const spreads = [];
	buyers.forEach(buy => {
		sellers.forEach(sell => {
			if (buy.platform === sell.platform) return;
			if (buy.referenceOnly || sell.referenceOnly) return;
			const timed = isTime(buy.timestamp) && isTime(sell.timestamp);
			const skewMs = timed ? Math.abs(buy.timestamp - sell.timestamp) : null;
			const skewMeaningful = !isBookDriven(buy) && !isBookDriven(sell);
			const ageMs =
				timed && isTime(now)
					? Math.max(0, now - Math.min(buy.timestamp, sell.timestamp))
					: null;
			spreads.push({
				ticker: buy.ticker,
				buyMarket: buy.platform,
				sellMarket: sell.platform,
				buyAsk: buy.ask,
				sellBid: sell.bid,
				buyAskSize: buy.askSize ?? null,
				sellBidSize: sell.bidSize ?? null,
				grossPct: (100 * (sell.bid - buy.ask)) / buy.ask,
				skewMs,
				ageMs,
				evaluable:
					!isTime(maxSkewMs) || !skewMeaningful || skewMs === null || skewMs <= maxSkewMs,
			});
		});
	});
	return spreads;
};

module.exports = { computeSpreads, isPrice };
