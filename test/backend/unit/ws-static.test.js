const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../../..');
const code = file => fs.readFileSync(path.join(root, file), 'utf8');

test('generic websocket mechanisms contain no exchange-specific names', () => {
	const files = [
		'marketWebSocketClient.js',
		...fs
			.readdirSync(path.join(root, 'service'))
			.filter(file => /^ws.*\.js$/.test(file))
			.map(file => path.join('service', file)),
	];
	const names = [
		'binance',
		'okx',
		'okex',
		'bybit',
		'bitget',
		'mexc',
		'upbit',
		'crypto.com',
		'coinbase',
		'kraken',
		'poloniex',
		'hitbtc',
		'gate.io',
		'gateio',
		'bitfinex',
		'bitstamp',
	];
	files.forEach(file => {
		const text = code(file).toLowerCase();
		names.forEach(name => expect(text).not.toContain(name));
	});
});

test('exchange-facing sends occur only in the low-level send helper', () => {
	const client = code('marketWebSocketClient.js');
	expect(client).not.toMatch(/\.\s*send(?:UTF|Bytes)\s*\(/);
	const files = fs
		.readdirSync(path.join(root, 'service'))
		.filter(file => /^ws.*\.js$/.test(file));
	['marketWebSocketClient.js', ...files.map(file => path.join('service', file))].forEach(file => {
		if (file === path.join('service', 'wsOutbound.js')) return;
		expect(code(file)).not.toMatch(/connection\s*\[/);
	});
	expect(code(path.join('service', 'wsOutbound.js'))).toMatch(/connection\s*\[/);
});
