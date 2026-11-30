const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const espree = createRequire(require.resolve('eslint'))('espree');

const root = path.resolve(__dirname, '../../..');
const excluded = new Set([
	'node_modules',
	'test',
	'docs',
	'backups',
	'coverage',
	'.git',
	'scripts',
]);
const rules = [
	{ name: 'node: require', pattern: /\brequire\s*\(\s*['"]node:/g, sample: "require('node:fs')" },
	{ name: '.at', pattern: /\.at\(/g, sample: 'items.at(0)' },
	{ name: 'replaceAll', pattern: /replaceAll\(/g, sample: 'value.replaceAll(' },
	{ name: 'Object.hasOwn', pattern: /Object\.hasOwn\(/g, sample: 'Object.hasOwn(' },
	{ name: 'structuredClone', pattern: /structuredClone\(/g, sample: 'structuredClone(' },
	{ name: '.findLast', pattern: /\.findLast\(/g, sample: 'items.findLast(' },
	{ name: '.findLastIndex', pattern: /\.findLastIndex\(/g, sample: 'items.findLastIndex(' },
	{ name: '||=', pattern: /\|\|=/g, sample: 'value ||= 1' },
	{ name: '&&=', pattern: /&&=/g, sample: 'value &&= 1' },
	{ name: '??=', pattern: /\?\?=/g, sample: 'value ??= 1' },
	{ name: 'Promise.any', pattern: /Promise\.any\(/g, sample: 'Promise.any(' },
	{ name: 'AggregateError', pattern: /AggregateError/g, sample: 'AggregateError' },
	{
		name: 'AbortSignal.timeout',
		pattern: /AbortSignal\.timeout/g,
		sample: 'AbortSignal.timeout',
	},
	{ name: '.toSorted', pattern: /\.toSorted\(/g, sample: 'items.toSorted(' },
	{ name: '.toReversed', pattern: /\.toReversed\(/g, sample: 'items.toReversed(' },
];

const filesUnder = directory =>
	fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
		const filename = path.join(directory, entry.name);
		if (entry.isDirectory()) return excluded.has(entry.name) ? [] : filesUnder(filename);
		return entry.isFile() && /\.(js|cjs)$/.test(entry.name) ? [filename] : [];
	});

const findForbidden = (filename, source) =>
	rules.flatMap(({ name, pattern }) =>
		Array.from(source.matchAll(pattern), match => ({
			name,
			location: `${filename}:${source.slice(0, match.index).split('\n').length}`,
		}))
	);

test('runtime files parse as ES2020 and avoid post-Node-14 APIs', () => {
	const files = filesUnder(root);
	expect(files.length).toBeGreaterThanOrEqual(40);
	const errors = [];
	files.forEach(filename => {
		const relative = path.relative(root, filename);
		const source = fs.readFileSync(filename, 'utf8');
		findForbidden(relative, source).forEach(hit => {
			errors.push(`${hit.location}: ${hit.name}`);
		});
		try {
			espree.parse(source, {
				ecmaVersion: 2020,
				sourceType: 'script',
				allowHashBang: true,
				ecmaFeatures: { globalReturn: true },
			});
		} catch (error) {
			errors.push(`${relative}:${error.lineNumber || 1}: ${error.message}`);
		}
	});
	expect(errors.join('\n')).toBe('');
});

test('the forbidden API scanner detects each pattern in synthetic source', () => {
	const source = rules.map(rule => rule.sample).join('\n');
	const hits = findForbidden('synthetic.js', source);
	expect(hits.map(hit => hit.name)).toEqual(rules.map(rule => rule.name));
	expect(hits.map(hit => hit.location)).toEqual(
		rules.map((rule, index) => `synthetic.js:${index + 1}`)
	);
});
