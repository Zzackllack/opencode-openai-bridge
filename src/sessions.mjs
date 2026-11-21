import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { log, errorFields } from './logging.mjs';
import { config } from './config.mjs';

/**
 * The free tier only accepts session ids that the real OpenCode client has
 * produced. They are not guessable (random `ses_...` ids get 403), and they are
 * not signed either (mangling the last character still passes), so the cheapest
 * reliable source is the local OpenCode database.
 *
 * Minting runs the CLI just long enough for it to insert a session row, then
 * kills it. Waiting for a full agent turn would burn free-tier tokens for nothing.
 */
let cached = { id: config.staticSession, mintedAt: config.staticSession ? Date.now() : 0 };
let inflight = null;

export async function getSession({ force = false } = {}) {
  if (config.staticSession) return config.staticSession;

  const fresh = cached.id && Date.now() - cached.mintedAt < config.sessionTtlMs;
  if (fresh && !force) {
    log().trace('using cached session');
    return cached.id;
  }

  // Concurrent callers share one mint instead of spawning a dozen CLIs.
  if (inflight) {
    log().trace('waiting for active session mint');
    return inflight;
  }
  log().trace('acquired session mint lock');
  const start = performance.now();
  inflight = mint()
    .catch((error) => {
      log().error(errorFields(error), 'session mint failed');
      throw error;
    })
    .finally(() => {
      inflight = null;
      log().trace({ durationMs: Math.round(performance.now() - start) }, 'released session mint lock');
    });
  return inflight;
}

async function mint() {
  const before = newestSessionId();
  log().debug('starting session mint');

  const child = spawn(
    'opencode',
    ['run', '--standalone', '-m', config.mintModel, 'ok'],
    { stdio: ['ignore', 'ignore', 'ignore'] },
  );

  try {
    const id = await waitForNewSession(before, child);
    cached = { id, mintedAt: Date.now() };
    log().info('session minted');
    return id;
  } finally {
    // The session row is all we wanted; the answer it was generating is discarded.
    child.kill('SIGTERM');
  }
}

function waitForNewSession(before, child, timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let settled = false;

    const timer = setInterval(() => {
      const id = newestSessionId();
      if (id && id !== before) {
        settle(() => resolve(id));
      } else if (Date.now() - started > timeoutMs) {
        log().error({ timeoutMs }, 'session mint timed out');
        settle(() => reject(new Error('timed out waiting for a new session id')));
      }
    }, 100);

    child.on('error', (err) => settle(() => reject(err)));
    child.on('close', (code) => {
      const id = newestSessionId();
      if (id && id !== before) settle(() => resolve(id));
      else settle(() => {
        log().warn({ exitCode: code }, 'CLI exited without creating a session');
        reject(new Error(`opencode exited ${code} without creating a session`));
      });
    });

    function settle(fn) {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      fn();
    }
  });
}

function newestSessionId() {
  let db;
  try {
    db = new DatabaseSync(config.dbPath, { readOnly: true });
    const row = db.prepare('select id from session_v2 order by time_created desc limit 1').get();
    return row?.id ?? null;
  } catch (err) {
    log().trace({ ...errorFields(err), sqliteErrorCode: err.errcode }, 'session database read failed');
    return null;
  } finally {
    db?.close();
  }
}
