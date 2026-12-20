'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const br = require('../src/bug-report');

const HOME = 'C:\\Users\\jane';

test('redact removes home folders, e-mails, tokens and URL queries', () => {
  const text = [
    'at C:\\Users\\jane\\AppData\\app.js:10',
    'at /home/jane/proj/x.js:3',
    'mail jane.doe@example.com failed',
    'Authorization: Bearer abcdef1234567890XYZ',
    'key sk-ant-api03-abcdefghijklmnop1234',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig_nature',
    'GET https://claude.ai/chat/abc?token=secret&x=1#frag',
    'hex ' + 'a'.repeat(40)
  ].join('\n');
  const out = br.redact(text, { homeDir: HOME, userName: 'jane' });
  assert.doesNotMatch(out, /jane/i);
  assert.doesNotMatch(out, /example\.com/);
  assert.doesNotMatch(out, /abcdef1234567890XYZ/);
  assert.doesNotMatch(out, /sk-ant/);
  assert.doesNotMatch(out, /eyJ/);
  assert.doesNotMatch(out, /secret/);
  assert.match(out, /https:\/\/claude\.ai\/chat\/abc(\n|$)/);
});

test('redact handles empty and odd input and short usernames safely', () => {
  assert.equal(br.redact(null), '');
  assert.equal(br.redact(undefined, { homeDir: '/', userName: 'a' }), '');
  assert.equal(br.redact('plain text', { homeDir: '/', userName: 'ab' }), 'plain text');
});

test('summarizeError keeps a short, redacted message and a few frames', () => {
  const err = new Error('boom for jane@example.com');
  err.stack = `Error: boom for jane@example.com\n${Array.from({ length: 20 }, (_, i) => `    at fn${i} (${HOME}\\x.js:${i})`).join('\n')}`;
  const { message, detail } = br.summarizeError(err, { homeDir: HOME, userName: 'jane' });
  assert.equal(message, 'boom for <email>');
  assert.equal(detail.split('\n').length, 8);
  assert.doesNotMatch(detail, /jane/);
  assert.equal(br.summarizeError('plain string').message, 'plain string');
  assert.equal(br.summarizeError(undefined).message, 'Unknown error');
  assert.equal(br.summarizeError({ reason: 'why' }).message, 'why');
  assert.ok(br.summarizeError({ message: 'x'.repeat(5000), stack: 'x'.repeat(5000) }).detail.length <= 1200);
});

test('noise is ignored: aborts, network errors, ResizeObserver, empty', () => {
  for (const m of ['ResizeObserver loop limit exceeded', 'Script error.', 'AbortError: x', 'net::ERR_INTERNET_DISCONNECTED',
    'read ECONNRESET', 'TypeError: Failed to fetch', 'fetch failed', '', '   ', null]) {
    assert.equal(br.isIgnorableMessage(m), true, String(m));
  }
  assert.equal(br.isIgnorableMessage('TypeError: x is not a function'), false);
});

test('fingerprint treats the same problem the same across numbers and paths', () => {
  assert.equal(
    br.fingerprint('main-error', 'ENOENT at C:\\a\\b.js line 12'),
    br.fingerprint('main-error', 'ENOENT at D:\\z\\q.js line 99')
  );
  assert.notEqual(br.fingerprint('main-error', 'a'), br.fingerprint('ui-error', 'a'));
});

function clock(start = 1_000_000) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => { t += ms; };
  return now;
}

test('tracker prompts once, then stays quiet for repeats, dismissed problems and while one is open', () => {
  const now = clock();
  const tr = br.createIncidentTracker({ now });
  const first = tr.record({ kind: 'main-error', message: 'TypeError: a is undefined' });
  assert.ok(first);
  assert.equal(tr.getCurrent().id, first.id);

  // one prompt at a time, even for a different problem
  assert.equal(tr.record({ kind: 'main-error', message: 'RangeError: other' }), null);

  assert.equal(tr.resolve('nope'), false);
  assert.equal(tr.resolve(first.id), true);
  assert.equal(tr.resolve(first.id), false);
  assert.equal(tr.getCurrent(), null);

  // dismissed problem never comes back, even after the cooldown
  now.advance(br.COOLDOWN_MS * 3);
  assert.equal(tr.record({ kind: 'main-error', message: 'TypeError: a is undefined' }), null);

  // a different problem is allowed once the minimum gap has passed
  assert.ok(tr.record({ kind: 'main-error', message: 'RangeError: other' }));
});

test('tracker enforces the minimum gap, the repeat cooldown and the per-session budget', () => {
  const now = clock();
  const tr = br.createIncidentTracker({ now, minGapMs: 1000, cooldownMs: 5000, maxPrompts: 2 });
  const a = tr.record({ kind: 'k', message: 'problem A' });
  tr.resolve(a.id);
  now.advance(10);
  assert.equal(tr.record({ kind: 'k', message: 'problem B' }), null, 'too soon after the last prompt');
  now.advance(2000);
  const b = tr.record({ kind: 'k', message: 'problem B' });
  assert.equal(b, null, 'B was seen 2s ago, inside the cooldown, so the repeat stays quiet');
  now.advance(6000);
  const b2 = tr.record({ kind: 'k', message: 'problem B' });
  assert.ok(b2);
  tr.resolve(b2.id);
  now.advance(60_000);
  assert.equal(tr.record({ kind: 'k', message: 'problem C' }), null, 'budget used up');
});

test('tracker ignores noise without counting it', () => {
  const tr = br.createIncidentTracker();
  assert.equal(tr.record({ kind: 'ui-error', message: 'ResizeObserver loop completed' }), null);
  assert.ok(tr.record({ kind: 'ui-error', message: 'TypeError: real bug' }));
});

test('buildReportUrl prefills the bug template and stays under the length limit', () => {
  const url = br.buildReportUrl({
    kind: 'render-crash', providerId: 'claude', title: 'Claude page crashed', message: 'Page process exited: crashed',
    summary: 'Claude page crashed', detail: 'frame\n'.repeat(5000)
  }, { version: '1.2.0', platform: 'win32', arch: 'x64' });
  assert.ok(url.startsWith(`${br.ISSUE_URL}?template=bug_report.yml&`));
  assert.ok(url.length <= br.MAX_URL_LENGTH);
  const q = new URL(url).searchParams;
  assert.equal(q.get('title'), '[BUG] Claude page crashed');
  assert.equal(q.get('provider'), 'Claude');
  assert.equal(q.get('os'), 'Windows');
  assert.equal(q.get('version'), '1.2.0');
  assert.match(q.get('steps'), /render-crash/);
});

test('buildReportUrl falls back to App Shell and omits the OS it cannot tell', () => {
  const url = br.buildReportUrl({ kind: 'ui-error', providerId: 'deepseek', message: 'm', title: 't' }, { version: '', platform: 'linux' });
  const q = new URL(url).searchParams;
  assert.equal(q.get('provider'), 'All / App Shell');
  assert.equal(q.has('os'), false);
  assert.equal(q.has('version'), false);
  assert.equal(q.has('logs'), false);
});
