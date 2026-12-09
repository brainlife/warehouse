'use strict';

// Local integration fixture only: no configuration, database, cloud, or user data.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const createRouter = require('../../api/controllers/ga-datasets');
const launcher = path.resolve(process.argv[2]);
const root = path.resolve(process.argv[3]);
const { issueDatasetToken, verifyDatasetToken } = require(path.join(launcher, 'dataset_capability'));
const { loadAuthorization } = require(path.join(launcher, 'issue_credentials'));
const { TRUSTED_RESOURCE } = require(path.join(launcher, 'credential_policy'));

const PROJECT = '1'.repeat(24);
const OTHER_PROJECT = '2'.repeat(24);
const TASK = '3'.repeat(24);
const INSTANCE = '4'.repeat(24);
const identity = { userId: 'fixture-owner', projectId: PROJECT, taskId: TASK, instanceId: INSTANCE, groupId: 123 };
const now = Math.floor(Date.now() / 1000);
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' });

function writeAccess(name, token, project = PROJECT) {
    // Keep file metadata live even for the expired-JWT test: the server, rather
    // than the client's preliminary timestamp check, must reject that JWT.
    fs.writeFileSync(
        path.join(root, name),
        JSON.stringify({
            token,
            project_id: project,
            task_id: TASK,
            expires_at: now + 3600,
        }),
        { mode: 0o600 }
    );
}

writeAccess('access-valid.json', issueDatasetToken(identity, (now + 3600) * 1000, privateKey, jwt, now));
writeAccess('access-expired.json', issueDatasetToken(identity, (now - 60) * 1000, privateKey, jwt, now - 120));
writeAccess(
    'access-other-project.json',
    issueDatasetToken({ ...identity, projectId: OTHER_PROJECT }, (now + 3600) * 1000, privateKey, jwt, now),
    OTHER_PROJECT
);

const datasets = [
    { _id: '000000000000000000000001', storage: 'osiris', archive: 'fixture.tar' },
    { _id: '000000000000000000000002', storage: 'copy', archive: 'fixture.tar.gz' },
    { _id: '000000000000000000000003', storage: 'xnat', archive: 'fixture.zip' },
    { _id: '000000000000000000000004', storage: 'external' },
    { _id: '000000000000000000000005', storage: 'osiris', project: OTHER_PROJECT, archive: 'fixture.tar' },
].map((dataset) => ({
    project: PROJECT,
    status: 'stored',
    removed: false,
    name: 'fixture',
    storage_config: { forbidden: 'not-public-metadata' },
    ...dataset,
}));

const runtime = {
    getTask: async () => ({
        _id: TASK,
        instance_id: INSTANCE,
        config: { project: { _id: PROJECT }, group: 123 },
        service: 'brainlife/ga-launcher',
        status: 'running',
        resource_id: TRUSTED_RESOURCE.id,
        user_id: identity.userId,
        _group_id: 123,
    }),
    getResource: async () => ({
        _id: TRUSTED_RESOURCE.id,
        active: true,
        status: 'ok',
        config: {
            hostname: TRUSTED_RESOURCE.hostname,
            username: TRUSTED_RESOURCE.username,
            workdir: TRUSTED_RESOURCE.workdir,
        },
    }),
    getProjectByGroup: async () => ({ _id: PROJECT, group_id: 123, removed: false, agreements: [] }),
    getReadableProjects: async () => [PROJECT],
    getOwnerGroups: async () => [123],
    getUserAgreements: async () => ({}),
};

function matches(dataset, query) {
    if (dataset.project !== query.project || dataset.status !== query.status || dataset.removed === true) return false;
    if (typeof query._id === 'string') return dataset._id === query._id;
    return !query._id || dataset._id > query._id.$gt;
}

const app = express();
app.disable('x-powered-by');
app.use(
    '/api/warehouse/ga/datasets',
    createRouter({
        verifyToken: (token) => verifyDatasetToken(token, publicKey, jwt),
        getRuntime: async () => runtime,
        loadAuthorization,
        listDatasets: async (query, limit) => datasets.filter((dataset) => matches(dataset, query)).slice(0, limit),
        findDataset: async (query) => datasets.find((dataset) => matches(dataset, query)),
        supportsDownload: (storage) => ['osiris', 'copy', 'xnat'].includes(storage),
        streamDataset: (dataset, request, response, next) => {
            if (Object.keys(request.headers).length) return next(new Error('fixture received credential headers'));
            const archive = path.join(root, dataset.archive);
            response.setHeader('Content-Length', fs.statSync(archive).size);
            // The client must ignore server filenames when choosing local paths.
            response.setHeader('Content-Disposition', 'attachment; filename=../../untrusted-name');
            fs.createReadStream(archive).on('error', next).pipe(response);
        },
    })
);
const server = app.listen(0, '127.0.0.1', () => {
    process.stdout.write(JSON.stringify({ port: server.address().port }) + '\n');
});
server.on('error', (error) => {
    const code = /^E[A-Z]+$/.test(error.code || '') ? error.code : 'unknown';
    process.stderr.write('local fixture server failed: ' + code + '\n');
    process.exit(1);
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
