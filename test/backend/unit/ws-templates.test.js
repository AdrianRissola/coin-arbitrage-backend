const crypto = require('crypto');
const { renderTemplate, createTemplateContext } = require('../../../service/wsTemplates');

const variable = name => '$'.concat(`{${name}}`);

test('only supplied placeholders are replaced', () => {
	expect(
		renderTemplate(
			[variable('ticker'), variable('host'), variable('ticker'), variable('unknown')].join(
				'/'
			),
			{ ticker: 'BTC' }
		)
	).toBe(['BTC', variable('host'), 'BTC', variable('unknown')].join('/'));
});

test('per-connection context increments identifiers and produces time and uuid', () => {
	const context = createTemplateContext(() => 1700000000123);
	const first = context.next();
	const second = context.next();
	expect(first).toMatchObject({ id: 1, nonce: 1700000000123, time: 1700000000 });
	expect(second.id).toBe(2);
	expect(first.uuid).toMatch(
		/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
	);
	expect(second.uuid).not.toBe(first.uuid);
	expect(createTemplateContext(() => 0).next().id).toBe(1);
});

test('default UUID generation falls back to random bytes without randomUUID', () => {
	const original = Object.getOwnPropertyDescriptor(crypto, 'randomUUID');
	Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined });
	try {
		const context = createTemplateContext();
		const first = context.next().uuid;
		const second = context.next().uuid;
		const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
		expect(first).toMatch(uuidPattern);
		expect(second).toMatch(uuidPattern);
		expect(second).not.toBe(first);
	} finally {
		if (original) Object.defineProperty(crypto, 'randomUUID', original);
		else Reflect.deleteProperty(crypto, 'randomUUID');
	}
});

test('default UUID generation uses randomUUID when available', () => {
	const randomUUID = jest.spyOn(crypto, 'randomUUID').mockReturnValue('native-uuid');
	try {
		expect(createTemplateContext().next().uuid).toBe('native-uuid');
		expect(randomUUID).toHaveBeenCalledTimes(1);
	} finally {
		randomUUID.mockRestore();
	}
});
