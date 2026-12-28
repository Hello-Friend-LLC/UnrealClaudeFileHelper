import { test, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ensureAwake, noteActivity, parseEditorReport, reportEditor, stampSyncTime, writeGatewayMarker, wakeArgv, resetForTests } from './idle-wake.js';

const okFetch = async () => ({ ok: true });
const downFetch = async () => { throw new Error('ECONNREFUSED'); };

beforeEach(() => resetForTests());

test('no env: ensureAwake and noteActivity are no-ops', async () => {
  await ensureAwake('ws', 'http://127.0.0.1:1', { env: {}, fetchImpl: downFetch });
  assert.equal(wakeArgv({}), null);
});

test('noteActivity writes lastQueryAt, throttled; marker records the gateway pid', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-'));
  const env = { UNREAL_INDEX_ACTIVITY_DIR: dir };
  noteActivity('a', { env, now: 1_000_000 });
  const first = JSON.parse(readFileSync(join(dir, 'a.json'), 'utf-8'));
  assert.equal(new Date(first.lastQueryAt).getTime(), 1_000_000);
  noteActivity('a', { env, now: 1_005_000 }); // inside the throttle window
  assert.equal(JSON.parse(readFileSync(join(dir, 'a.json'), 'utf-8')).lastQueryAt, first.lastQueryAt);
  noteActivity('a', { env, now: 1_020_000 });
  assert.notEqual(JSON.parse(readFileSync(join(dir, 'a.json'), 'utf-8')).lastQueryAt, first.lastQueryAt);
  writeGatewayMarker(env);
  assert.equal(JSON.parse(readFileSync(join(dir, '_gateway.json'), 'utf-8')).pid, process.pid);
  assert.equal(existsSync(join(dir, 'b.json')), false);
});

test('awake workspace: health ok, wake command not run', async () => {
  let ran = 0;
  const env = { UNREAL_INDEX_WAKE_ARGV: JSON.stringify(['py', 'idle.py', 'wake']) };
  await ensureAwake('ws', 'http://127.0.0.1:1', { env, fetchImpl: okFetch, execImpl: () => { ran++; } });
  assert.equal(ran, 0);
});

test('stopped workspace: wake runs once for concurrent calls and appends the workspace name', async () => {
  const calls = [];
  const env = { UNREAL_INDEX_WAKE_ARGV: JSON.stringify(['py', 'idle.py', 'wake']) };
  const execImpl = (cmd, args, _opts, cb) => { calls.push([cmd, ...args]); setTimeout(() => cb(null, '{}', ''), 20); };
  await Promise.all([
    ensureAwake('ws', 'http://127.0.0.1:1', { env, fetchImpl: downFetch, execImpl }),
    ensureAwake('ws', 'http://127.0.0.1:1', { env, fetchImpl: downFetch, execImpl })
  ]);
  assert.deepEqual(calls, [['py', 'idle.py', 'wake', 'ws']]);
});

test('failed wake rejects with a readable message', async () => {
  const env = { UNREAL_INDEX_WAKE_ARGV: JSON.stringify(['py', 'idle.py', 'wake']) };
  const execImpl = (_c, _a, _o, cb) => cb(new Error('exit 3'), '', 'ws: /health did not answer\nmore');
  await assert.rejects(
    ensureAwake('ws', 'http://127.0.0.1:1', { env, fetchImpl: downFetch, execImpl }),
    /idle-stopped and could not be woken: ws: \/health did not answer/
  );
});

describe('stampSyncTime', () => {
  it('reports the oldest source sync and leaves an unsynced mirror alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'stamp-'));
    const env = { UNREAL_INDEX_ACTIVITY_DIR: join(root, 'activity') };
    mkdirSync(env.UNREAL_INDEX_ACTIVITY_DIR);
    writeFileSync(join(root, 'status.json'), JSON.stringify({
      workspaces: { a: { sources: ['x', 'y'] }, b: { sources: ['z'] } },
      sources: { x: { last_success_at: '2026-12-28T07:00:00Z' }, y: { last_success_at: '2026-12-01T00:00:00Z' }, z: {} }
    }));
    const reply = () => ({ index: { lastIndexTime: '2026-11-20T00:00:00Z' } });
    assert.equal(stampSyncTime(reply(), 'a', env).index.lastIndexTime, '2026-12-01T00:00:00Z');
    assert.equal(stampSyncTime(reply(), 'b', env).index.lastIndexTime, '2026-11-20T00:00:00Z');
  });
});

test('editor report: body validation and the wake argv\'s editor sibling', () => {
  const good = { machine: 'scott-zap', project: 'PrjEfz', pid: 7, state: 'open' };
  assert.deepEqual(parseEditorReport({ ...good, extra: 1 }), good);
  for (const bad of [undefined, {}, { ...good, pid: '7' }, { ...good, state: 'idle' }, { ...good, project: '--config' }]) {
    assert.equal(parseEditorReport(bad), null);
  }
  const calls = [];
  const env = { UNREAL_INDEX_WAKE_ARGV: JSON.stringify(['py', 'idle.py', 'wake']) };
  reportEditor(good, { env, execImpl: (cmd, args) => calls.push([cmd, ...args]) });
  assert.deepEqual(calls, [['py', 'idle.py', 'editor', 'scott-zap', 'PrjEfz', '7', 'open']]);
});
