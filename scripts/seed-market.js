const fs = require('node:fs');
const path = require('node:path');
const { resolvePolicy } = require('../service/wsPolicy');

const seedMarket = async ({ collection, document, apply = false }) => {
	if (!document?.name || !document.com?.api?.websocket) throw new Error('Invalid market document');
	resolvePolicy(document.com.api.websocket);
	const existing = await collection.findOne({ name: document.name });
	if (existing) {
		console.log(`${document.name}: already in the database, nothing to do`);
		return { inserted: false };
	}
	console.log(`${document.name}: ${apply ? 'inserting' : 'would insert'}`);
	if (apply) await collection.insertOne(document);
	return { inserted: apply };
};

const main = async () => {
	const args = process.argv.slice(2);
	const file = args[args.indexOf('--file') + 1];
	if (!file || !args.includes('--file')) throw new Error('Usage: --file <market.json> [--apply]');
	const document = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
	require('dotenv').config();
	if (!process.env.MONGO_DB_URI) throw new Error('MONGO_DB_URI is required');
	const mongoose = require('mongoose');
	await mongoose.connect(process.env.MONGO_DB_URI);
	try {
		console.log(`Database: ${mongoose.connection.name}`);
		await seedMarket({
			collection: mongoose.connection.db.collection('markets'),
			document,
			apply: args.includes('--apply'),
		});
	} finally {
		await mongoose.disconnect();
	}
};

if (require.main === module)
	main().catch(error => {
		console.error(error.message);
		process.exit(1);
	});

module.exports = { seedMarket };
