const isNumber = value => typeof value === 'number' && Number.isFinite(value);

const bisect = (prices, price, descending) => {
	let lo = 0;
	let hi = prices.length;
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2);
		if (descending ? prices[mid] > price : prices[mid] < price) lo = mid + 1;
		else hi = mid;
	}
	return lo;
};

const createBookSide = descending => {
	const prices = [];
	const sizes = new Map();
	const set = (price, size) => {
		if (!isNumber(price) || !isNumber(size)) return;
		if (size <= 0) {
			const index = bisect(prices, price, descending);
			if (index < prices.length && prices[index] === price) {
				prices.splice(index, 1);
				sizes.delete(price);
			}
			return;
		}
		if (!sizes.has(price)) {
			prices.splice(bisect(prices, price, descending), 0, price);
		}
		sizes.set(price, size);
	};
	const best = () => (prices.length ? { price: prices[0], size: sizes.get(prices[0]) } : null);
	return { set, best };
};

class LocalOrderBook {
	constructor() {
		this.bids = createBookSide(true);
		this.asks = createBookSide(false);
	}

	loadSnapshot(bids = [], asks = []) {
		this.bids = createBookSide(true);
		this.asks = createBookSide(false);
		bids.forEach(([price, size]) => this.bids.set(Number(price), Number(size)));
		asks.forEach(([price, size]) => this.asks.set(Number(price), Number(size)));
	}

	applyChange(side, price, size) {
		const bookSide = side === 'bid' ? this.bids : this.asks;
		bookSide.set(price, size);
	}

	bestBid() {
		return this.bids.best();
	}

	bestAsk() {
		return this.asks.best();
	}
}

const decoders = {
	'coinbase-l2': message => {
		if (
			message?.type === 'snapshot' &&
			Array.isArray(message.bids) &&
			Array.isArray(message.asks)
		)
			return { kind: 'snapshot', bids: message.bids, asks: message.asks };
		if (message?.type === 'l2update' && Array.isArray(message.changes))
			return {
				kind: 'changes',
				changes: message.changes.map(([side, price, size]) => ({
					side: side === 'buy' ? 'bid' : 'ask',
					price: Number(price),
					size: Number(size),
				})),
			};
		return null;
	},
	'bitfinex-p0': message => {
		// [chanId, [[price, count, amount], ...]] snapshot, [chanId, [p, c, a]] update.
		// amount > 0 bid / < 0 ask; count = 0 removes the level.
		if (!Array.isArray(message) || !Array.isArray(message[1])) return null;
		const [, payload] = message;
		if (Array.isArray(payload[0])) {
			const bids = [];
			const asks = [];
			payload.forEach(([price, , amount]) =>
				(amount > 0 ? bids : asks).push([price, Math.abs(amount)])
			);
			return { kind: 'snapshot', bids, asks };
		}
		const [price, count, amount] = payload;
		if (!isNumber(price) || !isNumber(count) || !isNumber(amount)) return null;
		return {
			kind: 'changes',
			changes: [
				{
					side: amount > 0 ? 'bid' : 'ask',
					price,
					size: count === 0 ? 0 : Math.abs(amount),
				},
			],
		};
	},
	'whitebit-depth': message => {
		// {method:"depth_update", params:[isSnapshot, {asks?,bids?,update_id,past_update_id?}, market]}
		if (message?.method !== 'depth_update' || !Array.isArray(message.params))
			return null;
		const [isSnapshot, book] = message.params;
		const toChanges = (entries, side) =>
			(entries || []).map(([price, size]) => ({
				side,
				price: Number(price),
				size: Number(size),
			}));
		if (isSnapshot === true)
			return { kind: 'snapshot', bids: book?.bids || [], asks: book?.asks || [] };
		if (isSnapshot === false)
			return {
				kind: 'changes',
				changes: [
					...toChanges(book?.bids, 'bid'),
					...toChanges(book?.asks, 'ask'),
				],
			};
		return null;
	},
	'gemini-tob': message => {
		// {type:"update", events:[{type:"change", side, price, remaining, reason, symbol}], timestampms}
		if (message?.type !== 'update' || !Array.isArray(message.events)) return null;
		const symbol = message.events.find(event => event?.symbol)?.symbol;
		const events = message.events.filter(
			event =>
				event?.type === 'change' &&
				(event.side === 'bid' || event.side === 'ask') &&
				(!symbol || !event.symbol || event.symbol === symbol)
		);
		if (!events.length) return null;
		if (events.every(event => event.reason === 'initial'))
			return {
				kind: 'snapshot',
				bids: events
					.filter(event => event.side === 'bid')
					.map(event => [Number(event.price), Number(event.remaining)]),
				asks: events
					.filter(event => event.side === 'ask')
					.map(event => [Number(event.price), Number(event.remaining)]),
			};
		return {
			kind: 'changes',
			changes: events.map(event => ({
				side: event.side,
				price: Number(event.price),
				size: Number(event.remaining),
			})),
		};
	},
};

const MAX_PENDING_CHANGES = 500;

const booksOf = shard => {
	if (!shard.books) shard.books = new Map(); // eslint-disable-line no-param-reassign
	return shard.books;
};

const processBookFrame = (shard, appTicker, message, feed) => {
	const decode = decoders[feed?.decoder];
	if (!decode) return null;
	const frame = decode(message);
	if (!frame) return null;
	const books = booksOf(shard);
	let state = books.get(appTicker);
	if (!state) {
		state = { book: new LocalOrderBook(), pending: [], synced: false };
		books.set(appTicker, state);
	}
	if (frame.kind === 'snapshot') {
		state.book.loadSnapshot(frame.bids, frame.asks);
		state.synced = true;
		state.pending.forEach(changes =>
			changes.forEach(change =>
				state.book.applyChange(change.side, change.price, change.size)
			)
		);
		state.pending = [];
	} else {
		if (!state.synced) {
			if (state.pending.length < MAX_PENDING_CHANGES) state.pending.push(frame.changes);
			return null;
		}
		frame.changes.forEach(change =>
			state.book.applyChange(change.side, change.price, change.size)
		);
	}
	const bid = state.book.bestBid();
	const ask = state.book.bestAsk();
	return {
		bid: bid ? bid.price : null,
		ask: ask ? ask.price : null,
		...(bid && { bidSize: bid.size }),
		...(ask && { askSize: ask.size }),
		last: null,
		timestamp: Date.now(),
	};
};

module.exports = { LocalOrderBook, processBookFrame };
