'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const createRouter = require('../api/controllers/ga-datasets');
const { createHandlers } = createRouter;

const TASK = '6aeb6b44ec3e8eb8acc81afc';
const PROJECT = '688283f46caee47c0483e9ca';
const INSTANCE = '6892618f4900537cdf8e5164';
const RESOURCE = '5eda7efa529ab419cc850874';
const DATASET = '687000000000000000000001';
const NEXT = '687000000000000000000002';
const claims = { userId: 'user-1', taskId: TASK, projectId: PROJECT, instanceId: INSTANCE, resourceId: RESOURCE };

function fixture() {
    const calls = [];
    const identity = { ...claims, groupId: 23219 };
    const runtime = {
        getTask: async (id) => {
            calls.push(['task', id]);
            return { _id: TASK };
        },
        getResource: async () => {
            calls.push(['resource']);
            return { _id: RESOURCE };
        },
    };
    const dataset = { _id: DATASET, project: PROJECT, status: 'stored', storage: 'osiris', save() {} };
    const dependencies = {
        verifyToken: (value) => {
            calls.push(['verify', value]);
            if (value !== 'scoped-capability') throw new Error('invalid jwt with private details');
            return { ...claims };
        },
        getRuntime: async () => runtime,
        loadAuthorization: async (...args) => {
            calls.push(['authorize', ...args]);
            return identity;
        },
        listDatasets: async (...args) => {
            calls.push(['list', ...args]);
            return [dataset];
        },
        findDataset: async (query) => {
            calls.push(['find', query]);
            return dataset;
        },
        supportsDownload: (storage) => ['s3fs', 's3fs-embargo', 'osiris', 'xnat', 'copy'].includes(storage),
        streamDataset: (...args) => {
            calls.push(['stream', ...args]);
        },
    };
    const request = {
        headers: { authorization: 'Bearer scoped-capability', cookie: 'must-not-forward' },
        query: {},
        params: { id: DATASET },
    };
    function response() {
        return {
            statusCode: 200,
            body: undefined,
            headers: {},
            setHeader(key, value) {
                this.headers[key] = value;
            },
            status(code) {
                this.statusCode = code;
                return this;
            },
            json(body) {
                this.body = body;
                return this;
            },
            destroy() {
                this.destroyed = true;
            },
        };
    }
    return {
        calls,
        identity,
        runtime,
        dataset,
        dependencies,
        request,
        response,
        handlers: createHandlers(dependencies),
    };
}

test('registers only the two read-only routes', () => {
    const f = fixture();
    const registrations = [];
    const router = { get: (...args) => registrations.push(args) };
    assert.equal(createRouter(f.dependencies, { Router: () => router }), router);
    assert.deepEqual(
        registrations.map(([path]) => path),
        ['/', '/:id/download']
    );
});

test('default router starts without optional GA modules and requests fail closed with 503', async () => {
    for (const missing of ['../../bin/dataset_capability', '../../bin/issue_credentials']) {
        const f = fixture();
        const optionalLoads = [];
        const registrations = {};
        const loaded = { exports: {} };
        vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../api/controllers/ga-datasets.js'), 'utf8'), {
            module: loaded,
            require(name) {
                if (name === '../config')
                    return { warehouse: { public_key: 'configured-test-key' }, storage_systems: {} };
                if (name === '../models') return {};
                if (name === 'jsonwebtoken') return {};
                if (name === './dataset')
                    return {
                        streamDataset() {
                            throw new Error('storage must not run');
                        },
                    };
                optionalLoads.push(name);
                if (name === missing) throw new Error('optional integration missing; private diagnostic');
                if (name === '../../bin/dataset_capability')
                    return {
                        verifyDatasetToken() {
                            throw new Error('must not verify');
                        },
                    };
                throw new Error('unexpected require');
            },
        });
        const router = {
            get: (route, handler) => {
                registrations[route] = handler;
            },
        };
        assert.equal(loaded.exports(undefined, { Router: () => router }), router);
        assert.deepEqual(optionalLoads, []);
        for (const route of ['/', '/:id/download']) {
            const response = f.response();
            await registrations[route](f.request, response);
            assert.equal(response.statusCode, 503);
            assert.match(response.body.message, /not configured/);
            assert.ok(!response.body.message.includes('private diagnostic'));
            assert.equal(response.headers['Cache-Control'], 'no-store');
        }
        assert.ok(optionalLoads.includes(missing));
    }
});

test('list fixes project, stored status and removal filters and returns an explicit field allowlist', async () => {
    const f = fixture();
    Object.assign(f.dataset, {
        desc: 'Display text',
        datatype: DATASET,
        meta: { subject: 'example' },
        tags: ['tag'],
        datatype_tags: ['type'],
        size: 27,
        storage_config: { password: 'must-not-return' },
        prov: { secret: 'must-not-return' },
        user_id: 'another-user',
    });
    const res = f.response();
    await f.handlers.list(f.request, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.deepEqual(
        f.calls.find(([type]) => type === 'list'),
        ['list', { project: PROJECT, status: 'stored', removed: { $ne: true } }, 101]
    );
    assert.deepEqual(res.body, {
        datasets: [
            {
                _id: DATASET,
                name: 'Display text',
                datatype: DATASET,
                meta: { subject: 'example' },
                tags: ['tag'],
                datatype_tags: ['type'],
                storage: 'osiris',
                size: 27,
            },
        ],
        next_cursor: null,
    });
    assert.ok(!JSON.stringify(res.body).includes('must-not-return'));
});

test('cursor pagination fetches one lookahead record and returns the last visible ID', async () => {
    const f = fixture();
    f.dependencies.listDatasets = async (query, count) => {
        assert.deepEqual(query._id, { $gt: '687000000000000000000000' });
        assert.equal(count, 2);
        return [f.dataset, { ...f.dataset, _id: NEXT }];
    };
    f.request.query = { limit: '1', cursor: '687000000000000000000000' };
    const res = f.response();
    await f.handlers.list(f.request, res);
    assert.equal(res.body.datasets.length, 1);
    assert.equal(res.body.next_cursor, DATASET);
});

test('empty project returns an empty completed page', async () => {
    const f = fixture();
    f.dependencies.listDatasets = async () => [];
    const res = f.response();
    await f.handlers.list(f.request, res);
    assert.deepEqual(res.body, { datasets: [], next_cursor: null });
});

test('rejects broad queries, query credentials, invalid cursor and invalid limits', async () => {
    for (const query of [
        { find: '{"project":"other"}' },
        { at: 'secret' },
        { cursor: '../other' },
        { cursor: ['a'] },
        { limit: '0' },
        { limit: '101' },
        { limit: '2e1' },
        { limit: ['1'] },
    ]) {
        const f = fixture();
        f.request.query = query;
        const res = f.response();
        await f.handlers.list(f.request, res);
        assert.equal(res.statusCode, 400);
        assert.ok(!f.calls.some(([type]) => type === 'list'));
    }
});

test('query credentials, missing bearer and ordinary user JWT do not authenticate', async () => {
    for (const header of [undefined, '', 'Basic scoped-capability', 'Bearer ordinary-user-jwt', 'Bearer a b']) {
        const f = fixture();
        f.request.headers.authorization = header;
        f.request.query.at = 'scoped-capability';
        const res = f.response();
        await f.handlers.list(f.request, res);
        assert.equal(res.statusCode, 401);
        assert.equal(res.headers['Cache-Control'], 'no-store');
        assert.ok(!f.calls.some(([type]) => type === 'task'));
        assert.ok(!JSON.stringify(res.body).includes('private details'));
    }
});

test('each request reloads task/resource and checks current authorization', async () => {
    const f = fixture();
    await f.handlers.list(f.request, f.response());
    await f.handlers.download(f.request, f.response());
    assert.equal(f.calls.filter(([type]) => type === 'task').length, 2);
    assert.equal(f.calls.filter(([type]) => type === 'resource').length, 2);
    assert.equal(f.calls.filter(([type]) => type === 'authorize').length, 2);
});

test('task, owner, project, instance and resource claims must all match live authorization', async () => {
    for (const field of ['userId', 'taskId', 'projectId', 'instanceId', 'resourceId']) {
        const f = fixture();
        f.dependencies.verifyToken = () => ({ ...claims, [field]: field === 'userId' ? 'other' : 'a'.repeat(24) });
        const res = f.response();
        await f.handlers.download(f.request, res);
        assert.equal(res.statusCode, 403, field);
        assert.ok(!f.calls.some(([type]) => type === 'find'));
    }
});

test('revoked group membership, task state, project access and agreements fail closed', async () => {
    for (const code of [
        'INACTIVE_TASK',
        'UNTRUSTED_RESOURCE',
        'PROJECT_ACCESS_DENIED',
        'GROUP_ACCESS_DENIED',
        'PRIVATE_PROJECT_ACCESS_DENIED',
        'PROJECT_AGREEMENTS_REQUIRED',
    ]) {
        const f = fixture();
        f.dependencies.loadAuthorization = async () => {
            throw Object.assign(new Error('private details'), { code });
        };
        const res = f.response();
        await f.handlers.list(f.request, res);
        assert.equal(res.statusCode, 403, code);
        assert.ok(!f.calls.some(([type]) => type === 'list'));
        assert.ok(!JSON.stringify(res.body).includes('private details'));
    }
});

test('deleted task fails closed', async () => {
    const f = fixture();
    f.runtime.getTask = async () => {
        throw { response: { status: 404, secret: 'private' } };
    };
    const res = f.response();
    await f.handlers.download(f.request, res);
    assert.equal(res.statusCode, 403);
});

test('dependency failures are sanitized and never call the storage dispatcher', async () => {
    const f = fixture();
    f.dependencies.getRuntime = async () => {
        throw new Error('Bearer must-not-return');
    };
    const res = f.response();
    await f.handlers.download(f.request, res);
    assert.equal(res.statusCode, 503);
    assert.ok(!JSON.stringify(res.body).includes('must-not-return'));
    assert.ok(!f.calls.some(([type]) => type === 'stream'));
});

test('keeps existing special project download prohibition', async () => {
    const f = fixture();
    const projectId = '68500cf1187eaf3617ed81f7';
    f.identity.projectId = projectId;
    f.dependencies.verifyToken = () => ({ ...claims, projectId });
    const res = f.response();
    await f.handlers.download(f.request, res);
    assert.equal(res.statusCode, 403);
});

test('downloads use a project-scoped stored/nonremoved query and forward no credentials', async () => {
    for (const storage of ['osiris', 'xnat', 's3fs', 's3fs-embargo', 'copy']) {
        const f = fixture();
        f.dataset.storage = storage;
        const res = f.response();
        await f.handlers.download(f.request, res);
        assert.deepEqual(
            f.calls.find(([type]) => type === 'find'),
            [
                'find',
                {
                    _id: DATASET,
                    project: PROJECT,
                    status: 'stored',
                    removed: { $ne: true },
                },
            ]
        );
        const [, dataset, request] = f.calls.find(([type]) => type === 'stream');
        assert.equal(dataset, f.dataset);
        assert.deepEqual(request.headers, {});
        assert.deepEqual(request.user, { sub: 'user-1', id: 'user-1' });
        assert.deepEqual(Object.keys(request).sort(), ['headers', 'user']);
        assert.equal(f.request.headers.authorization, 'Bearer scoped-capability');
    }
});

test('missing, removed, unstored and other-project datasets share unavailable response', async () => {
    const f = fixture();
    f.dependencies.findDataset = async () => null;
    const res = f.response();
    await f.handlers.download(f.request, res);
    assert.equal(res.statusCode, 404);
    assert.ok(!f.calls.some(([type]) => type === 'stream'));
});

test('unsupported archive backend returns a clear conflict without calling it', async () => {
    const f = fixture();
    f.dataset.storage = 'external';
    const res = f.response();
    await f.handlers.download(f.request, res);
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /storage backend/);
    assert.ok(!f.calls.some(([type]) => type === 'stream'));
});

test('download rejects malformed IDs and query tokens before storage access', async () => {
    for (const [params, query] of [
        [{ id: '../secret' }, {}],
        [{ id: DATASET }, { at: 'secret' }],
    ]) {
        const f = fixture();
        f.request.params = params;
        f.request.query = query;
        const res = f.response();
        await f.handlers.download(f.request, res);
        assert.equal(res.statusCode, 400);
        assert.ok(!f.calls.some(([type]) => type === 'find'));
    }
});

test('storage callback failures are sanitized before response headers', async () => {
    const f = fixture();
    f.dependencies.streamDataset = (_dataset, _request, _response, next) => next(new Error('private credentials'));
    const res = f.response();
    await f.handlers.download(f.request, res);
    assert.equal(res.statusCode, 502);
    assert.ok(!JSON.stringify(res.body).includes('private credentials'));
});

test('storage failures after response headers abort the response instead of completing a partial archive', async () => {
    const f = fixture();
    f.dependencies.streamDataset = (_dataset, _request, response, next) => {
        response.headersSent = true;
        next(new Error('private credentials'));
    };
    const res = f.response();
    await f.handlers.download(f.request, res);
    assert.equal(res.destroyed, true);
    assert.equal(res.body, undefined);
});
