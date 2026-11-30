const crypto = require('crypto');

const uuidV4 = () => {
	const bytes = crypto.randomBytes(16);
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = bytes.toString('hex');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(
		16,
		20
	)}-${hex.slice(20)}`;
};

const renderTemplate = (template, vars) =>
	template.replace(/\$\{([^}]+)\}/g, (match, name) =>
		Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match
	);

const createTemplateContext = (
	now = () => Date.now(),
	uuid = () => (typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : uuidV4())
) => {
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
