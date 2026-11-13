const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makePersistence } = require('../support/persistence.cjs');
const { applyPolicies } = require('../../../scripts/apply-websocket-policies');

const context = makePersistence();
const names = ['PolicyAlpha', 'PolicyBeta', 'PolicyInvalid', 'PolicyMissing'];
const config = {
	markets: {
		PolicyAlpha: {
			websocket: {
				host: 'new.invalid',
				tickers: ['BTC-USD', 'ETH-USD'],
				policy: { maxMessagesPerSecond: 2 },
			},
		},
		PolicyBeta: { websocket: { policy: { maxSubscriptionsPerConnection: 5 } } },
	},
};
let collection;
let backupDir;
let log;
const options = () => ({
	collection,
	config,
	backupDir,
	now: () => new Date('2025-01-01T12:34:56.000Z'),
});

beforeAll(() => {
	collection = context.mongoose.connection.db.collection('markets');
});
beforeEach(async () => {
	log = jest.spyOn(console, 'log').mockImplementation(() => {});
	backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-policy-test-'));
	await collection.deleteMany({ name: { $in: names } });
	await collection.insertMany([
		{
			name: 'PolicyAlpha',
			com: {
				api: {
					websocket: {
						host: 'old.invalid',
						tickers: ['BTC-USD'],
						protobuf: true,
						extra: { keep: true },
					},
					other: 123,
				},
			},
			unknownRoot: 'preserved',
		},
		{ name: 'PolicyBeta', com: { api: { websocket: { host: 'beta.invalid' } } } },
		{
			name: 'PolicyInvalid',
			com: { api: { websocket: { host: 'invalid.invalid', pathToSubscriptionId: ['id'] } } },
		},
	]);
});
afterEach(() => {
	fs.rmSync(backupDir, { recursive: true, force: true });
});

test('dry run is read-only and summarizes array sizes without contents', async () => {
	const before = await collection
		.find({ name: { $in: names } })
		.sort({ name: 1 })
		.toArray();
	const update = jest.spyOn(collection, 'updateOne');
	const result = await applyPolicies(options());
	expect(result.changed).toBe(2);
	expect(result.backupPath).toBeNull();
	expect(update).not.toHaveBeenCalled();
	expect(
		await collection
			.find({ name: { $in: names } })
			.sort({ name: 1 })
			.toArray()
	).toEqual(before);
	expect(fs.readdirSync(backupDir)).toEqual([]);
	expect(log.mock.calls.flat().join('\n')).toContain('tickers (2 items)');
	expect(log.mock.calls.flat().join('\n')).not.toContain('BTC-USD');
	update.mockRestore();
});

test('apply backs up pre-change documents, updates only explicit paths and is idempotent', async () => {
	const before = await collection
		.find({ name: { $in: ['PolicyAlpha', 'PolicyBeta'] } })
		.toArray();
	const update = jest.spyOn(collection, 'updateOne');
	const result = await applyPolicies({ ...options(), apply: true });
	expect(result.changed).toBe(2);
	expect(path.basename(result.backupPath)).toBe(
		'markets-pre-policy-2025-01-01T12:34:56.000Z.json'
	);
	expect(JSON.parse(fs.readFileSync(result.backupPath, 'utf8'))).toEqual(
		JSON.parse(JSON.stringify(before))
	);
	expect(update).toHaveBeenCalledWith(
		{ name: 'PolicyAlpha' },
		{
			$set: {
				'com.api.websocket.host': 'new.invalid',
				'com.api.websocket.tickers': ['BTC-USD', 'ETH-USD'],
				'com.api.websocket.policy': { maxMessagesPerSecond: 2 },
			},
		}
	);
	const changed = await collection.findOne({ name: 'PolicyAlpha' });
	expect(changed).toMatchObject({
		unknownRoot: 'preserved',
		com: {
			api: {
				other: 123,
				websocket: {
					host: 'new.invalid',
					protobuf: true,
					extra: { keep: true },
					tickers: ['BTC-USD', 'ETH-USD'],
					policy: { maxMessagesPerSecond: 2 },
				},
			},
		},
	});
	update.mockClear();
	const second = await applyPolicies({ ...options(), apply: true });
	expect(second.changed).toBe(0);
	expect(second.backupPath).toBeNull();
	expect(update).not.toHaveBeenCalled();
	update.mockRestore();
});

test('all missing and invalid markets are listed before any write or backup', async () => {
	const invalidConfig = {
		markets: {
			...config.markets,
			PolicyInvalid: {
				websocket: {
					policy: {
						subscribe: {
							mode: 'batch',
							item: '$'.concat('{ticker}'),
							batchRequest: '$'.concat('{items}'),
						},
					},
				},
			},
			PolicyMissing: { websocket: { policy: {} } },
		},
	};
	const update = jest.spyOn(collection, 'updateOne');
	await expect(
		applyPolicies({ ...options(), config: invalidConfig, apply: true })
	).rejects.toThrow(
		/PolicyInvalid: wsPolicy: subscribe.mode must be perTicker[\s\S]*PolicyMissing: missing from database/
	);
	expect(update).not.toHaveBeenCalled();
	expect(fs.readdirSync(backupDir)).toEqual([]);
	update.mockRestore();
});

test('market filter applies only the named override', async () => {
	const result = await applyPolicies({ ...options(), apply: true, only: 'PolicyBeta' });
	expect(result.changes).toEqual([{ name: 'PolicyBeta', keys: ['policy'] }]);
	expect((await collection.findOne({ name: 'PolicyAlpha' })).com.api.websocket.host).toBe(
		'old.invalid'
	);
	expect((await collection.findOne({ name: 'PolicyBeta' })).com.api.websocket.policy).toEqual({
		maxSubscriptionsPerConnection: 5,
	});
});

test('unknown market filter is rejected before any update', async () => {
	const update = jest.spyOn(collection, 'updateOne');
	await expect(applyPolicies({ ...options(), apply: true, only: 'Unknown' })).rejects.toThrow(
		'Unknown: missing from configuration'
	);
	expect(update).not.toHaveBeenCalled();
	update.mockRestore();
});
