import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.mjs';
import { errorFields, log } from './logging.mjs';

/**
 * Request KPIs are written once per completed inference request and aggregated
 * on read. SQLite keeps the bridge dependency-free and survives restarts through
 * its own Docker volume.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_WINDOW_MS = DAY_MS;
// Far beyond any retention window, but keeps arithmetic finite and predictable.
const MAX_WINDOW_MS = 10 * 365 * DAY_MS;
// JavaScript's Date range; larger values make toISOString() throw.
const MAX_DATE_MS = 8.64e15;

const WINDOW_PATTERN = /^(\d+)([mhdw])$/;
const WINDOW_UNIT_MS = {
  m: 60_000,
  h: 60 * 60_000,
  d: DAY_MS,
  w: 7 * DAY_MS,
};

let database = null;
let insertStatement = null;
let pruneTimer = null;

const TOTALS_SQL = `
  SELECT
    count(*) AS requests,
    coalesce(sum(ok), 0) AS successes,
    coalesce(sum(input_tokens), 0) AS input_tokens,
    coalesce(sum(output_tokens), 0) AS output_tokens,
    coalesce(sum(usage_reported), 0) AS usage_requests,
    avg(latency_ms) AS avg_latency_ms,
    avg(ttft_ms) AS avg_ttft_ms,
    count(ttft_ms) AS ttft_requests
  FROM request_metrics
  WHERE ts >= ? AND ts < ?
`;

const GROUP_SQL = (column) => `
  SELECT
    ${column},
    count(*) AS requests,
    coalesce(sum(ok), 0) AS successes,
    coalesce(sum(input_tokens), 0) AS input_tokens,
    coalesce(sum(output_tokens), 0) AS output_tokens,
    coalesce(sum(usage_reported), 0) AS usage_requests,
    avg(latency_ms) AS avg_latency_ms,
    avg(ttft_ms) AS avg_ttft_ms,
    count(ttft_ms) AS ttft_requests
  FROM request_metrics
  WHERE ts >= ? AND ts < ?
  GROUP BY ${column}
  ORDER BY requests DESC
`;

/**
 * Nearest-rank p95. SQLite integer division gives ceil(0.95 * n), which is the
 * 1-based rank to pick; rn is 1-based too.
 */
const P95_SQL = (column) => `
  WITH ranked AS (
    SELECT
      ${column},
      latency_ms,
      row_number() OVER (PARTITION BY ${column} ORDER BY latency_ms) AS rn,
      count(*) OVER (PARTITION BY ${column}) AS n
    FROM request_metrics
    WHERE ts >= ? AND ts < ?
  )
  SELECT ${column}, max(CASE WHEN rn = ((n * 95 + 99) / 100) THEN latency_ms END) AS p95
  FROM ranked
  GROUP BY ${column}
`;

export function initAnalytics() {
  if (!config.analyticsEnabled || database) return Boolean(database);

  try {
    mkdirSync(dirname(config.analyticsDbPath), { recursive: true });
    database = new DatabaseSync(config.analyticsDbPath);
    database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS request_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        route TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        stream INTEGER NOT NULL,
        status INTEGER NOT NULL,
        ok INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        usage_reported INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        ttft_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS request_metrics_ts ON request_metrics (ts);
    `);
    insertStatement = database.prepare(`
      INSERT INTO request_metrics (
        ts, route, provider, model, stream, status, ok,
        input_tokens, output_tokens, usage_reported, latency_ms, ttft_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    pruneOldRows();

    if (config.analyticsRetentionDays > 0) {
      pruneTimer = setInterval(pruneOldRows, PRUNE_INTERVAL_MS);
      pruneTimer.unref();
    }
    log().info({
      path: config.analyticsDbPath,
      retentionDays: config.analyticsRetentionDays,
    }, 'analytics storage ready');
    return true;
  } catch (error) {
    log().warn(errorFields(error), 'analytics storage unavailable; continuing without request metrics');
    closeAnalytics();
    return false;
  }
}

export function analyticsAvailable() {
  return database !== null;
}

export function recordRequest(metrics) {
  if (!insertStatement) return;
  try {
    insertStatement.run(
      metrics.ts,
      metrics.route,
      metrics.provider,
      metrics.model,
      metrics.stream ? 1 : 0,
      metrics.status,
      metrics.ok ? 1 : 0,
      metrics.inputTokens,
      metrics.outputTokens,
      metrics.usageReported ? 1 : 0,
      metrics.latencyMs,
      metrics.ttftMs,
    );
  } catch (error) {
    log().warn(errorFields(error), 'analytics insert failed');
  }
}

function pruneOldRows() {
  if (!database || config.analyticsRetentionDays <= 0) return;
  const cutoff = Date.now() - config.analyticsRetentionDays * DAY_MS;
  try {
    database.prepare('DELETE FROM request_metrics WHERE ts < ?').run(cutoff);
  } catch (error) {
    log().warn(errorFields(error), 'analytics retention prune failed');
  }
}

/**
 * Resolve the summary window. `window` is a relative duration such as 15m,
 * 24h, 7d or 4w; `from`/`to` take ISO 8601 timestamps or epoch milliseconds.
 */
export function resolveAnalyticsWindow(searchParams) {
  const now = Date.now();
  const fromParam = searchParams.get('from');
  const toParam = searchParams.get('to');
  const windowParam = searchParams.get('window');

  if (windowParam && (fromParam || toParam)) {
    throw new Error('use either window or from/to, not both');
  }

  let from;
  let to;

  if (fromParam || toParam) {
    to = toParam ? parseInstant(toParam, 'to') : now;
    from = fromParam ? parseInstant(fromParam, 'from') : to - DEFAULT_WINDOW_MS;
  } else {
    const window = windowParam ?? '24h';
    const match = WINDOW_PATTERN.exec(window);
    if (!match) {
      throw new Error('window must look like 15m, 24h, 7d or 4w');
    }
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('window must be a positive number of minutes, hours, days, or weeks');
    }
    const span = amount * WINDOW_UNIT_MS[match[2]];
    if (!Number.isFinite(span) || span > MAX_WINDOW_MS) {
      throw new Error('window is too large (max 10y)');
    }
    to = now;
    from = to - span;
  }

  if (to <= from) throw new Error('to must be after from');
  return { from, to };
}

function parseInstant(value, name) {
  if (/^\d+$/.test(value)) {
    const ms = Number(value);
    // JavaScript dates only support +/-8.64e15 ms; keep the value serializable.
    if (Number.isFinite(ms) && ms >= 0 && ms <= MAX_DATE_MS) return ms;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new Error(`${name} must be an ISO 8601 timestamp or epoch milliseconds`);
  }
  return parsed;
}

export function summarize({ from, to }) {
  if (!database) return null;

  const totalsRow = database.prepare(TOTALS_SQL).get(from, to);
  const modelRows = database.prepare(GROUP_SQL('model')).all(from, to);
  const providerRows = database.prepare(GROUP_SQL('provider')).all(from, to);
  const modelP95 = new Map(database.prepare(P95_SQL('model')).all(from, to)
    .map((row) => [row.model, row.p95]));
  const providerP95 = new Map(database.prepare(P95_SQL('provider')).all(from, to)
    .map((row) => [row.provider, row.p95]));

  return {
    totals: buildMetrics(totalsRow, p95ForTotals(totalsRow.requests, from, to)),
    byModel: modelRows.map((row) => ({
      model: row.model,
      ...buildMetrics(row, modelP95.get(row.model) ?? null),
    })),
    byProvider: providerRows.map((row) => ({
      provider: row.provider,
      ...buildMetrics(row, providerP95.get(row.provider) ?? null),
    })),
  };
}

function p95ForTotals(requests, from, to) {
  if (!requests) return null;
  const offset = Math.max(0, Math.ceil(requests * 0.95) - 1);
  const row = database.prepare(`
    SELECT latency_ms AS p95
    FROM request_metrics
    WHERE ts >= ? AND ts < ?
    ORDER BY latency_ms
    LIMIT 1 OFFSET ?
  `).get(from, to, offset);
  return row?.p95 ?? null;
}

function buildMetrics(row, p95LatencyMs) {
  const requests = Number(row?.requests ?? 0);
  const successes = Number(row?.successes ?? 0);
  return {
    requests,
    successes,
    failures: requests - successes,
    // Fraction, not percent; null when the window has no requests.
    successRate: requests ? successes / requests : null,
    inputTokens: Number(row?.input_tokens ?? 0),
    outputTokens: Number(row?.output_tokens ?? 0),
    requestsWithUsage: Number(row?.usage_requests ?? 0),
    avgLatencyMs: roundTo1(row?.avg_latency_ms),
    p95LatencyMs: p95LatencyMs ?? null,
    avgTtftMs: roundTo1(row?.avg_ttft_ms),
    requestsWithTtft: Number(row?.ttft_requests ?? 0),
  };
}

function roundTo1(value) {
  return value == null ? null : Math.round(Number(value) * 10) / 10;
}

function closeAnalytics() {
  if (pruneTimer) {
    clearInterval(pruneTimer);
    pruneTimer = null;
  }
  insertStatement = null;
  try {
    database?.close();
  } catch {
    // Already closed or never opened.
  }
  database = null;
}
