'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { defaultConfig, DEFAULT_RULES, MODES, normalizeMode, withMode, alignFixedPorts } = require('../server/lib/config');
const { writeFileAtomic, writeFileQueued, serialized } = require('../server/lib/atomic');
const { applySubscriptionInfo } = require('../server/lib/meta');
const { MIXED_PORT, CLASH_API_PORT } = require('../server/constants');

test('defaultConfig is a bootable rule-mode document', () => {
    const cfg = defaultConfig();
    assert.strictEqual(cfg['mixed-port'], MIXED_PORT);
    assert.strictEqual(cfg['external-controller'], `127.0.0.1:${CLASH_API_PORT}`);
    assert.strictEqual(cfg.mode, 'rule');
    assert.strictEqual(cfg['allow-lan'], false);
    assert.strictEqual(cfg['find-process-mode'], 'strict');
    assert.strictEqual(cfg['tcp-concurrent'], true);
    assert.deepStrictEqual(cfg.tun, { enable: false });
    assert.strictEqual(cfg.dns.enable, true);
    assert.strictEqual(cfg.sniffer.enable, true);
    assert.deepStrictEqual(cfg.proxies, []);
    assert.deepStrictEqual(cfg['proxy-groups'][0], { name: 'Proxy', type: 'select', proxies: ['DIRECT'] });
    assert.strictEqual(cfg['proxy-groups'][1].type, 'url-test');
    assert.deepStrictEqual(cfg.rules, DEFAULT_RULES);
    // Every rule target must resolve against the groups above.
    const groupNames = cfg['proxy-groups'].map((g) => g.name);
    for (const rule of cfg.rules) {
        const target = rule.split(',')[2];
        if (!target || ['DIRECT', 'REJECT', 'no-resolve'].includes(target)) continue;
        assert.ok(groupNames.includes(target), `rule target ${target} has no group`);
    }
});

test('defaultConfig returns a fresh object each call', () => {
    const a = defaultConfig();
    a.rules.push('MATCH,DIRECT');
    a.proxies.push({ name: 'leak' });
    a['proxy-groups'][0].proxies.push('leak');
    a.dns.nameserver.push('leak');
    a.sniffer.sniff.TLS.ports.push(1);
    const b = defaultConfig();
    assert.deepStrictEqual(b.rules, DEFAULT_RULES);
    assert.deepStrictEqual(b.proxies, []);
    assert.deepStrictEqual(b['proxy-groups'][0].proxies, ['DIRECT']);
    assert.deepStrictEqual(b.dns.nameserver, ['223.5.5.5', '1.12.12.12']);
    assert.deepStrictEqual(b.sniffer.sniff.TLS.ports, [443, 8443]);
});
test('the three outbound modes are accepted and normalised', () => {
    assert.deepStrictEqual(MODES, ['rule', 'global', 'direct']);
    assert.strictEqual(normalizeMode('rule'), 'rule');
    assert.strictEqual(normalizeMode('GLOBAL'), 'global');
    assert.strictEqual(normalizeMode(' direct '), 'direct');
    assert.strictEqual(normalizeMode('proxy'), null);
    assert.strictEqual(normalizeMode(''), null);
    assert.strictEqual(normalizeMode(undefined), null);
    assert.strictEqual(normalizeMode(null), null);
});

test('withMode applies a valid mode without mutating the caller', () => {
    const base = { mode: 'rule', 'mixed-port': MIXED_PORT };
    const global = withMode(base, 'global');
    assert.strictEqual(global.mode, 'global');
    // Everything else is carried over, and the source object is untouched.
    assert.strictEqual(global['mixed-port'], MIXED_PORT);
    assert.strictEqual(base.mode, 'rule');
    // An unknown mode must be rejected rather than written to the file.
    assert.strictEqual(withMode(base, 'proxy'), null);
    assert.strictEqual(withMode(base, ''), null);
});

test('alignFixedPorts pins a drifted mixed-port and controller', () => {
    // The real defect: an old default left `mixed-port: 7890` in config.yaml
    // while constants.js, start.bat and the registry all use 7892. The core
    // bound 7890, every proxied request was refused, and /api/status still
    // reported the core as up.
    const stale = { 'mixed-port': 7890, 'external-controller': '127.0.0.1:9090', mode: 'rule' };
    const { config, changes } = alignFixedPorts(stale);
    assert.strictEqual(config['mixed-port'], MIXED_PORT);
    assert.strictEqual(config['external-controller'], `127.0.0.1:${CLASH_API_PORT}`);
    assert.strictEqual(changes.length, 1);
    assert.match(changes[0], /mixed-port 7890 -> 7892/);
    // The caller's object is never mutated.
    assert.strictEqual(stale['mixed-port'], 7890);
});

test('alignFixedPorts reports a wrong controller, not just the mixed port', () => {
    // probeCore() only ever talks to CLASH_API_PORT, so a config pointing the
    // controller elsewhere makes a healthy core look stopped.
    const { config, changes } = alignFixedPorts({ 'mixed-port': MIXED_PORT, 'external-controller': '127.0.0.1:9999' });
    assert.strictEqual(config['external-controller'], `127.0.0.1:${CLASH_API_PORT}`);
    assert.strictEqual(changes.length, 1);
    assert.match(changes[0], /external-controller 127\.0\.0\.1:9999/);
});

test('alignFixedPorts fills in missing ports', () => {
    const { config, changes } = alignFixedPorts({ mode: 'rule' });
    assert.strictEqual(config['mixed-port'], MIXED_PORT);
    assert.strictEqual(config['external-controller'], `127.0.0.1:${CLASH_API_PORT}`);
    assert.strictEqual(changes.length, 2);
    assert.match(changes.join(' '), /\(missing\)/);
});

test('alignFixedPorts is a no-op for an already-correct config', () => {
    // Negative control: a correct config must report zero changes, otherwise
    // every start would log a spurious correction.
    const good = { 'mixed-port': MIXED_PORT, 'external-controller': `127.0.0.1:${CLASH_API_PORT}`, mode: 'rule' };
    const { config, changes } = alignFixedPorts(good);
    assert.deepStrictEqual(changes, []);
    assert.deepStrictEqual(config, good);
});

test('alignFixedPorts leaves unrelated settings untouched', () => {
    const cfg = {
        'mixed-port': 7890,
        'external-controller': '127.0.0.1:9090',
        mode: 'global',
        'allow-lan': true,
        ipv6: true,
        rules: ['MATCH,DIRECT'],
        dns: { enable: true, nameserver: ['1.1.1.1'] }
    };
    const { config } = alignFixedPorts(cfg);
    assert.strictEqual(config.mode, 'global');
    assert.strictEqual(config['allow-lan'], true);
    assert.strictEqual(config.ipv6, true);
    assert.deepStrictEqual(config.rules, ['MATCH,DIRECT']);
    assert.deepStrictEqual(config.dns, { enable: true, nameserver: ['1.1.1.1'] });
});

test('alignFixedPorts tolerates a non-object config', () => {
    for (const bad of [null, undefined, 'nope', [], 42]) {
        const { config, changes } = alignFixedPorts(bad);
        assert.strictEqual(config, bad);
        assert.deepStrictEqual(changes, []);
    }
});

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'webflclash-test-'));
}

test('writeFileAtomic leaves no temp files behind', async () => {
    const dir = tmpDir();
    const target = path.join(dir, 'config.yaml');
    await writeFileAtomic(target, 'a: 1\n');
    await writeFileAtomic(target, 'a: 2\n');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'a: 2\n');
    assert.deepStrictEqual(fs.readdirSync(dir), ['config.yaml']);
});

test('writeFileAtomic replaces the file rather than truncating in place', async () => {
    const dir = tmpDir();
    const target = path.join(dir, 'meta.json');
    await writeFileAtomic(target, JSON.stringify({ big: 'x'.repeat(4096) }));
    await writeFileAtomic(target, JSON.stringify({ small: 1 }));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { small: 1 });
    assert.deepStrictEqual(fs.readdirSync(dir), ['meta.json']);
});

test('concurrent queued writes to one path do not interleave', async () => {
    const dir = tmpDir();
    const target = path.join(dir, 'profile-meta.json');
    const order = [];
    await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
            writeFileQueued(target, JSON.stringify({ writer: i })).then(() => order.push(i))
        )
    );
    // The queue is FIFO, so writers complete in the order they were queued.
    assert.deepStrictEqual(order, Array.from({ length: 20 }, (_, i) => i));
    assert.deepStrictEqual(fs.readdirSync(dir), ['profile-meta.json']);
});

test('a failing task does not poison the queue for later callers', async () => {
    const dir = tmpDir();
    const key = path.join(dir, 'x');
    await assert.rejects(
        serialized(key, async () => {
            throw new Error('boom');
        })
    );
    const result = await serialized(key, async () => 'after');
    assert.strictEqual(result, 'after');
});

test('applySubscriptionInfo copies counters and tolerates partial headers', () => {
    const target = {};
    applySubscriptionInfo(target, { upload: 1, download: 2, total: 3, expire: 4 });
    assert.deepStrictEqual(target, { upload: 1, download: 2, total: 3, expire: 4 });

    const partial = { upload: 9 };
    applySubscriptionInfo(partial, { total: 100 });
    assert.deepStrictEqual(partial, { upload: 9, total: 100 });

    const untouched = {};
    applySubscriptionInfo(untouched, null);
    assert.deepStrictEqual(untouched, {});
});
