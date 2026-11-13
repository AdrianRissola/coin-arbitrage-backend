const { renderTemplate } = require('./wsTemplates');

const planPayloads = ({
	websocket,
	policy,
	marketTickers,
	context,
	onSkipped = () => {},
	onPayload = () => {},
}) => {
	if (!marketTickers.length) return [];
	const { subscribe } = policy;
	const atTime = (vars, time) => ({
		...vars,
		nonce: time,
		time: Math.floor(time / 1000),
	});
	if (subscribe.mode === 'perTicker') {
		const payloads = [];
		marketTickers.forEach(ticker => {
			const vars = context.peek();
			const payload = renderTemplate(websocket.tickerRequest, { ...vars, ticker });
			if (
				subscribe.maxBytesPerRequest &&
				Buffer.byteLength(payload, 'utf8') > subscribe.maxBytesPerRequest
			) {
				console.log(`Subscription item too large: ${ticker}`);
				onSkipped(ticker);
				return;
			}
			context.next();
			payloads.push(payload);
			onPayload(payload, time =>
				renderTemplate(websocket.tickerRequest, { ...atTime(vars, time), ticker })
			);
		});
		return payloads;
	}
	if (
		subscribe.mode === 'replaceAll' &&
		subscribe.maxItemsPerRequest &&
		marketTickers.length > subscribe.maxItemsPerRequest
	)
		throw new Error('wsPolicy: replaceAll exceeds maxItemsPerRequest');
	const payloads = [];
	let items = [];
	let tickers = [];
	let vars;
	const render = values =>
		renderTemplate(subscribe.batchRequest, {
			...vars,
			items: values.join(subscribe.separator),
		});
	const flush = () => {
		if (items.length) {
			const payload = render(items);
			const chunk = tickers;
			const chunkVars = vars;
			payloads.push(payload);
			onPayload(payload, time => {
				const current = atTime(chunkVars, time);
				return renderTemplate(subscribe.batchRequest, {
					...current,
					items: chunk
						.map(ticker => renderTemplate(subscribe.item, { ...current, ticker }))
						.join(subscribe.separator),
				});
			});
			context.next();
		}
		items = [];
		tickers = [];
		vars = null;
	};
	marketTickers.forEach(ticker => {
		if (!vars) vars = context.peek();
		const item = renderTemplate(subscribe.item, { ...vars, ticker });
		const limitReached =
			(subscribe.maxItemsPerRequest && items.length >= subscribe.maxItemsPerRequest) ||
			(subscribe.maxBytesPerRequest &&
				Buffer.byteLength(render([...items, item]), 'utf8') > subscribe.maxBytesPerRequest);
		if (limitReached && items.length) {
			if (subscribe.mode === 'replaceAll')
				throw new Error('wsPolicy: replaceAll exceeds maxBytesPerRequest');
			flush();
			vars = context.peek();
		}
		const nextItem = renderTemplate(subscribe.item, { ...vars, ticker });
		if (
			subscribe.maxBytesPerRequest &&
			Buffer.byteLength(render([nextItem]), 'utf8') > subscribe.maxBytesPerRequest
		) {
			if (subscribe.mode === 'replaceAll')
				throw new Error('wsPolicy: replaceAll exceeds maxBytesPerRequest');
			console.log(`Subscription item too large: ${ticker}`);
			onSkipped(ticker);
			return;
		}
		items.push(nextItem);
		tickers.push(ticker);
	});
	flush();
	return payloads;
};

module.exports = { planPayloads };
