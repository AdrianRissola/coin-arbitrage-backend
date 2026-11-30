const { resolvePolicy } = require('../../../service/wsPolicy');
const { createTemplateContext } = require('../../../service/wsTemplates');
const { planPayloads } = require('../../../service/wsSubscriptionPlanner');

const variable = name => '$'.concat(`{${name}}`);

const plan = (tickers, subscribe = {}) =>
	planPayloads({
		websocket: { tickerRequest: `{"id":${variable('id')},"symbol":"${variable('ticker')}"}` },
		policy: resolvePolicy({ policy: { subscribe } }),
		marketTickers: tickers,
		context: createTemplateContext(
			() => 0,
			() => 'uuid'
		),
	});
const batch = {
	mode: 'batch',
	batchRequest: `{"id":${variable('id')},"items":[${variable('items')}]}`,
	item: `"${variable('ticker')}"`,
};

test('per ticker and empty plans', () => {
	expect(plan(['A', 'B'])).toEqual(['{"id":1,"symbol":"A"}', '{"id":2,"symbol":"B"}']);
	expect(plan([])).toEqual([]);
});

test('per-ticker requests honor the exact UTF-8 byte limit and report skipped tickers', () => {
	const log = jest.spyOn(console, 'log').mockImplementation(() => {});
	const skipped = jest.fn();
	const exact = 'x'.repeat(510);
	const tooLarge = 'é'.repeat(256);
	const payloads = planPayloads({
		websocket: { tickerRequest: `"${variable('ticker')}"` },
		policy: resolvePolicy({ policy: { subscribe: { maxBytesPerRequest: 512 } } }),
		marketTickers: [exact, tooLarge, 'B'],
		context: createTemplateContext(
			() => 0,
			() => 'uuid'
		),
		onSkipped: skipped,
	});
	expect(Buffer.byteLength(payloads[0])).toBe(512);
	expect(payloads).toEqual([`"${exact}"`, '"B"']);
	expect(skipped).toHaveBeenCalledWith(tooLarge);
	expect(log).toHaveBeenCalledTimes(1);
});
test('batch chunks by item count', () => {
	expect(plan(['A', 'B', 'C', 'D', 'E'], { ...batch, maxItemsPerRequest: 2 })).toEqual([
		'{"id":1,"items":["A","B"]}',
		'{"id":2,"items":["C","D"]}',
		'{"id":3,"items":["E"]}',
	]);
});

test.each([26, 27, 30, 35, 50])('batch chunks never exceed %s bytes', maxBytesPerRequest => {
	const payloads = plan(['A', 'BB', 'éé', 'DDD', 'EEEE', 'F'], {
		...batch,
		maxBytesPerRequest,
	});
	expect(payloads.length).toBeGreaterThan(0);
	payloads.forEach(payload =>
		expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(maxBytesPerRequest)
	);
	expect(payloads.flatMap(payload => JSON.parse(payload).items)).toEqual([
		'A',
		'BB',
		'éé',
		'DDD',
		'EEEE',
		'F',
	]);
});

test('oversize individual batch item is logged and skipped without consuming an id', () => {
	const log = jest.spyOn(console, 'log').mockImplementation(() => {});
	const payloads = plan(['far-too-long', 'A'], { ...batch, maxBytesPerRequest: 26 });
	expect(payloads).toEqual(['{"id":1,"items":["A"]}']);
	expect(log).toHaveBeenCalledTimes(1);
});

test('replaceAll renders the full set in one payload and rejects limits', () => {
	const config = { ...batch, mode: 'replaceAll', maxItemsPerRequest: 2 };
	expect(plan(['A', 'B'], config)).toEqual(['{"id":1,"items":["A","B"]}']);
	expect(() => plan(['A', 'B', 'C'], config)).toThrow('wsPolicy: replaceAll');
	expect(() => plan(['A', 'B'], { ...config, maxBytesPerRequest: 24 })).toThrow(
		'wsPolicy: replaceAll'
	);
});
