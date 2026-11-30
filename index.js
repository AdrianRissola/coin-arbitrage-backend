require('./mongo');
const express = require('express');

const app = express();
const server = require('http').Server(app);
const loggerMiddleware = require('./loggerMiddleware');
const router = require('./routes/arbitragesRouter');

let activeHttp = 0;
app.use(function countActiveHttpRequests(req, res, next) {
	activeHttp += 1;
	let finished = false;
	const complete = () => {
		if (finished) return;
		finished = true;
		activeHttp -= 1;
	};
	res.once('finish', complete);
	res.once('close', complete);
	next();
});
app.use(express.json());
app.use(loggerMiddleware);
app.use(router);

module.exports = { app, server, getActiveHttpRequests: () => activeHttp };
