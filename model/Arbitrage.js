const mongoose = require('mongoose');

const { model } = mongoose;

const transactionSchema = new mongoose.Schema({
	type: String, // BUY or SELL
	market: String,
	pair: String,
	price: Number,
});

const arbitrageSchema = new mongoose.Schema({
	transactions: [transactionSchema],
	profitPercentage: Number,
	profitPerUnit: Number,
	liquidity: { minRealizable: Number, maxQty: Number, realizableProfit: Number, illiquid: Boolean },
	date: Date,
	priceBasis: { type: String, select: false },
});

const Arbitrage = model('Arbitrage', arbitrageSchema);

module.exports = Arbitrage;
