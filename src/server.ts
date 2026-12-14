import Fastify from 'fastify';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { db, GEOJSON_DIR, recordVisitorPing, getVisitorSummary } from './db.js';
import { validateExportPayload } from './validateGeoJson.js';

const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5MB
const VISITOR_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;

const app = Fastify({
    bodyLimit: MAX_BODY_BYTES,
    trustProxy: true,
    logger: true,
});

const rateMap = new Map<string, { count: number; resetAt: number }>();
function isRateLimited(ip: string): boolean {
    const now = Date.now();
    const windowMs = 10 * 60 * 1000;
    const maxReq = 60;
    const entry = rateMap.get(ip);
    if (!entry || now > entry.resetAt) {
        rateMap.set(ip, { count: 1, resetAt: now + windowMs });
        return false;
    }
    entry.count += 1;
    return entry.count > maxReq;
}

app.get('/health', async () => ({ ok: true }));

app.post('/visit', async (request, reply) => {
    if (isRateLimited(request.ip)) {
        return reply.code(429).send({ error: 'Too many requests' });
    }

    const body = (request.body ?? {}) as {
        visitorId?: unknown;
        clientSessionId?: unknown;
    };

    const rawVisitorId = typeof body.visitorId === 'string' ? body.visitorId.trim() : '';
    const visitorId = VISITOR_ID_REGEX.test(rawVisitorId)
        ? rawVisitorId
        : crypto.randomUUID();

    const clientSessionId =
        typeof body.clientSessionId === 'string' && body.clientSessionId.trim().length > 0
            ? body.clientSessionId.trim().slice(0, 128)
            : null;

    const result = recordVisitorPing(visitorId, clientSessionId);

    return reply.code(200).send({
        ok: true,
        visitorId: result.visitorId,
        isNewVisitor: result.isNewVisitor,
        isReturningVisitor: result.isReturningVisitor,
        visitCount: result.visitCount,
    });
});

app.get('/stats/visitors', async (request) => {
    const { days } = request.query as { days?: string };
    return getVisitorSummary(Number(days) || 14);
});

app.post('/exports', async (request, reply) => {
    if (isRateLimited(request.ip)) {
        return reply.code(429).send({ error: 'Too many requests' });
    }

    let meta;
    try {
        meta = validateExportPayload(request.body);
    } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
    }

    const body = request.body as {
        geojson: { type: 'FeatureCollection'; features: unknown[] };
        clientSessionId?: unknown;
    };
    const rawJson = JSON.stringify(body.geojson);
    const byteSize = Buffer.byteLength(rawJson, 'utf8');

    if (byteSize > MAX_BODY_BYTES) {
        return reply.code(413).send({ error: 'Export payload exceeds size limit.' });
    }

    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const dateFolder = createdAt.slice(0, 10);
    const relativePath = path.join(dateFolder, `${id}.geojson`);
    const fullPath = path.join(GEOJSON_DIR, relativePath);

    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, rawJson, 'utf8');

    const clientSessionId =
        typeof body.clientSessionId === 'string' && body.clientSessionId.length <= 128
            ? body.clientSessionId
            : null;
    const userAgent = request.headers['user-agent']?.slice(0, 256) ?? null;

    db.prepare(`
        INSERT INTO exports (
            id, created_at, feature_count, geometry_types, byte_size,
            client_session_id, user_agent, file_path
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        id,
        createdAt,
        meta.featureCount,
        JSON.stringify(meta.geometryTypes),
        byteSize,
        clientSessionId,
        userAgent,
        relativePath
    );

    return reply.code(201).send({ id, createdAt });
});

app.get('/exports/file', async (request, reply) => {
    const query = request.query as { path?: unknown };
    if (typeof query.path !== 'string' || query.path.trim().length === 0) {
        return reply.code(400).send({ error: 'Missing required query parameter: path' });
    }

    const normalized = path.normalize(query.path).replace(/^(\.\.[/\\])+/, '');
    const resolvedBase = path.resolve(GEOJSON_DIR);
    const resolvedTarget = path.resolve(resolvedBase, normalized);

    if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
        return reply.code(400).send({ error: 'Invalid file path.' });
    }

    try {
        const content = await fs.readFile(resolvedTarget, 'utf8');
        return reply
            .code(200)
            .header('Content-Type', 'application/geo+json; charset=utf-8')
            .send(content);
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
            return reply.code(404).send({ error: 'Export file not found.' });
        }
        request.log.error(err);
        return reply.code(500).send({ error: 'Failed to read export file.' });
    }
});

app.get('/exports', async (request) => {
    const { limit } = request.query as { limit?: string };
    const parsedLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);

    const rows = db
        .prepare(
            `SELECT id, created_at, feature_count, geometry_types, byte_size, client_session_id, file_path
             FROM exports
             ORDER BY created_at DESC
                 LIMIT ?`
        )
        .all(parsedLimit);

    return { exports: rows };
});

const port = Number(process.env.PORT || 3100);
const host = process.env.HOST || '127.0.0.1';

app.listen({ port, host }).catch((err) => {
    app.log.error(err);
    process.exit(1);
});