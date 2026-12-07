'use strict';
// mihomo config access.
//
// The old server carried two overlapping config builders: an unused
// generateConfig(profile) holding the good defaults (dns, sniffer, tcp
// settings) and a minimal literal repeated in three places for the bootstrap,
// delete-active and apply paths. defaultConfig() is now the single baseline and
// carries the full default set; generateConfig is gone.
const fs = require('fs');
const fsp = fs.promises;
const YAML = require('yaml');
const { CONFIG_PATH, MIXED_PORT, CLASH_API_PORT } = require('../constants');
const { writeFileAtomic } = require('./atomic');

const MODES = ['rule', 'global', 'direct'];

const DEFAULT_RULES = [
    'DOMAIN-SUFFIX,local,DIRECT',
    'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    'GEOIP,CN,DIRECT,no-resolve',
    'MATCH,Proxy'
];

/** Baseline config used when no profile supplies its own groups and rules. */
function defaultConfig() {
    return {
        'mixed-port': MIXED_PORT,
        'allow-lan': false,
        mode: 'rule',
        'log-level': 'info',
        ipv6: false,
        'external-controller': `127.0.0.1:${CLASH_API_PORT}`,
        'find-process-mode': 'strict',
        'tcp-concurrent': true,
        'geodata-mode': true,
        'geodata-loader': 'standard',
        tun: { enable: false },
        dns: {
            enable: true,
            ipv6: false,
            'enhanced-mode': 'fake-ip',
            'fake-ip-range': '198.18.0.1/16',
            'fake-ip-filter': ['*.lan', '*.local', '+.msftconnecttest.com', '+.msftncsi.com'],
            'default-nameserver': ['223.5.5.5', '1.12.12.12'],
            nameserver: ['223.5.5.5', '1.12.12.12'],
            fallback: ['8.8.8.8', '1.1.1.1'],
            'fallback-filter': { geoip: true, 'geoip-code': 'CN' }
        },
        sniffer: {
            enable: true,
            'force-dns-mapping': true,
            'parse-pure-ip': true,
            sniff: {
                HTTP: { ports: [80, '8080-8880'], 'override-destination': true },
                TLS: { ports: [443, 8443] },
                QUIC: { ports: [443, 8443] }
            }
        },
        profile: { 'store-selected': true },
        proxies: [],
        'proxy-groups': [
            { name: 'Proxy', type: 'select', proxies: ['DIRECT'] },
            {
                name: 'Auto',
                type: 'url-test',
                proxies: ['DIRECT'],
                url: 'http://www.gstatic.com/generate_204',
                interval: 300
            }
        ],
        rules: [...DEFAULT_RULES]
    };
}

/** Read the on-disk config, or null when it is missing or unparseable. */
async function readConfig() {
    try {
        if (!fs.existsSync(CONFIG_PATH)) return null;
        return YAML.parse(await fsp.readFile(CONFIG_PATH, 'utf8'));
    } catch {
        return null;
    }
}

/**
 * Force the fixed-port fields back to the values in constants.js.
 *
 * MIXED_PORT and CLASH_API_PORT are the single source of truth: the console
 * banner, the system-proxy registry value written by start.bat, the settings
 * page and probeCore() all read those constants directly. A config.yaml that
 * carries an older port is therefore not merely stale. Observed failure: the
 * file still said `mixed-port: 7890` from an early default, so the core listened
 * on 7890 while the console, the registry and start.bat all pointed at 7892 --
 * every proxied request was refused, yet /api/status reported the core as up.
 * This used to persist forever because the apply path kept any existing value
 * (`base['mixed-port'] || MIXED_PORT`).
 *
 * A wrong external-controller is the same class of defect: probeCore() talks to
 * CLASH_API_PORT only, so the console would show a running core as stopped.
 *
 * Returns a corrected copy plus a list of human-readable corrections, so the
 * caller can log that a drifted value was overridden rather than silently
 * accepted.
 */
function alignFixedPorts(config) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        return { config, changes: [] };
    }
    const next = { ...config };
    const changes = [];

    if (Number(next['mixed-port']) !== MIXED_PORT) {
        const was = next['mixed-port'] === undefined ? '(missing)' : next['mixed-port'];
        changes.push(`mixed-port ${was} -> ${MIXED_PORT}`);
        next['mixed-port'] = MIXED_PORT;
    }

    const controller = `127.0.0.1:${CLASH_API_PORT}`;
    if (next['external-controller'] !== controller) {
        const was = next['external-controller'] === undefined ? '(missing)' : next['external-controller'];
        changes.push(`external-controller ${was} -> ${controller}`);
        next['external-controller'] = controller;
    }

    return { config: next, changes };
}

/**
 * Atomically persist a config object, with the fixed ports pinned first.
 * Every write path (settings page, mode switch, subscription apply, rules edit)
 * goes through here, so a drifted port cannot survive a single write.
 */
async function writeConfig(config) {
    const { config: aligned, changes } = alignFixedPorts(config);
    if (changes.length) {
        console.warn('[config] port drift corrected:', changes.join('; '));
    }
    await writeFileAtomic(CONFIG_PATH, YAML.stringify(aligned));
    return aligned;
}

/** Normalise an outbound mode value; null when it is not one of the three. */
function normalizeMode(value) {
    const mode = String(value == null ? '' : value).trim().toLowerCase();
    return MODES.includes(mode) ? mode : null;
}

/**
 * Copy of `config` with a validated mode applied, or null for an unknown mode.
 * Returning a copy keeps the caller's object (often a cached read) untouched.
 */
function withMode(config, value) {
    const mode = normalizeMode(value);
    if (!mode) return null;
    return { ...config, mode };
}

module.exports = {
    defaultConfig,
    DEFAULT_RULES,
    MODES,
    normalizeMode,
    withMode,
    alignFixedPorts,
    readConfig,
    writeConfig
};
