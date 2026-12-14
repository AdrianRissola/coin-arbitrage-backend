const { seedMarket } = require('../../../scripts/seed-market');

const token = '$'.concat('{token}');
const document = {
	name: 'Example',
	com: { api: { websocket: { url: `wss://example.com/?token=${token}` } } },
};
const collection = existing => ({
	findOne: jest.fn().mockResolvedValue(existing),
	insertOne: jest.fn().mockResolvedValue({}),
});

test('a dry run reports the insert without writing', async () => {
	const target = collection(null);
	expect(await seedMarket({ collection: target, document })).toEqual({ inserted: false });
	expect(target.insertOne).not.toHaveBeenCalled();
});

test('apply inserts a market that is missing', async () => {
	const target = collection(null);
	expect(await seedMarket({ collection: target, document, apply: true })).toEqual({
		inserted: true,
	});
	expect(target.insertOne).toHaveBeenCalledWith(document);
});

test('an existing market is never overwritten', async () => {
	const target = collection({ name: 'Example' });
	expect(await seedMarket({ collection: target, document, apply: true })).toEqual({
		inserted: false,
	});
	expect(target.insertOne).not.toHaveBeenCalled();
});

test('an invalid document or connectAuth is rejected before touching the database', async () => {
	const target = collection(null);
	await expect(seedMarket({ collection: target, document: {} })).rejects.toThrow(/Invalid/);
	const bad = {
		...document,
		com: {
			api: { websocket: { ...document.com.api.websocket, connectAuth: { tokenPath: [] } } },
		},
	};
	await expect(seedMarket({ collection: target, document: bad })).rejects.toThrow(/connectAuth/);
	expect(target.findOne).not.toHaveBeenCalled();
});
