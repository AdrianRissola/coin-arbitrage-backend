const logHelper = require('../logHelper');
const { describeStaleness, isBookDriven } = require('./quotePolicy');

const isValidQuotePrice = price => typeof price === 'number' && Number.isFinite(price) && price > 0;
const isValidSize = size => typeof size === 'number' && Number.isFinite(size) && size > 0;
const buyPrice = marketPrice =>
	isValidQuotePrice(marketPrice.ask) ? marketPrice.ask : null;
const sellPrice = marketPrice =>
	isValidQuotePrice(marketPrice.bid) ? marketPrice.bid : null;
const percentage = (buyAsk, sellBid) => (100 * (sellBid - buyAsk)) / buyAsk;

const USD_LIKE_QUOTES = new Set(['USD', 'USDT', 'USDC', 'DAI', 'FDUSD', 'TUSD']);
const minRealizableUsd = () => {
	const value = Number(process.env.ARB_MIN_REALIZABLE_USD);
	return Number.isFinite(value) && value > 0 ? value : 100;
};
const buildLiquidity = (marketPriceI, marketPriceJ) => {
	const buyNotional = isValidSize(marketPriceI.askSize)
		? buyPrice(marketPriceI) * marketPriceI.askSize
		: null;
	const sellNotional = isValidSize(marketPriceJ.bidSize)
		? sellPrice(marketPriceJ) * marketPriceJ.bidSize
		: null;
	const notionals = [buyNotional, sellNotional].filter(value => value !== null);
	if (!notionals.length) return null;
	const minRealizable = Math.min(...notionals);
	const sizes = [marketPriceI.askSize, marketPriceJ.bidSize].filter(isValidSize);
	const maxQty = sizes.length ? Math.min(...sizes) : null;
	const inputNotional = maxQty !== null ? maxQty * buyPrice(marketPriceI) : null;
	const quote = String(marketPriceI.ticker || '').split('-')[1];
	const threshold = minRealizableUsd();
	return {
		minRealizable,
		...(maxQty !== null && { maxQty, inputNotional }),
		illiquid: USD_LIKE_QUOTES.has(quote)
			? minRealizable < threshold || (inputNotional !== null && inputNotional < threshold)
			: null,
	};
};

const isTime = value => typeof value === 'number' && Number.isFinite(value);
const buildSamplerReasons = (marketPriceI, marketPriceJ, profitPercentage, options) => {
	const { now, maxSkewMs, minRecordPct } = options;
	const reasons = [marketPriceI, marketPriceJ].reduce((found, marketPrice) => {
		const staleness = describeStaleness(marketPrice, now, options);
		return staleness
			? [...found, { type: 'stale', market: marketPrice.platform, ...staleness }]
			: found;
	}, []);
	const skewMeaningful = !isBookDriven(marketPriceI) && !isBookDriven(marketPriceJ);
	if (
		skewMeaningful &&
		isTime(maxSkewMs) &&
		isTime(marketPriceI.timestamp) &&
		isTime(marketPriceJ.timestamp)
	) {
		const skewMs = Math.abs(marketPriceI.timestamp - marketPriceJ.timestamp);
		if (skewMs > maxSkewMs) reasons.push({ type: 'skew', skewMs, limitMs: maxSkewMs });
	}
	if (isTime(minRecordPct) && profitPercentage < minRecordPct)
		reasons.push({ type: 'belowFloor', pct: profitPercentage, floorPct: minRecordPct });
	return reasons;
};

const buildArbitrage = (marketPriceI, marketPriceJ, options = {}) => {
	const liquidity = buildLiquidity(marketPriceI, marketPriceJ);
	const profitPercentage = percentage(buyPrice(marketPriceI), sellPrice(marketPriceJ));
	const reasons = buildSamplerReasons(marketPriceI, marketPriceJ, profitPercentage, options);
	return {
		transactions: [
			{
				type: 'BUY',
				market: marketPriceI.platform,
				pair: marketPriceI.ticker,
				price: buyPrice(marketPriceI),
			},
			{
				type: 'SELL',
				market: marketPriceJ.platform,
				pair: marketPriceJ.ticker,
				price: sellPrice(marketPriceJ),
			},
		],
		profitPerUnit: sellPrice(marketPriceJ) - buyPrice(marketPriceI),
		profitPercentage,
		...(liquidity && { liquidity }),
		...(reasons.length && { sampler: { recorded: false, reasons } }),
		date: new Date(),
	};
};

const priceComparator = (buyAsk, sellBid) => buyAsk < sellBid;

const calculateArbitrages = (
	marketPrices,
	minProfitPercentage,
	top,
	formatResponseCb,
	priceComparatorCb,
	options = {}
) => {
	const currentPriceComparator = priceComparatorCb || priceComparator;
	let arbitrages = null;
	const ticker = marketPrices && marketPrices[0] ? marketPrices[0].ticker : null;
	if (marketPrices && marketPrices.length > 1) {
		const sortedList = marketPrices.sort(
			(e1, e2) => (buyPrice(e1) ?? Infinity) - (buyPrice(e2) ?? Infinity)
		);
		const buyMarkets = sortedList.filter(marketPrice => buyPrice(marketPrice) !== null);
		const sellMarkets = sortedList.filter(marketPrice => sellPrice(marketPrice) !== null);

		arbitrages = [];
		if (top === 1) {
			let best = null;
			buyMarkets.forEach(buyMarket => {
				sellMarkets.forEach(sellMarket => {
					if (buyMarket.platform === sellMarket.platform) return;
					if (buyMarket.referenceOnly || sellMarket.referenceOnly) return;
					const buyAsk = buyPrice(buyMarket);
					const sellBid = sellPrice(sellMarket);
					const profit = sellBid - buyAsk;
					if (profit > 0 && (!best || profit > best.profitPerUnit))
						best = buildArbitrage(buyMarket, sellMarket, options);
				});
			});
			if (best) {
				arbitrages.push(best);
				logHelper.logArbitrage(arbitrages[0]);
			}
		} else {
			buyMarkets.forEach(buyMarket => {
				sellMarkets.forEach(sellMarket => {
					if (buyMarket.platform === sellMarket.platform) return;
					if (buyMarket.referenceOnly || sellMarket.referenceOnly) return;
					const buyAsk = buyPrice(buyMarket);
					const sellBid = sellPrice(sellMarket);
					if (sellBid <= buyAsk || !currentPriceComparator(buyAsk, sellBid)) return;
					const profitPercentage = percentage(buyAsk, sellBid);
					if (
						!minProfitPercentage || profitPercentage >= minProfitPercentage
					)
						arbitrages.push(buildArbitrage(buyMarket, sellMarket, options));
				});
			});
			arbitrages = arbitrages.sort(
				(e1, e2) =>
					Number(Boolean(e1.sampler)) - Number(Boolean(e2.sampler)) ||
					e2.profitPerUnit - e1.profitPerUnit
			);
		}
		if (top > 1) arbitrages = arbitrages.slice(0, top);
	}
	if (formatResponseCb && arbitrages) arbitrages = formatResponseCb(arbitrages, ticker);

	return arbitrages;
};

module.exports = { calculateArbitrages };
