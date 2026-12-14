const { LocalOrderBook, processBookFrame } = require('../../../service/localOrderBook');

const snapshot = (bids, asks) => ({
	type: 'snapshot',
	product_id: 'BTC-USD',
	bids,
	asks,
});
const update = (...changes) => ({ type: 'l2update', product_id: 'BTC-USD', changes });
const feed = { type: 'book', decoder: 'coinbase-l2' };
const shard = () => ({ books: new Map() });

test('snapshot then changes keep the best bid and ask ordered', () => {
	const book = new LocalOrderBook();
	book.loadSnapshot(
		[
			['100', '1'],
			['99', '2'],
			['98', '3'],
		],
		[
			['101', '1'],
			['102', '2'],
		]
	);
	expect(book.bestBid()).toEqual({ price: 100, size: 1 });
	expect(book.bestAsk()).toEqual({ price: 101, size: 1 });
	book.applyChange('bid', 100.5, 4);
	book.applyChange('ask', 100.9, 5);
	expect(book.bestBid()).toEqual({ price: 100.5, size: 4 });
	expect(book.bestAsk()).toEqual({ price: 100.9, size: 5 });
});

test('a zero size removes the level and exposes the next best', () => {
	const book = new LocalOrderBook();
	book.loadSnapshot(
		[
			['100', '1'],
			['99', '2'],
		],
		[['101', '1']]
	);
	book.applyChange('bid', 100, 0);
	expect(book.bestBid()).toEqual({ price: 99, size: 2 });
	book.applyChange('bid', 99, 0);
	expect(book.bestBid()).toBeNull();
});

test('string and numeric prices dedupe at the same level', () => {
	const book = new LocalOrderBook();
	book.loadSnapshot([['100', '1']], []);
	book.applyChange('bid', 100, 9);
	expect(book.bestBid()).toEqual({ price: 100, size: 9 });
});

test('processBookFrame buffers changes until the snapshot, then applies them', () => {
	const state = shard();
	expect(processBookFrame(state, 'BTC-USD', update(['buy', '101', '5']), feed)).toBeNull();
	const quote = processBookFrame(
		state,
		'BTC-USD',
		snapshot([['100', '1']], [['102', '2']]),
		feed
	);
	expect(quote).toMatchObject({ bid: 101, ask: 102, bidSize: 5, askSize: 2, last: null });
	expect(typeof quote.timestamp).toBe('number');
});

test('processBookFrame ignores non-book frames and unknown decoders', () => {
	const state = shard();
	expect(processBookFrame(state, 'BTC-USD', { type: 'subscriptions' }, feed)).toBeNull();
	expect(
		processBookFrame(state, 'BTC-USD', update(['buy', '100', '1']), {
			type: 'book',
			decoder: 'missing',
		})
	).toBeNull();
	expect(state.books.get('BTC-USD')).toBeUndefined();
});

test('an empty book yields a quote without sides', () => {
	const state = shard();
	expect(processBookFrame(state, 'BTC-USD', snapshot([], []), feed)).toMatchObject({
		bid: null,
		ask: null,
		last: null,
	});
});

describe('bitfinex-p0 decoder', () => {
	const bfFeed = { type: 'book', decoder: 'bitfinex-p0' };
	const bfSnapshot = [
		555,
		[
			[100, 2, 1.5],
			[99, 1, 0.5],
			[101, 3, -2],
			[102, 1, -1],
		],
	];
	const bfUpdate = (price, count, amount) => [555, [price, count, amount]];

	test('snapshot splits bids and asks by amount sign and keeps best ordered', () => {
		const quote = processBookFrame(shard(), 'BTC-USD', bfSnapshot, bfFeed);
		expect(quote).toMatchObject({ bid: 100, ask: 101, bidSize: 1.5, askSize: 2 });
	});

	test('updates add levels and count 0 removes them', () => {
		const state = shard();
		processBookFrame(state, 'BTC-USD', bfSnapshot, bfFeed);
		let quote = processBookFrame(state, 'BTC-USD', bfUpdate(100.5, 1, 3), bfFeed);
		expect(quote).toMatchObject({ bid: 100.5, bidSize: 3 });
		quote = processBookFrame(state, 'BTC-USD', bfUpdate(100.5, 0, 1), bfFeed);
		expect(quote).toMatchObject({ bid: 100, bidSize: 1.5 });
		quote = processBookFrame(state, 'BTC-USD', bfUpdate(100.9, 4, -0.25), bfFeed);
		expect(quote).toMatchObject({ ask: 100.9, askSize: 0.25 });
	});

	test('heartbeats and malformed payloads are ignored', () => {
		const state = shard();
		expect(processBookFrame(state, 'BTC-USD', [555, 'hb'], bfFeed)).toBeNull();
		expect(processBookFrame(state, 'BTC-USD', { event: 'info' }, bfFeed)).toBeNull();
		expect(processBookFrame(state, 'BTC-USD', [555, ['x']], bfFeed)).toBeNull();
	});
});
