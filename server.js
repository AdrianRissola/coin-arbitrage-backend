const WebSocketServer = require('websocket').server;
const { server, getActiveHttpRequests } = require('./index');
const webSocketServerHandler = require('./webSocketServerHandler');
const sampler = require('./service/arbitrageSamplerService');
const webSocketClientService = require('./service/webSocketClientService');

const PORT = process.env.PORT || 3001;

server.listen(PORT, () => {
	console.log(`Server running on port ${PORT}`);
});

require('./memoryMonitor').start({
	getCounters: () => {
		const connections = Object.values(webSocketClientService.getStatus());
		const queued = webSocketServerHandler.getClientQueuedBytes();
		return {
			clients: webSocketServerHandler.getClientCount(),
			exchanges: `${connections.filter(connection => connection.connected).length}/${
				connections.length
			}`,
			http: getActiveHttpRequests(),
			clientQueuedKB: Math.round(queued.total / 1024),
			clientQueuedMaxKB: Math.round(queued.max / 1024),
			stdoutQueuedKB: Math.round((process.stdout.writableLength || 0) / 1024),
			stderrQueuedKB: Math.round((process.stderr.writableLength || 0) / 1024),
		};
	},
});

const wsServer = new WebSocketServer({
	httpServer: server,
	// You should not use autoAcceptConnections for production
	// applications, as it defeats all standard cross-origin protection
	// facilities built into the protocol and the browser.  You should
	// *always* verify the connection's origin and decide whether or not
	// to accept it.
	autoAcceptConnections: false,
});

wsServer.on('request', request => {
	webSocketServerHandler.onRequest(wsServer, request);
});

if (sampler.isEnabled()) {
	sampler
		.start({
			whenReady: () =>
				Promise.all([
					require('./repository/marketRepository').ready,
					require('./repository/currencyRepository').ready,
				]),
		})
		.then(() => {
			const stop = async () => {
				await sampler.stop();
				process.exit(0);
			};
			process.once('SIGINT', stop);
			process.once('SIGTERM', stop);
		})
		.catch(error => console.error(error));
}
