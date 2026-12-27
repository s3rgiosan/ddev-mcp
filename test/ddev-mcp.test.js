'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const m = require('../ddev-mcp');

// main() sets umask 022, and the tests do not call main(). Set the same
// umask so that the result does not depend on the shell (Ubuntu uses 002).
process.umask(0o022);

// Every folder that tmp() makes is removed when the suite ends.
const tmpDirs = [];
const tmp = (prefix) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
};

// Gives back the access to folders that a test closed, without following symlinks.
function reopen(p) {
	let s;
	try {
		s = fs.lstatSync(p);
	} catch {
		return;
	}
	if (!s.isDirectory()) return;
	try {
		fs.chmodSync(p, 0o700);
		for (const name of fs.readdirSync(p)) reopen(path.join(p, name));
	} catch {}
}

after(() => {
	for (const dir of tmpDirs) {
		reopen(dir);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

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
	const lists = path.join(dir, 'lists');
	const listOut = path.join(dir, 'list.json');
	fs.writeFileSync(bin, `#!/bin/sh
# The name check of ddev_create and ddev_clone. Kept out of argv, so the
# other tests see only the project commands. list.json replaces the answer;
# an extra script can change it through $listfile.
listfile='${listOut}'
if [ "$1" = list ] && [ "$2" = --json-output ]; then
  printf '%s\\n' "$(pwd -P)" >> '${lists}'
  if [ -f '${listOut}' ]; then cat '${listOut}'; else printf '%s\\n' '{"level":"info","msg":"No DDEV projects were found.","raw":[],"time":"2026-01-01T00:00:00Z"}'; fi
  exit 0
fi
# One write per call, so calls that run at the same time do not mix.
# The unit separator splits the arguments: they can hold "|".
sep=$(printf '\\037')
line=''
for a in "$@"; do line="$line$a$sep"; done
printf '%s\\n' "$line" >> '${argv}'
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
	const calls = () => (fs.existsSync(argv) ? fs.readFileSync(argv, 'utf8').trim().split('\n').map((l) => l.replace(/\x1f$/, '').split('\x1f')) : []);
	// The folders of the name checks, and the answer to the next ones.
	const listCalls = () => (fs.existsSync(lists) ? fs.readFileSync(lists, 'utf8').trim().split('\n') : []);
	const setList = (body) => fs.writeFileSync(listOut, body);
	return { bin, calls, listCalls, setList };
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
	bad({ cloneMaxBytes: 0 }, /cloneMaxBytes must be a positive integer/);
	bad({ cloneMaxFiles: '10' }, /cloneMaxFiles must be a positive integer/);
	bad({ dockerHost: 5 }, /dockerHost must be a string or null/);
	bad({ previewHost: null }, /previewHost must be a host name/);
	bad({ previewPort: 'no' }, /previewPort must be true or false/);
	bad({ previewHost: 'a.example,EVIL=1' }, /previewHost must be a host name/);
	bad({ previewHost: '{other}.example' }, /previewHost must be a host name/);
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

test('verifyProject checks top-level symlinks in the docroot folder', () => {
	const config = tempConfig();
	const { dir } = makeProject(config, 'site');
	const web = path.join(dir, 'web');
	fs.mkdirSync(web);

	fs.symlinkSync(path.join(dir, 'missing'), path.join(web, 'dangling.php'));
	assert.throws(() => m.verifyProject(config, 'site'), /is a symlink that points nowhere/);
	fs.rmSync(path.join(web, 'dangling.php'));

	const outside = tmp('outside-');
	fs.symlinkSync(outside, path.join(web, 'wp-config-ddev.php'));
	assert.throws(() => m.verifyProject(config, 'site'), /is a symlink out of the project/);
	fs.rmSync(path.join(web, 'wp-config-ddev.php'));

	fs.writeFileSync(path.join(dir, 'real.php'), 'x');
	fs.symlinkSync(path.join(dir, 'real.php'), path.join(web, 'inside.php'));
	assert.equal(m.verifyProject(config, 'site').dir, dir);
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
	assert.equal(fs.lstatSync(dir).mode & 0o7777, 0o3775);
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
	assert.match(text(r), /was removed\./);
	assert.ok(!fs.existsSync(path.join(config.projectsDir, 'site')));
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

test('runDdev timeout kills the whole process group', async () => {
	const pidfile = path.join(tmp('pid-'), 'pid');
	const fake = fakeDdev(`[ "$1" = list ] && { sleep 300 & echo $! > '${pidfile}'; wait; }`);
	const config = tempConfig({ ddev: fake.bin, timeoutSeconds: 0.5 });
	const r = await m.createServer(config).callTool('ddev_list', {});
	assert.equal(r.isError, true);
	assert.match(text(r), /timed out after 0\.5 s/);
	const pid = Number(fs.readFileSync(pidfile, 'utf8').trim());
	assert.ok(pid > 0);
	let gone = false;
	for (let i = 0; i < 50 && !gone; i++) {
		try {
			process.kill(pid, 0);
			await new Promise((resolve) => setTimeout(resolve, 100));
		} catch (e) {
			gone = e.code === 'ESRCH';
		}
	}
	if (!gone) process.kill(pid, 'SIGKILL');
	assert.ok(gone, 'grandchild is still running');
});

test('runDdev stops a command that writes more than 16 MiB', async () => {
	const fake = fakeDdev(`[ "$1" = list ] && { head -c 20000000 /dev/zero | tr '\\0' x; sleep 60; }`);
	const config = tempConfig({ ddev: fake.bin });
	const started = Date.now();
	const r = await m.createServer(config).callTool('ddev_list', {});
	assert.ok(Date.now() - started < 20000);
	assert.equal(r.isError, true);
	assert.match(text(r), /signal SIGKILL, output over 16 MiB/);
	assert.ok(text(r).length <= config.maxOutput + 200);
});

test('ddev_list runs in the state folder', async () => {
	const out = path.join(tmp('cwd-'), 'pwd');
	const fake = fakeDdev(`[ "$1" = list ] && pwd -P > '${out}'`);
	const config = tempConfig({ ddev: fake.bin });
	const r = await m.createServer(config).callTool('ddev_list', {});
	assert.equal(r.isError, false, text(r));
	assert.equal(fs.readFileSync(out, 'utf8').trim(), fs.realpathSync(config.stateDir));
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
	assert.deepEqual(tools.ddev_create.run(createArgs), [
		'config',
		'--project-name=site',
		'--project-type=wordpress',
		'--php-version=8.3',
		'--database=mariadb:11.4',
		'--docroot=web',
		'--host-webserver-port=3001',
		'--bind-all-interfaces=true',
		'--web-environment-add=DDEV_PRIMARY_URL=http://preview.example:3001,WP_CLI_ALLOW_ROOT=1',
	]);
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
	assert.deepEqual(await code([]), [null, -32600]);
	assert.deepEqual(await code(5), [null, -32600]);
	assert.deepEqual(await code({ jsonrpc: '2.0', id: null, method: 'ping' }), [null, -32600]);
	assert.deepEqual(await code({ jsonrpc: '2.0', id: {}, method: 'ping' }), [null, -32600]);
	assert.deepEqual(await code({ jsonrpc: '2.0' }), [null, -32600]);
	assert.deepEqual(await code({ jsonrpc: '2.0', id: 3, method: 7 }), [3, -32600]);
	assert.equal(await server.handle({ jsonrpc: '2.0', id: 4, result: {} }), null);
	assert.equal(await server.handle({ jsonrpc: '2.0', id: 4, error: { code: 1, message: 'x' } }), null);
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
	conn.push(Buffer.from('x'.repeat(60) + '\n{"jsonrpc":"2.0","id":1,"method":"tools/list"}\nnull\n{bad\n'));
	conn.push('{"jsonrpc":"2.0","id":2,"method":"tools/list"}');
	conn.end();
	await conn.drain();
	assert.deepEqual(out.map((r) => (r.error ? r.error.code : 'ok')), [-32600, 'ok', -32600, -32700, 'ok']);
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
	conn.push([1, 2, 3].map((id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' })).join('\n') + '\n');
	await conn.drain();
	assert.equal(most, 1);
	assert.deepEqual(out.map((r) => r.id), [1, 2, 3]);
	assert.equal(out[1].error.code, -32603);
});

// ddev_import_db

// An intake folder and a clean-up folder in the form the admin sets them up.
function importConfig(fake) {
	const config = tempConfig({ ddev: fake.bin });
	const root = path.dirname(config.projectsDir);
	config.intakeDir = path.join(root, 'intake');
	config.sanitizeDir = path.join(root, 'sanitize');
	fs.mkdirSync(path.join(config.intakeDir, 'site'), { recursive: true });
	fs.writeFileSync(path.join(config.intakeDir, 'site', 'db.sql.gz'), zlib.gzipSync('CREATE TABLE t (a int);\n'));
	fs.mkdirSync(config.sanitizeDir);
	fs.writeFileSync(path.join(config.sanitizeDir, 'all.sql'), 'UPDATE `{prefix}users` SET user_email = 1;\n');
	return config;
}

// A fake ddev that also keeps the standard input of each mysql call, and
// fails the step named in FAIL_STEP.
function importFake(failStep = '') {
	const dir = tmp('fake-ddev-in-');
	const stdin = path.join(dir, 'stdin');
	const fake = fakeDdev(`
if [ "$1" = mysql ] || [ "$1" = import-db ]; then cat >> '${stdin}'; printf '\\n--\\n' >> '${stdin}'; fi
if [ "$1" = '${failStep}' ]; then echo "failed $1" >&2; exit 1; fi
if [ '${failStep}' = clean ] && [ "$1" = mysql ] && ! grep -q 'DROP DATABASE' '${stdin}'; then exit 1; fi
`);
	return { ...fake, inputs: () => (fs.existsSync(stdin) ? fs.readFileSync(stdin, 'utf8').split('\n--\n').filter(Boolean) : []) };
}

const importArgs = { project: 'site', file: 'db.sql.gz', table_prefix: 'wp_' };

test('ddev_import_db exists only with intakeDir, and needs sanitizeDir', () => {
	assert.ok(!('ddev_import_db' in m.buildTools(m.DEFAULTS)));
	assert.ok('ddev_import_db' in m.buildTools({ ...m.DEFAULTS, intakeDir: '/srv/intake', sanitizeDir: '/etc/s' }));
	const dir = tmp('cfg-');
	const file = path.join(dir, 'c.json');
	fs.writeFileSync(file, JSON.stringify({ intakeDir: '/srv/intake' }));
	assert.throws(() => m.loadConfig(file), /sanitizeDir is required/);
	fs.writeFileSync(file, JSON.stringify({ intakeDir: 'relative', sanitizeDir: '/etc/s' }));
	assert.throws(() => m.loadConfig(file), /intakeDir must be an absolute path/);
});

test('importPlan reads all.sql and the project file and fills in the prefix', () => {
	const config = importConfig(importFake());
	fs.writeFileSync(path.join(config.sanitizeDir, 'site.sql'), 'DELETE FROM `{prefix}form_entries`;\n');
	fs.writeFileSync(path.join(config.sanitizeDir, 'other.sql'), 'NOT THIS;\n');
	const plan = m.importPlan(config, 'site', 'db.sql.gz', 'abc_');
	assert.equal(plan.dump, path.join(config.intakeDir, 'site', 'db.sql.gz'));
	assert.equal(plan.files, 2);
	assert.match(plan.sql, /UPDATE `abc_users`/);
	assert.match(plan.sql, /DELETE FROM `abc_form_entries`/);
	assert.doesNotMatch(plan.sql, /\{prefix\}|NOT THIS/);
});

test('importPlan refuses bad names, symlinks, hard links and writable files', () => {
	const config = importConfig(importFake());
	const dump = path.join(config.intakeDir, 'site', 'db.sql.gz');
	assert.throws(() => m.importPlan(config, 'site', '../x.sql', 'wp_'), /bad file name/);
	assert.throws(() => m.importPlan(config, 'site', 'db.zip', 'wp_'), /bad file name/);
	assert.throws(() => m.importPlan(config, 'site', 'db.sql.gz', 'wp_; DROP'), /bad table prefix/);
	assert.throws(() => m.importPlan(config, 'site', 'none.sql', 'wp_'), /does not exist/);
	fs.symlinkSync(dump, path.join(config.intakeDir, 'site', 'link.sql'));
	assert.throws(() => m.importPlan(config, 'site', 'link.sql', 'wp_'), /is a symlink/);
	fs.linkSync(dump, path.join(config.intakeDir, 'site', 'hard.sql'));
	assert.throws(() => m.importPlan(config, 'site', 'db.sql.gz', 'wp_'), /more than one hard link/);
	fs.rmSync(path.join(config.intakeDir, 'site', 'hard.sql'));
	fs.chmodSync(dump, 0o664);
	assert.throws(() => m.importPlan(config, 'site', 'db.sql.gz', 'wp_'), /writable by group or others/);
	fs.chmodSync(dump, 0o644);
	fs.chmodSync(path.join(config.intakeDir, 'site'), 0o775);
	assert.throws(() => m.importPlan(config, 'site', 'db.sql.gz', 'wp_'), /writable by group or others/);
	fs.chmodSync(path.join(config.intakeDir, 'site'), 0o755);
	fs.rmSync(path.join(config.sanitizeDir, 'all.sql'));
	assert.throws(() => m.importPlan(config, 'site', 'db.sql.gz', 'wp_'), /all.sql does not exist/);
});

test('ddev_import_db imports, then cleans up in the same call', async () => {
	const fake = importFake();
	const config = importConfig(fake);
	const server = m.createServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	const r = await server.callTool('ddev_import_db', importArgs);
	assert.equal(r.isError, false, text(r));
	const calls = fake.calls();
	assert.deepEqual(calls.at(-3), ['import-db', '--no-progress']);
	assert.deepEqual(calls.at(-2), ['mysql']);
	assert.deepEqual(calls.at(-1), ['restart', '-y']);
	assert.deepEqual(fake.inputs().map((i) => i.trim()), ['CREATE TABLE t (a int);', '-- all.sql\nUPDATE `wp_users` SET user_email = 1;']);
	assert.match(text(r), /clean-up \(1 SQL file\)/);
});

test('ddev_import_db empties the database when the import or the clean-up fails', async () => {
	for (const step of ['import-db', 'clean']) {
		const fake = importFake(step);
		const config = importConfig(fake);
		const server = m.createServer(config);
		assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
		const r = await server.callTool('ddev_import_db', importArgs);
		assert.equal(r.isError, true, step);
		assert.match(text(r), /the database was emptied/);
		const inputs = fake.inputs();
		assert.equal(inputs.at(-1).trim(), m.WIPE_DB.trim(), step);
		assert.equal(inputs.length, step === 'clean' ? 3 : 2, step);
	}
});

test('ddev_import_db refuses a project that ddev_create did not make', async () => {
	const fake = importFake();
	const config = importConfig(fake);
	const server = m.createServer(config);
	const r = await server.callTool('ddev_import_db', importArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /not created by ddev-mcp/);
	assert.deepEqual(fake.calls(), []);
});

test('previewHost can hold {project}', () => {
	const config = { ...m.DEFAULTS, previewHost: '{project}.dev.internal' };
	assert.equal(m.previewUrl(config, 'site', 3801), 'http://site.dev.internal:3801');
	const args = m.buildTools(config).ddev_create.run({ project: 'site', project_type: 'wordpress', php_version: '8.3', database: 'mariadb:11.8', port: 3801, docroot: 'web' });
	assert.ok(args.includes('--web-environment-add=DDEV_PRIMARY_URL=http://site.dev.internal:3801,WP_CLI_ALLOW_ROOT=1'));
});

test('previewPort false leaves the port out of the preview URL', () => {
	const config = { ...m.DEFAULTS, previewHost: '{project}.dev.internal', previewPort: false };
	assert.equal(m.previewUrl(config, 'site', 3801), 'http://site.dev.internal');
	const args = m.buildTools(config).ddev_create.run({ project: 'site', project_type: 'wordpress', php_version: '8.3', database: 'mariadb:11.8', port: 3801, docroot: 'web' });
	assert.ok(args.includes('--web-environment-add=DDEV_PRIMARY_URL=http://site.dev.internal,WP_CLI_ALLOW_ROOT=1'));
});

test('validate checks booleans, list item patterns and list length', () => {
	const schema = m.buildTools(m.DEFAULTS).ddev_create.inputSchema;
	assert.doesNotThrow(() => m.validate(schema, { ...createArgs, subdomains: ['shop'], disable_settings_management: true, production_url: 'https://example.com' }));
	assert.throws(() => m.validate(schema, { ...createArgs, disable_settings_management: 'yes' }), /must be true or false/);
	assert.throws(() => m.validate(schema, { ...createArgs, subdomains: ['Shop.x'] }), /subdomains item "Shop.x" does not match/);
	assert.throws(() => m.validate(schema, { ...createArgs, subdomains: Array(21).fill('a') }), /more than 20 items/);
	assert.throws(() => m.validate(schema, { ...createArgs, production_url: 'https://example.com/path' }), /production_url does not match/);
	assert.throws(() => m.validate(schema, { ...createArgs, production_url: 'https://example.com";evil' }), /production_url does not match/);
});

test('ddev_create adds the settings flag only when asked', () => {
	const tools = m.buildTools(m.DEFAULTS);
	assert.ok(!tools.ddev_create.run(createArgs).some((a) => a.startsWith('--disable-settings-management')));
	assert.ok(tools.ddev_create.run({ ...createArgs, disable_settings_management: true }).includes('--disable-settings-management=true'));
});

test('ddev_create writes host names and the production media redirect', async () => {
	const fake = fakeDdev();
	const config = tempConfig({ ddev: fake.bin, previewHost: '{project}.dev.internal', previewPort: false });
	const server = m.createServer(config);
	const r = await server.callTool('ddev_create', { ...createArgs, subdomains: ['shop'], production_url: 'https://example.com' });
	assert.equal(r.isError, false, text(r));
	const ddev = path.join(config.projectsDir, 'site', '.ddev');
	const hosts = fs.readFileSync(path.join(ddev, m.HOSTS_COMPOSE_FILE), 'utf8');
	assert.equal(hosts, m.hostsCompose(['site.dev.internal', 'shop.site.dev.internal']));
	assert.match(hosts, /- "shop\.site\.dev\.internal:127\.0\.0\.1"/);
	const media = fs.readFileSync(path.join(ddev, m.MEDIA_CONF_FILE), 'utf8');
	assert.match(media, /if \(\$host = "shop\.site\.dev\.internal"\) \{\n {8}return 302 https:\/\/shop\.example\.com\$request_uri;/);
	assert.match(media, /\n {4}return 302 https:\/\/example\.com\$request_uri;\n\}/);
	assert.match(media, /add_header Referrer-Policy same-origin always;/);
	for (const f of [m.HOSTS_COMPOSE_FILE, m.MEDIA_CONF_FILE]) assert.equal(fs.statSync(path.join(ddev, f)).mode & 0o777, 0o644);
	const entry = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'site.json'), 'utf8'));
	assert.deepEqual(entry.subdomains, ['shop']);
	assert.equal(entry.production_url, 'https://example.com');
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));
});

test('ddev_create writes no host names for an IP address or a URL with a port', async () => {
	for (const extra of [{ previewHost: '100.64.0.1', previewPort: false }, { previewHost: '{project}.dev.internal', previewPort: true }]) {
		const fake = fakeDdev();
		const config = tempConfig({ ddev: fake.bin, ...extra });
		const r = await m.createServer(config).callTool('ddev_create', createArgs);
		assert.equal(r.isError, false, text(r));
		const ddev = path.join(config.projectsDir, 'site', '.ddev');
		assert.equal(fs.existsSync(path.join(ddev, m.HOSTS_COMPOSE_FILE)), false);
		assert.equal(fs.existsSync(path.join(ddev, m.MEDIA_CONF_FILE)), false);
	}
});

test('the group write fix skips folders that container root cannot read', () => {
	const i = m.GROUP_WRITE_FIX.indexOf('-readable');
	assert.ok(i > 0);
	assert.deepEqual(m.GROUP_WRITE_FIX.slice(i - 5, i + 7), ['-o', '-type', 'd', '(', '!', '-readable', '-o', '!', '-executable', ')', '-prune', '-o']);
});

test('the group write fix gives folders group write and setgid, and files group write', () => {
	const i = m.GROUP_WRITE_FIX.indexOf('-executable') + 4;
	assert.deepEqual(m.GROUP_WRITE_FIX.slice(i), [
		'-type', 'd', '-user', 'root', '-perm', '-g+rx', '(', '!', '-perm', '-g+w', '-o', '!', '-perm', '-g+s', ')',
		'-exec', 'chmod', 'g+ws', '{}', '+', '-o',
		'!', '-type', 'd', '!', '-type', 'l', '-user', 'root', '-perm', '/6000',
		'-exec', 'chmod', 'ug-s', '{}', '+', '-false', '-o',
		'!', '-type', 'd', '!', '-type', 'l', '!', '-perm', '-g+w', '-perm', '-g+r', '-user', 'root',
		'-exec', 'chmod', 'g+w', '{}', '+',
	]);
});

test('the group write fix skips files and folders without group read', () => {
	const fix = m.GROUP_WRITE_FIX;
	const dir = fix.indexOf('g+ws');
	assert.deepEqual(fix.slice(dir - 15, dir - 9), ['-user', 'root', '-perm', '-g+rx', '(', '!']);
	const file = fix.lastIndexOf('g+w');
	assert.deepEqual(fix.slice(file - 9, file - 3), ['!', '-perm', '-g+w', '-perm', '-g+r', '-user']);
	// The setuid clause has no group read condition.
	const i = fix.indexOf('/6000');
	assert.ok(!fix.slice(i - 9, i + 1).includes('-g+r'));
});

// ddev_clone and ddev_delete

// ddev_clone and ddev_delete need /proc/self/fd. pathWalk lets them run on
// other systems in the tests.
const cloneServer = (config) => m.createServer(config, { pathWalk: true });

// A fake ddev for clones. It keeps the folder name of each call, prints a
// dump for export-db, keeps the standard input of import-db and mysql, and
// fails the command named in failCmd.
function cloneFake(failCmd = '', extra = '') {
	const dir = tmp('fake-ddev-clone-');
	const where = path.join(dir, 'where');
	const stdin = path.join(dir, 'stdin');
	const fake = fakeDdev(`
printf '%s %s\\n' "$(basename "$PWD")" "$1" >> '${where}'
if [ "$1" = import-db ] || [ "$1" = mysql ]; then cat >> '${stdin}'; printf '\\n--\\n' >> '${stdin}'; fi
if [ "$1" = '${failCmd}' ]; then echo "failed $1" >&2; exit 1; fi
if [ "$1" = export-db ]; then printf 'SQL FROM %s\\n' "$(basename "$PWD")"; echo 'Wrote database dump' >&2; exit 0; fi
${extra}
`);
	const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
	return {
		...fake,
		where: () => lines(where).trim().split('\n').filter(Boolean),
		inputs: () => lines(stdin).split('\n--\n').filter(Boolean),
	};
}

const cloneArgs = { from: 'site', project: 'copy', port: 3002 };
const exists = (p) => fs.existsSync(p) || Boolean(fs.lstatSync(p, { throwIfNoEntry: false }));

// Lists every path under dir, relative, without following symlinks.
function listTree(dir, rel = '') {
	const out = [];
	for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
		const r = rel ? `${rel}/${name}` : name;
		out.push(r);
		if (fs.lstatSync(path.join(dir, r)).isDirectory()) out.push(...listTree(dir, r));
	}
	return out;
}

// A parent made by ddev_create, with site files, a git work tree, symlinks
// and a FIFO.
async function makeParent(server, config, extra = {}) {
	const r = await server.callTool('ddev_create', { ...createArgs, subdomains: ['shop'], production_url: 'https://example.com', disable_settings_management: true, ...extra });
	assert.equal(r.isError, false, text(r));
	const dir = path.join(config.projectsDir, 'site');
	const put = (rel, body = 'x') => {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), body);
	};
	put('web/index.php', '<?php');
	put('web/wp-content/uploads/a.jpg', 'jpg');
	put('web/wp-content/themes/theme/.git', 'gitdir: /srv/projects/.gitdirs/site/theme.git\n');
	put('web/wp-content/themes/theme/style.css', 'css');
	put('web/wp-content/themes/theme/vendor/lib/.git/HEAD', 'ref');
	put('web/wp-content/themes/theme/vendor/lib/lib.php', 'lib');
	put('web/wp-content/themes/other/style.css', 'other');
	fs.chmodSync(path.join(dir, 'web/index.php'), 0o4755);
	fs.symlinkSync('/etc', path.join(dir, 'web/wp-content/out'));
	fs.symlinkSync('../../../../..', path.join(dir, 'web/wp-content/themes/other/up'));
	fs.symlinkSync(path.join(dir, 'web/index.php'), path.join(dir, 'web/absolute.php'));
	fs.symlinkSync('index.php', path.join(dir, 'web/in.php'));
	fs.symlinkSync('../theme/style.css', path.join(dir, 'web/wp-content/themes/other/link.css'));
	fs.symlinkSync('style.css', path.join(dir, 'web/wp-content/themes/other/down.css'));
	// A chain: each target alone resolves inside, together they point out.
	fs.symlinkSync('../..', path.join(dir, 'web/wp-content/b'));
	fs.symlinkSync('b/../../..', path.join(dir, 'web/wp-content/a'));
	require('node:child_process').execFileSync('mkfifo', [path.join(dir, 'web/fifo')]);
	fs.writeFileSync(path.join(dir, '.ddev', 'marker.yaml'), 'parent only\n');
	return dir;
}

test('ddev_create stores disable_settings_management in the registry', async () => {
	for (const value of [true, false]) {
		const config = tempConfig({ ddev: fakeDdev().bin });
		const r = await cloneServer(config).callTool('ddev_create', { ...createArgs, disable_settings_management: value });
		assert.equal(r.isError, false, text(r));
		const entry = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'site.json'), 'utf8'));
		assert.equal(entry.disable_settings_management, value);
	}
});

test('settingsDisabled reads .ddev/config.yaml for older registry entries', () => {
	const dir = tmp('settings-');
	fs.mkdirSync(path.join(dir, '.ddev'));
	const cfg = (yaml) => fs.writeFileSync(path.join(dir, '.ddev', 'config.yaml'), yaml);
	cfg('name: a\ndisable_settings_management: true\n');
	assert.equal(m.settingsDisabled(dir, {}), true);
	cfg('name: a\ndisable_settings_management: false\n');
	assert.equal(m.settingsDisabled(dir, {}), false);
	cfg('name: a\n# disable_settings_management: true\n');
	assert.equal(m.settingsDisabled(dir, {}), false);
	assert.equal(m.settingsDisabled(dir, { disable_settings_management: true }), true);
});

test('symlinkInside accepts only relative targets without ".."', () => {
	assert.equal(m.symlinkInside('index.php'), true);
	assert.equal(m.symlinkInside('./sub/file'), true);
	assert.equal(m.symlinkInside('../../top'), false);
	assert.equal(m.symlinkInside('b/../../..'), false);
	assert.equal(m.symlinkInside('a/..'), false);
	assert.equal(m.symlinkInside('/etc'), false);
	assert.equal(m.symlinkInside('..'), false);
	assert.equal(m.symlinkInside(''), false);
});

test('urlReplacements matches the host name with a left and a right boundary', () => {
	const config = { ...m.DEFAULTS, previewHost: '{project}.example.internal', previewPort: false };
	const pairs = m.urlReplacements(config, 'p', 3001, 'q', 3002);
	assert.deepEqual(pairs, [['(?<![A-Za-z0-9-])p\\.example\\.internal(?![A-Za-z0-9-]|\\.[A-Za-z0-9])', 'q.example.internal']]);
	const re = new RegExp(pairs[0][0], 'g');
	const sub = (s) => s.replace(re, pairs[0][1]);
	assert.equal(sub('http://p.example.internal/x'), 'http://q.example.internal/x');
	assert.equal(sub('sub.p.example.internal'), 'sub.q.example.internal');
	assert.equal(sub('p.example.internal'), 'q.example.internal');
	assert.equal(sub('http:\\/\\/p.example.internal\\/x'), 'http:\\/\\/q.example.internal\\/x');
	assert.equal(sub('See p.example.internal.'), 'See q.example.internal.');
	assert.equal(sub('other-p.example.internal'), 'other-p.example.internal');
	assert.equal(sub('xp.example.internal'), 'xp.example.internal');
	assert.equal(sub('p.example.internal2'), 'p.example.internal2');
	assert.equal(sub('p.example.internal.org'), 'p.example.internal.org');

	const ported = m.urlReplacements({ ...m.DEFAULTS, previewHost: '100.64.0.1', previewPort: true }, 'p', 3001, 'q', 3002);
	assert.deepEqual(ported, [['(?<![A-Za-z0-9-])100\\.64\\.0\\.1:3001(?![0-9])', '100.64.0.1:3002']]);
	const pre = new RegExp(ported[0][0], 'g');
	assert.equal('http://100.64.0.1:3001/x 100.64.0.1:30012'.replace(pre, ported[0][1]), 'http://100.64.0.1:3002/x 100.64.0.1:30012');
	assert.deepEqual(m.urlReplacements({ ...m.DEFAULTS, previewHost: 'same.example', previewPort: false }, 'p', 3001, 'q', 3002), []);
	assert.deepEqual(m.searchReplaceArgs(['a', 'b'], true), ['search-replace', 'a', 'b', '--regex', '--all-tables', '--network', '--skip-plugins', '--skip-themes', '--format=count']);
	assert.ok(!m.searchReplaceArgs(['a', 'b'], false).includes('--network'));
});

test('ddev_clone makes a registered project with the parent settings, files and database', async () => {
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin, previewHost: '{project}.dev.internal', previewPort: false });
	const server = cloneServer(config);
	const parentDir = await makeParent(server, config);
	if (process.getuid() !== 0) {
		fs.writeFileSync(path.join(parentDir, 'web', 'private.txt'), 'secret');
		fs.chmodSync(path.join(parentDir, 'web', 'private.txt'), 0o000);
	}

	const r = await server.callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, false, text(r));
	const dir = path.join(config.projectsDir, 'copy');

	// Registry: the parent's settings, the clone's port and the work trees.
	const parent = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'site.json'), 'utf8'));
	const entry = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'copy.json'), 'utf8'));
	for (const key of ['project_type', 'php_version', 'database', 'docroot', 'subdomains', 'production_url', 'disable_settings_management']) {
		assert.deepEqual(entry[key], parent[key], key);
	}
	assert.equal(entry.port, 3002);
	assert.equal(entry.clonedFrom, 'site');
	assert.equal(entry.rootParent, 'site');
	assert.deepEqual(entry.worktrees, ['web/wp-content/themes/theme']);
	assert.equal(entry.staging, m.STAGING);
	assert.ok(server.tools.ddev_create.run({ ...createArgs, project: 'copy', port: 3002, disable_settings_management: true }).every((a) => fake.calls()[1].includes(a)));
	assert.doesNotThrow(() => m.verifyProject(config, 'copy'));
	assert.equal(fs.lstatSync(dir).mode & 0o7777, 0o3775);

	// Files: the work tree is in staging only, no .git, no .ddev of the parent.
	const tree = listTree(dir);
	assert.ok(!exists(path.join(dir, 'web/wp-content/themes/theme')));
	assert.equal(fs.readFileSync(path.join(dir, m.STAGING, 'web/wp-content/themes/theme/style.css'), 'utf8'), 'css');
	assert.equal(fs.readFileSync(path.join(dir, m.STAGING, 'web/wp-content/themes/theme/vendor/lib/lib.php'), 'utf8'), 'lib');
	assert.ok(!tree.some((p) => p.split('/').includes('.git')), tree.join('\n'));
	assert.ok(!exists(path.join(dir, '.ddev', 'marker.yaml')));
	assert.equal(fs.readFileSync(path.join(dir, 'web/wp-content/uploads/a.jpg'), 'utf8'), 'jpg');
	assert.equal(fs.readFileSync(path.join(dir, 'web/wp-content/themes/other/style.css'), 'utf8'), 'other');
	assert.equal(fs.readlinkSync(path.join(dir, 'web/in.php')), 'index.php');
	assert.equal(fs.readlinkSync(path.join(dir, 'web/wp-content/themes/other/down.css')), 'style.css');
	for (const skipped of ['web/wp-content/out', 'web/absolute.php', 'web/wp-content/themes/other/up', 'web/wp-content/themes/other/link.css', 'web/wp-content/a', 'web/wp-content/b', 'web/fifo', 'web/private.txt']) {
		assert.ok(!exists(path.join(dir, skipped)), skipped);
	}
	// No setuid bit; owner and group can write.
	assert.equal(fs.lstatSync(path.join(dir, 'web/index.php')).mode & 0o7777, 0o775);
	assert.equal(fs.lstatSync(path.join(dir, 'web/wp-content/uploads/a.jpg')).mode & 0o060, 0o060);
	assert.equal(fs.lstatSync(path.join(dir, 'web/wp-content')).mode & 0o070, 0o070);

	const out = text(r);
	assert.match(out, /web\/wp-content\/out -> \/etc/);
	assert.match(out, /web\/absolute\.php -> /);
	assert.match(out, /web\/wp-content\/themes\/other\/up -> /);
	assert.match(out, /Sockets, FIFOs and devices not copied \(1\):\n {2}web\/fifo/);
	if (process.getuid() !== 0) assert.match(out, /Not readable by the server user, not copied \(1\):\n {2}web\/private\.txt/);
	assert.ok(out.includes(`git --git-dir=/srv/projects/.gitdirs/site/theme.git worktree add ${path.join(dir, 'web/wp-content/themes/theme')} <branch>`), out);
	assert.ok(!out.includes('git -C'));
	assert.ok(out.includes(JSON.stringify(['cp', '-Rn', `/var/www/html/${m.STAGING}/web/wp-content/themes/theme/.`, '/var/www/html/web/wp-content/themes/theme/'])));
	assert.match(out, /Multisite: wp-config\.php still sets DOMAIN_CURRENT_SITE to the parent host\. Change it to "copy\.dev\.internal"/);
	assert.ok(out.includes(JSON.stringify(['rm', '-rf', `/var/www/html/${m.STAGING}`])));

	// Commands: start both, export from the parent into the clone, then the
	// search-replace in the clone.
	// export-db and import-db run at the same time, in any order.
	const where = fake.where().slice(1);
	assert.deepEqual([...where.slice(0, 3), ...where.slice(3, 5).sort(), ...where.slice(5)], ['copy config', 'copy start', 'site start', 'copy import-db', 'site export-db', 'copy exec', 'copy exec', 'site exec']);
	const calls = fake.calls();
	assert.deepEqual(calls.find((c) => c[0] === 'export-db'), m.EXPORT_ARGS);
	assert.deepEqual(calls.find((c) => c[0] === 'import-db'), m.IMPORT_ARGS);
	assert.deepEqual(m.EXPORT_ARGS, ['export-db', '--gzip=false']);
	assert.deepEqual(fake.inputs(), ['SQL FROM site\n']);
	// The group write fix runs last in both projects, after search-replace.
	assert.deepEqual(calls.slice(-2), [m.GROUP_WRITE_FIX, m.GROUP_WRITE_FIX]);
	const replace = calls.at(-3);
	assert.ok(replace.includes('--network'));
	const pair = ['(?<![A-Za-z0-9-])site\\.dev\\.internal(?![A-Za-z0-9-]|\\.[A-Za-z0-9])', 'copy.dev.internal'];
	assert.deepEqual(replace, m.inWeb(['wp', ...m.searchReplaceArgs(pair, true)], '/var/www/html/web'));
	const log = fs.readFileSync(config.logFile, 'utf8');
	assert.match(log, /"tool":"ddev_clone"/);

	// Existing tools work on the clone.
	const start = await server.callTool('ddev_start', { project: 'copy' });
	assert.equal(start.isError, false, text(start));
});

test('ddev_clone of a php project skips the search-replace and copies a clone', async () => {
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	assert.equal((await server.callTool('ddev_create', { ...createArgs, project_type: 'php' })).isError, false);
	let r = await server.callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, false, text(r));
	assert.match(text(r), /Project type php: host names in the database were not changed/);
	assert.match(text(r), /No git work trees were found/);
	assert.ok(!fake.calls().some((c) => c.includes('search-replace')));
	// A clone of a clone keeps the first parent.
	r = await server.callTool('ddev_clone', { from: 'copy', project: 'copy2', port: 3003 });
	assert.equal(r.isError, false, text(r));
	const entry = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'copy2.json'), 'utf8'));
	assert.equal(entry.clonedFrom, 'copy');
	assert.equal(entry.rootParent, 'site');
});

test('ddev_clone empties the clone database when the import fails', async () => {
	const fake = cloneFake('import-db');
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	const r = await server.callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /the database of the clone was emptied/);
	assert.match(text(r), /stays registered/);
	assert.equal(fake.inputs().at(-1).trim(), m.WIPE_DB.trim());
	assert.ok(!fake.calls().some((c) => c.includes('search-replace')));
	assert.ok(fs.existsSync(path.join(config.stateDir, 'copy.json')));
});

test('ddev_clone removes the folder when the create or the copy fails', async () => {
	// ddev config fails.
	let fake = cloneFake('config');
	let config = tempConfig({ ddev: fake.bin });
	let server = cloneServer(config);
	makeProject(config, 'site');
	let r = await server.callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /was removed\./);
	assert.ok(!exists(path.join(config.projectsDir, 'copy')));
	assert.ok(!exists(path.join(config.stateDir, 'copy.json')));

	// A work tree that holds the docroot.
	fake = cloneFake();
	config = tempConfig({ ddev: fake.bin });
	server = cloneServer(config);
	const { dir } = makeProject(config, 'site');
	fs.mkdirSync(path.join(dir, 'web'));
	fs.writeFileSync(path.join(dir, 'web', '.git'), 'gitdir: x\n');
	r = await server.callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /git work tree web holds the docroot web and DDEV settings management is on\. Nothing was made\./);
	assert.deepEqual(fake.calls(), []);
	assert.ok(!exists(path.join(config.projectsDir, 'copy')));
	assert.ok(!exists(path.join(config.stateDir, 'copy.json')));

	// The project root is a work tree.
	fs.rmSync(path.join(dir, 'web'), { recursive: true });
	fs.mkdirSync(path.join(dir, '.git'));
	r = await server.callTool('ddev_clone', cloneArgs);
	assert.match(text(r), /project root is a git work tree/);
	assert.ok(!exists(path.join(config.projectsDir, 'copy')));
});

test('ddev_clone refuses an unknown parent and the same name', async () => {
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	let r = await server.callTool('ddev_clone', cloneArgs);
	assert.match(text(r), /not created by ddev-mcp/);
	makeProject(config, 'site');
	r = await server.callTool('ddev_clone', { ...cloneArgs, project: 'site' });
	assert.match(text(r), /must be different/);
	r = await server.callTool('ddev_clone', { ...cloneArgs, port: 80 });
	assert.match(text(r), /port must be an integer/);
	assert.deepEqual(fake.calls(), []);
});

test('ddev_delete refuses a project that ddev_create made', async () => {
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	const r = await server.callTool('ddev_delete', { project: 'site' });
	assert.equal(r.isError, true);
	assert.match(text(r), /was not made by ddev_clone/);
	assert.ok(!fake.calls().some((c) => c[0] === 'delete'));
	assert.ok(fs.existsSync(path.join(config.projectsDir, 'site', '.ddev')));
	assert.ok(fs.existsSync(path.join(config.stateDir, 'site.json')));
});

test('ddev_delete deletes a clone, its folder and its registry entry', async () => {
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	const parentDir = await makeParent(server, config);
	assert.equal((await server.callTool('ddev_clone', cloneArgs)).isError, false);
	const dir = path.join(config.projectsDir, 'copy');
	// A file of another folder, behind a symlink: must stay.
	const outside = path.join(tmp('outside-'), 'keep');
	fs.writeFileSync(outside, 'keep');
	fs.symlinkSync(path.dirname(outside), path.join(dir, 'web', 'wp-content', 'link-out'));

	const r = await server.callTool('ddev_delete', { project: 'copy' });
	assert.equal(r.isError, false, text(r));
	assert.deepEqual(fake.calls().at(-1), m.DELETE_ARGS);
	assert.deepEqual(m.DELETE_ARGS, ['delete', '--omit-snapshot', '--yes']);
	assert.equal(fake.where().at(-1), 'copy delete');
	assert.ok(!exists(dir));
	assert.ok(!exists(path.join(config.stateDir, 'copy.json')));
	assert.ok(fs.existsSync(outside));
	assert.match(text(r), /git worktree remove --force/);
	assert.ok(fs.existsSync(path.join(parentDir, 'web', 'index.php')));
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));
});

test('ddev_delete keeps the registry entry and lists what it cannot remove', async (t) => {
	if (process.getuid() === 0) return t.skip('root can remove every file');
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	assert.equal((await server.callTool('ddev_clone', cloneArgs)).isError, false);
	const dir = path.join(config.projectsDir, 'copy');
	const locked = path.join(dir, 'locked');
	fs.mkdirSync(locked);
	fs.writeFileSync(path.join(locked, 'f'), 'x');
	fs.chmodSync(locked, 0o500);
	try {
		const r = await server.callTool('ddev_delete', { project: 'copy' });
		assert.equal(r.isError, true);
		assert.match(text(r), /locked\/f \(EACCES\)/);
		assert.match(text(r), /ddev delete already removed the containers and the database\./);
		assert.match(text(r), /stays registered/);
		assert.ok(fs.existsSync(path.join(config.stateDir, 'copy.json')));
		assert.ok(fs.existsSync(path.join(dir, '.ddev')));
		assert.equal(fs.lstatSync(dir).mode & 0o7777, 0o3775);
		fs.chmodSync(locked, 0o700);
		const again = await server.callTool('ddev_delete', { project: 'copy' });
		assert.equal(again.isError, false, text(again));
		assert.ok(!exists(dir));
	} finally {
		if (exists(locked)) fs.chmodSync(locked, 0o700);
	}
});

test('the server lists ddev_clone and ddev_delete', async () => {
	const out = [];
	const conn = m.createConnection(m.createServer(tempConfig()), (s) => out.push(JSON.parse(s)));
	conn.push('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
	conn.end();
	await conn.drain();
	assert.equal(out.length, 1);
	const tools = Object.fromEntries(out[0].result.tools.map((t) => [t.name, t]));
	assert.deepEqual(tools.ddev_clone.inputSchema.required, ['from', 'project', 'port']);
	assert.deepEqual(tools.ddev_delete.inputSchema.required, ['project']);
	assert.match(tools.ddev_clone.description, /second site of a project/);
	assert.match(tools.ddev_delete.description, /Delete a project that ddev_clone made/);
	assert.throws(() => m.validate(tools.ddev_clone.inputSchema, { ...cloneArgs, from: '../x' }), /from does not match/);
});

test('gitDirOf reads a .git file, accepts a .git folder and refuses bad content', () => {
	const dir = tmp('gitdir-');
	const git = path.join(dir, '.git');
	const file = (body) => {
		fs.rmSync(git, { recursive: true, force: true });
		fs.writeFileSync(git, body);
		return m.gitDirOf(dir, '/srv/projects/site/theme');
	};
	assert.deepEqual(file('gitdir: /srv/projects/.gitdirs/site/theme.git\n'), { gitDir: '/srv/projects/.gitdirs/site/theme.git', note: null });
	assert.deepEqual(file('gitdir: /srv/projects/.gitdirs/site/theme.git'), { gitDir: '/srv/projects/.gitdirs/site/theme.git', note: null });
	for (const body of [
		'gitdir: relative/theme.git\n',
		'gitdir: /a/theme.git\ngitdir: /b/x.git\n',
		'gitdir: /a/theme.git\r\n',
		'gitdir: /a/theme.git\n\n',
		'gitdir: /a/../etc\n',
		'gitdir: /a//b\n',
		'gitdir:/a/theme.git\n',
		'/a/theme.git\n',
		'',
		`gitdir: /${'a'.repeat(5000)}\n`,
	]) {
		const r = file(body);
		assert.equal(r.gitDir, null, JSON.stringify(body));
		assert.match(r.note, /find the git dir yourself/);
	}
	fs.rmSync(git);
	fs.mkdirSync(git);
	const folder = m.gitDirOf(dir, '/srv/projects/site/theme');
	assert.equal(folder.gitDir, '/srv/projects/site/theme/.git');
	assert.match(folder.note, /may not be able to read it/);
	fs.rmSync(git, { recursive: true });
	const target = path.join(tmp('gitdir-target-'), 'g');
	fs.writeFileSync(target, 'gitdir: /a/b.git\n');
	fs.symlinkSync(target, git);
	assert.equal(m.gitDirOf(dir, '/x').gitDir, null);
	fs.rmSync(git);
	assert.match(m.gitDirOf(dir, '/x').note, /\.git is missing/);
});

// A parent whose docroot "web" is a git work tree, with the given value of
// disable_settings_management in its registry entry.
function docrootTreeParent(config, disabled, docroot = 'web', tree = 'web') {
	const { dir } = makeProject(config, 'site', { docroot });
	const file = path.join(config.stateDir, 'site.json');
	const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
	fs.writeFileSync(file, JSON.stringify({ ...entry, disable_settings_management: disabled }));
	fs.mkdirSync(path.join(dir, tree), { recursive: true });
	fs.writeFileSync(path.join(dir, tree, '.git'), 'gitdir: /srv/projects/.gitdirs/site/site.git\n');
	fs.writeFileSync(path.join(dir, tree, 'index.php'), '<?php');
	return dir;
}

test('ddev_clone accepts a work tree that is the docroot when settings management is off', async () => {
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	docrootTreeParent(config, true);
	const r = await cloneServer(config).callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, false, text(r));
	const dir = path.join(config.projectsDir, 'copy');
	const entry = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'copy.json'), 'utf8'));
	assert.deepEqual(entry.worktrees, ['web']);
	assert.equal(entry.disable_settings_management, true);
	assert.ok(!exists(path.join(dir, 'web')));
	assert.equal(fs.readFileSync(path.join(dir, m.STAGING, 'web', 'index.php'), 'utf8'), '<?php');
	assert.match(text(r), /docroot web is a git work tree and is absent in the clone/);
	assert.ok(text(r).includes(`git --git-dir=/srv/projects/.gitdirs/site/site.git worktree add ${path.join(dir, 'web')} <branch>`));
	assert.ok(fake.calls().some((c) => c[0] === 'config' && c.includes('--disable-settings-management=true')));
});

test('ddev_clone lists what DDEV wrote in a docroot work tree, and removes an empty one', async () => {
	const fake = cloneFake('', `if [ "$1" = start ] && [ "$(basename "$PWD")" = copy ]; then mkdir -p web; printf x > web/wp-config-ddev.php; fi`);
	const config = tempConfig({ ddev: fake.bin });
	docrootTreeParent(config, true);
	const r = await cloneServer(config).callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /DDEV wrote files in it, so git worktree add will fail\. Nothing was removed\. Report this to the admin\. Entries \(1\):\n {2}wp-config-ddev\.php/);
	assert.ok(fs.existsSync(path.join(config.projectsDir, 'copy', 'web', 'wp-config-ddev.php')));
	assert.ok(fs.existsSync(path.join(config.stateDir, 'copy.json')));

	const empty = cloneFake('', `if [ "$1" = start ] && [ "$(basename "$PWD")" = copy ]; then mkdir -p web; fi`);
	const config2 = tempConfig({ ddev: empty.bin });
	docrootTreeParent(config2, true);
	const r2 = await cloneServer(config2).callTool('ddev_clone', cloneArgs);
	assert.equal(r2.isError, false, text(r2));
	assert.match(text(r2), /DDEV made it empty in the clone; the server removed it/);
	assert.ok(!exists(path.join(config2.projectsDir, 'copy', 'web')));
});

test('ddev_clone refuses a docroot work tree with settings management on, and a work tree that contains the docroot', async () => {
	for (const [disabled, docroot, tree, re] of [
		[false, 'web', 'web', /work tree web holds the docroot web and DDEV settings management is on/],
		[true, 'public/wp', 'public', /work tree public holds the docroot public\/wp/],
	]) {
		const fake = cloneFake();
		const config = tempConfig({ ddev: fake.bin });
		docrootTreeParent(config, disabled, docroot, tree);
		const r = await cloneServer(config).callTool('ddev_clone', cloneArgs);
		assert.equal(r.isError, true);
		assert.match(text(r), re);
		assert.ok(!exists(path.join(config.projectsDir, 'copy')));
		assert.ok(!exists(path.join(config.stateDir, 'copy.json')));
	}
});

test('ddev_clone and ddev_delete refuse to run without /proc/self/fd', async (t) => {
	if (m.PROC_FD) return t.skip('this system has /proc/self/fd');
	const config = tempConfig({ ddev: cloneFake().bin });
	const server = m.createServer(config);
	for (const [tool, args] of [['ddev_clone', cloneArgs], ['ddev_delete', { project: 'copy' }]]) {
		const r = await server.callTool(tool, args);
		assert.equal(r.isError, true);
		assert.match(text(r), /need \/proc\/self\/fd \(Linux\)/);
	}
	assert.ok(!exists(path.join(config.projectsDir, 'copy')));
});

test('ddev_clone empties the clone database when export-db fails and import-db succeeds', async () => {
	const fake = cloneFake('export-db');
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	const r = await server.callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /export-db \(parent\):\nfailed export-db\n\[exit 1\]/);
	assert.match(text(r), /the database of the clone was emptied/);
	assert.equal(fake.inputs().at(-1).trim(), m.WIPE_DB.trim());
	assert.ok(!fake.calls().some((c) => c.includes('search-replace')));
});

test('ddev_clone prints the wp arguments when search-replace fails', async () => {
	const fake = cloneFake('exec');
	const config = tempConfig({ ddev: fake.bin, previewHost: '{project}.dev.internal', previewPort: false });
	const server = cloneServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	const r = await server.callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, true);
	const pair = ['(?<![A-Za-z0-9-])site\\.dev\\.internal(?![A-Za-z0-9-]|\\.[A-Za-z0-9])', 'copy.dev.internal'];
	assert.ok(text(r).includes(`run the wp tool on copy with these args, in this order:\n  ${JSON.stringify(m.searchReplaceArgs(pair, false))}`), text(r));
	assert.ok(!fake.calls().at(-1).includes('--network'));
	assert.ok(fs.existsSync(path.join(config.stateDir, 'copy.json')));
});

test('ddev_clone stops when the clone or the parent does not start', async () => {
	for (const who of ['copy', 'site']) {
		const fake = cloneFake('', `if [ "$1" = start ] && [ "$(basename "$PWD")" = ${who} ]; then echo "no start" >&2; exit 1; fi`);
		const config = tempConfig({ ddev: fake.bin });
		const server = cloneServer(config);
		assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
		const r = await server.callTool('ddev_clone', cloneArgs);
		assert.equal(r.isError, true, who);
		assert.match(text(r), new RegExp(`ddev start \\(${who}\\):\\nno start`), who);
		assert.ok(!fake.calls().some((c) => c[0] === 'import-db' || c[0] === 'export-db'), who);
		if (who === 'copy') assert.ok(!fake.where().includes('site start'));
		assert.match(text(r), /stays registered/);
	}
});

test('ddev_clone refuses a project over cloneMaxBytes or cloneMaxFiles before it makes anything', async () => {
	for (const [extra, prepare, re] of [
		[{ cloneMaxBytes: 1000 }, (dir) => fs.truncateSync(path.join(dir, 'web', 'sparse.bin'), 5000), /more than cloneMaxBytes \(1000 bytes\)/],
		[{ cloneMaxFiles: 5 }, (dir) => { for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(dir, 'web', `f${i}`), 'x'); }, /more than cloneMaxFiles \(5 files, folders and symlinks\)/],
	]) {
		const fake = cloneFake();
		const config = tempConfig({ ddev: fake.bin, ...extra });
		const server = cloneServer(config);
		assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
		const dir = path.join(config.projectsDir, 'site');
		fs.mkdirSync(path.join(dir, 'web'));
		fs.writeFileSync(path.join(dir, 'web', 'sparse.bin'), '');
		prepare(dir);
		const r = await server.callTool('ddev_clone', cloneArgs);
		assert.equal(r.isError, true);
		assert.match(text(r), re);
		assert.match(text(r), /to copy\. Nothing was made\./);
		assert.ok(!fake.where().includes('copy config'));
		assert.ok(!exists(path.join(config.projectsDir, 'copy')));
		assert.ok(!exists(path.join(config.stateDir, 'copy.json')));
	}
});

test('ddev_clone stops with a timeout message when the deadline is over', async () => {
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	assert.equal((await cloneServer(config).callTool('ddev_create', createArgs)).isError, false);
	const r = await cloneServer({ ...config, timeoutSeconds: 0.001 }).callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, true);
	// The copy or the next ddev command meets the deadline first.
	assert.match(text(r), /took longer than timeoutSeconds/);
	assert.ok(!exists(path.join(config.projectsDir, 'copy')));
});

test('copyProjectTree refuses folders nested too deep and copies a file in full', () => {
	const src = tmp('deep-src-');
	let p = src;
	for (let i = 0; i <= m.CLONE_MAX_DEPTH + 1; i++) p = path.join(p, 'd');
	fs.mkdirSync(p, { recursive: true });
	const dest = tmp('deep-dest-');
	assert.throws(() => m.copyProjectTree(src, dest, 'web'), /nested deeper than 64 folders/);
	assert.deepEqual(fs.readdirSync(dest), []);

	const src2 = tmp('size-src-');
	fs.writeFileSync(path.join(src2, 'f'), 'abc');
	const dest2 = tmp('size-dest-');
	const out = m.copyProjectTree(src2, dest2, 'web', { maxBytes: 3, maxEntries: 1 });
	assert.equal(out.bytes, 3);
	assert.equal(fs.readFileSync(path.join(dest2, 'f'), 'utf8'), 'abc');
});

test('ddev_clone reports a symlink at the docroot work tree path without listing its target', async () => {
	const secret = tmp('secret-');
	fs.writeFileSync(path.join(secret, 'secret-name.txt'), 'x');
	const fake = cloneFake('', `if [ "$1" = start ] && [ "$(basename "$PWD")" = copy ]; then ln -s '${secret}' web; fi`);
	const config = tempConfig({ ddev: fake.bin });
	docrootTreeParent(config, true);
	const r = await cloneServer(config).callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /not empty or changed/);
	assert.doesNotMatch(text(r), /secret-name/);
});

test('verifyProject refuses a docroot that is a symlink to a folder', () => {
	const config = tempConfig();
	const { dir } = makeProject(config, 'site');
	const real = tmp('real-web-');
	fs.symlinkSync(real, path.join(dir, 'web'));
	assert.throws(() => m.verifyProject(config, 'site'), /docroot web contains a symlink/);
});

test('ddev_delete names the next step when ddev delete fails and removes nothing', async () => {
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	assert.equal((await server.callTool('ddev_clone', cloneArgs)).isError, false);
	const failing = cloneFake('delete');
	const r = await cloneServer({ ...config, ddev: failing.bin }).callTool('ddev_delete', { project: 'copy' });
	assert.equal(r.isError, true);
	assert.match(text(r), /ddev delete failed\. No files were removed and copy stays registered/);
	assert.match(text(r), /ask the admin to run "ddev delete --omit-snapshot --yes" as the server user/);
	assert.ok(fs.existsSync(path.join(config.projectsDir, 'copy', '.ddev')));
	assert.ok(fs.existsSync(path.join(config.stateDir, 'copy.json')));
	assert.doesNotThrow(() => m.verifyProject(config, 'copy'));
});

test('ddev_delete keeps the files that verifyProject needs when .ddev cannot be emptied', async (t) => {
	if (process.getuid() === 0) return t.skip('root can remove every file');
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	assert.equal((await server.callTool('ddev_create', { ...createArgs, production_url: 'https://example.com' })).isError, false);
	assert.equal((await server.callTool('ddev_clone', cloneArgs)).isError, false);
	const nginx = path.join(config.projectsDir, 'copy', '.ddev', 'nginx');
	fs.chmodSync(nginx, 0o555);
	try {
		const r = await server.callTool('ddev_delete', { project: 'copy' });
		assert.equal(r.isError, true);
		assert.match(text(r), /\.ddev\/nginx\/production-media\.conf \(EACCES\)/);
		assert.match(text(r), /The admin must clean up \.ddev/);
		assert.ok(fs.existsSync(path.join(config.stateDir, 'copy.json')));
		assert.doesNotThrow(() => m.verifyProject(config, 'copy'));
	} finally {
		fs.chmodSync(nginx, 0o755);
	}
});

test('ddev_import_db closes the dump when ddev cannot start', async () => {
	const fdCount = () => fs.readdirSync(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd').length;
	const config = importConfig({ bin: '/nonexistent/ddev' });
	// Larger than one read chunk, so the stream does not end on its own.
	fs.writeFileSync(path.join(config.intakeDir, 'site', 'db.sql.gz'), zlib.gzipSync(require('node:crypto').randomBytes(2 * 1024 * 1024).toString('hex')));
	makeProject(config, 'site');
	const server = m.createServer(config);
	await server.callTool('ddev_import_db', importArgs);
	const before = fdCount();
	for (let i = 0; i < 5; i++) await server.callTool('ddev_import_db', importArgs);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.ok(fdCount() <= before, `${fdCount()} > ${before}`);
});

test('ddev_clone adds a period before the removal note when the copy fails', async () => {
	// ddev config puts a symlink where the copy makes a folder.
	const fake = cloneFake('', `if [ "$1" = config ] && [ "$(basename "$PWD")" = copy ]; then ln -s /tmp web; fi`);
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	const { dir } = makeProject(config, 'site');
	fs.mkdirSync(path.join(dir, 'web'));
	fs.writeFileSync(path.join(dir, 'web', 'index.php'), '<?php');
	const r = await server.callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /exists and is not an entry of the server user\. DDEV no longer lists copy\. \/.*copy was removed\./);
	assert.ok(!exists(path.join(config.projectsDir, 'copy')));
});

test('hideThemeDirNotices removes the theme folder notice lines and counts them', () => {
	const notice = 'PHP Notice:  Function wp_is_block_theme was called <strong>incorrectly</strong>. This function should not be called before the theme directory is registered.';
	const out = m.hideThemeDirNotices(`${notice}\n${notice}\n3\n[exit 0]`);
	assert.equal(out, '3\n[exit 0]\n[2 lines of the notice "wp_is_block_theme was called incorrectly" hidden: wp-content/themes is not in the clone until the work trees are in place.]');
	assert.equal(m.hideThemeDirNotices('3\n[exit 0]'), '3\n[exit 0]');
});

test('ddev_clone hides the theme folder notices of search-replace', async () => {
	const fake = cloneFake('', `if [ "$1" = exec ] && echo "$*" | grep -q search-replace; then echo 'Notice: Function wp_is_block_theme was called <strong>incorrectly</strong>. x'; echo 'Notice: Function wp_is_block_theme was called <strong>incorrectly</strong>. x'; fi`);
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	const r = await server.callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, false, text(r));
	assert.doesNotMatch(text(r), /Notice: Function wp_is_block_theme/);
	assert.match(text(r), /\[2 lines of the notice/);
	assert.doesNotMatch(text(r), /Multisite:/);
});

test('removeEntries removes an empty folder it cannot read and lists a full one', (t) => {
	if (process.getuid() === 0) return t.skip('root can read every folder');
	const dir = tmp('remove-');
	fs.mkdirSync(path.join(dir, '.claude', '.cc-writes'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'full'));
	fs.writeFileSync(path.join(dir, 'full', 'f'), 'x');
	fs.chmodSync(path.join(dir, '.claude', '.cc-writes'), 0o000);
	fs.chmodSync(path.join(dir, 'full'), 0o000);
	try {
		const left = m.removeEntries(dir);
		assert.deepEqual(left, ['full/ (EACCES)']);
		assert.ok(!exists(path.join(dir, '.claude')));
	} finally {
		fs.chmodSync(path.join(dir, 'full'), 0o700);
	}
});

test('ddev_delete prints the work tree hint only for clones with work trees', async () => {
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	assert.equal((await server.callTool('ddev_clone', cloneArgs)).isError, false);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(config.stateDir, 'copy.json'), 'utf8')).worktrees, []);
	const r = await server.callTool('ddev_delete', { project: 'copy' });
	assert.equal(r.isError, false, text(r));
	assert.doesNotMatch(text(r), /worktree/);
});

// Review fixes

const shellDdev = (body) => {
	const dir = tmp('sh-ddev-');
	const bin = path.join(dir, 'ddev');
	fs.writeFileSync(bin, `#!/bin/sh\n${body}\n`);
	fs.chmodSync(bin, 0o755);
	return { dir, bin };
};

test('runDdev reports a timeout even when ddev exits with code 0', async () => {
	const fake = shellDdev("trap 'exit 0' TERM\nsleep 30 &\nwait");
	const server = m.createServer(tempConfig({ ddev: fake.bin }));
	const r = await server.runDdev(fake.dir, ['x'], 1);
	assert.equal(r.isError, true);
	assert.match(r.text, /timed out after 1 s/);
});

test('runDdev kills the child and closes its input when the input function throws', async () => {
	const mark = `31.${process.pid}${Date.now() % 1000}`;
	const fake = shellDdev(`exec sleep ${mark}`);
	const server = m.createServer(tempConfig({ ddev: fake.bin }));
	const r = await server.runDdev(fake.dir, ['x'], 5, () => {
		throw new Error('input broke');
	});
	assert.equal(r.isError, true);
	assert.match(r.text, /input broke/);
	await new Promise((res) => setTimeout(res, 300));
	assert.throws(() => require('node:child_process').execFileSync('pgrep', ['-f', `sleep ${mark}`], { stdio: 'pipe' }));
});

test('verifyProject refuses a docroot that is a symlink when open fails with ENOTDIR', (t) => {
	const config = tempConfig();
	const { dir } = makeProject(config, 'site');
	const top = path.join(dir, 'web');
	fs.symlinkSync(os.tmpdir(), top);
	const openSync = fs.openSync;
	const lstatSync = fs.lstatSync;
	let seen = 0;
	// The path loop sees a folder. Only the later check sees the symlink.
	t.mock.method(fs, 'lstatSync', (p, o) => {
		if (p === top && seen++ === 0) return fs.lstatSync.mock.calls.length >= 0 ? lstatSync(dir, o) : null;
		return lstatSync(p, o);
	});
	t.mock.method(fs, 'openSync', (p, ...rest) => {
		if (p === top) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
		return openSync(p, ...rest);
	});
	assert.throws(() => m.verifyProject(config, 'site'), /docroot web contains a symlink/);
});

test('removeEntries does not enter a folder deeper than 256 levels', () => {
	const dir = tmp('deep-');
	let p = dir;
	for (let i = 0; i < 260; i++) {
		p = path.join(p, 'd');
		fs.mkdirSync(p);
	}
	const left = m.removeEntries(dir);
	assert.equal(left.length, 1);
	assert.match(left[0], /^d(\/d)*\/ \(too deep\)$/);
	assert.equal(left[0].split('/').length - 1, 257);
});

test('copyProjectTree counts skipped entries toward maxEntries', () => {
	const src = tmp('skip-src-');
	for (let i = 0; i < 10; i++) fs.symlinkSync('/etc/passwd', path.join(src, `l${i}`));
	assert.throws(() => m.copyProjectTree(src, null, 'web', { passes: 'scan', maxEntries: 5 }), /cloneMaxFiles/);
	const scan = m.copyProjectTree(src, null, 'web', { passes: 'scan', maxEntries: 100 });
	assert.equal(scan.entries, 10);
});

test('config limits timeoutSeconds and needs a lowercase previewHost', () => {
	const dir = tmp('cfg-');
	const file = path.join(dir, 'c.json');
	const load = (o) => {
		fs.writeFileSync(file, JSON.stringify(o));
		return m.loadConfig(file);
	};
	assert.equal(load({ timeoutSeconds: 2147448 }).timeoutSeconds, 2147448);
	assert.throws(() => load({ timeoutSeconds: 2147449 }), /timeoutSeconds must be at most 2147448/);
	// The last runDdev timer fires 35 s after the timeout and must fit in setTimeout.
	assert.ok(2147448 * 1000 + 35000 <= 2 ** 31 - 1);
	assert.ok(2147449 * 1000 + 35000 > 2 ** 31 - 1);
	assert.throws(() => load({ previewHost: 'Example.TEST' }), /previewHost must be lowercase/);
	assert.equal(load({ previewHost: '{project}.example.test' }).previewHost, '{project}.example.test');
});

test('the docroot pattern accepts clean segments only', () => {
	const re = new RegExp(m.buildTools(m.DEFAULTS).ddev_create.inputSchema.properties.docroot.pattern);
	for (const ok of ['web', 'public/wp', 'a_b/c-d/e1']) assert.ok(re.test(ok), ok);
	for (const bad of ['web//x', 'web/', '/web', '-web', 'web/-x', '../x', 'a/./b', 'Web']) assert.ok(!re.test(bad), bad);
});

test('handle answers a request with no method with -32600 and ignores real responses', async () => {
	const server = m.createServer(tempConfig());
	const r = await server.handle({ jsonrpc: '2.0', id: 12 });
	assert.deepEqual([r.id, r.error.code], [12, -32600]);
	assert.equal(await server.handle({ jsonrpc: '2.0', id: 12, result: {} }), null);
	assert.equal(await server.handle({ jsonrpc: '2.0', id: 12, error: {} }), null);
});

test('handle runs a batch in order and replies with one array', async () => {
	const server = m.createServer(tempConfig());
	const r = await server.handle([
		{ jsonrpc: '2.0', id: 1, method: 'ping' },
		{ jsonrpc: '2.0', method: 'notifications/initialized' },
		{ jsonrpc: '2.0', id: 2, method: 'nope' },
	]);
	assert.deepEqual(r.map((x) => x.id), [1, 2]);
	assert.equal(await server.handle([{ jsonrpc: '2.0', method: 'notifications/initialized' }]), null);
	assert.equal((await server.handle([])).error.code, -32600);
	const out = [];
	const conn = m.createConnection(server, (s) => out.push(JSON.parse(s)));
	conn.push('[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":2,"method":"ping"}]\n[]\n');
	await conn.drain();
	assert.equal(out.length, 2);
	assert.deepEqual(out[0].map((x) => x.id), [1, 2]);
	assert.equal(out[1].error.code, -32600);
});

test('ping is answered while a tool call runs, and a cancel stops the running call', async () => {
	const fake = shellDdev('sleep 30');
	const config = tempConfig({ ddev: fake.bin });
	makeProject(config, 'site');
	const out = [];
	const conn = m.createConnection(m.createServer(config), (s) => out.push(JSON.parse(s)));
	const call = { jsonrpc: '2.0', id: 'c1', method: 'tools/call', params: { name: 'ddev_describe', arguments: { project: 'site' } } };
	const names = Object.keys(m.buildTools(config));
	call.params.name = names.includes('ddev_describe') ? 'ddev_describe' : names.find((n) => !/create|clone|delete|import/.test(n) && n !== 'wp');
	conn.push(JSON.stringify(call) + '\n');
	await new Promise((r) => setTimeout(r, 300));
	conn.push('{"jsonrpc":"2.0","id":9,"method":"ping"}\n');
	await new Promise((r) => setTimeout(r, 100));
	assert.deepEqual(out.map((x) => x.id), [9]);
	conn.push('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"c1"}}\n');
	await conn.drain();
	assert.equal(out.length, 2);
	assert.equal(out[1].id, 'c1');
	assert.equal(out[1].result.isError, true);
	assert.match(out[1].result.content[0].text, /cancelled/);
});

test('a cancel for a queued call drops it with no reply', async () => {
	const fake = shellDdev('sleep 1');
	const config = tempConfig({ ddev: fake.bin });
	makeProject(config, 'site');
	const out = [];
	const conn = m.createConnection(m.createServer(config), (s) => out.push(JSON.parse(s)));
	const name = Object.keys(m.buildTools(config)).find((n) => !/create|clone|delete|import/.test(n) && n !== 'wp');
	const call = (id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { project: 'site' } } });
	conn.push(`${call(1)}\n${call(2)}\n{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2}}\n`);
	await conn.drain();
	assert.deepEqual(out.map((x) => x.id), [1]);
});

test('unknown and non-string tool names are logged', async () => {
	const config = tempConfig();
	const server = m.createServer(config);
	await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope' } });
	await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 5 } });
	const lines = fs.readFileSync(config.logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.equal(lines.length, 2);
	assert.equal(lines[0].tool, 'nope');
	assert.match(lines[0].refused, /unknown tool/);
	assert.match(lines[1].refused, /name must be a string/);
});

test('ddev_delete sets the folder back to group write when a step throws', async (t) => {
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	await makeParent(server, config);
	assert.equal((await server.callTool('ddev_clone', cloneArgs)).isError, false);
	const dir = path.join(config.projectsDir, 'copy');
	const openSync = fs.openSync;
	let n = 0;
	t.mock.method(fs, 'openSync', (p, ...rest) => {
		if (p === dir && ++n === 2) throw Object.assign(new Error('boom'), { code: 'EIO' });
		return openSync(p, ...rest);
	});
	const r = await server.callTool('ddev_delete', { project: 'copy' });
	assert.equal(r.isError, true);
	assert.equal(fs.lstatSync(dir).mode & 0o7777, 0o3775);
});

test('ddev_import_db closes the dump when opening the read stream throws', async (t) => {
	const fake = importFake();
	const config = importConfig(fake);
	const server = m.createServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	const dump = path.join(config.intakeDir, 'site', 'db.sql.gz');
	const openSync = fs.openSync;
	const closeSync = fs.closeSync;
	let dumpFd = null;
	let closed = false;
	t.mock.method(fs, 'openSync', (p, ...rest) => {
		const fd = openSync(p, ...rest);
		if (p === dump) dumpFd = fd;
		return fd;
	});
	t.mock.method(fs, 'closeSync', (fd) => {
		if (fd === dumpFd) closed = true;
		return closeSync(fd);
	});
	t.mock.method(fs, 'createReadStream', () => {
		throw new Error('stream broke');
	});
	await server.callTool('ddev_import_db', importArgs);
	assert.ok(dumpFd !== null);
	assert.ok(closed);
});

// Setuid, mounts and the server home

test('mountOptionsFor finds the longest mount point by path components', () => {
	const mi = [
		'22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',
		'30 22 8:2 / /srv rw,nosuid,relatime shared:2 - ext4 /dev/sda2 rw',
		'31 30 8:3 / /srv/pro rw,nosuid,nodev - ext4 /dev/sda3 rw',
		'32 22 8:4 / /my\\040dir rw,nosuid,nodev - ext4 /dev/sda4 rw',
		'',
	].join('\n');
	assert.deepEqual(m.mountOptionsFor(mi, '/srv/projects'), ['rw', 'nosuid', 'relatime']);
	assert.deepEqual(m.mountOptionsFor(mi, '/srv/p'), ['rw', 'nosuid', 'relatime']);
	assert.deepEqual(m.mountOptionsFor(mi, '/srv/pro'), ['rw', 'nosuid', 'nodev']);
	assert.deepEqual(m.mountOptionsFor(mi, '/srv/pro/x'), ['rw', 'nosuid', 'nodev']);
	assert.deepEqual(m.mountOptionsFor(mi, '/my dir/a'), ['rw', 'nosuid', 'nodev']);
	assert.deepEqual(m.mountOptionsFor(mi, '/home'), ['rw', 'relatime']);
	// A later mount on the same point is on top.
	assert.deepEqual(m.mountOptionsFor(`${mi}33 31 8:5 / /srv/pro rw,relatime - ext4 /dev/sda5 rw\n`, '/srv/pro/x'), ['rw', 'relatime']);
	assert.equal(m.mountOptionsFor('', '/srv'), null);
});

test('checkProjectsMount names the missing mount options', () => {
	const mi = (opts) => `22 1 8:1 / / rw - ext4 /dev/sda1 rw\n30 22 8:2 / /srv ${opts} - ext4 /dev/sda2 rw\n`;
	assert.doesNotThrow(() => m.checkProjectsMount(mi('rw,nosuid,nodev,noexec'), '/srv/projects'));
	assert.throws(() => m.checkProjectsMount(mi('rw,nodev'), '/srv/projects'), /without nosuid\. .*README\.md, Setup/);
	assert.throws(() => m.checkProjectsMount(mi('rw'), '/srv/projects'), /without nosuid and nodev/);
	assert.throws(() => m.checkProjectsMount('', '/srv/projects'), /no mount found/);
});

test('checkHomeMode refuses a home that gives group or others any access', () => {
	assert.doesNotThrow(() => m.checkHomeMode('/home/ddev', 0o40700));
	assert.throws(() => m.checkHomeMode('/home/ddev', 0o40750), /mode 0750.*chmod 700 \/home\/ddev/);
	assert.throws(() => m.checkHomeMode('/home/ddev', 0o40701), /Group and others must have no access/);
});

test('checkConfigFile accepts a missing file or a root file that only root can write', () => {
	const f = '/etc/ddev-mcp.json';
	const st = (over) => ({ link: false, file: true, uid: 0, mode: 0o644, ...over });
	assert.doesNotThrow(() => m.checkConfigFile(f, null));
	assert.doesNotThrow(() => m.checkConfigFile(f, st({})));
	assert.doesNotThrow(() => m.checkConfigFile(f, st({ mode: 0o600 })));
	assert.throws(() => m.checkConfigFile(f, st({ link: true, file: false })), /is a symlink/);
	assert.throws(() => m.checkConfigFile(f, st({ file: false })), /not a regular file/);
	assert.throws(() => m.checkConfigFile(f, st({ uid: 1001 })), /must be owned by root/);
	assert.throws(() => m.checkConfigFile(f, st({ mode: 0o664 })), /writable by group or others/);
	assert.throws(() => m.checkConfigFile(f, st({ mode: 0o646 })), /writable by group or others/);
});

test('startupChecks reads the mount table only when it exists, and checks the home', () => {
	const config = tempConfig();
	const dir = tmp('startup-');
	const home = path.join(dir, 'home');
	fs.mkdirSync(home, 0o700);
	fs.chmodSync(home, 0o700);
	const mountinfo = path.join(dir, 'mountinfo');
	assert.doesNotThrow(() => m.startupChecks(config, { mountinfoFile: mountinfo, home }));
	fs.writeFileSync(mountinfo, '22 1 8:1 / / rw,nosuid,nodev - ext4 /dev/sda1 rw\n');
	assert.doesNotThrow(() => m.startupChecks(config, { mountinfoFile: mountinfo, home }));
	fs.writeFileSync(mountinfo, '22 1 8:1 / / rw,nodev - ext4 /dev/sda1 rw\n');
	assert.throws(() => m.startupChecks(config, { mountinfoFile: mountinfo, home }), /without nosuid/);
	fs.rmSync(mountinfo);
	fs.chmodSync(home, 0o750);
	assert.throws(() => m.startupChecks(config, { mountinfoFile: mountinfo, home }), /mode 0750/);
});

test('the group write fix removes setuid and setgid from files before the group write clause', () => {
	const fix = m.GROUP_WRITE_FIX;
	const i = fix.indexOf('/6000');
	assert.deepEqual(fix.slice(i - 9, i + 8), ['!', '-type', 'd', '!', '-type', 'l', '-user', 'root', '-perm', '/6000', '-exec', 'chmod', 'ug-s', '{}', '+', '-false', '-o']);
	// The clause comes after the prunes, so .ddev and unreadable folders are skipped.
	assert.ok(i > fix.lastIndexOf('-prune'));
	assert.ok(i < fix.lastIndexOf('g+w'));
});

// .ddev compose files

test('RO_COMPOSE mounts .ddev read-only in the web and the db container', () => {
	assert.match(m.RO_COMPOSE, /^services:\n {2}web:\n[\s\S]*target: \/var\/www\/html\/\.ddev\n {8}read_only: true\n {2}db:\n {4}volumes:\n {6}- type: bind\n {8}source: \.\/\n {8}target: \/mnt\/ddev_config\n {8}read_only: true\n {4}ports: !reset \[\]\n$/);
	assert.ok(m.RO_COMPOSE.startsWith(m.RO_COMPOSE_OLD.trimEnd()));
	assert.doesNotMatch(m.RO_COMPOSE, /snapshots/);
});

test('verifyProject replaces the older read-only compose text and refuses any other text', () => {
	const config = tempConfig();
	const { ddev } = makeProject(config, 'site', { files: { [m.RO_COMPOSE_FILE]: m.RO_COMPOSE_OLD } });
	const file = path.join(ddev, m.RO_COMPOSE_FILE);
	const ino = fs.lstatSync(file).ino;
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));
	assert.equal(fs.readFileSync(file, 'utf8'), m.RO_COMPOSE);
	assert.equal(fs.lstatSync(file).ino, ino);
	assert.equal(fs.lstatSync(file).mode & 0o777, 0o644);
	fs.writeFileSync(file, `${m.RO_COMPOSE_OLD}# extra\n`);
	assert.throws(() => m.verifyProject(config, 'site'), /docker-compose\.ddev-ro\.yaml is missing or changed/);
	fs.writeFileSync(file, m.RO_COMPOSE_OLD.replace('read_only: true', 'read_only: false'));
	assert.throws(() => m.verifyProject(config, 'site'), /is missing or changed/);
});

test('verifyProject refuses compose files that ddev-mcp did not write', () => {
	const config = tempConfig();
	const { ddev } = makeProject(config, 'site', { files: { '.ddev-docker-compose-full.yaml': 'gen\n', '.ddev-docker-compose-base.yaml': 'gen\n', [m.HOSTS_COMPOSE_FILE]: m.hostsCompose(['site.test']) } });
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));
	for (const name of ['docker-compose.evil.yaml', 'docker-compose.x.yml', 'docker-compose.ddev-ro.yaml.yaml']) {
		const f = path.join(ddev, name);
		fs.writeFileSync(f, 'services: {}\n');
		assert.throws(() => m.verifyProject(config, 'site'), new RegExp(`\\.ddev/${name.replaceAll('.', '\\.')} is a compose file that ddev-mcp did not write`), name);
		fs.rmSync(f);
	}
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));
});

// ddev_import_db: the 503 file, the restarts and the marker

// A fake ddev that writes, for each call, whether the 503 file and the
// import marker exist. A file fail-<command> in its folder makes that
// command fail.
function watchFake() {
	const dir = tmp('fake-ddev-watch-');
	const seen = path.join(dir, 'seen');
	const fake = fakeDdev(`
if [ "$1" = import-db ] || [ "$1" = mysql ]; then cat > /dev/null; fi
c=no; [ -f .ddev/nginx/ddev-mcp-import.conf ] && c=yes
k=no; [ -f ../../state/site.import ] && k=yes
printf '%s conf=%s marker=%s\\n' "$1" "$c" "$k" >> '${seen}'
if [ -f '${dir}/fail-'"$1" ]; then echo "failed $1" >&2; exit 1; fi
`);
	return {
		...fake,
		seen: () => (fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trim().split('\n') : []),
		fail: (cmd, on = true) => (on ? fs.writeFileSync(path.join(dir, `fail-${cmd}`), '') : fs.rmSync(path.join(dir, `fail-${cmd}`))),
	};
}

async function watchSetup() {
	const fake = watchFake();
	const config = importConfig(fake);
	const server = m.createServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	const conf = path.join(config.projectsDir, 'site', '.ddev', m.IMPORT_CONF_FILE);
	const marker = path.join(config.stateDir, 'site.import');
	const from = fake.seen().length;
	return { fake, config, server, conf, marker, seen: () => fake.seen().slice(from) };
}

test('ddev_import_db closes the site with a 503 file and restarts before and after the import', async () => {
	const { server, conf, marker, seen, config } = await watchSetup();
	const r = await server.callTool('ddev_import_db', importArgs);
	assert.equal(r.isError, false, text(r));
	assert.deepEqual(seen(), [
		'restart conf=yes marker=no',
		'import-db conf=yes marker=yes',
		'mysql conf=yes marker=yes',
		'restart conf=no marker=no',
	]);
	assert.ok(!fs.existsSync(conf));
	assert.ok(!fs.existsSync(marker));
	assert.match(text(r), /restart \(the site answers 503\):[\s\S]*import:[\s\S]*clean-up[\s\S]*restart \(the site is open again\):/);
	assert.equal(m.IMPORT_CONF.split('\n').filter((l) => l && !l.startsWith('#')).join('\n'), 'if ($uri != /phpstatus) {\n    return 503;\n}');
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));
});

test('ddev_import_db removes the 503 file and the marker when the import fails', async () => {
	const { fake, server, conf, marker, seen } = await watchSetup();
	fake.fail('import-db');
	const r = await server.callTool('ddev_import_db', importArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /the database was emptied/);
	assert.deepEqual(seen(), [
		'restart conf=yes marker=no',
		'import-db conf=yes marker=yes',
		'mysql conf=yes marker=yes',
		'restart conf=no marker=no',
	]);
	assert.ok(!fs.existsSync(conf));
	assert.ok(!fs.existsSync(marker));
});

test('ddev_import_db does not import when the first restart fails, and says the site can answer 503', async () => {
	const { fake, server, conf, marker, seen } = await watchSetup();
	fake.fail('restart');
	const r = await server.callTool('ddev_import_db', importArgs);
	assert.equal(r.isError, true);
	assert.deepEqual(seen(), ['restart conf=yes marker=no', 'restart conf=no marker=no']);
	assert.match(text(r), /the dump was not imported/);
	assert.match(text(r), /can still answer 503 until ddev_restart on site succeeds/);
	assert.ok(!fs.existsSync(conf));
	assert.ok(!fs.existsSync(marker));
});

test('ddev_import_db replaces a 503 file that an earlier run left', async () => {
	const { server, conf } = await watchSetup();
	fs.mkdirSync(path.dirname(conf), { recursive: true });
	fs.writeFileSync(conf, 'return 503;\n');
	const r = await server.callTool('ddev_import_db', importArgs);
	assert.equal(r.isError, false, text(r));
	assert.ok(!fs.existsSync(conf));
});

test('ddev_start and ddev_restart remove a 503 file that an interrupted import left', async () => {
	const { server, conf, seen } = await watchSetup();
	fs.mkdirSync(path.dirname(conf), { recursive: true });
	fs.writeFileSync(conf, m.IMPORT_CONF);
	const r = await server.callTool('ddev_restart', { project: 'site' });
	assert.equal(r.isError, false, text(r));
	assert.match(text(r), /503 file of an interrupted ddev_import_db was removed/);
	assert.ok(!fs.existsSync(conf));
	assert.deepEqual(seen(), ['restart conf=no marker=no']);
});

test('a marker that stays empties the database before the next project tool, or refuses the tool', async () => {
	const { fake, server, marker, seen } = await watchSetup();
	fake.fail('mysql');
	const r = await server.callTool('ddev_import_db', importArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /could not be emptied/);
	assert.ok(fs.existsSync(marker));
	assert.equal(fs.statSync(marker).mode & 0o777, 0o600);

	const from = seen().length;
	const refused = await server.callTool('ddev_describe', { project: 'site' });
	assert.equal(refused.isError, true);
	assert.match(text(refused), /earlier ddev_import_db on site did not finish.*Ask the admin/);
	assert.deepEqual(seen().slice(from), ['restart conf=yes marker=yes', 'mysql conf=yes marker=yes', 'restart conf=no marker=yes']);
	assert.ok(fs.existsSync(marker));

	fake.fail('mysql', false);
	const ok = await server.callTool('ddev_describe', { project: 'site' });
	assert.equal(ok.isError, false, text(ok));
	assert.match(text(ok), /^\[An earlier ddev_import_db on site did not finish; the database was emptied\.\]\nrestart \(the site answers 503\):[\s\S]*restart \(the site is open again\):[\s\S]*\nok describe/);
	assert.deepEqual(seen().slice(from + 3), ['restart conf=yes marker=yes', 'mysql conf=yes marker=yes', 'restart conf=no marker=no', 'describe conf=no marker=no']);
	assert.ok(!fs.existsSync(marker));
});

test('the marker recovery closes the site and restarts before the wipe, and opens it after', async () => {
	const { server, conf, marker, seen } = await watchSetup();
	fs.mkdirSync(path.dirname(conf), { recursive: true });
	fs.writeFileSync(conf, 'return 503;\n');
	fs.writeFileSync(marker, 'x\n');
	const r = await server.callTool('ddev_logs', { project: 'site', service: 'web' });
	assert.equal(r.isError, false, text(r));
	assert.deepEqual(seen(), ['restart conf=yes marker=yes', 'mysql conf=yes marker=yes', 'restart conf=no marker=no', 'logs conf=no marker=no']);
	assert.ok(!fs.existsSync(conf));
	assert.ok(!fs.existsSync(marker));
});

test('the marker recovery keeps the marker and refuses the tool when the first restart fails', async () => {
	const { fake, server, conf, marker, seen } = await watchSetup();
	fs.writeFileSync(marker, 'x\n');
	fake.fail('restart');
	const r = await server.callTool('ddev_describe', { project: 'site' });
	assert.equal(r.isError, true);
	assert.match(text(r), /could not be emptied\. Ask the admin\.[\s\S]*the restart failed[\s\S]*can still answer 503/);
	assert.deepEqual(seen(), ['restart conf=yes marker=yes', 'restart conf=no marker=yes']);
	assert.ok(fs.existsSync(marker));
	assert.ok(!fs.existsSync(conf));
});

test('the marker check empties the parent of ddev_clone, and ddev_delete runs and removes the marker', async () => {
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	fs.writeFileSync(path.join(config.stateDir, 'site.import'), 'x\n');
	const c = await server.callTool('ddev_clone', cloneArgs);
	assert.match(text(c), /^\[An earlier ddev_import_db on site did not finish; the database was emptied\.\]/);
	assert.deepEqual(fake.where().slice(1, 4), ['site restart', 'site mysql', 'site restart']);
	assert.ok(!fs.existsSync(path.join(config.stateDir, 'site.import')));

	fs.writeFileSync(path.join(config.stateDir, 'copy.import'), 'x\n');
	const before = fake.calls().length;
	const d = await server.callTool('ddev_delete', { project: 'copy' });
	assert.equal(d.isError, false, text(d));
	assert.deepEqual(fake.calls().slice(before), [m.DELETE_ARGS]);
	assert.ok(!fs.existsSync(path.join(config.stateDir, 'copy.import')));
});

test('ddev_create refuses a name with an import marker', async () => {
	const fake = fakeDdev();
	const config = tempConfig({ ddev: fake.bin });
	fs.writeFileSync(path.join(config.stateDir, 'site.import'), 'x\n');
	const r = await m.createServer(config).callTool('ddev_create', createArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /site\.import exists\. Ask the admin/);
	assert.deepEqual(fake.calls(), []);
});

// ddev_create: folder mode and name check

test('ddev_create keeps the folder at mode 3700 until .ddev is complete', async () => {
	const dir = tmp('fake-mode-');
	const modeFile = path.join(dir, 'mode');
	const fake = fakeDdev(`[ "$1" = config ] && ls -ld . | cut -c1-10 > '${modeFile}'`);
	const config = tempConfig({ ddev: fake.bin });
	const r = await m.createServer(config).callTool('ddev_create', createArgs);
	assert.equal(r.isError, false, text(r));
	const during = fs.readFileSync(modeFile, 'utf8').trim();
	assert.equal(during.slice(0, 4), 'drwx');
	assert.equal(during.slice(4, 6), '--');
	assert.equal(during.slice(7), '--T');
	assert.equal(fs.lstatSync(path.join(config.projectsDir, 'site')).mode & 0o1777, 0o1775);
});

test('ddev_create removes a failed folder without following symlinks in it', async () => {
	const outside = tmp('outside-');
	fs.writeFileSync(path.join(outside, 'keep'), 'x');
	const fake = fakeDdev(`[ "$1" = config ] && { ln -s '${outside}' out; mkdir -p sub; ln -s '${outside}' sub/out2; exit 3; }`);
	const config = tempConfig({ ddev: fake.bin });
	const r = await m.createServer(config).callTool('ddev_create', createArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /was removed\./);
	assert.ok(!fs.existsSync(path.join(config.projectsDir, 'site')));
	assert.ok(fs.existsSync(path.join(outside, 'keep')));
});

test('ddevListNames reads the names from ddev list --json-output and refuses other shapes', () => {
	const line = (raw) => JSON.stringify({ level: 'info', msg: 'table', raw, time: '2026-01-01T00:00:00Z' });
	assert.deepEqual(m.LIST_ARGS, ['list', '--json-output']);
	assert.deepEqual(m.ddevListNames(`${line([{ name: 'a', approot: '/x' }, { name: 'b' }])}\n`), ['a', 'b']);
	assert.deepEqual(m.ddevListNames(line([])), []);
	assert.deepEqual(m.ddevListNames(`{"level":"warning","msg":"x","time":"t"}\nnot json\n${line([{ name: 'a' }])}\n`), ['a']);
	assert.equal(m.ddevListNames(''), null);
	assert.equal(m.ddevListNames('No DDEV projects were found.'), null);
	assert.equal(m.ddevListNames(line([{ approot: '/x' }])), null);
	assert.equal(m.ddevListNames(line(['a'])), null);
	assert.equal(m.ddevListNames(JSON.stringify({ raw: { name: 'a' } })), null);
	assert.equal(m.ddevListNames(`${line([])}\n${line([{ name: 'a' }])}`), null);
});

test('ddev_create and ddev_clone refuse a name that DDEV already knows', async () => {
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = cloneServer(config);
	fake.setList(`${JSON.stringify({ level: 'info', msg: 'x', raw: [{ name: 'site' }, { name: 'copy' }], time: 't' })}\n`);
	const r = await server.callTool('ddev_create', createArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /DDEV already has a project named site/);
	assert.ok(!fs.existsSync(path.join(config.projectsDir, 'site')));
	assert.deepEqual(fake.calls(), []);
	assert.deepEqual(fake.listCalls(), [fs.realpathSync(config.stateDir)]);

	fake.setList(`${JSON.stringify({ level: 'info', msg: 'x', raw: [{ name: 'copy' }], time: 't' })}\n`);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	const c = await server.callTool('ddev_clone', cloneArgs);
	assert.equal(c.isError, true);
	assert.match(text(c), /DDEV already has a project named copy/);
	assert.ok(!fs.existsSync(path.join(config.projectsDir, 'copy')));
	assert.ok(!fs.existsSync(path.join(config.stateDir, 'copy.json')));
});

test('ddev_create refuses when ddev list gives an unexpected output, and quotes at most 200 characters', async () => {
	const fake = fakeDdev();
	const config = tempConfig({ ddev: fake.bin });
	fake.setList(`${'x'.repeat(5000)}\n`);
	const r = await m.createServer(config).callTool('ddev_create', createArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /not in the expected form/);
	assert.ok(text(r).includes('x'.repeat(200)));
	assert.ok(!text(r).includes('x'.repeat(201)));
	assert.ok(!fs.existsSync(path.join(config.projectsDir, 'site')));
	assert.deepEqual(fake.calls(), []);
});

// Shutdown

test('shutdown lets the running call finish and answers queued calls with an error', async () => {
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const handled = [];
	const server = {
		handle: async (msg) => {
			handled.push(msg.id);
			if (msg.id === 1) await gate;
			return { jsonrpc: '2.0', id: msg.id, result: { ok: true } };
		},
	};
	const out = [];
	const conn = m.createConnection(server, (s) => out.push(JSON.parse(s)));
	const call = (id) => `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'ddev_list' } })}\n`;
	conn.push(call(1) + call(2));
	await new Promise(setImmediate);
	assert.deepEqual(handled, [1]);
	let idle = false;
	const done = conn.shutdown().then(() => {
		idle = true;
	});
	conn.push(call(3));
	await new Promise(setImmediate);
	assert.equal(idle, false);
	release();
	await done;
	assert.equal(idle, true);
	assert.deepEqual(handled, [1]);
	assert.deepEqual(out.map((o) => o.id), [1, 2]);
	assert.deepEqual(out[0].result, { ok: true });
	assert.equal(out[1].error.code, -32000);
	assert.match(out[1].error.message, /shutting down/);
});

test('shutdown resolves at once when no call runs', async () => {
	const conn = m.createConnection({ handle: async (msg) => ({ jsonrpc: '2.0', id: msg.id, result: {} }) }, () => {});
	let idle = false;
	conn.shutdown().then(() => {
		idle = true;
	});
	await new Promise(setImmediate);
	assert.equal(idle, true);
});

// Review follow-up tests

const rewriteEntry = (config, name, change) => {
	const file = path.join(config.stateDir, `${name}.json`);
	const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
	fs.writeFileSync(file, JSON.stringify({ ...entry, ...change }));
};

const rpcCall = async (server, name, args) => {
	const reply = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
	return reply.result;
};

const mkfifo = (p) => require('node:child_process').execFileSync('mkfifo', [p]);

test('ddev_clone refuses a parent entry with a bad docroot, php_version, project_type, database or subdomains', async () => {
	for (const [change, re] of [
		[{ docroot: 'Web' }, /^docroot does not match /],
		[{ php_version: '7.4' }, /^php_version must be one of: /],
		[{ project_type: 'nope' }, /^project_type must be one of: /],
		[{ database: 'oracle:1' }, /^database must be one of: /],
		[{ subdomains: ['Bad_Name'] }, /^subdomains item "Bad_Name" does not match /],
		[{ subdomains: Array.from({ length: 21 }, (_, i) => `s${i}`) }, /^subdomains has more than 20 items$/],
	]) {
		const fake = cloneFake();
		const config = tempConfig({ ddev: fake.bin });
		makeProject(config, 'site');
		rewriteEntry(config, 'site', change);
		const r = await cloneServer(config).callTool('ddev_clone', cloneArgs);
		assert.equal(r.isError, true, JSON.stringify(change));
		assert.match(text(r), re);
		assert.deepEqual(fake.calls(), []);
		assert.deepEqual(fake.listCalls(), []);
		assert.ok(!exists(path.join(config.projectsDir, 'copy')));
		assert.ok(!exists(path.join(config.stateDir, 'copy.json')));
	}
});

test('importPlan refuses a sanitizeDir that is a symlink or writable by group or others', () => {
	const config = importConfig(importFake());
	const real = config.sanitizeDir;
	for (const mode of [0o775, 0o757]) {
		fs.chmodSync(real, mode);
		assert.throws(() => m.importPlan(config, 'site', 'db.sql.gz', 'wp_'), { message: `refused: ${real} is writable by group or others` });
	}
	fs.chmodSync(real, 0o755);
	assert.doesNotThrow(() => m.importPlan(config, 'site', 'db.sql.gz', 'wp_'));
	const moved = `${real}-real`;
	fs.renameSync(real, moved);
	fs.symlinkSync(moved, real);
	assert.throws(() => m.importPlan(config, 'site', 'db.sql.gz', 'wp_'), { message: `refused: ${real} is a symlink` });
});

test('importPlan refuses a sanitizeDir or a clean-up file that another user owns', (t) => {
	const config = importConfig(importFake());
	fs.writeFileSync(path.join(config.sanitizeDir, 'site.sql'), 'SELECT 1;\n');
	const other = 4242n;
	const lstatSync = fs.lstatSync;
	// The tests run as a user that is not root, so a file of another user is faked.
	const ownedBy = (target) => (p, o) => {
		const s = lstatSync(p, o);
		if (p !== target) return s;
		const fake = Object.assign(Object.create(Object.getPrototypeOf(s)), s);
		fake.uid = other;
		return fake;
	};
	if (process.getuid() === 4242) return t.skip('the fake owner is the test user');
	for (const target of [config.sanitizeDir, path.join(config.sanitizeDir, 'all.sql'), path.join(config.sanitizeDir, 'site.sql')]) {
		const mock = t.mock.method(fs, 'lstatSync', ownedBy(target));
		assert.throws(() => m.importPlan(config, 'site', 'db.sql.gz', 'wp_'), { message: `refused: ${target} must be owned by root or the server user` });
		mock.mock.restore();
	}
	assert.doesNotThrow(() => m.importPlan(config, 'site', 'db.sql.gz', 'wp_'));
});

test('importPlan refuses an all.sql or project.sql that is a symlink, writable, linked twice or not a file', () => {
	const config = importConfig(importFake());
	const all = path.join(config.sanitizeDir, 'all.sql');
	const proj = path.join(config.sanitizeDir, 'site.sql');
	const plan = () => m.importPlan(config, 'site', 'db.sql.gz', 'wp_');
	const other = path.join(tmp('sql-'), 'other.sql');
	fs.writeFileSync(other, 'SELECT 1;\n');

	for (const [file, name] of [[all, 'all.sql'], [proj, 'site.sql']]) {
		const keep = name === 'all.sql' ? null : 'SELECT 2;\n';
		if (keep) fs.writeFileSync(file, keep);
		const body = fs.readFileSync(file);
		fs.rmSync(file);
		fs.symlinkSync(other, file);
		assert.throws(plan, { message: `refused: ${file} is a symlink` }, name);
		fs.rmSync(file);
		fs.writeFileSync(file, body);
		for (const mode of [0o664, 0o646]) {
			fs.chmodSync(file, mode);
			assert.throws(plan, { message: `refused: ${file} is writable by group or others` }, name);
		}
		fs.chmodSync(file, 0o644);
		fs.linkSync(file, `${file}.twin`);
		assert.throws(plan, { message: `refused: ${file} has more than one hard link` }, name);
		fs.rmSync(`${file}.twin`);
		fs.rmSync(file);
		fs.mkdirSync(file);
		assert.throws(plan, { message: `refused: ${file} is not a regular file` }, name);
		fs.rmdirSync(file);
		if (name === 'all.sql') fs.writeFileSync(file, body);
	}
	fs.rmSync(proj, { force: true });
	assert.equal(plan().files, 1);
});

test('importPlan refuses an intakeDir that is a symlink or writable by group or others', () => {
	const config = importConfig(importFake());
	const real = config.intakeDir;
	const plan = () => m.importPlan(config, 'site', 'db.sql.gz', 'wp_');
	for (const mode of [0o775, 0o757]) {
		fs.chmodSync(real, mode);
		assert.throws(plan, { message: `refused: ${real} is writable by group or others` });
	}
	fs.chmodSync(real, 0o755);
	assert.doesNotThrow(plan);
	const moved = `${real}-real`;
	fs.renameSync(real, moved);
	fs.symlinkSync(moved, real);
	assert.throws(plan, { message: `refused: ${real} is a symlink` });
	fs.rmSync(real);
	assert.throws(plan, { message: `refused: ${real} does not exist` });
});

test('the registry file is refused when it is a symlink, bad JSON or has bad fields', () => {
	const config = tempConfig();
	makeProject(config, 'site');
	const file = path.join(config.stateDir, 'site.json');
	const good = fs.readFileSync(file, 'utf8');
	const entry = JSON.parse(good);
	const verify = () => m.verifyProject(config, 'site');
	assert.doesNotThrow(verify);

	const real = path.join(tmp('reg-'), 'site.json');
	fs.writeFileSync(real, good);
	fs.rmSync(file);
	fs.symlinkSync(real, file);
	assert.throws(verify, { message: `refused: ${file} is not a regular file` });
	fs.rmSync(file);

	fs.writeFileSync(file, '{ not json');
	assert.throws(verify, (e) => e.message.startsWith(`refused: ${file}: `) && e.message.length > file.length + 11);

	const invalid = { message: `refused: ${file} is not a valid registry entry` };
	for (const bad of [
		{ ...entry, project: 'other' },
		{ ...entry, docroot: 5 },
		{ ...entry, dirIno: 5 },
		{ ...entry, ddevIno: null },
		{ ...entry, ddevIno: undefined },
		[entry],
		null,
	]) {
		fs.writeFileSync(file, JSON.stringify(bad));
		assert.throws(verify, invalid, JSON.stringify(bad));
	}
	fs.writeFileSync(file, good);
	assert.doesNotThrow(verify);
});

test('ddev_delete refuses an entry whose clonedFrom is true or a number', async () => {
	for (const clonedFrom of [true, 5]) {
		const fake = cloneFake();
		const config = tempConfig({ ddev: fake.bin });
		const { dir } = makeProject(config, 'site');
		rewriteEntry(config, 'site', { clonedFrom });
		const r = await cloneServer(config).callTool('ddev_delete', { project: 'site' });
		assert.equal(r.isError, true);
		assert.equal(text(r), 'refused: site was not made by ddev_clone. ddev_delete deletes only clones.');
		assert.deepEqual(fake.calls(), []);
		assert.ok(fs.existsSync(path.join(dir, '.ddev')));
		assert.ok(fs.existsSync(path.join(config.stateDir, 'site.json')));
	}
});

// Bug: deleteClone tests typeof clonedFrom === 'string', so "" passes.
test('ddev_delete refuses an entry whose clonedFrom is an empty string', async () => {
	const fake = cloneFake();
	const config = tempConfig({ ddev: fake.bin });
	const { dir } = makeProject(config, 'site');
	rewriteEntry(config, 'site', { clonedFrom: '' });
	const r = await cloneServer(config).callTool('ddev_delete', { project: 'site' });
	assert.equal(r.isError, true);
	assert.equal(text(r), 'refused: site was not made by ddev_clone. ddev_delete deletes only clones.');
	assert.deepEqual(fake.calls(), []);
	assert.ok(fs.existsSync(path.join(dir, '.ddev')));
});

test('verifyProject and hardenDdev refuse a FIFO inside .ddev', () => {
	const config = tempConfig();
	const { ddev } = makeProject(config, 'site');
	mkfifo(path.join(ddev, 'pipe'));
	assert.throws(() => m.verifyProject(config, 'site'), { message: 'refused: .ddev/pipe is not a regular file or folder' });
	assert.throws(() => m.hardenDdev(ddev), { message: 'refused: .ddev/pipe is not a regular file or folder' });
	fs.rmSync(path.join(ddev, 'pipe'));
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));
});

test('verifyProject refuses a .ddev/db_snapshots that is a regular file', () => {
	const config = tempConfig();
	const { ddev } = makeProject(config, 'site');
	const snaps = path.join(ddev, 'db_snapshots');
	fs.rmSync(snaps, { recursive: true });
	fs.writeFileSync(snaps, 'x');
	fs.chmodSync(snaps, 0o644);
	assert.throws(() => m.verifyProject(config, 'site'), { message: 'refused: .ddev/db_snapshots is not a folder' });
	assert.throws(() => m.hardenDdev(ddev), { message: 'refused: .ddev/db_snapshots is not a folder' });
});

test('verifyProject refuses a project folder whose real path is outside projectsDir', (t) => {
	const config = tempConfig();
	const { dir } = makeProject(config, 'site');
	const realpathSync = fs.realpathSync;
	const elsewhere = path.join(tmp('elsewhere-'), 'site');
	// With lstat checks in front of it, only a swap after them can reach this
	// check, so the answer of realpath is faked.
	const mock = t.mock.method(fs, 'realpathSync', (p, ...rest) => (p === dir ? elsewhere : realpathSync(p, ...rest)));
	assert.throws(() => m.verifyProject(config, 'site'), { message: `refused: ${dir} resolves outside projectsDir` });
	mock.mock.restore();
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));
});

test('verifyProject accepts a projectsDir that is reached through a symlink', () => {
	const config = tempConfig();
	const link = `${config.projectsDir}-link`;
	fs.symlinkSync(config.projectsDir, link);
	const linked = { ...config, projectsDir: link };
	makeProject(linked, 'site');
	const v = m.verifyProject(linked, 'site');
	assert.equal(v.dir, path.join(link, 'site'));
});

test('checkProjectsDir refuses a projectsDir that is not a folder', async () => {
	const config = tempConfig();
	fs.rmdirSync(config.projectsDir);
	fs.writeFileSync(config.projectsDir, 'x');
	const msg = `projectsDir ${config.projectsDir} is not a folder`;
	assert.throws(() => m.verifyProject(config, 'site'), { message: msg });
	const fake = fakeDdev();
	const r = await m.createServer({ ...config, ddev: fake.bin }).callTool('ddev_create', createArgs);
	assert.equal(r.isError, true);
	assert.equal(text(r), msg);
	assert.deepEqual(fake.calls(), []);
});

test('runDdev kills a child that ignores SIGTERM with SIGKILL after the grace time', async () => {
	const pidfile = path.join(tmp('pid-'), 'pid');
	const fake = shellDdev(`trap '' TERM\necho $$ > '${pidfile}'\nsleep 60`);
	const server = m.createServer(tempConfig({ ddev: fake.bin }));
	// The grace time is fixed at 30 s in the code: the timers of 30 s or more
	// run 29 s earlier while the call runs, so the grace time is 1 s.
	const realSetTimeout = global.setTimeout;
	global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms >= 30000 ? ms - 29000 : ms, ...rest);
	let r;
	const started = Date.now();
	try {
		// 1 s gives the shell time to set the trap before the timeout sends SIGTERM.
		r = await server.runDdev(fake.dir, ['x'], 1);
	} finally {
		global.setTimeout = realSetTimeout;
	}
	assert.ok(Date.now() - started < 5000);
	assert.equal(r.isError, true);
	assert.match(r.text, /signal SIGKILL, timed out after 1 s/);
	const pid = Number(fs.readFileSync(pidfile, 'utf8').trim());
	let gone = false;
	for (let i = 0; i < 30 && !gone; i++) {
		try {
			process.kill(pid, 0);
			await new Promise((resolve) => setTimeout(resolve, 100));
		} catch (e) {
			gone = e.code === 'ESRCH';
		}
	}
	if (!gone) process.kill(pid, 'SIGKILL');
	assert.ok(gone, 'the child that ignores SIGTERM is still running');
});

test('copyProjectTree copy pass throws at maxBytes and maxEntries when files were added after the scan', () => {
	const src = tmp('grow-src-');
	fs.writeFileSync(path.join(src, 'a'), 'abc');
	fs.writeFileSync(path.join(src, 'b'), 'abc');
	const limits = { maxBytes: 10, maxEntries: 2 };
	const scan = m.copyProjectTree(src, null, 'web', { ...limits, passes: 'scan' });
	assert.equal(scan.bytes, 6);
	assert.equal(scan.entries, 2);

	fs.writeFileSync(path.join(src, 'c'), 'x'.repeat(20));
	assert.throws(() => m.copyProjectTree(src, tmp('grow-dest-'), 'web', { maxBytes: 10, passes: 'copy' }), { message: 'refused: the project has more than cloneMaxBytes (10 bytes) to copy' });
	assert.throws(() => m.copyProjectTree(src, tmp('grow-dest-'), 'web', { maxEntries: 2, passes: 'copy' }), { message: 'refused: the project has more than cloneMaxFiles (2 files, folders and symlinks) to copy' });
	assert.throws(() => m.copyProjectTree(src, null, 'web', { ...limits, passes: 'scan' }), /more than cloneMaxBytes/);
});

test('copyProjectTree accepts 64 nested folders and refuses 65', () => {
	assert.equal(m.CLONE_MAX_DEPTH, 64);
	const nest = (levels) => {
		const src = tmp('depth-src-');
		fs.mkdirSync(path.join(src, ...Array(levels).fill('d')), { recursive: true });
		fs.writeFileSync(path.join(src, ...Array(levels).fill('d'), 'f'), 'x');
		return src;
	};
	for (const passes of ['both', 'scan']) {
		const dest = tmp('depth-dest-');
		const out = m.copyProjectTree(nest(64), passes === 'scan' ? null : dest, 'web', { passes });
		assert.equal(out.files, 1);
		assert.equal(out.entries, 65);
	}
	for (const passes of ['both', 'scan']) {
		assert.throws(() => m.copyProjectTree(nest(65), passes === 'scan' ? null : tmp('depth-dest-'), 'web', { passes }), (e) => {
			assert.match(e.message, /^refused: d(\/d){64} is nested deeper than 64 folders$/);
			return true;
		});
	}
});

test('copyProjectTree reads a file that grows during the copy only up to its size at open', (t) => {
	const src = tmp('grow-src-');
	const file = path.join(src, 'f');
	fs.writeFileSync(file, 'abc');
	const dest = tmp('grow-dest-');
	const openSync = fs.openSync;
	const fstatSync = fs.fstatSync;
	const sourceFds = new Set();
	let grown = false;
	t.mock.method(fs, 'openSync', (p, flags, ...rest) => {
		const fd = openSync(p, flags, ...rest);
		if (typeof flags === 'number' && String(p).endsWith('/f')) sourceFds.add(fd);
		return fd;
	});
	// The file grows after the copy took its size from fstat.
	t.mock.method(fs, 'fstatSync', (fd, ...rest) => {
		const s = fstatSync(fd, ...rest);
		if (sourceFds.has(fd) && !grown) {
			grown = true;
			fs.appendFileSync(file, 'defghi');
		}
		return s;
	});
	const out = m.copyProjectTree(src, dest, 'web');
	assert.ok(grown);
	assert.equal(fs.readFileSync(file, 'utf8'), 'abcdefghi');
	assert.equal(out.bytes, 3);
	assert.equal(fs.readFileSync(path.join(dest, 'f'), 'utf8'), 'abc');
});

test('freeDocroot handles a nested docroot such as public/wp', () => {
	const make = () => tmp('free-');
	let root = make();
	assert.deepEqual(m.freeDocroot(root, 'public/wp'), { text: 'The docroot public/wp is a git work tree and is absent in the clone, as expected.', error: false });
	fs.mkdirSync(path.join(root, 'public'));
	assert.equal(m.freeDocroot(root, 'public/wp').error, false);
	assert.match(m.freeDocroot(root, 'public/wp').text, /absent in the clone/);

	fs.mkdirSync(path.join(root, 'public', 'wp'));
	const removed = m.freeDocroot(root, 'public/wp');
	assert.equal(removed.error, false);
	assert.match(removed.text, /^The docroot public\/wp is a git work tree\. DDEV made it empty in the clone; the server removed it/);
	assert.ok(!exists(path.join(root, 'public', 'wp')));
	assert.ok(fs.statSync(path.join(root, 'public')).isDirectory());

	root = make();
	fs.mkdirSync(path.join(root, 'public', 'wp'), { recursive: true });
	fs.writeFileSync(path.join(root, 'public', 'wp', 'index.php'), 'x');
	const full = m.freeDocroot(root, 'public/wp');
	assert.equal(full.error, true);
	assert.match(full.text, /^\[The docroot public\/wp is a git work tree, but DDEV wrote files in it, so git worktree add will fail\. Nothing was removed\. Report this to the admin\. Entries \(1\):\n {2}index\.php\]$/);
	assert.ok(fs.existsSync(path.join(root, 'public', 'wp', 'index.php')));

	const changed = /^\[The docroot public\/wp is a git work tree, but the clone has something there that is not empty or changed\./;
	root = make();
	fs.mkdirSync(path.join(root, 'public'));
	fs.symlinkSync(os.tmpdir(), path.join(root, 'public', 'wp'));
	assert.match(m.freeDocroot(root, 'public/wp').text, changed);
	assert.ok(fs.lstatSync(path.join(root, 'public', 'wp')).isSymbolicLink());
	root = make();
	fs.symlinkSync(os.tmpdir(), path.join(root, 'public'));
	const viaLink = m.freeDocroot(root, 'public/wp');
	assert.equal(viaLink.error, true);
	assert.match(viaLink.text, changed);
	root = make();
	fs.mkdirSync(path.join(root, 'public'));
	fs.writeFileSync(path.join(root, 'public', 'wp'), 'x');
	assert.match(m.freeDocroot(root, 'public/wp').text, changed);
});

test('removeEntries keeps a top-level keep name and removes the rest', () => {
	const dir = tmp('keep-');
	fs.mkdirSync(path.join(dir, '.ddev'));
	fs.writeFileSync(path.join(dir, '.ddev', 'config.yaml'), 'x');
	fs.writeFileSync(path.join(dir, 'file'), 'x');
	fs.mkdirSync(path.join(dir, 'sub', '.ddev'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'sub', '.ddev', 'inner'), 'x');
	fs.symlinkSync('/etc', path.join(dir, 'link'));
	assert.deepEqual(m.removeEntries(dir, ['.ddev']), []);
	assert.deepEqual(fs.readdirSync(dir), ['.ddev']);
	assert.deepEqual(fs.readdirSync(path.join(dir, '.ddev')), ['config.yaml']);
	assert.deepEqual(m.removeEntries(dir), []);
	assert.deepEqual(fs.readdirSync(dir), []);
});

test('ddev_describe, ddev_restart, ddev_logs, composer, npm and exec run the expected ddev arguments', async () => {
	const fake = fakeDdev();
	const config = tempConfig({ ddev: fake.bin });
	makeProject(config, 'site');
	const server = m.createServer(config);
	const web = (...cmd) => ['exec', '--raw', '--', 'bash', '-c', 'umask 002; exec "$@"', 'bash', ...cmd];
	const cases = [
		['ddev_describe', { project: 'site' }, [['describe']]],
		['ddev_restart', { project: 'site' }, [['restart', '-y']]],
		['ddev_logs', { project: 'site', service: 'web' }, [['logs', '-s', 'web', '--tail', '200']]],
		['ddev_logs', { project: 'site', service: 'db' }, [['logs', '-s', 'db', '--tail', '200']]],
		['composer', { project: 'site', args: ['install', '--no-dev'] }, [web('composer', 'install', '--no-dev'), m.GROUP_WRITE_FIX]],
		['npm', { project: 'site', args: ['run', 'build'] }, [web('npm', 'run', 'build'), m.GROUP_WRITE_FIX]],
		['exec', { project: 'site', args: ['bash', '-c', 'echo a | wc -l'] }, [web('bash', '-c', 'echo a | wc -l'), m.GROUP_WRITE_FIX]],
	];
	for (const [name, args, argv] of cases) {
		const before = fake.calls().length;
		const r = await rpcCall(server, name, args);
		assert.equal(r.isError, false, `${name}: ${r.content[0].text}`);
		assert.deepEqual(fake.calls().slice(before), argv, name);
	}
	assert.deepEqual(m.GROUP_WRITE_FIX.slice(0, 5), ['exec', '--raw', '--', 'find', '/var/www/html']);

	const before = fake.calls().length;
	const bad = await rpcCall(server, 'ddev_logs', { project: 'site', service: 'cache' });
	assert.equal(bad.isError, true);
	assert.equal(bad.content[0].text, 'service must be one of: web, db');
	assert.equal(fake.calls().length, before);
});

test('ddev_clone gives each ddev command only the time that is left of one deadline', async () => {
	// The start of the clone takes 2.6 s of the 4 s. The start of the parent
	// then gets the 1 s that is left, not the whole 4 s, and times out.
	const fake = cloneFake('', `
if [ "$1" = start ]; then
  if [ "$(basename "$PWD")" = copy ]; then sleep 2.6; else sleep 30; fi
fi`);
	const config = tempConfig({ ddev: fake.bin, timeoutSeconds: 4 });
	const server = cloneServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	const started = Date.now();
	const r = await server.callTool('ddev_clone', cloneArgs);
	assert.ok(Date.now() - started < 12000);
	assert.equal(r.isError, true);
	assert.match(text(r), /ddev start \(copy\):\nok start\n\n\[exit 0\]/);
	assert.match(text(r), /ddev start \(site\):[\s\S]*\[signal SIGTERM, timed out after 1 s\]/);
	assert.doesNotMatch(text(r), /timed out after 4 s/);
});

// Unlist, cancel, clone docroot, stdio and batch shutdown

// Waits until a file exists, for tests that act while a fake command runs.
async function waitFor(file, ms = 10000) {
	const end = Date.now() + ms;
	while (!fs.existsSync(file)) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${file}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

// A fake ddev whose project list holds a project from ddev config until
// ddev stop --unlist. A file once-<command> in its folder makes the next
// such command fail once; a file always-stop makes ddev stop fail.
function listingFake() {
	const dir = tmp('fake-ddev-list-');
	const fake = fakeDdev(`
case "$1" in
  config) printf '{"level":"info","msg":"x","raw":[{"name":"%s"}],"time":"t"}\\n' "$(basename "$PWD")" > "$listfile" ;;
  stop) if [ -f '${dir}/always-stop' ]; then echo 'stop failed' >&2; exit 4; fi; [ "$2" = --unlist ] && rm -f "$listfile" ;;
esac
if [ "$1" = config ] && [ -f '${dir}/once-config' ]; then rm -f '${dir}/once-config'; echo boom >&2; exit 3; fi
if [ "$1" = config ] && [ -f '${dir}/once-plant' ]; then rm -f '${dir}/once-plant'; printf 'x\\n' > .ddev/docker-compose.ddev-ro.yaml; fi
`);
	return { ...fake, flag: (name) => fs.writeFileSync(path.join(dir, name), '') };
}

test('a create that fails after ddev config runs ddev stop --unlist, so a retry with the name works', async () => {
	const fake = listingFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = m.createServer(config);
	fake.flag('once-plant');
	const r = await server.callTool('ddev_create', createArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /EEXIST[\s\S]* DDEV no longer lists site\. .*site was removed\./);
	assert.deepEqual(fake.calls(), [server.tools.ddev_create.run(createArgs), m.UNLIST_ARGS]);
	assert.ok(!fs.existsSync(path.join(config.projectsDir, 'site')));
	const again = await server.callTool('ddev_create', createArgs);
	assert.equal(again.isError, false, text(again));
});

test('a failed ddev config runs ddev stop --unlist before the folder is removed', async () => {
	const fake = listingFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = m.createServer(config);
	fake.flag('once-config');
	const r = await server.callTool('ddev_create', createArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /ddev config failed\. .* is not registered\. DDEV no longer lists site\. .*site was removed\./);
	assert.deepEqual(fake.calls().map((c) => c[0]), ['config', 'stop']);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
});

test('a failed ddev stop --unlist is reported, and the name stays refused', async () => {
	const fake = listingFake();
	const config = tempConfig({ ddev: fake.bin });
	const server = m.createServer(config);
	fake.flag('once-config');
	fake.flag('always-stop');
	const r = await server.callTool('ddev_create', createArgs);
	assert.equal(r.isError, true);
	assert.match(text(r), /ddev stop --unlist failed\. If DDEV still lists site, a new create with this name is refused until the admin runs "ddev stop --unlist site"/);
	assert.match(text(r), /stop failed/);
	assert.ok(!fs.existsSync(path.join(config.projectsDir, 'site')));
	const again = await server.callTool('ddev_create', createArgs);
	assert.match(text(again), /DDEV already has a project named site/);
});

// A fake for cancel tests. The clean-up mysql sets its SIGTERM trap, then
// writes cleanup-started, waits and exits 0 on SIGTERM. The trap comes
// first, so a cancel that follows cleanup-started always finds it. The
// wipe (DROP DATABASE) fails while the file fail-wipe exists. The group
// write fix and restart write their own started files and take one second.
function cancelFake() {
	const dir = tmp('fake-ddev-cancel-');
	const seen = path.join(dir, 'seen');
	const fake = fakeDdev(`
printf '%s\\n' "$1" >> '${seen}'
if [ "$1" = import-db ]; then cat > /dev/null; fi
if [ "$1" = mysql ]; then
  cat > '${dir}/sql'
  if grep -q 'DROP DATABASE' '${dir}/sql'; then
    if [ -f '${dir}/fail-wipe' ]; then echo 'wipe failed' >&2; exit 1; fi
  else
    trap 'exit 0' TERM
    touch '${dir}/cleanup-started'
    sleep 30 &
    wait
    exit 0
  fi
fi
if [ "$1" = exec ] && [ "$4" = find ]; then touch '${dir}/fix-started'; sleep 1; fi
if [ "$1" = restart ] && [ ! -f '${dir}/restart-started' ]; then touch '${dir}/restart-started'; sleep 1; fi
`);
	return {
		...fake,
		dir,
		seen: () => fs.readFileSync(seen, 'utf8').trim().split('\n'),
		file: (name) => path.join(dir, name),
	};
}

test('a cancelled clean-up is not a success: the database is emptied, or the marker stays', async () => {
	for (const failWipe of [false, true]) {
		const fake = cancelFake();
		if (failWipe) fs.writeFileSync(fake.file('fail-wipe'), '');
		const config = importConfig(fake);
		const server = m.createServer(config);
		assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
		const call = server.callTool('ddev_import_db', importArgs);
		await waitFor(fake.file('cleanup-started'));
		server.cancel();
		const r = await call;
		assert.equal(r.isError, true, String(failWipe));
		assert.match(text(r), /clean-up \(1 SQL file\):[\s\S]*\[exit 0, cancelled\]/);
		// The wipe ran after the cancelled clean-up.
		assert.deepEqual(fake.seen().filter((c) => c === 'mysql').length, 2);
		const marker = path.join(config.stateDir, 'site.import');
		if (failWipe) {
			assert.match(text(r), /could not be emptied/);
			assert.ok(fs.existsSync(marker));
		} else {
			assert.match(text(r), /the database was emptied/);
			assert.ok(!fs.existsSync(marker));
		}
	}
});

test('cancel does not stop the group write fix or the restart before an import', async () => {
	const fake = cancelFake();
	const config = importConfig(fake);
	const server = m.createServer(config);
	assert.equal((await server.callTool('ddev_create', createArgs)).isError, false);
	const exec = server.callTool('exec', { project: 'site', args: ['true'] });
	await waitFor(fake.file('fix-started'));
	server.cancel();
	const r = await exec;
	assert.equal(r.isError, false, text(r));
	assert.doesNotMatch(text(r), /cancelled|group write fix in the container failed/);

	const imp = server.callTool('ddev_import_db', importArgs);
	await waitFor(fake.file('restart-started'));
	server.cancel();
	await waitFor(fake.file('cleanup-started'));
	assert.ok(fake.seen().includes('import-db'));
	server.cancel();
	assert.equal((await imp).isError, true);
});

test('ddev_clone accepts a parent docroot with a trailing slash or a double slash', async () => {
	for (const docroot of ['web/', 'web//']) {
		const fake = cloneFake();
		const config = tempConfig({ ddev: fake.bin });
		const server = cloneServer(config);
		const { dir } = makeProject(config, 'site', { docroot });
		fs.mkdirSync(path.join(dir, 'web'));
		fs.writeFileSync(path.join(dir, 'web', 'index.php'), '<?php');
		const r = await server.callTool('ddev_clone', cloneArgs);
		assert.doesNotMatch(text(r), /docroot does not match/, docroot);
		const entry = JSON.parse(fs.readFileSync(path.join(config.stateDir, 'copy.json'), 'utf8'));
		assert.equal(entry.docroot, 'web', docroot);
	}
	const config = tempConfig({ ddev: cloneFake().bin });
	const { dir } = makeProject(config, 'site', { docroot: 'a//b' });
	fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
	await cloneServer(config).callTool('ddev_clone', cloneArgs);
	assert.equal(JSON.parse(fs.readFileSync(path.join(config.stateDir, 'copy.json'), 'utf8')).docroot, 'a/b');
});

// serveStdio with fake streams.
function fakeStdio(handle) {
	const { PassThrough, Writable } = require('node:stream');
	const input = new PassThrough();
	const out = [];
	const output = new Writable({
		write(chunk, enc, cb) {
			for (const line of chunk.toString().split('\n').filter(Boolean)) out.push(JSON.parse(line));
			cb();
		},
	});
	let signal = null;
	let exited = null;
	const exit = new Promise((resolve) => {
		exited = resolve;
	});
	m.serveStdio({ handle }, { input, output, onSignal: (stop) => (signal = stop), exit: (code) => exited(code) });
	return { input, out, exit, signal: () => signal() };
}

const stdioCall = (id) => `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'ddev_list' } })}\n`;

test('at the end of the input, the queued calls run, then the server exits', async () => {
	const io = fakeStdio(async (msg) => {
		await new Promise((resolve) => setTimeout(resolve, 20));
		return { jsonrpc: '2.0', id: msg.id, result: { ok: msg.id } };
	});
	io.input.write(stdioCall(1) + stdioCall(2));
	io.input.end();
	assert.equal(await io.exit, 0);
	assert.deepEqual(io.out.map((o) => o.result), [{ ok: 1 }, { ok: 2 }]);
});

test('a signal lets the running call finish, answers queued calls with an error, then exits', async () => {
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const io = fakeStdio(async (msg) => {
		if (msg.id === 1) await gate;
		return { jsonrpc: '2.0', id: msg.id, result: {} };
	});
	io.input.write(stdioCall(1) + stdioCall(2));
	await new Promise((resolve) => setTimeout(resolve, 20));
	io.signal();
	let exited = false;
	io.exit.then(() => {
		exited = true;
	});
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(exited, false);
	release();
	assert.equal(await io.exit, 0);
	assert.deepEqual(io.out.map((o) => o.id), [1, 2]);
	assert.equal(io.out[1].error.code, -32000);
});

test('batch elements that have not started at shutdown get an error', async () => {
	const dir = tmp('fake-batch-');
	const fake = fakeDdev(`if [ "$1" = list ]; then touch '${dir}/started'; sleep 1; fi`);
	const config = tempConfig({ ddev: fake.bin });
	const out = [];
	const conn = m.createConnection(m.createServer(config), (s) => out.push(JSON.parse(s)));
	conn.push(`${JSON.stringify([
		{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ddev_list', arguments: {} } },
		{ jsonrpc: '2.0', id: 2, method: 'ping' },
		{ jsonrpc: '2.0', method: 'notifications/initialized' },
		{ jsonrpc: '2.0', id: 3, method: 'tools/list' },
	])}\n`);
	await waitFor(path.join(dir, 'started'));
	await conn.shutdown();
	assert.equal(out.length, 1);
	const replies = out[0];
	assert.deepEqual(replies.map((r) => r.id), [1, 2, 3]);
	assert.equal(replies[0].result.isError, false);
	assert.equal(replies[1].error.code, -32000);
	assert.equal(replies[2].error.code, -32000);
});

test('the 503 file keeps /phpstatus open for the health check', () => {
	assert.match(m.IMPORT_CONF, /^if \(\$uri != \/phpstatus\) \{\n {4}return 503;\n\}$/m);
});

// Blocked user names

const loginFiles = (ddev) => [m.LOGINS_PHP_FILE, m.LOGINS_INI_FILE].map((f) => path.join(ddev, f));

test('loadConfig checks blockedLogins and accepts an empty list', () => {
	const file = path.join(tmp('cfg-'), 'c.json');
	const load = (blockedLogins) => {
		fs.writeFileSync(file, JSON.stringify({ blockedLogins }));
		return m.loadConfig(file).blockedLogins;
	};
	for (const bad of ['admin', null, [1], [''], ["a'b"], ['a\\'], ['a\nb'], [' '], ['admin '], [' admin'], ['a  b'], ['a'.repeat(61)]]) assert.throws(() => load(bad), /blockedLogins must be a list of user names/);
	assert.deepEqual(load([]), []);
	assert.deepEqual(load(['admin', 'web.master@x', 'site owner', 'a'.repeat(60)]), ['admin', 'web.master@x', 'site owner', 'a'.repeat(60)]);
	for (const name of ['admin', 'test', 'demo']) assert.ok(m.DEFAULTS.blockedLogins.includes(name));
});

test('ddev_create writes the user name block', async () => {
	const fake = fakeDdev();
	const config = tempConfig({ ddev: fake.bin, blockedLogins: ['admin', 'demo'] });
	const r = await m.createServer(config).callTool('ddev_create', createArgs);
	assert.equal(r.isError, false, text(r));
	const [php, ini] = loginFiles(path.join(config.projectsDir, 'site', '.ddev'));
	assert.match(fs.readFileSync(php, 'utf8'), /\[ 'admin', 'demo' \]/);
	assert.match(fs.readFileSync(ini, 'utf8'), /^auto_prepend_file = \/var\/www\/html\/\.ddev\/ddev-mcp-logins\.php$/m);
	for (const f of [php, ini]) assert.equal(fs.statSync(f).mode & 0o777, 0o644);
	assert.doesNotThrow(() => m.verifyProject(config, 'site'));
});

test('ddev_start and ddev_restart write the user name block in a project that does not have the current one', async () => {
	const fake = fakeDdev();
	const config = tempConfig({ ddev: fake.bin, blockedLogins: ['admin'] });
	const { ddev } = makeProject(config, 'site');
	const [php, ini] = loginFiles(ddev);
	const server = m.createServer(config);
	for (const [name, args] of [['ddev_describe', {}], ['ddev_logs', { service: 'web' }], ['ddev_stop', {}]]) await server.callTool(name, { project: 'site', ...args });
	assert.ok(!fs.existsSync(php));
	assert.equal((await server.callTool('ddev_start', { project: 'site' })).isError, false);
	assert.equal(fs.readFileSync(php, 'utf8'), m.loginsPhp(['admin']));
	fs.writeFileSync(php, '<?php // old\n');
	fs.unlinkSync(ini);
	assert.equal((await server.callTool('ddev_restart', { project: 'site' })).isError, false);
	assert.equal(fs.readFileSync(php, 'utf8'), m.loginsPhp(['admin']));
	assert.equal(fs.readFileSync(ini, 'utf8'), m.LOGINS_INI);
});

test('an empty blockedLogins adds no files and empties the block of a project that has one', async () => {
	const fake = fakeDdev();
	const config = tempConfig({ ddev: fake.bin, blockedLogins: [] });
	const { ddev } = makeProject(config, 'site');
	const [php, ini] = loginFiles(ddev);
	const server = m.createServer(config);
	await server.callTool('ddev_start', { project: 'site' });
	assert.ok(!fs.existsSync(php) && !fs.existsSync(ini));
	m.writeLoginBlock(ddev, ['admin']);
	await server.callTool('ddev_restart', { project: 'site' });
	assert.equal(fs.readFileSync(php, 'utf8'), m.loginsPhp([]));
	assert.ok(fs.existsSync(ini));
});

test('the wp tool names the blocked user names and the wp core install trap', () => {
	const wp = (blockedLogins) => m.buildTools({ ...m.DEFAULTS, blockedLogins }).wp.description;
	assert.match(wp(['admin', 'demo']), /refuses new users named admin, demo\. With one of these names, wp core install reports success but makes no user: add one with wp user create <name> <email> --role=administrator\./);
	assert.doesNotMatch(wp([]), /refuses/);
});

// A line in the log for each ddev command: did the block exist when it ran?
const blockLog = () => {
	const file = path.join(tmp('block-'), 'log');
	const script = `if [ -f .ddev/${m.LOGINS_PHP_FILE} ] && [ -f .ddev/${m.LOGINS_INI_FILE} ]; then b=yes; else b=no; fi
printf '%s\\n' "$(basename "$(pwd -P)") $1 $b" >> '${file}'`;
	return { script, lines: () => fs.readFileSync(file, 'utf8').trim().split('\n'), clear: () => fs.rmSync(file, { force: true }) };
};

test('the container tools write the user name block before ddev exec can start a stopped project', async () => {
	for (const name of ['wp', 'composer', 'npm', 'exec']) {
		const log = blockLog();
		const config = tempConfig({ ddev: fakeDdev(log.script).bin });
		makeProject(config, 'site');
		const r = await m.createServer(config).callTool(name, { project: 'site', args: ['x'] });
		assert.equal(r.isError, false, text(r));
		assert.equal(log.lines()[0], 'site exec yes', name);
	}
});

test('ddev_clone writes the user name block of the parent before it starts the parent', async () => {
	const log = blockLog();
	const config = tempConfig({ ddev: cloneFake('', log.script).bin, previewHost: '{project}.dev.internal', previewPort: false });
	const server = cloneServer(config);
	const parentDir = await makeParent(server, config);
	for (const f of loginFiles(path.join(parentDir, '.ddev'))) fs.rmSync(f, { force: true });
	log.clear();
	const r = await server.callTool('ddev_clone', cloneArgs);
	assert.equal(r.isError, false, text(r));
	assert.deepEqual(log.lines().filter((l) => / start /.test(l)), ['copy start yes', 'site start yes']);
});

test('ddev_import_db writes the user name block before its first restart', async () => {
	const { server, config } = await watchSetup();
	const log = blockLog();
	const script = fs.readFileSync(config.ddev, 'utf8');
	fs.writeFileSync(config.ddev, script.replace('#!/bin/sh\n', () => `#!/bin/sh\n${log.script}\n`));
	for (const f of loginFiles(path.join(config.projectsDir, 'site', '.ddev'))) fs.rmSync(f, { force: true });
	const r = await server.callTool('ddev_import_db', importArgs);
	assert.equal(r.isError, false, text(r));
	assert.equal(log.lines()[0], 'site restart yes');
});

test('writeLoginBlock keeps the old file and leaves no temporary file when the write fails', (t) => {
	const temps = (d) => [d, path.join(d, 'php')].flatMap((x) => fs.readdirSync(x)).filter((f) => f.endsWith('.tmp'));
	const { ddev } = makeProject(tempConfig(), 'site');
	const [php] = loginFiles(ddev);
	m.writeLoginBlock(ddev, ['admin']);
	t.mock.method(fs, 'renameSync', () => { throw new Error('disk full'); });
	assert.throws(() => m.writeLoginBlock(ddev, ['demo']), /disk full/);
	t.mock.restoreAll();
	assert.deepEqual(temps(ddev), []);
	assert.equal(fs.readFileSync(php, 'utf8'), m.loginsPhp(['admin']));
	// A file that a stopped server with the same process ID left.
	fs.writeFileSync(`${php}.${process.pid}.tmp`, 'old');
	m.writeLoginBlock(ddev, ['demo']);
	assert.equal(fs.readFileSync(php, 'utf8'), m.loginsPhp(['demo']));
	assert.deepEqual(temps(ddev), []);
});

const phpMissing = require('node:child_process').spawnSync('php', ['-v']).status !== 0 && 'needs php';

test('PHP runs the user name block: it adds the names, except those of existing users and in the WordPress test suite', { skip: phpMissing }, () => {
	const file = path.join(tmp('php-'), m.LOGINS_PHP_FILE);
	fs.writeFileSync(file, m.loginsPhp(['taken', 'admin', 'site owner']));
	const run = (before) => {
		const code = `function username_exists( $n ) { return 'taken' === $n ? 1 : false; } ${before} require ${JSON.stringify(file)}; echo json_encode( $GLOBALS['wp_filter']['illegal_user_logins'][10]['ddev-mcp']['function']( [ 'x' ] ) );`;
		return JSON.parse(require('node:child_process').execFileSync('php', ['-n', '-r', code], { encoding: 'utf8' }));
	};
	assert.deepEqual(run(''), ['x', 'admin', 'site owner']);
	assert.deepEqual(run("define( 'WP_TESTS_DOMAIN', 'example.org' );"), ['x']);
});

test('the user name block loads the xhprof file of DDEV when xhprof is on', { skip: phpMissing }, () => {
	const dir = tmp('xhprof-');
	const prepend = path.join(dir, 'prepend.php');
	fs.writeFileSync(prepend, "<?php echo 'profiler';");
	// json stands in for the xhprof extension, which PHP here may not have.
	const code = (ext) => m.loginsPhp(['admin']).replaceAll('/usr/local/bin/xhprof/xhprof_prepend.php', prepend).replace("'xhprof'", `'${ext}'`);
	const run = (ext) => {
		const file = path.join(dir, `${ext}.php`);
		fs.writeFileSync(file, code(ext));
		return require('node:child_process').execFileSync('php', ['-n', file], { encoding: 'utf8' });
	};
	assert.equal(run('json'), 'profiler');
	assert.equal(run('no_such_extension'), '');
});
