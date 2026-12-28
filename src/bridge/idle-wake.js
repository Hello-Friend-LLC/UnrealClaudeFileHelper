// Idle-stop support for the HTTP gateway: activity recording + wake-on-demand.
//
// The central host stops a workspace's service container and file watcher after a quiet period
// (tools/ue_index_central/idle.py in the HF automation plugin). This module is the gateway half:
//   - noteActivity(ws): records <UNREAL_INDEX_ACTIVITY_DIR>/<ws>.json {lastQueryAt} (throttled), the
//     fact the reaper reads;
//   - writeGatewayMarker(): <dir>/_gateway.json {startedAt, pid}, proof that a live gateway records activity;
//   - ensureAwake(ws, serviceUrl): when the workspace service does not answer /health, run
//     UNREAL_INDEX_WAKE_ARGV (a JSON argv array) + the workspace name, once per workspace at a time, and
//     wait for it, so the caller's tool call succeeds after a cold start instead of failing.
// Both are no-ops when the env vars are unset (stdio mode, other deployments).

import { execFile } from 'child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

const ACTIVITY_THROTTLE_MS = 10_000;
const VERIFIED_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 2_000;
const WAKE_TIMEOUT_MS = 300_000;

const lastWritten = new Map(); // ws -> ms of last activity write
const verifiedAt = new Map(); // ws -> ms of last successful /health probe
const inflight = new Map(); // ws -> Promise of the running wake

function activityDir(env = process.env) {
  return env.UNREAL_INDEX_ACTIVITY_DIR || null;
}

export function wakeArgv(env = process.env) {
  const raw = env.UNREAL_INDEX_WAKE_ARGV;
  if (!raw) return null;
  try {
    const argv = JSON.parse(raw);
    return Array.isArray(argv) && argv.length > 0 && argv.every((a) => typeof a === 'string') ? argv : null;
  } catch {
    return null;
  }
}

function safeWrite(file, data) {
  try {
    writeFileSync(file, data);
  } catch (err) {
    console.error(`[Bridge] idle: cannot write ${file}: ${err.message}`);
  }
}

export function writeGatewayMarker(env = process.env) {
  const dir = activityDir(env);
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
  } catch { /* reported by safeWrite */ }
  safeWrite(join(dir, '_gateway.json'), JSON.stringify({ startedAt: new Date().toISOString(), pid: process.pid }));
}

export function noteActivity(workspace, { env = process.env, now = Date.now() } = {}) {
  const dir = activityDir(env);
  if (!dir || !workspace) return;
  const prev = lastWritten.get(workspace) || 0;
  if (now - prev < ACTIVITY_THROTTLE_MS) return;
  lastWritten.set(workspace, now);
  safeWrite(join(dir, `${workspace}.json`), JSON.stringify({ lastQueryAt: new Date(now).toISOString(), pid: process.pid }));
}

async function probe(serviceUrl, fetchImpl) {
  try {
    const res = await fetchImpl(new URL('/health', serviceUrl).toString(), { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return res.ok;
  } catch {
    return false;
  }
}

function runWake(argv, workspace, execImpl) {
  return new Promise((resolve, reject) => {
    execImpl(argv[0], [...argv.slice(1), workspace], { timeout: WAKE_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || stdout || err.message).trim().split(/\r?\n/)[0];
        reject(new Error(`Workspace "${workspace}" is idle-stopped and could not be woken: ${detail}`));
      } else {
        resolve();
      }
    });
  });
}

// Resolves when the workspace service answers. Rejects with a readable Error when the wake fails.
export async function ensureAwake(workspace, serviceUrl, {
  env = process.env, fetchImpl = fetch, execImpl = execFile, now = Date.now()
} = {}) {
  noteActivity(workspace, { env, now });
  const argv = wakeArgv(env);
  if (!argv) return;
  if (now - (verifiedAt.get(workspace) || 0) < VERIFIED_TTL_MS) return;
  if (await probe(serviceUrl, fetchImpl)) {
    verifiedAt.set(workspace, now);
    return;
  }
  let pending = inflight.get(workspace);
  if (!pending) {
    console.error(`[Bridge] idle: waking workspace ${workspace}`);
    pending = runWake(argv, workspace, execImpl).finally(() => inflight.delete(workspace));
    inflight.set(workspace, pending);
  }
  await pending;
  verifiedAt.set(workspace, Date.now());
}

/**
 * The service's lastIndexTime is its last FULL build, so a current index reads as weeks old. Report instead when the
 * mirror was last confirmed equal to its source: the oldest last_success_at of the workspace's sources, from the
 * sync status.json beside the activity dir. Unknown (no file, a source never synced) leaves the reply as it is.
 */
export function stampSyncTime(result, workspace, env = process.env) {
  const dir = activityDir(env);
  if (!dir || !result?.index) return result;
  try {
    const status = JSON.parse(readFileSync(join(dir, '..', 'status.json'), 'utf8'));
    const names = status.workspaces?.[workspace]?.sources ?? [];
    const times = names.map((name) => status.sources?.[name]?.last_success_at);
    if (times.length > 0 && times.every(Boolean)) {
      result.index.lastFullBuildTime = result.index.lastIndexTime;
      result.index.lastIndexTime = times.sort()[0];
    }
  } catch { /* unreadable status: the service's own time stands */ }
  return result;
}

/** POST /editor body -> a clean report, or null when malformed. A leading "-" would read as a CLI option. */
export function parseEditorReport(body) {
  const { machine, project, pid, state } = body || {};
  const word = (v) => typeof v === 'string' && v.length > 0 && v.length <= 128 && !v.startsWith('-');
  if (!word(machine) || !word(project) || !Number.isSafeInteger(pid) || pid < 0) return null;
  return state === 'open' || state === 'closed' ? { machine, project, pid, state } : null;
}

/** Runs the wake argv's `editor` sibling in the background: the script decides what the report means. */
export function reportEditor({ machine, project, pid, state }, { env = process.env, execImpl = execFile } = {}) {
  const argv = wakeArgv(env);
  if (!argv || argv[argv.length - 1] !== 'wake') return;
  const args = [...argv.slice(1, -1), 'editor', machine, project, String(pid), state];
  execImpl(argv[0], args, { timeout: WAKE_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
    const detail = String(stderr || stdout || err?.message || '').trim();
    console.error(`[Bridge] editor ${state} ${project} (${machine} pid ${pid}): ${detail}`);
  });
}

export function invalidateAwake(workspace) {
  verifiedAt.delete(workspace);
}

export function resetForTests() {
  lastWritten.clear();
  verifiedAt.clear();
  inflight.clear();
}
