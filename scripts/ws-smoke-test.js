const { format } = require('node:util');
const config = require('../config/exchangeWebsocketPolicies.json');
const { resolvePolicy } = require('../service/wsPolicy');

const outputLine = value => process.stdout.write(`${value}\n`);

const parseArgs = args => {
	const result = {
		run: false,
		markets: [],
		tickers: ['BTC-USDT', 'ETH-USDT', 'SOL-USDT'],
		seconds: 12,
	};
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === '--run') result.run = true;
		else if (['--market', '--tickers', '--seconds'].includes(arg)) {
			const value = args[index + 1];
			if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
			if (arg === '--market') result.markets.push(value);
			if (arg === '--tickers') {
				const tickers = value.split(',').map(ticker => ticker.trim().toUpperCase());
				if (tickers.some(ticker => !/^[A-Z0-9]+-[A-Z0-9]+$/.test(ticker)))
					throw new Error('Invalid ticker list');
				result.tickers = [...new Set(tickers)];
			}
			if (arg === '--seconds') {
				result.seconds = Number(value);
				if (!Number.isInteger(result.seconds) || result.seconds < 5 || result.seconds > 60)
					throw new Error('--seconds must be an integer from 5 to 60');
			}
			index += 1;
		} else throw new Error(`Unknown argument: ${arg}`);
	}
	if (!result.markets.length) result.markets = Object.keys(config.markets);
	result.markets = [...new Set(result.markets)];
	return result;
};

const maxFramesPerSecond = frames => {
	const times = frames.map(frame => frame.time).sort((a, b) => a - b);
	let start = 0;
	let maximum = 0;
	times.forEach((time, index) => {
		while (times[start] <= time - 1000) start += 1;
		maximum = Math.max(maximum, index - start + 1);
	});
	return maximum;
};
const printPlan = options =>
	[
		'WebSocket smoke test: DRY RUN (no connections)',
		`Markets: ${options.markets.join(', ')}`,
		`Tickers: ${options.tickers.join(', ')}`,
		`Duration: ${options.seconds}s per market; 1s between markets`,
		'Add --run to connect to the configured database and exchanges.',
	].join('\n');
const summary = results =>
	[
		'Summary:',
		'Market | Connected | Sent | Max/s | Inbound | Two-sided',
		...results.map(
			result =>
				`${result.name} | ${result.connected ? 'yes' : 'no'} | ${
					result.frames.length
				} | ${maxFramesPerSecond(result.frames)} | ${result.inbound} | ${
					result.quotes.filter(quote => quote.twoSided).length
				}/${result.quotes.length}${result.reason ? ` | ${result.reason}` : ''}`
		),
	].join('\n');
const block = result =>
	[
		`${result.name}: connected=${result.connected ? 'yes' : 'no'} state=${
			result.state || 'closed'
		} sent=${result.frames.length} max/s=${maxFramesPerSecond(result.frames)} inbound=${
			result.inbound
		}${result.reason ? ` reason=${result.reason}` : ''}`,
		...result.frames.map(frame => `  sent ${frame.time}: ${frame.payload}`),
		...result.quotes.map(
			quote =>
				`  ${quote.ticker}: two-sided=${quote.twoSided ? 'yes' : 'no'} bid=${
					quote.bid ?? '-'
				} ask=${quote.ask ?? '-'} bidSz=${quote.bidSize ?? '-'} askSz=${quote.askSize ?? '-'} last=${quote.last ?? '-'} ageMs=${quote.ageMs ?? '-'}`
		),
		...result.nonQuotes.map(frame => `  inbound: ${frame}`),
		...result.events.map(event => `  ${event}`),
	].join('\n');
const truncate = value => String(value).slice(0, 300);
const blankResult = (name, tickers, reason) => ({
	name,
	connected: false,
	state: 'closed',
	frames: [],
	inbound: 0,
	nonQuotes: [],
	events: [],
	quotes: tickers.map(ticker => ({
		ticker,
		bid: null,
		ask: null,
		last: null,
		ageMs: null,
		twoSided: false,
	})),
	reason,
});
const quoteFrame = (market, tickers, frame, runtime) =>
	['pathToPrice', 'pathToBidPrice', 'pathToAskPrice'].some(key =>
		tickers.some(ticker => {
			const path = market.com.api.websocket[key];
			if (!path?.length) return false;
			try {
				const value = runtime.responseHandler.extractNumberFromTarget(path, frame, {
					marketTickerName: runtime.marketHelper.getMarketPairCurrency(
						market,
						'websocket',
						ticker
					),
					valueType: 'number',
				});
				return typeof value === 'number' && Number.isFinite(value) && value > 0;
			} catch (error) {
				return false;
			}
		})
	);
const loadRuntime = (load = module.require.bind(module)) => {
	load('dotenv').config();
	const mongoose = load('mongoose');
	mongoose.set('autoIndex', false);
	mongoose.set('autoCreate', false);
	return {
		mongoose,
		Market: load('../model/Market'),
		manager: load('../marketsDBmanager'),
		client: load('../marketWebSocketClient'),
		logger: load('../logger'),
		websocket: load('websocket'),
		marketHelper: load('../marketHelper'),
		responseHandler: load('../marketApiResponseHandler'),
	};
};

const runSmoke = async (options, runtime, { output = outputLine, now = Date.now, wait } = {}) => {
	const { mongoose, Market, manager, client, logger, websocket } = runtime;
	const logs = console;
	let current = null;
	let interrupted = false;
	let wake = null;
	let shutdownPromise;
	const shutdown = () => {
		if (!shutdownPromise)
			shutdownPromise = (async () => {
				try {
					await client.close({ allMarkets: true });
				} finally {
					await mongoose.disconnect();
				}
			})();
		return shutdownPromise;
	};
	const sleep =
		wait ||
		(ms =>
			new Promise(resolve => {
				if (interrupted) {
					resolve();
					return;
				}
				const timer = setTimeout(() => {
					wake = null;
					resolve();
				}, ms);
				wake = () => {
					clearTimeout(timer);
					wake = null;
					resolve();
				};
			}));
	const onSignal = () => {
		interrupted = true;
		if (wake) wake();
		shutdown().catch(() => {});
	};
	const connectionPrototype = websocket.connection.prototype;
	const clientPrototype = websocket.client.prototype;
	const original = {
		sendUTF: connectionPrototype.sendUTF,
		sendBytes: connectionPrototype.sendBytes,
		connect: clientPrototype.connect,
		logger: logger.logDataByHost,
		log: logs.log,
	};
	const results = [];
	process.on('SIGINT', onSignal);
	try {
		if (!process.env.MONGO_DB_URI) throw new Error('MONGO_DB_URI is required');
		try {
			await mongoose.connect(process.env.MONGO_DB_URI, {
				serverSelectionTimeoutMS: 5000,
				autoIndex: false,
				autoCreate: false,
			});
		} catch (error) {
			if (interrupted) return results;
			throw new Error('MongoDB connection failed');
		}
		output(`Database: ${mongoose.connection.name}`);
		if (interrupted) return results;
		const markets = await Market.find({});
		if (interrupted) return results;
		manager.setMarketsFromDB(markets);
		['sendUTF', 'sendBytes'].forEach(method => {
			connectionPrototype[method] = function send(payload, ...args) {
				const result = original[method].call(this, payload, ...args);
				if (current)
					current.frames.push({
						time: now(),
						payload: truncate(
							Buffer.isBuffer(payload) ? payload.toString('utf8') : payload
						),
					});
				return result;
			};
		});
		clientPrototype.connect = function connect(...args) {
			if (current?.attempted) {
				current.events.push('Reconnect suppressed');
				return undefined;
			}
			if (current) {
				current.attempted = true;
				const observed = current;
				this.once('connect', socket => {
					socket.once('close', (code, reason) =>
						observed.events.push(truncate(`Connection Closed: ${code} ${reason || ''}`))
					);
				});
			}
			return original.connect.apply(this, args);
		};
		logger.logDataByHost = (host, frame) => {
			if (!current || host !== current.host) return;
			current.inbound += 1;
			if (
				current.nonQuotes.length < 3 &&
				!quoteFrame(current.market, options.tickers, frame, runtime)
			)
				current.nonQuotes.push(truncate(JSON.stringify(frame)));
		};
		logs.log = (...args) => {
			const line = format(...args);
			if (current && /Connection Closed|connectFailed/i.test(line))
				current.events.push(
					truncate(line.split(process.env.MONGO_DB_URI).join('[redacted]'))
				);
		};
		await options.markets.reduce(
			(previous, name) =>
				previous.then(async () => {
					if (interrupted) return;
					await client.close({ allMarkets: true });
					if (interrupted) return;
					const market = markets.find(item => item.name === name);
					let reason;
					let policy;
					if (!market?.com?.api?.websocket) reason = 'market or websocket missing';
					else {
						try {
							policy = resolvePolicy(market.com.api.websocket);
							if (
								policy.maxSubscriptionsPerConnection !== null &&
								policy.maxSubscriptionsPerConnection < options.tickers.length
							)
								reason = 'requested tickers require multiple connections';
							if (
								policy.subscribe.mode === 'replaceAll' &&
								policy.subscribe.maxItemsPerRequest !== null &&
								policy.subscribe.maxItemsPerRequest < options.tickers.length
							)
								reason = 'requested tickers require multiple connections';
						} catch (error) {
							reason = `invalid policy: ${error.message}`;
						}
					}
					current = {
						...blankResult(name, options.tickers, reason),
						market,
						host: market?.com?.api?.websocket?.host,
					};
					if (!reason) {
						await client.connectAndSend([market], options.tickers);
						await sleep(options.seconds * 1000);
						const status = client.getWebSocketConnections()[current.host];
						current.connected = !!status?.connected;
						current.state = status?.state || 'closed';
						const prices =
							client.getAllMarketTickerStream()[current.host]?.data?.tickerPrices ||
							{};
						current.quotes = options.tickers.map(ticker => {
							const quote = prices[ticker] || {};
							const { bid = null, ask = null, bidSize = null, askSize = null, last = null, timestamp } = quote;
							const ageMs =
								timestamp == null ? null : now() - new Date(timestamp).getTime();
							const twoSided =
								typeof bid === 'number' &&
								Number.isFinite(bid) &&
								bid > 0 &&
								typeof ask === 'number' &&
								Number.isFinite(ask) &&
								ask > 0;
							return { ticker, bid, ask, bidSize, askSize, last, ageMs, twoSided };
						});
					}
					await client.close({ allMarkets: true });
					await sleep(1000);
					results.push(current);
					output(block(current));
					current = null;
				}),
			Promise.resolve()
		);
		output(summary(results));
		return results;
	} catch (error) {
		if (!interrupted) throw error;
		return results;
	} finally {
		try {
			await shutdown();
		} finally {
			connectionPrototype.sendUTF = original.sendUTF;
			connectionPrototype.sendBytes = original.sendBytes;
			clientPrototype.connect = original.connect;
			logger.logDataByHost = original.logger;
			logs.log = original.log;
			process.removeListener('SIGINT', onSignal);
		}
	}
};
const main = async (
	args = process.argv.slice(2),
	{ output = outputLine, runtime = loadRuntime } = {}
) => {
	const options = parseArgs(args);
	if (!options.run) {
		output(printPlan(options));
		return;
	}
	await runSmoke(options, runtime(), { output });
};

if (require.main === module)
	main().catch(error => {
		const uri = process.env.MONGO_DB_URI;
		process.stderr.write(
			`${uri ? error.message.split(uri).join('[redacted]') : error.message}\n`
		);
		process.exitCode = 1;
	});

module.exports = { parseArgs, maxFramesPerSecond, printPlan, summary, loadRuntime, runSmoke, main };
