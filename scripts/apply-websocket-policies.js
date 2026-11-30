const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { resolvePolicy } = require('../service/wsPolicy');

const applyPolicies = async ({
	collection,
	config,
	apply = false,
	only,
	backupDir = path.join(__dirname, '..', 'backups'),
	now = () => new Date(),
}) => {
	if (!config?.markets || typeof config.markets !== 'object' || Array.isArray(config.markets))
		throw new Error('Invalid policy configuration');
	const names = only ? [only] : Object.keys(config.markets);
	const errors = [];
	const changes = [];
	for (const name of names) {
		const entry = config.markets[name];
		if (!entry) {
			errors.push(`${name}: missing from configuration`);
			continue;
		}
		const document = await collection.findOne({ name });
		if (!document) {
			errors.push(`${name}: missing from database`);
			continue;
		}
		const existing = document.com?.api?.websocket;
		const overrides = entry.websocket;
		if (!existing || !overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
			errors.push(`${name}: invalid websocket configuration`);
			continue;
		}
		try {
			resolvePolicy({ ...existing, ...overrides });
		} catch (error) {
			errors.push(`${name}: ${error.message}`);
			continue;
		}
		const keys = Object.keys(overrides).filter(
			key => !isDeepStrictEqual(existing[key], overrides[key])
		);
		changes.push({ name, document, overrides, keys });
	}
	if (errors.length) throw new Error(`Invalid markets:\n${errors.join('\n')}`);
	changes.forEach(({ name, overrides, keys }) => {
		const summary = keys.map(key =>
			Array.isArray(overrides[key]) ? `${key} (${overrides[key].length} items)` : key
		);
		console.log(`${name}: ${summary.length ? summary.join(', ') : 'unchanged'}`);
	});
	const affected = changes.filter(change => change.keys.length);
	console.log(
		`${apply ? 'Apply' : 'Dry run'}: ${affected.length} of ${changes.length} markets changed`
	);
	let backupPath = null;
	if (apply && affected.length) {
		fs.mkdirSync(backupDir, { recursive: true });
		const timestamp = new Date(typeof now === 'function' ? now() : now).toISOString();
		backupPath = path.join(backupDir, `markets-pre-policy-${timestamp}.json`);
		fs.writeFileSync(
			backupPath,
			JSON.stringify(
				affected.map(change => change.document),
				null,
				2
			),
			{
				flag: 'wx',
				mode: 0o600,
			}
		);
		for (const { name, keys, overrides } of affected) {
			const fields = Object.fromEntries(
				keys.map(key => [`com.api.websocket.${key}`, overrides[key]])
			);
			await collection.updateOne({ name }, { $set: fields });
		}
		console.log(`Backup: ${backupPath}`);
	}
	return {
		changes: changes.map(({ name, keys }) => ({ name, keys })),
		changed: affected.length,
		backupPath,
	};
};

const parseArgs = args => {
	const result = {
		apply: false,
		configPath: path.join(__dirname, '..', 'config', 'exchangeWebsocketPolicies.json'),
	};
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === '--apply') result.apply = true;
		else if (arg === '--market' || arg === '--config') {
			const value = args[index + 1];
			if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
			if (arg === '--market') result.only = value;
			else result.configPath = path.resolve(value);
			index += 1;
		} else throw new Error(`Unknown argument: ${arg}`);
	}
	return result;
};

const main = async () => {
	const options = parseArgs(process.argv.slice(2));
	const config = JSON.parse(fs.readFileSync(options.configPath, 'utf8'));
	require('dotenv').config();
	if (!process.env.MONGO_DB_URI) throw new Error('MONGO_DB_URI is required');
	const mongoose = require('mongoose');
	try {
		try {
			await mongoose.connect(process.env.MONGO_DB_URI);
		} catch (error) {
			throw new Error('MongoDB connection failed');
		}
		console.log(`Database: ${mongoose.connection.name}`);
		await applyPolicies({
			collection: mongoose.connection.db.collection('markets'),
			config,
			apply: options.apply,
			only: options.only,
		});
	} finally {
		await mongoose.disconnect();
	}
};

if (require.main === module)
	main().catch(error => {
		const uri = process.env.MONGO_DB_URI;
		const message = uri ? error.message.split(uri).join('[redacted]') : error.message;
		console.error(message);
		process.exitCode = 1;
	});

module.exports = { applyPolicies };
