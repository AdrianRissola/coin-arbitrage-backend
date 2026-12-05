const { once, EventEmitter } = require('node:events');
const { loadHttpApp } = require('./http-app.cjs');
const {
	captureTimers,
	connection,
	deliver,
	exchangeMarket,
	exchangeTransport,
} = require('./ws-runtime.cjs');

const WebSocket = jest.requireActual('ws');
const { attachWebSocketServer } = jest.requireActual('../../../wsServerAdapter');

const adaptClientSocket = ws => {
	const socket = new EventEmitter();
	socket.ws = ws;
	socket.connected = true;
	socket.sendUTF = value => ws.send(value);
	socket.sendBytes = value => ws.send(value);
	socket.close = () => ws.close();
	ws.on('message', data => {
		socket.emit('message', { type: 'utf8', utf8Data: data.toString() });
	});
	ws.on('close', () => {
		socket.connected = false;
		socket.emit('close');
	});
	return socket;
};

const loadWire = async () => {
	const transport = exchangeTransport();
	const consumers = [];
	let server;
	let clock;
	const app = await loadHttpApp({
		origins: ['http://localhost:3000'],
		history: [],
		markets: ['Alpha', 'Beta', 'Gamma'].map(name => exchangeMarket(name)),
		createClient: () => jest.requireActual('../../../marketWebSocketClient'),
		load: () => ({ handler: jest.requireActual('../../../webSocketServerHandler') }),
		beforeClose: async () => {
			try {
				const providerClosed = Promise.all(
					(server?.connections || []).map(socket => once(socket, 'close'))
				);
				await Promise.all(
					consumers.map(async consumer => {
						if (consumer.socket?.connected) {
							const closed = once(consumer.socket, 'close');
							consumer.socket.close();
							await closed;
						} else consumer.client.abort();
					})
				);
				consumers.forEach(consumer => {
					expect(consumer.waiting).toEqual([]);
				});
				server?.shutDown();
				await providerClosed;
				await app.client.close({ allMarkets: true });
			} finally {
				clock?.close();
			}
		},
	});
	app.manager.setAvailableTickers([{ name: 'BTC-USDT' }, { name: 'ETH-USD' }]);
	clock = captureTimers({ includeTimeouts: false });
	const attached = attachWebSocketServer(app.server, app.handler);
	server = {
		wsServer: attached.wsServer,
		connections: attached.connections,
		shutDown: () => attached.wsServer.close(),
	};
	const address = app.server.address();
	const open = async (origin = 'http://localhost:3000') => {
		const client = new WebSocket(`ws://127.0.0.1:${address.port}/`, {
			headers: { origin },
			perMessageDeflate: true,
		});
		const consumer = { client: { abort: () => client.terminate() }, frames: [], waiting: [] };
		consumers.push(consumer);
		const connected = new Promise((resolve, reject) => {
			client.once('error', reject);
			client.once('open', () => {
				const socket = adaptClientSocket(client);
				consumer.socket = socket;
				socket.on('message', message => {
					const frame = JSON.parse(message.utf8Data);
					if (consumer.waiting.length) consumer.waiting.shift()(frame);
					else consumer.frames.push(frame);
				});
				resolve(socket);
			});
		});
		await connected;
		return {
			...consumer,
			next: () =>
				consumer.frames.length
					? Promise.resolve(consumer.frames.shift())
					: new Promise(resolve => {
							consumer.waiting.push(resolve);
					  }),
			subscribe: async request => {
				const ready = clock.nextInterval(1000);
				consumer.socket.sendUTF(JSON.stringify(request));
				return ready;
			},
			observedMessage: () => {
				const sockets = server.connections.filter(socket => socket.connected);
				expect(sockets).toHaveLength(1);
				return once(sockets[0], 'message');
			},
		};
	};
	const feed = async () => {
		if (!transport.clients.length) throw new Error('No actual exchange open requested');
		const prices = {
			'alpha.invalid': {
				'BTC-USDT': { price: 77, bid: 79, ask: 80 },
				'ETH-USD': { price: 48, bid: 49, ask: 50 },
			},
			'beta.invalid': {
				'BTC-USDT': { price: 105, bid: 100, ask: 100 },
				'ETH-USD': { price: 62, bid: 59, ask: 60 },
			},
			'gamma.invalid': {
				'BTC-USDT': { price: 130, bid: 125, ask: 126 },
				'ETH-USD': { price: 78, bid: 80, ask: 81 },
			},
		};
		await Promise.all(
			transport.clients.map(async client => {
				const host = new URL(client.connect.mock.calls[0][0]).hostname;
				const socket = connection(host);
				client.emit('connect', socket);
				await Promise.all(
					Object.entries(prices[host]).map(([symbol, quote]) =>
						deliver(socket, { symbol, ...quote })
					)
				);
			})
		);
	};
	return { ...app, server, clock, open, feed, transport };
};

module.exports = { loadWire };
