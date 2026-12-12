/**
 * Durable execution across real process restarts (PostgresSaver).
 * Runs only when LANGGRAPH_TEST_DATABASE_URL points at a disposable Postgres.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

const conn = process.env.LANGGRAPH_TEST_DATABASE_URL;

function child(phase: string, thread: string, log: string) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(__dirname, 'helpers/restartChild.ts'), phase, thread, conn!, log], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
    timeout: 60_000,
  });
  const line = r.stdout.trim().split('\n').filter(Boolean).pop() ?? '';
  return { code: r.status, out: line.startsWith('{') ? JSON.parse(line) : null, stderr: r.stderr };
}

test('graph survives a process crash, resumes without re-running completed stages, and completes after approval', { skip: !conn && 'set LANGGRAPH_TEST_DATABASE_URL' }, () => {
  const thread = `restart-${crypto.randomUUID()}`;
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vld-')), 'calls.log');
  fs.writeFileSync(log, '');

  const a = child('crash', thread, log);
  assert.equal(a.code, 42, `process A should die mid-run: ${a.stderr}`);

  const b = child('resume', thread, log);
  assert.equal(b.code, 0, b.stderr);
  assert.equal(b.out.interrupt, 'review', 'new process reached the review checkpoint');

  const c = child('approve', thread, log);
  assert.equal(c.code, 0, c.stderr);
  assert.equal(c.out.outcome, 'completed');

  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.deepEqual(calls.filter((l) => l.endsWith('generateBrd')), ['crash:generateBrd'], 'BRD ran once, before the crash');
  assert.deepEqual(calls.filter((l) => l.endsWith('generatePrd')), ['crash:generatePrd'], 'PRD ran once, before the crash');
  assert.deepEqual(calls.filter((l) => l.endsWith('generateStories')), ['crash:generateStories', 'resume:generateStories'], 'failed stage re-ran in the new process');
  assert.deepEqual(calls.filter((l) => l.endsWith('publish')), ['approve:publish'], 'publish happened once, only after approval');
});
