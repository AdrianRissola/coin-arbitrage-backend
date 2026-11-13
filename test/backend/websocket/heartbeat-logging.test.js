const { connection, deliver, exchangeMarket, loadExchange } = require('../support/ws-runtime.cjs');

test('parsed heartbeat replies are visible to the logging tap', async () => {
	jest.useFakeTimers({ now: 1700000000000, doNotFake: ['performance', 'nextTick'] });
	jest.spyOn(console, 'log').mockImplementation(() => {});
	const log = jest.fn();
	jest.doMock('../../../logger', () => ({ logDataByHost: log }));
	const context = loadExchange();
	const market = exchangeMarket('Alpha', {
		policy: {
			heartbeat: {
				reply: {
					matchPath: ['type'],
					matchValue: 'ping',
					template: 'pong',
					echoPath: ['id'],
				},
			},
		},
	});
	try {
		context.manager.setMarketsFromDB([market]);
		await context.module.connectAndSend([market], ['BTC-USDT']);
		const socket = connection('alpha.invalid');
		context.clients[0].emit('connect', socket);
		await deliver(socket, { type: 'ping', id: 1 });
		expect(log).toHaveBeenCalledWith('alpha.invalid', { type: 'ping', id: 1 });
		expect(socket.sent).toContain('pong');
	} finally {
		await context.module.close({ allMarkets: true });
		expect(jest.getTimerCount()).toBe(0);
		jest.useRealTimers();
		jest.dontMock('../../../logger');
	}
});
