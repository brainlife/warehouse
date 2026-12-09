'use strict';

// These capabilities are accepted only here, never by the general user-JWT routes.
const OBJECT_ID = /^[a-f0-9]{24}$/;
const DATASET_FIELDS = '_id name desc datatype meta tags datatype_tags storage size';
const DOWNLOAD_DISABLED_PROJECT = '68500cf1187eaf3617ed81f7';
const DENIED = new Set([
    'INVALID_TASK',
    'INVALID_TASK_ID',
    'INVALID_INSTANCE_ID',
    'INVALID_PROJECT_ID',
    'INACTIVE_TASK',
    'WRONG_RESOURCE',
    'INVALID_OWNER',
    'INVALID_TASK_GROUP',
    'UNTRUSTED_RESOURCE',
    'PROJECT_UNAVAILABLE',
    'PROJECT_MISMATCH',
    'PROJECT_ACCESS_DENIED',
    'GROUP_ACCESS_DENIED',
    'PRIVATE_PROJECT_ACCESS_DENIED',
    'INVALID_PROJECT_AGREEMENTS',
    'PROJECT_AGREEMENTS_REQUIRED',
    'TASK_MISMATCH',
]);

class RequestError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function fail(response, error) {
    if (response.destroyed) return;
    if (response.headersSent) return response.destroy();
    response.setHeader('Cache-Control', 'no-store');
    const known = error instanceof RequestError;
    response.status(known ? error.status : 503).json({
        message: known ? error.message : 'Dataset access is temporarily unavailable.',
    });
}

function pagination(query = {}) {
    if (Object.keys(query).some((key) => !['limit', 'cursor'].includes(key))) {
        throw new RequestError(400, 'Only limit and cursor are supported.');
    }
    const value = query.limit === undefined ? '100' : query.limit;
    if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value) || Number(value) > 100) {
        throw new RequestError(400, 'Limit must be between 1 and 100.');
    }
    if (query.cursor !== undefined && (typeof query.cursor !== 'string' || !OBJECT_ID.test(query.cursor))) {
        throw new RequestError(400, 'Cursor must be a dataset ID.');
    }
    return { limit: Number(value), cursor: query.cursor };
}

function publicDataset(dataset) {
    return {
        _id: String(dataset._id),
        name: typeof dataset.name === 'string' ? dataset.name : typeof dataset.desc === 'string' ? dataset.desc : '',
        datatype: dataset.datatype ? String(dataset.datatype) : null,
        meta: dataset.meta && typeof dataset.meta === 'object' && !Array.isArray(dataset.meta) ? dataset.meta : {},
        tags: Array.isArray(dataset.tags) ? dataset.tags.filter((tag) => typeof tag === 'string') : [],
        datatype_tags: Array.isArray(dataset.datatype_tags)
            ? dataset.datatype_tags.filter((tag) => typeof tag === 'string')
            : [],
        storage: typeof dataset.storage === 'string' ? dataset.storage : null,
        size: Number.isFinite(dataset.size) && dataset.size >= 0 ? dataset.size : null,
    };
}

function createHandlers(dependencies) {
    async function authorize(request) {
        const header = request.headers && request.headers.authorization;
        const match = typeof header === 'string' && header.length <= 16384 && /^Bearer ([^\s]+)$/.exec(header);
        let claims;
        try {
            if (!match) throw new Error('missing capability');
            claims = dependencies.verifyToken(match[1]);
        } catch (error) {
            if (error instanceof RequestError) throw error;
            throw new RequestError(401, 'A valid notebook dataset capability is required.');
        }
        const runtime = await dependencies.getRuntime();
        let task, resource, identity;
        try {
            [task, resource] = await Promise.all([runtime.getTask(claims.taskId), runtime.getResource()]);
            identity = await dependencies.loadAuthorization(task, resource, runtime);
        } catch (error) {
            if (DENIED.has(error && error.code) || (error && error.response && error.response.status === 404)) {
                throw new RequestError(403, 'This notebook no longer has access to the project.');
            }
            throw error;
        }
        if (
            !identity ||
            ['userId', 'taskId', 'projectId', 'instanceId'].some((key) => identity[key] !== claims[key]) ||
            !resource ||
            resource._id !== claims.resourceId ||
            identity.projectId === DOWNLOAD_DISABLED_PROJECT
        ) {
            throw new RequestError(403, 'This notebook no longer has access to the project.');
        }
        return identity;
    }

    return {
        async list(request, response) {
            try {
                response.setHeader('Cache-Control', 'no-store');
                const identity = await authorize(request);
                const { limit, cursor } = pagination(request.query);
                const query = { project: identity.projectId, status: 'stored', removed: { $ne: true } };
                if (cursor) query._id = { $gt: cursor };
                const datasets = await dependencies.listDatasets(query, limit + 1);
                const page = datasets.slice(0, limit).map(publicDataset);
                response.json({
                    datasets: page,
                    next_cursor: datasets.length > limit ? page[page.length - 1]._id : null,
                });
            } catch (error) {
                fail(response, error);
            }
        },

        async download(request, response) {
            try {
                const identity = await authorize(request);
                if (Object.keys(request.query || {}).length)
                    throw new RequestError(400, 'Download query parameters are unsupported.');
                const id = request.params && request.params.id;
                if (typeof id !== 'string' || !OBJECT_ID.test(id))
                    throw new RequestError(400, 'A dataset ID is required.');
                const dataset = await dependencies.findDataset({
                    _id: id,
                    project: identity.projectId,
                    status: 'stored',
                    removed: { $ne: true },
                });
                if (!dataset) throw new RequestError(404, 'Dataset is unavailable in this project.');
                if (!dependencies.supportsDownload(dataset.storage)) {
                    throw new RequestError(409, 'This dataset storage backend does not support archive downloads.');
                }
                // The existing dispatcher publishes download analytics. Never pass
                // capability headers to that event or any storage implementation.
                const streamRequest = {
                    headers: {},
                    user: { sub: identity.userId, id: identity.userId },
                };
                dependencies.streamDataset(dataset, streamRequest, response, () => {
                    fail(response, new RequestError(502, 'The dataset archive could not be downloaded.'));
                });
            } catch (error) {
                fail(response, error);
            }
        },
    };
}

function productionDependencies() {
    const config = require('../config');
    const db = require('../models');
    const jwt = require('jsonwebtoken');
    const { streamDataset } = require('./dataset');
    let integration;
    let runtime;

    function loadIntegration() {
        if (integration) return integration;
        try {
            // Other Warehouse deployments need not install the optional GA
            // issuer. Do not prevent the rest of their API from starting.
            const { verifyDatasetToken } = require('../../bin/dataset_capability');
            const { productionRuntime, loadAuthorization } = require('../../bin/issue_credentials');
            if (
                !config.warehouse ||
                !config.warehouse.public_key ||
                [verifyDatasetToken, productionRuntime, loadAuthorization].some((value) => typeof value !== 'function')
            ) {
                throw new Error('unconfigured integration');
            }
            integration = { verifyDatasetToken, productionRuntime, loadAuthorization };
            return integration;
        } catch (_) {
            throw new RequestError(503, 'Notebook dataset access is not configured on this deployment.');
        }
    }

    return {
        verifyToken: (token) => loadIntegration().verifyDatasetToken(token, config.warehouse.public_key, jwt),
        getRuntime: () => {
            if (!runtime)
                runtime = loadIntegration()
                    .productionRuntime({ reuseDatabase: true })
                    .catch((error) => {
                        runtime = undefined;
                        throw error;
                    });
            return runtime;
        },
        loadAuthorization: (...args) => loadIntegration().loadAuthorization(...args),
        listDatasets: (query, limit) =>
            db.Datasets.find(query).select(DATASET_FIELDS).sort({ _id: 1 }).limit(limit).lean().exec(),
        findDataset: (query) => db.Datasets.findOne(query).populate('datatype').exec(),
        supportsDownload: (storage) =>
            storage === 's3fs' ||
            storage === 's3fs-embargo' ||
            !!(
                config.storage_systems[storage] &&
                typeof config.storage_systems[storage].stat === 'function' &&
                typeof config.storage_systems[storage].download === 'function'
            ),
        streamDataset,
    };
}

function createRouter(dependencies = productionDependencies(), express = require('express')) {
    const router = express.Router();
    const handlers = createHandlers(dependencies);
    router.get('/', handlers.list);
    router.get('/:id/download', handlers.download);
    return router;
}

module.exports = createRouter;
module.exports.createHandlers = createHandlers;
