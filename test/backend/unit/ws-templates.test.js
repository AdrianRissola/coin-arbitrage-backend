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
