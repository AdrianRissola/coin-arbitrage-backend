const Market = require('../../../model/Market');
const { connection, deliver, exchangeMarket, loadExchange } = require('../support/ws-runtime.cjs');

test('a hydrated protobuf flag selects the binary decoder in the real client', async () => {
	jest.useFakeTimers({ now: 1700000000000, doNotFake: ['performance', 'nextTick'] });
	jest.spyOn(console, 'log').mockImplementation(() => {});
	const decode = jest.fn(() => ({ symbol: 'BTC-USDT', bid: 10, ask: 11 }));
	jest.doMock('../../../protobufDecoder', () => ({ decodeAggreBookTicker: decode }));
	const context = loadExchange();
	const market = Market.hydrate(exchangeMarket('Alpha', { protobuf: true }));
	try {
		expect(market.com.api.websocket.protobuf).toBe(true);
		context.manager.setMarketsFromDB([market]);
		await context.module.connectAndSend([market], ['BTC-USDT']);
		const socket = connection('alpha.invalid');
		context.clients[0].emit('connect', socket);
		await deliver(socket, 'not json', 'binary');
		expect(decode).toHaveBeenCalledWith(Buffer.from('not json'));
		expect(
			context.module.getAllMarketTickerStream()['alpha.invalid'].data.tickerPrices['BTC-USDT']
		).toMatchObject({ bid: 10, ask: 11 });
	} finally {
		await context.module.close({ allMarkets: true });
		expect(jest.getTimerCount()).toBe(0);
		jest.useRealTimers();
		jest.dontMock('../../../protobufDecoder');
	}
});

test('a protobuf decode failure is dropped without rejecting', async () => {
	jest.useFakeTimers({ now: 1700000000000, doNotFake: ['performance', 'nextTick'] });
	const log = jest.spyOn(console, 'log').mockImplementation(() => {});
	const decode = jest.fn(() => {
		throw new Error('invalid protobuf');
	});
	jest.doMock('../../../protobufDecoder', () => ({ decodeAggreBookTicker: decode }));
	const context = loadExchange();
	const market = Market.hydrate(exchangeMarket('Alpha', { protobuf: true }));
	try {
		context.manager.setMarketsFromDB([market]);
		await context.module.connectAndSend([market], ['BTC-USDT']);
		const socket = connection('alpha.invalid');
		context.clients[0].emit('connect', socket);
		log.mockClear();
		await expect(deliver(socket, 'bad bytes', 'binary')).resolves.toBeUndefined();
		expect(decode).toHaveBeenCalledWith(Buffer.from('bad bytes'));
		expect(context.module.getAllMarketTickerStream()).toEqual({});
		expect(log).toHaveBeenCalledWith(
			'Dropped 1 unparseable frame(s) from alpha.invalid: invalid protobuf'
		);
	} finally {
		await context.module.close({ allMarkets: true });
		expect(jest.getTimerCount()).toBe(0);
		jest.useRealTimers();
		jest.dontMock('../../../protobufDecoder');
	}
});
