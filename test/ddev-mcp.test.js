'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const m = require('../ddev-mcp');

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// A config with a temporary projectsDir, stateDir and log file.
function tempConfig(extra = {}) {
	const root = tmp('ddev-mcp-');
	const config = {
		...m.DEFAULTS,
		projectsDir: path.join(root, 'projects'),
		stateDir: path.join(root, 'state'),
		logFile: path.join(root, 'log'),
		...extra,
	};
	fs.mkdirSync(config.projectsDir);
	fs.mkdirSync(config.stateDir);
	return config;
}

// Makes a project in the same form that ddev_create leaves it.
function makeProject(config, name, { docroot = 'web', files = {} } = {}) {
	const dir = path.join(config.projectsDir, name);
	fs.mkdirSync(dir);
	fs.chmodSync(dir, 0o3775);
	const ddev = path.join(dir, '.ddev');
	fs.mkdirSync(ddev);
	fs.chmodSync(ddev, 0o755);
	const all = { 'config.yaml': `name: ${name}\ndocroot: ${docroot}\n`, [m.RO_COMPOSE_FILE]: m.RO_COMPOSE, ...files };
	for (const [file, text] of Object.entries(all)) {
		fs.mkdirSync(path.dirname(path.join(ddev, file)), { recursive: true });
		fs.writeFileSync(path.join(ddev, file), text);
		fs.chmodSync(path.join(ddev, file), 0o644);
	}
	const snapshots = path.join(ddev, 'db_snapshots');
	fs.mkdirSync(snapshots);
	fs.chmodSync(snapshots, 0o777);
	const entry = {
		project: name, project_type: 'wordpress', php_version: '8.3', database: 'mariadb:11.4', port: 3001, docroot,
		dirIno: String(fs.lstatSync(dir, { bigint: true }).ino),
		ddevIno: String(fs.lstatSync(ddev, { bigint: true }).ino),
	};
	fs.writeFileSync(path.join(config.stateDir, `${name}.json`), JSON.stringify(entry));
	return { dir, ddev, entry };
}

// A fake ddev that records its arguments, one call per line, and writes
// files like DDEV does. Some files are group-writable on purpose.
function fakeDdev(extraScript = '') {
	const dir = tmp('fake-ddev-');
	const argv = path.join(dir, 'argv');
	const bin = path.join(dir, 'ddev');
	fs.writeFileSync(bin, `#!/bin/sh
for a in "$@"; do printf '%s|' "$a" >> '${argv}'; done
printf '\\n' >> '${argv}'
${extraScript}
case "$1" in
  config)
    printf 'name: site\\ndocroot: web\\n' > .ddev/config.yaml
    chmod 664 .ddev/config.yaml
    ;;
  start)
    mkdir -p .ddev/db_snapshots .ddev/nginx_full
    chmod 777 .ddev/db_snapshots
    printf 'x' > .ddev/db_snapshots/snap && chmod 666 .ddev/db_snapshots/snap
    printf 'gen\\n' > .ddev/.ddev-docker-compose-full.yaml
    chmod 664 .ddev/.ddev-docker-compose-full.yaml
    chmod 775 .ddev/nginx_full
    ;;
esac
echo "ok $1"
`);
	fs.chmodSync(bin, 0o755);
	const calls = () => (fs.existsSync(argv) ? fs.readFileSync(argv, 'utf8').trim().split('\n').map((l) => l.replace(/\|$/, '').split('|')) : []);
	return { bin, calls };
}

const createArgs = { project: 'site', project_type: 'wordpress', php_version: '8.3', database: 'mariadb:11.4', port: 3001, docroot: 'web' };
const text = (r) => r.content[0].text;

// Config

test('loadConfig gives the defaults when the file is missing', () => {
	assert.deepEqual(m.loadConfig('/nonexistent/ddev-mcp.json'), m.DEFAULTS);
	assert.equal(m.DEFAULTS.stateDir, '/var/lib/ddev-mcp');
});

test('loadConfig refuses bad JSON, non-objects, unknown keys and bad types', () => {
	const file = path.join(tmp('cfg-'), 'c.json');
	const bad = (value, re) => {
		fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
		assert.throws(() => m.loadConfig(file), re);
	};
	bad('{ not json', /c\.json: /);
	bad('null', /must be a JSON object/);
	bad('[]', /must be a JSON object/);
	bad('"x"', /must be a JSON object/);
	bad({ projectDirs: '/x' }, /unknown config key: projectDirs/);
	bad('{"__proto__": {}}', /unknown config key: __proto__/);
	bad({ projectsDir: 'relative' }, /projectsDir must be an absolute path/);
	bad({ stateDir: 'state' }, /stateDir must be an absolute path/);
	bad({ ddev: 'ddev' }, /ddev must be an absolute path/);
	bad({ logFile: 'log' }, /logFile must be an absolute path/);
	bad({ projectTypes: 'wordpress' }, /projectTypes must be a non-empty list of strings/);
	bad({ phpVersions: [8.3] }, /phpVersions must be a non-empty list of strings/);
	bad({ databases: [] }, /databases must be a non-empty list of strings/);
	bad({ portMin: '3000' }, /portMin must be an integer/);
	bad({ portMax: 70000 }, /portMax must be an integer from 1 to 65535/);
	bad({ portMin: 4000, portMax: 3000 }, /portMin must not be greater than portMax/);
	bad({ timeoutSeconds: 0 }, /timeoutSeconds must be a positive integer/);
	bad({ maxOutput: 1.5 }, /maxOutput must be a positive integer/);
	bad({ dockerHost: 5 }, /dockerHost must be a string or null/);
	bad({ previewHost: null }, /previewHost must be a non-empty string/);
	fs.writeFileSync(file, JSON.stringify({ logFile: '/tmp/x.log', dockerHost: null, stateDir: '/srv/state' }));
	assert.equal(m.loadConfig(file).stateDir, '/srv/state');
});

// Arguments

test('validate checks enums, patterns, integer ranges and lists', () => {
	const tools = m.buildTools(m.DEFAULTS);
	const schema = tools.ddev_create.inputSchema;
	assert.doesNotThrow(() => m.validate(schema, createArgs));
	assert.throws(() => m.validate(schema, { ...createArgs, php_version: '7.4' }), /php_version must be one of/);
	assert.throws(() => m.validate(schema, { ...createArgs, port: 80 }), /port must be an integer from 3000 to 3999/);
	assert.throws(() => m.validate(schema, { ...createArgs, project: '../etc' }), /project does not match/);
	assert.throws(() => m.validate(schema, { ...createArgs, extra: 1 }), /unknown argument: extra/);
	const { port, ...noPort } = createArgs;
	assert.throws(() => m.validate(schema, noPort), /missing argument: port/);
	assert.throws(() => m.validate(tools.wp.inputSchema, { project: 'site', args: ['ok', 1] }), /args must be a list of strings/);
});

test('validate refuses prototype names and null values', () => {
	const schema = m.buildTools(m.DEFAULTS).wp.inputSchema;
	for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
		const args = JSON.parse(`{"project": "site", "args": [], "${key}": 1}`);
		assert.throws(() => m.validate(schema, args), new RegExp(`unknown argument: ${key}`));
	}
	assert.throws(() => m.validate(schema, { project: null, args: [] }), /missing argument: project/);
	assert.throws(() => m.validate(schema, null), /arguments must be an object/);
	assert.throws(() => m.validate(schema, []), /arguments must be an object/);
});

// Docroot

test('docroot reads the registry entry or the config and refuses unsafe values', () => {
	const dir = tmp('docroot-');
	fs.mkdirSync(path.join(dir, '.ddev'));
	const cfg = (yaml) => fs.writeFileSync(path.join(dir, '.ddev', 'config.yaml'), yaml);
	cfg('name: a\ndocroot: web # the public folder\n');
	assert.equal(m.docroot(dir), 'web');
	cfg('name: a\ndocroot: "public/wp" # comment\n');
	assert.equal(m.docroot(dir), 'public/wp');
	cfg('name: a\n');
	assert.equal(m.docroot(dir), '');
	cfg('docroot: "../x"\n');
	assert.throws(() => m.docroot(dir), /bad docroot/);
	cfg('docroot: /etc\n');
	assert.throws(() => m.docroot(dir), /bad docroot/);
	assert.equal(m.docroot(dir, { docroot: 'from-registry' }), 'from-registry');
	assert.throws(() => m.docroot(dir, { docroot: '/abs' }), /bad docroot/);
	assert.throws(() => m.docroot(dir, { docroot: 'a/../../b' }), /bad docroot/);
});

// Project checks

test('verifyProject accepts a project in the form ddev_create leaves it', () => {
	const config = tempConfig();
	const { dir } = makeProject(config, 'site');
	fs.writeFileSync(path.join(dir, '.ddev', 'db_snapshots', 'dump.gz'), 'x');
	fs.chmodSync(path.join(dir, '.ddev', 'db_snapshots', 'dump.gz'), 0o666);
	const p = m.verifyProject(config, 'site');
	assert.equal(p.dir, dir);
	assert.equal(p.docroot, 'web');
});

test('verifyProject refuses bad names and projects without a registry entry', () => {
	const config = tempConfig();
	assert.throws(() => m.verifyProject(config, '../x'), /bad project name/);
	const { dir } = makeProject(config, 'site');
	fs.rmSync(path.join(config.stateDir, 'site.json'));
	assert.throws(() => m.verifyProject(config, 'site'), /not created by ddev-mcp/);
	fs.mkdirSync(path.join(config.projectsDir, 'own', '.ddev'), { recursive: true });
	assert.throws(() => m.verifyProject(config, 'own'), /not created by ddev-mcp/);
	assert.ok(fs.existsSync(dir));
});

test('verifyProject refuses a symlinked project folder', () => {
	const config = tempConfig();
	const { dir } = makeProject(config, 'site');
	fs.renameSync(dir, path.join(config.projectsDir, 'real'));
	fs.symlinkSync(path.join(config.projectsDir, 'real'), dir);
	assert.throws(() => m.verifyProject(config, 'site'), /is not a real folder/);
});

test('verifyProject refuses a project folder without the sticky bit', () => {
	const config = tempConfig();
	const { dir } = makeProject(config, 'site');
	fs.chmodSync(dir, 0o2775);
	assert.throws(() => m.verifyProject(config, 'site'), /has no sticky bit/);
});

test('verifyProject refuses a project folder or .ddev that was replaced', () => {
	const config = tempConfig();
	const a = makeProject(config, 'site');
	const b = makeProject(config, 'other');
	// Swap in another folder with a valid tree: the inode differs.
	fs.renameSync(a.dir, path.join(config.projectsDir, 'site-old'));
	fs.renameSync(b.dir, a.dir);
	assert.throws(() => m.verifyProject(config, 'site'), /is not the folder that ddev_create made/);
	const c = makeProject(config, 'third');
	fs.renameSync(c.ddev, path.join(c.dir, '.ddev-old'));
	fs.cpSync(path.join(c.dir, '.ddev-old'), c.ddev, { recursive: true });
	fs.chmodSync(c.ddev, 0o755);
	assert.throws(() => m.verifyProject(config, 'third'), /\.ddev is not the folder that ddev_create made/);
});

test('verifyProject refuses a group-writable projectsDir without the sticky bit', () => {
	const config = tempConfig();
	makeProject(config, 'site');
	fs.chmodSync(config.projectsDir, 0o2775);
	assert.throws(() => m.verifyProject(config, 'site'), /no sticky bit/);
	fs.chmodSync(config.projectsDir, 0o3775);
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));
});

test('verifyProject refuses a .ddev symlink', () => {
	const config = tempConfig();
	const { ddev } = makeProject(config, 'site');
	fs.renameSync(ddev, `${ddev}-real`);
	fs.symlinkSync(`${ddev}-real`, ddev);
	assert.throws(() => m.verifyProject(config, 'site'), /\.ddev is not a real folder/);
});

test('verifyProject refuses symlinks and hard links inside .ddev', () => {
	const config = tempConfig();
	const { ddev } = makeProject(config, 'site');
	fs.symlinkSync('/etc/passwd', path.join(ddev, 'link.yaml'));
	assert.throws(() => m.verifyProject(config, 'site'), /\.ddev\/link\.yaml is a symlink/);
	fs.rmSync(path.join(ddev, 'link.yaml'));
	fs.linkSync(path.join(ddev, 'config.yaml'), path.join(path.dirname(ddev), 'outside'));
	assert.throws(() => m.verifyProject(config, 'site'), /has more than one hard link/);
});

test('verifyProject refuses group- or other-writable entries in .ddev', () => {
	const config = tempConfig();
	const { ddev } = makeProject(config, 'site', { files: { 'nginx_full/nginx-site.conf': 'server {}\n' } });
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));
	fs.chmodSync(path.join(ddev, 'nginx_full', 'nginx-site.conf'), 0o664);
	assert.throws(() => m.verifyProject(config, 'site'), /\.ddev\/nginx_full\/nginx-site\.conf is writable by group or others/);
	fs.chmodSync(path.join(ddev, 'nginx_full', 'nginx-site.conf'), 0o644);
	fs.chmodSync(path.join(ddev, 'nginx_full'), 0o757);
	assert.throws(() => m.verifyProject(config, 'site'), /\.ddev\/nginx_full is writable by group or others/);
	fs.chmodSync(path.join(ddev, 'nginx_full'), 0o755);
	fs.chmodSync(ddev, 0o775);
	assert.throws(() => m.verifyProject(config, 'site'), /\.ddev is writable by group or others/);
});

test('verifyProject ignores db_snapshots contents but refuses a db_snapshots symlink', () => {
	const config = tempConfig();
	const { ddev } = makeProject(config, 'site');
	const snaps = path.join(ddev, 'db_snapshots');
	fs.symlinkSync('/etc', path.join(snaps, 'any-link'));
	fs.writeFileSync(path.join(snaps, 'open'), 'x');
	fs.chmodSync(path.join(snaps, 'open'), 0o666);
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));
	fs.rmSync(snaps, { recursive: true });
	fs.symlinkSync(os.homedir(), snaps);
	assert.throws(() => m.verifyProject(config, 'site'), /\.ddev\/db_snapshots is a symlink/);
});

test('verifyProject refuses a missing or changed read-only compose file', () => {
	const config = tempConfig();
	const { ddev } = makeProject(config, 'site');
	const ro = path.join(ddev, m.RO_COMPOSE_FILE);
	fs.writeFileSync(ro, m.RO_COMPOSE.replace('read_only: true', 'read_only: false'));
	assert.throws(() => m.verifyProject(config, 'site'), /docker-compose\.ddev-ro\.yaml is missing or changed/);
	fs.rmSync(ro);
	assert.throws(() => m.verifyProject(config, 'site'), /docker-compose\.ddev-ro\.yaml is missing or changed/);
});

test('verifyProject keeps the exec-host scan as an extra check', () => {
	const config = tempConfig();
	makeProject(config, 'hooked', { files: { 'config.hooks.yaml': 'hooks:\n  post-start:\n    - exec-host: id\n' } });
	assert.throws(() => m.verifyProject(config, 'hooked'), /refused: \.ddev\/config\.hooks\.yaml has an exec-host hook/);
});

test('verifyProject refuses a docroot path with a symlink', () => {
	const config = tempConfig();
	const { dir } = makeProject(config, 'site');
	fs.symlinkSync(os.homedir(), path.join(dir, 'web'));
	assert.throws(() => m.verifyProject(config, 'site'), /docroot web contains a symlink/);
});

// Hardening

test('hardenDdev removes group and other write except in db_snapshots', () => {
	const config = tempConfig();
	const { ddev } = makeProject(config, 'site', { files: { 'nginx_full/nginx-site.conf': 'server {}\n' } });
	const conf = path.join(ddev, 'nginx_full', 'nginx-site.conf');
	fs.chmodSync(conf, 0o666);
	fs.chmodSync(path.join(ddev, 'nginx_full'), 0o777);
	fs.chmodSync(ddev, 0o775);
	fs.writeFileSync(path.join(ddev, 'db_snapshots', 'snap'), 'x');
	fs.chmodSync(path.join(ddev, 'db_snapshots', 'snap'), 0o666);
	m.hardenDdev(ddev);
	const mode = (p) => fs.lstatSync(p).mode & 0o7777;
	assert.equal(mode(conf), 0o644);
	assert.equal(mode(path.join(ddev, 'nginx_full')), 0o755);
	assert.equal(mode(ddev), 0o755);
	assert.equal(mode(path.join(ddev, 'db_snapshots')), 0o777);
	assert.equal(mode(path.join(ddev, 'db_snapshots', 'snap')), 0o666);
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));
});

test('hardenDdev refuses symlinks and does not follow them', () => {
	const config = tempConfig();
	const { ddev } = makeProject(config, 'site');
	const target = path.join(tmp('target-'), 'file');
	fs.writeFileSync(target, 'x');
	fs.chmodSync(target, 0o666);
	fs.symlinkSync(target, path.join(ddev, 'evil.yaml'));
	assert.throws(() => m.hardenDdev(ddev), /\.ddev\/evil\.yaml is a symlink/);
	assert.equal(fs.statSync(target).mode & 0o777, 0o666);
});

// Tool calls with a fake ddev

test('ddev_create makes a registered, hardened project', async () => {
	const fake = fakeDdev();
	const config = tempConfig({ ddev: fake.bin });
	const server = m.createServer(config);
	const r = await server.callTool('ddev_create', createArgs);
	assert.equal(r.isError, false, text(r));
	assert.match(text(r), /ok config/);
	const dir = path.join(config.projectsDir, 'site');
	const ddev = path.join(dir, '.ddev');
	assert.equal(fs.lstatSync(dir).mode & 0o1000, 0o1000);
	assert.equal(fs.lstatSync(path.join(ddev, 'config.yaml')).mode & 0o777, 0o644);
	assert.equal(fs.readFileSync(path.join(ddev, m.RO_COMPOSE_FILE), 'utf8'), m.RO_COMPOSE);
	const entry = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'site.json'), 'utf8'));
	assert.equal(entry.docroot, 'web');
	assert.equal(entry.port, 3001);
	assert.equal(fs.statSync(path.join(config.stateDir, 'site.json')).mode & 0o777, 0o600);
	assert.deepEqual(fake.calls()[0], server.tools.ddev_create.run(createArgs));
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));

	const again = await server.callTool('ddev_create', createArgs);
	assert.equal(again.isError, true);
	assert.match(text(again), /already exists/);
});

test('ddev_create refuses an existing name, a dangling symlink and an old registry entry', async () => {
	const fake = fakeDdev();
	const config = tempConfig({ ddev: fake.bin });
	const server = m.createServer(config);
	fs.symlinkSync('/nonexistent/target', path.join(config.projectsDir, 'dangling'));
	let r = await server.callTool('ddev_create', { ...createArgs, project: 'dangling' });
	assert.equal(r.isError, true);
	assert.match(text(r), /already exists/);
	fs.mkdirSync(path.join(config.projectsDir, 'plain'));
	r = await server.callTool('ddev_create', { ...createArgs, project: 'plain' });
	assert.match(text(r), /already exists/);
	fs.writeFileSync(path.join(config.stateDir, 'stale.json'), '{}');
	r = await server.callTool('ddev_create', { ...createArgs, project: 'stale' });
	assert.match(text(r), /stale\.json already exists/);
	assert.deepEqual(fake.calls(), []);
});

test('ddev_create refuses a missing projectsDir or stateDir', async () => {
	const fake = fakeDdev();
	const config = tempConfig({ ddev: fake.bin });
	const server = m.createServer({ ...config, projectsDir: path.join(config.projectsDir, 'missing') });
	let r = await server.callTool('ddev_create', createArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /ENOENT/);
	assert.ok(!fs.existsSync(path.join(config.projectsDir, 'missing')));
	r = await m.createServer({ ...config, stateDir: path.join(config.stateDir, 'missing') }).callTool('ddev_create', createArgs);
	assert.match(text(r), /stateDir .* is missing/);
});

test('ddev_create leaves the project unregistered when ddev config fails', async () => {
	const fake = fakeDdev('[ "$1" = config ] && { echo boom >&2; exit 3; }');
	const config = tempConfig({ ddev: fake.bin });
	const r = await m.createServer(config).callTool('ddev_create', createArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /boom/);
	assert.match(text(r), /exit 3/);
	assert.match(text(r), /is not registered/);
	assert.ok(!fs.existsSync(path.join(config.stateDir, 'site.json')));
});

test('project tools verify, run ddev, fix group write in the container and harden .ddev', async () => {
	const fake = fakeDdev();
	const config = tempConfig({ ddev: fake.bin });
	const server = m.createServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	const ddev = path.join(config.projectsDir, 'site', '.ddev');

	const start = await server.callTool('ddev_start', { project: 'site' });
	assert.equal(start.isError, false, text(start));
	assert.equal(fs.lstatSync(path.join(ddev, '.ddev-docker-compose-full.yaml')).mode & 0o777, 0o644);
	assert.equal(fs.lstatSync(path.join(ddev, 'nginx_full')).mode & 0o777, 0o755);
	assert.equal(fs.lstatSync(path.join(ddev, 'db_snapshots', 'snap')).mode & 0o777, 0o666);

	const wp = await server.callTool('wp', { project: 'site', args: ['plugin', 'list'] });
	assert.equal(wp.isError, false, text(wp));
	const calls = fake.calls();
	assert.deepEqual(calls.at(-2), m.inWeb(['wp', 'plugin', 'list'], '/var/www/html/web'));
	assert.deepEqual(calls.at(-1), m.GROUP_WRITE_FIX);

	const stop = await server.callTool('ddev_stop', { project: 'site' });
	assert.equal(stop.isError, false);
	assert.deepEqual(fake.calls().at(-1), ['stop']);

	fs.rmSync(path.join(config.stateDir, 'site.json'));
	const refused = await server.callTool('ddev_start', { project: 'site' });
	assert.equal(refused.isError, true);
	assert.match(text(refused), /not created by ddev-mcp/);
	assert.deepEqual(fake.calls().at(-1), ['stop']);
	const log = fs.readFileSync(config.logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.ok(log.some((e) => e.refused && /not created by ddev-mcp/.test(e.refused)));
});

test('runDdev reports spawn errors, signals and timeouts', async () => {
	const config = tempConfig({ ddev: '/nonexistent/ddev' });
	let r = await m.createServer(config).callTool('ddev_list', {});
	assert.equal(r.isError, true);
	assert.match(text(r), /error: spawn \/nonexistent\/ddev ENOENT/);

	const fake = fakeDdev('[ "$1" = list ] && exec sleep 5');
	r = await m.createServer({ ...config, ddev: fake.bin, timeoutSeconds: 0.3 }).callTool('ddev_list', {});
	assert.equal(r.isError, true);
	assert.match(text(r), /signal SIGTERM, timed out after 0\.3 s/);
});

test('output is cut keeping the head and the tail', () => {
	assert.equal(m.cutOutput('short', 100), 'short');
	const out = m.cutOutput('H'.repeat(50) + 'x'.repeat(1000) + 'T'.repeat(80), 100);
	assert.ok(out.startsWith('H'.repeat(20) + '\n[... 1030 characters cut ...]\n'));
	assert.ok(out.endsWith('T'.repeat(80)));
});

test('container commands use raw exec with umask 002', () => {
	assert.deepEqual(m.inWeb(['wp', 'plugin', 'list'], '/var/www/html/web'), [
		'exec', '--raw', '--dir', '/var/www/html/web', '--', 'bash', '-c', 'umask 002; exec "$@"', 'bash', 'wp', 'plugin', 'list',
	]);
	assert.deepEqual(m.GROUP_WRITE_FIX.slice(0, 5), ['exec', '--raw', '--', 'find', '/var/www/html']);
});

test('ddev_create builds a fixed set of flags', () => {
	const tools = m.buildTools({ ...m.DEFAULTS, previewHost: 'preview.example' });
	const args = tools.ddev_create.run(createArgs);
	assert.ok(args.includes('--host-webserver-port=3001'));
	assert.ok(args.includes('--web-environment-add=DDEV_PRIMARY_URL=http://preview.example:3001,WP_CLI_ALLOW_ROOT=1'));
});

// JSON-RPC

test('the server lists tools and has no add-on tool', async () => {
	const server = m.createServer(tempConfig());
	const list = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
	const names = list.result.tools.map((t) => t.name);
	assert.ok(names.includes('wp') && names.includes('ddev_create'));
	assert.ok(!names.some((n) => /add.?on/i.test(n)));
	assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('handle refuses invalid messages and unknown tools', async () => {
	const server = m.createServer(tempConfig());
	const code = async (msg) => {
		const r = await server.handle(msg);
		return r && r.error && [r.id, r.error.code];
	};
	assert.deepEqual(await code(null), [null, -32600]);
	assert.deepEqual(await code([{ jsonrpc: '2.0', id: 1, method: 'ping' }]), [null, -32600]);
	assert.deepEqual(await code(5), [null, -32600]);
	assert.deepEqual(await code({ jsonrpc: '2.0', id: null, method: 'ping' }), [null, -32600]);
	assert.deepEqual(await code({ jsonrpc: '2.0', id: {}, method: 'ping' }), [null, -32600]);
	assert.deepEqual(await code({ jsonrpc: '2.0' }), [null, -32600]);
	assert.deepEqual(await code({ jsonrpc: '2.0', id: 3, method: 7 }), [3, -32600]);
	assert.equal(await server.handle({ jsonrpc: '2.0', id: 4, result: {} }), null);
	assert.deepEqual(await code({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'constructor', arguments: {} } }), [5, -32602]);
	assert.deepEqual(await code({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: {} }), [6, -32602]);
	assert.deepEqual(await code({ jsonrpc: '2.0', id: 7, method: 'tools/call' }), [7, -32602]);
	assert.deepEqual(await code({ jsonrpc: '2.0', id: 8, method: 'nope' }), [8, -32601]);
	const bad = await server.handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'wp', arguments: { project: 'x' } } });
	assert.equal(bad.result.isError, true);
	assert.match(bad.result.content[0].text, /missing argument: args/);
});

test('initialize answers a supported protocol version or the newest one', async () => {
	const server = m.createServer(tempConfig());
	const version = async (v) => (await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: v } })).result.protocolVersion;
	assert.deepEqual(m.SUPPORTED, ['2025-06-18', '2025-03-26', '2024-11-05']);
	assert.equal(await version('2025-03-26'), '2025-03-26');
	assert.equal(await version('2024-11-05'), '2024-11-05');
	assert.equal(await version('1999-01-01'), '2025-06-18');
	assert.equal(await version(undefined), '2025-06-18');
});

test('the connection caps line length, answers bad lines and keeps working', async () => {
	const out = [];
	const conn = m.createConnection(m.createServer(tempConfig()), (s) => out.push(JSON.parse(s)), { maxLine: 100 });
	conn.push('x'.repeat(60));
	conn.push('x'.repeat(60));
	conn.push(Buffer.from('x'.repeat(60) + '\n{"jsonrpc":"2.0","id":1,"method":"ping"}\nnull\n{bad\n'));
	conn.push('{"jsonrpc":"2.0","id":2,"method":"ping"}');
	conn.end();
	await conn.drain();
	assert.deepEqual(out.map((r) => (r.error ? r.error.code : r.result)), [-32600, {}, -32600, -32700, {}]);
	assert.match(out[0].error.message, /longer than 100 bytes/);
	assert.deepEqual(out.map((r) => r.id), [null, 1, null, null, 2]);
});

test('the connection runs one message at a time, in order, and answers internal errors', async () => {
	let active = 0;
	let most = 0;
	const server = {
		async handle(msg) {
			active++;
			most = Math.max(most, active);
			await new Promise((r) => setTimeout(r, 5));
			active--;
			if (msg.id === 2) throw new Error('bug');
			return { jsonrpc: '2.0', id: msg.id, result: {} };
		},
	};
	const out = [];
	const conn = m.createConnection(server, (s) => out.push(JSON.parse(s)));
	conn.push([1, 2, 3].map((id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })).join('\n') + '\n');
	await conn.drain();
	assert.equal(most, 1);
	assert.deepEqual(out.map((r) => r.id), [1, 2, 3]);
	assert.equal(out[1].error.code, -32603);
});
