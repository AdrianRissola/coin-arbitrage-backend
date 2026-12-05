const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');

const adaptConnection = ws => {
	const connection = new EventEmitter();
	// eslint-disable-next-line no-underscore-dangle
	const socket = ws._socket;
	connection.socket = socket;
	connection.remoteAddress = socket.remoteAddress;
	connection.connected = true;
	connection.state = 'open';
	connection.extensions = ws.extensions;
	connection.sendUTF = value => ws.send(value);
	connection.sendBytes = value => ws.send(value);
	connection.close = () => ws.close();
	ws.on('message', (data, isBinary) => {
		connection.emit(
			'message',
			isBinary
				? { type: 'binary', binaryData: data }
				: { type: 'utf8', utf8Data: data.toString() }
		);
	});
	ws.on('close', (code, reason) => {
		connection.connected = false;
		connection.state = 'closed';
		connection.emit('close', code, reason.toString());
	});
	return connection;
};

const attachWebSocketServer = (httpServer, handler, options = {}) => {
	const wsServer = new WebSocketServer({
		noServer: true,
		perMessageDeflate: true,
		...options,
		verifyClient: (info, cb) => {
			const allowed =
				typeof handler.originIsAllowed === 'function'
					? handler.originIsAllowed(info.origin)
					: true;
			cb(Boolean(allowed), 403);
		},
	});
	const connections = [];
	httpServer.on('upgrade', (req, socket, head) => {
		wsServer.handleUpgrade(req, socket, head, ws => {
			const request = {
				origin: req.headers.origin,
				reject: () => socket.destroy(),
				accept: () => {
					const connection = adaptConnection(ws);
					connections.push(connection);
					connection.once('close', () => {
						const index = connections.indexOf(connection);
						if (index >= 0) connections.splice(index, 1);
					});
					return connection;
				},
			};
			handler.onRequest(wsServer, request);
		});
	});
	return { wsServer, connections };
};

module.exports = { attachWebSocketServer, adaptConnection };
