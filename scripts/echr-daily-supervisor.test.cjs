const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runDaily, runChild, claimLock } = require('./echr-daily-supervisor.cjs');
const { writeCheckpoint, writeJsonAtomic } = require('../db-old/daily-sop-checkpoint');
const { loadWranglerD1Target } = require('../db-old/d1-target');

function setup(t) {
    const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-supervisor-'));
    t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul' }).format(new Date());
    const env = { CLOUDFLARE_ACCOUNT_ID: 'test', CLOUDFLARE_API_TOKEN: 'test', CLOUDFLARE_D1_DATABASE_ID: loadWranglerD1Target().databaseId, ECHR_STAGE_NOTIFICATION_URL: 'https://example.invalid', ECHR_STAGE_NOTIFICATION_CRON_SECRET: 'test' };
    return { runtime, date, env };
}

test('native crash is retried with the same checkpoint; only one frozen email turn is finalized', async t => {
    const options = setup(t);
    const posts = [];
    let attempts = 0;
    const result = await runDaily({ ...options, sleep: async () => {},
        fetch: async (_url, init) => {
            if (init.method === 'GET') return { ok: true, json: async () => ({ ok: true, date: options.date, applicationNumbers: ['1/26'], run: { id: 'same-run', phase: 'sync' } }) };
            posts.push(JSON.parse(init.body));
            return { ok: true, json: async () => ({ ok: true, run: { id: 'same-run', phase: 'completed', status: 'completed' } }) };
        },
        runChild: async args => {
            assert.equal(args.env.DAILY_SOP_REQUIRE_PANEL_SCOPE, 'true');
            if (++attempts === 1) { fs.writeFileSync(args.checkpointPath, 'retained progress'); return { code: 3221226505, exitHex: '0xc0000409' }; }
            assert.equal(fs.readFileSync(args.checkpointPath, 'utf8'), 'retained progress');
            writeCheckpoint(args.checkpointPath, { date: options.date, runId: 'scanner-run', startedAt: new Date().toISOString(), results: [{ applicationNumber: '1/26', type: 'found' }] });
            writeJsonAtomic(args.env.DAILY_SOP_OUTCOME_FILE, { sourceAvailable: true, date: options.date, runId: 'scanner-run', panelRunId: 'same-run', attemptId: args.env.DAILY_SOP_ATTEMPT_ID, processedCount: 1, stats: { total: 1, errors: 0 } });
            return { code: 0 };
        },
    });
    assert.equal(result.completed, true);
    assert.equal(attempts, 2);
    assert.deepEqual(posts, [{ runId: 'same-run' }]);
    const again = await runDaily({ ...options, fetch: () => { throw Error('completed day must not contact panel'); } });
    assert.equal(again.alreadyCompleted, true);
});

test('three failed attempts do not send email or silently succeed', async t => {
    const options = setup(t);
    let posts = 0;
    await assert.rejects(runDaily({ ...options, sleep: async () => {},
        fetch: async (_url, init) => { if (init.method === 'POST') posts++; return { ok: true, json: async () => ({ ok: true, date: options.date, applicationNumbers: ['1/26'], run: { id: 'r', phase: 'sync' } }) }; },
        runChild: async () => ({ code: 1 }),
        publishFailure: async () => {},
    }), /Scraper failed/);
    assert.equal(posts, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(options.runtime, 'daily-sop-supervisor-state.json'))).status, 'failed');
});

test('scan outcome from another panel run cannot start notification processing', async t => {
    const options = setup(t);
    let posts = 0;
    await assert.rejects(runDaily({ ...options, maxAttempts: 1,
        fetch: async (_url, init) => { if (init.method === 'POST') posts++; return { ok: true, json: async () => ({ ok: true, date: options.date, applicationNumbers: ['1/26'], run: { id: 'requested', phase: 'sync' } }) }; },
        runChild: async args => {
            writeCheckpoint(args.checkpointPath, { date: options.date, runId: 'scanner-run', startedAt: new Date().toISOString(), results: [{ applicationNumber: '1/26', type: 'found' }] });
            writeJsonAtomic(args.env.DAILY_SOP_OUTCOME_FILE, { sourceAvailable: true, date: options.date, runId: 'scanner-run', panelRunId: 'foreign', attemptId: args.env.DAILY_SOP_ATTEMPT_ID, processedCount: 1, stats: { total: 1, errors: 0 } });
            return { code: 0 };
        },
        publishFailure: async () => {},
    }), /did not complete safely/);
    assert.equal(posts, 0);
});

test('manual recovery refuses a different or missing existing run without a POST or browser', async t => {
    const options = setup(t);
    options.env.DAILY_SOP_EXISTING_PANEL_RUN_ID = 'requested';
    let gets = 0;
    await assert.rejects(runDaily({ ...options, maxAttempts: 1,
        fetch: async (_url, init) => {
            assert.equal(init.method, 'GET');
            gets++;
            return { ok: true, json: async () => ({ ok: true, date: options.date, run: null, applicationNumbers: ['1/26'] }) };
        },
        runChild: () => assert.fail('no browser'),
    }), /no new run was opened/);
    assert.equal(gets, 1);
});

test('process watchdog terminates a hung owned child and records its reason', async t => {
    const options = setup(t);
    const filename = path.join(options.runtime, 'hung.cjs');
    fs.writeFileSync(filename, 'setInterval(() => {}, 1000);');
    const result = await runChild({ filename, cwd: options.runtime, env: process.env,
        logPath: path.join(options.runtime, 'child.log'), checkpointPath: path.join(options.runtime, 'missing.json'),
        reportDirectory: path.join(options.runtime, 'reports'), stallMs: 200,
    });
    assert.notEqual(result.code, 0);
    assert.match(result.reason, /watchdog/);
});

test('supervisor lock prevents overlapping runners', t => {
    const options = setup(t);
    const filename = path.join(options.runtime, 'lock.json');
    const release = claimLock(filename);
    assert.equal(claimLock(filename), null);
    release();
    assert.equal(fs.existsSync(filename), false);
});

test('preflight has no remote calls or child process', async t => {
    const options = setup(t);
    assert.deepEqual(await runDaily({ ...options, preflight: true,
        fetch: () => { throw Error('no network'); }, runChild: () => { throw Error('no scan'); },
    }), { preflight: true });
});

test('an already-finalized panel run reconciles the completed phase without a browser or POST', async t => {
    const options = setup(t);
    const result = await runDaily({ ...options,
        fetch: async (_url, init) => {
            assert.equal(init.method, 'GET');
            return { ok: true, json: async () => ({ ok: true, date: options.date, applicationNumbers: [], run: { id: 'same-run', phase: 'completed' } }) };
        },
        runChild: () => { throw Error('No second scan is allowed'); },
    });
    assert.equal(result.alreadyCompleted, true);
    const state = JSON.parse(fs.readFileSync(path.join(options.runtime, 'daily-sop-supervisor-state.json')));
    assert.equal(state.status, 'completed');
    assert.equal(state.phase, 'completed');
    assert.equal(state.runId, 'same-run');
});

test('transient panel failure retries the same frozen run without another browser or roster', async t => {
    const options = setup(t);
    const posts = [];
    let sends = 0;
    const result = await runDaily({ ...options, sleep: async () => {},
        runChild: () => { throw Error('periodic recovery must not scrape'); },
        fetch: async (_url, init) => {
            if (init.method === 'GET') return { ok: true, json: async () => ({ ok: true, date: options.date, applicationNumbers: ['1/26'], run: { id: 'frozen-run', phase: 'periodic' } }) };
            posts.push(JSON.parse(init.body));
            if (posts.length === 1) return { ok: false, status: 500 };
            sends++;
            return { ok: true, json: async () => ({ ok: true, run: { id: 'frozen-run', phase: 'completed', status: 'completed' } }) };
        },
    });
    assert.equal(result.completed, true);
    assert.equal(sends, 1);
    assert.deepEqual(posts, [{ runId: 'frozen-run' }, { runId: 'frozen-run' }]);
});
