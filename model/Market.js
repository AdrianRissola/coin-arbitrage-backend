const mongoose = require('mongoose');

const { model } = mongoose;

// TODO: refactor to simplify adding new tickers
const availableTickersToMarketTickersSchema = new mongoose.Schema({
	'BTC-USD': String,
	'BTC-USDT': String,
	'ETH-USD': String,
	'ETH-USDT': String,
	'ETH-BTC': String,
	'ADA-USDT': String,
	'LTC-USDT': String,
	'XRP-USDT': String,
	'SOL-USDT': String,
	'DOGE-USDT': String,
	'TRX-USDT': String,
	'DOT-BTC': String,
	'ADA-BTC': String,
	'LTC-BTC': String,
	'XRP-BTC': String,
	'DOGE-BTC': String,
	'SOL-BTC': String,
	'TRX-BTC': String,
	'MATIC-USDT': String,
	'MATIC-BTC': String,
	'UNI-USDT': String,
	'UNI-BTC': String,
	'XMR-USDT': String,
	'XMR-BTC': String,
	'XLM-USDT': String,
	'XLM-BTC': String,
	'EOS-USDT': String,
	'EOS-BTC': String,
	'MIOTA-USDT': String,
	'MIOTA-BTC': String,
	'BTC-ARS': String,
	'ETH-ARS': String,
	'ZEC-USDT': String,
	'ZEC-BTC': String,
});

const appSymbolToMarketSymbolSchema = new mongoose.Schema({
	symbol: String,
	marketSymbol: String,
});

const tickerPatternSchema = new mongoose.Schema({
	baseCurrencyPrefix: String,
	baseCurrencyCaseFunction: String,
	quoteCurrencyCaseFunction: String,
	separator: String,
	longSymbolSeparator: String,
	longSymbolMinLength: Number,
	currencies: [appSymbolToMarketSymbolSchema],
	quoteCurrencyFirst: Boolean,
});

const pairCurrencySchema = new mongoose.Schema({
	base: String,
	quote: String,
});

const wsReplySchema = new mongoose.Schema(
	{ matchPath: [], matchValue: String, template: String, echoPath: [] },
	{ _id: false }
);

const wsHeartbeatSchema = new mongoose.Schema(
	{
		message: String,
		intervalSeconds: Number,
		onlyWhenIdle: Boolean,
		sendFunction: String,
		reply: wsReplySchema,
	},
	{ _id: false }
);

const wsSubscribeSchema = new mongoose.Schema(
	{
		mode: String,
		batchRequest: String,
		item: String,
		separator: String,
		maxItemsPerRequest: Number,
		maxBytesPerRequest: Number,
	},
	{ _id: false }
);

const wsReconnectSchema = new mongoose.Schema(
	{
		baseDelayMs: Number,
		factor: Number,
		maxDelayMs: Number,
		jitterRatio: Number,
		stableAfterMs: Number,
		rateLimitCooldownMs: Number,
	},
	{ _id: false }
);

const wsPolicySchema = new mongoose.Schema(
	{
		maxMessagesPerSecond: Number,
		maxMessagesPerMinute: Number,
		maxRequestsPerHour: Number,
		postConnectDelayMs: Number,
		minConnectIntervalMs: Number,
		coalesceMs: Number,
		maxSubscriptionsPerConnection: Number,
		subscribe: wsSubscribeSchema,
		heartbeat: wsHeartbeatSchema,
		reconnect: wsReconnectSchema,
	},
	{ _id: false }
);

const connectAuthSchema = new mongoose.Schema(
	{
		request: new mongoose.Schema({ method: String, url: String }, { _id: false }),
		tokenPath: [],
		timeoutMs: Number,
	},
	{ _id: false }
);

const websocketSchema = new mongoose.Schema({
	host: String,
	url: String,
	connectAuth: connectAuthSchema,
	compression: String,
	tickerRequest: String,
	unsubscribeTickerRequest: String,
	pairCurrencies: [pairCurrencySchema],
	tickers: [],
	tickerPattern: tickerPatternSchema,
	pathToPrice: [],
	pathToBidPrice: [],
	pathToAskPrice: [],
	pathToBidSize: [],
	pathToAskSize: [],
	pathToTimestamp: [],
	quoteTtlMs: Number,
	quoteSemantics: String,
	feed: mongoose.Schema.Types.Mixed,
	pathToSubscriptionId: [],
	pathToTicker: [],
	pathToTickerAlternates: [],
	tickerTextPattern: String,
	tickerKeyIndex: Number,
	pingFrequencyInSeconds: Number,
	protobuf: Boolean,
	isAvailablePairCurrencyFn: mongoose.Schema.Types.Mixed,
	sendFunction: String,
	policy: wsPolicySchema,
});

const restSchema = new mongoose.Schema({
	base: String,
	tickerPattern: tickerPatternSchema,
	tickerPath: String,
	pathToPrice: [],
	pathToBidPrice: [],
	pathToAskPrice: [],
	pathToBidSize: [],
	pathToAskSize: [],
	pathToTimestamp: [],
	quoteTtlMs: Number,
	tickers: [],
});

const apiSchema = new mongoose.Schema({
	rest: restSchema,
	websocket: websocketSchema,
});

const comSchema = new mongoose.Schema({
	api: apiSchema,
});

const marketSchema = new mongoose.Schema({
	name: String,
	enabled: Boolean,
	referenceOnly: Boolean,
	website: String,
	type: String,
	availableTickersToMarketTickers: availableTickersToMarketTickersSchema,
	com: comSchema,
});

const Market = model('Market', marketSchema);

module.exports = Market;
