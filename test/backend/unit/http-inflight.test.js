const { EventEmitter } = require('node:events');

jest.mock('../../../mongo', () => ({}));
jest.mock('../../../loggerMiddleware', () => (req, res, next) => next());
jest.mock('../../../routes/arbitragesRouter', () => (req, res, next) => next());

const { app, getActiveHttpRequests } = require('../../../index');

const middleware = Reflect.get(app, '_router').stack.find(
	layer => layer.handle.name === 'countActiveHttpRequests'
).handle;
let responses;
const enter = () => {
	const response = new EventEmitter();
	const next = jest.fn();
	responses.push(response);
	middleware({}, response, next);
	expect(next).toHaveBeenCalledTimes(1);
	return response;
};
beforeEach(() => {
	responses = [];
	expect(getActiveHttpRequests()).toBe(0);
});
afterEach(() => {
	responses.forEach(response => response.emit('close'));
	expect(getActiveHttpRequests()).toBe(0);
});

test('a pending HTTP request is counted until its response finishes', () => {
	const response = enter();
	expect(getActiveHttpRequests()).toBe(1);
	response.emit('finish');
	expect(getActiveHttpRequests()).toBe(0);
});

test('an aborted response decrements once even when close and finish both fire', () => {
	const aborted = enter();
	const pending = enter();
	expect(getActiveHttpRequests()).toBe(2);
	aborted.emit('close');
	expect(getActiveHttpRequests()).toBe(1);
	aborted.emit('finish');
	aborted.emit('close');
	expect(getActiveHttpRequests()).toBe(1);
	pending.emit('finish');
	pending.emit('close');
	expect(getActiveHttpRequests()).toBe(0);
});
