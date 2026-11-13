const crypto = require('node:crypto');

const renderTemplate = (template, vars) =>
	template.replace(/\$\{([^}]+)\}/g, (match, name) =>
		Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match
	);

const createTemplateContext = (now = () => Date.now(), uuid = () => crypto.randomUUID()) => {
	let id = 0;
	let pending = null;
	const peek = () => {
		if (!pending) {
			const nonce = now();
			pending = { id: id + 1, nonce, time: Math.floor(nonce / 1000), uuid: uuid() };
		}
		return pending;
	};
	return {
		peek,
		next: () => {
			const value = peek();
			id += 1;
			pending = null;
			return value;
		},
	};
};

module.exports = { renderTemplate, createTemplateContext };
