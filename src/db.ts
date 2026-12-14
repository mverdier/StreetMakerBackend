import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
export const GEOJSON_DIR = path.join(DATA_DIR, 'geojson');

fs.mkdirSync(GEOJSON_DIR, { recursive: true });

export const db = new Database(path.join(DATA_DIR, 'exports.db'));
db.pragma('journal_mode = WAL');

db.exec(`
    CREATE TABLE IF NOT EXISTS exports (
                                           id TEXT PRIMARY KEY,
                                           created_at TEXT NOT NULL,
                                           feature_count INTEGER NOT NULL,
                                           geometry_types TEXT NOT NULL,
                                           byte_size INTEGER NOT NULL,
                                           client_session_id TEXT,
                                           user_agent TEXT,
                                           file_path TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_exports_created_at ON exports(created_at);

    CREATE TABLE IF NOT EXISTS visitors (
                                            client_session_id TEXT PRIMARY KEY,
                                            first_seen_at TEXT NOT NULL,
                                            last_seen_at TEXT NOT NULL,
                                            last_visit_day TEXT NOT NULL,
                                            visit_count INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_visitors_last_seen ON visitors(last_seen_at);

    CREATE TABLE IF NOT EXISTS daily_visitor_stats (
                                                       day TEXT PRIMARY KEY,
                                                       total_visits INTEGER NOT NULL DEFAULT 0,
                                                       unique_visitors INTEGER NOT NULL DEFAULT 0,
                                                       returning_visitors INTEGER NOT NULL DEFAULT 0
    );
`);

export interface VisitRecordResult {
    clientSessionId: string;
    isNewVisitor: boolean;
    isReturningVisitor: boolean;
    visitCount: number;
}

export function recordVisitorPing(
    clientSessionId?: string | null,
    sessionCooldownMinutes = 30
): VisitRecordResult {
    const trimmedId = clientSessionId?.trim();
    const resolvedSessionId = trimmedId && trimmedId.length > 0
        ? trimmedId.slice(0, 128)
        : crypto.randomUUID();

    const now = new Date();
    const nowIso = now.toISOString();
    const today = nowIso.slice(0, 10); // YYYY-MM-DD (UTC)

    const existing = db
        .prepare(
            `SELECT client_session_id, first_seen_at, last_seen_at, last_visit_day, visit_count
             FROM visitors
             WHERE client_session_id = ?`
        )
        .get(resolvedSessionId) as
        | {
        client_session_id: string;
        first_seen_at: string;
        last_seen_at: string;
        last_visit_day: string;
        visit_count: number;
    }
        | undefined;

    const tx = db.transaction((): VisitRecordResult => {
        if (!existing) {
            db.prepare(
                `INSERT INTO visitors (client_session_id, first_seen_at, last_seen_at, last_visit_day, visit_count)
                 VALUES (?, ?, ?, ?, 1)`
            ).run(resolvedSessionId, nowIso, nowIso, today);

            db.prepare(
                `INSERT INTO daily_visitor_stats (day, total_visits, unique_visitors, returning_visitors)
                 VALUES (?, 1, 1, 0)
                 ON CONFLICT(day) DO UPDATE SET
                     total_visits = total_visits + 1,
                     unique_visitors = unique_visitors + 1`
            ).run(today);

            return {
                clientSessionId: resolvedSessionId,
                isNewVisitor: true,
                isReturningVisitor: false,
                visitCount: 1,
            };
        }

        const lastSeenMs = Date.parse(existing.last_seen_at);
        const isNewSession =
            Number.isNaN(lastSeenMs) ||
            now.getTime() - lastSeenMs >= sessionCooldownMinutes * 60 * 1000;

        const isFirstVisitToday = existing.last_visit_day !== today;
        const nextVisitCount = isNewSession ? existing.visit_count + 1 : existing.visit_count;

        db.prepare(
            `UPDATE visitors
             SET last_seen_at = ?,
                 last_visit_day = ?,
                 visit_count = ?
             WHERE client_session_id = ?`
        ).run(nowIso, today, nextVisitCount, resolvedSessionId);

        if (isNewSession) {
            db.prepare(
                `INSERT INTO daily_visitor_stats (day, total_visits, unique_visitors, returning_visitors)
                 VALUES (?, 1, ?, ?)
                 ON CONFLICT(day) DO UPDATE SET
                     total_visits = total_visits + 1,
                     unique_visitors = unique_visitors + excluded.unique_visitors,
                     returning_visitors = returning_visitors + excluded.returning_visitors`
            ).run(
                today,
                isFirstVisitToday ? 1 : 0,
                isFirstVisitToday ? 1 : 0
            );
        }

        return {
            clientSessionId: resolvedSessionId,
            isNewVisitor: false,
            isReturningVisitor: true,
            visitCount: nextVisitCount,
        };
    });

    return tx();
}

export function getVisitorSummary(days = 14) {
    const safeDays = Math.min(Math.max(Number(days) || 14, 1), 90);

    const totals = db
        .prepare(
            `SELECT
                 COUNT(*) AS total_unique_visitors,
                 SUM(CASE WHEN visit_count > 1 THEN 1 ELSE 0 END) AS returning_visitors_all_time,
                 COALESCE(SUM(visit_count), 0) AS total_sessions_all_time
             FROM visitors`
        )
        .get() as {
        total_unique_visitors: number;
        returning_visitors_all_time: number;
        total_sessions_all_time: number;
    };

    const daily = db
        .prepare(
            `SELECT day, total_visits, unique_visitors, returning_visitors
             FROM daily_visitor_stats
             ORDER BY day DESC
             LIMIT ?`
        )
        .all(safeDays);

    return {
        totals,
        daily,
    };
}