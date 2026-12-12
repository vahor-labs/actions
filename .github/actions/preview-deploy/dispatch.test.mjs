import test from 'node:test';
import assert from 'node:assert/strict';

import { PreviewStatus } from './dispatch.mjs';

const repository = 'example/app';
const head = { repo: { full_name: repository }, sha: 'a'.repeat(40) };
const digest = 'sha256:' + 'b'.repeat(64);

function fixture(action = 'opened', current = head) {
  const comments = [];
  const events = [];
  const state = action === 'closed' ? 'closed' : 'open';
  const context = {
    repo: { owner: 'example', repo: 'app' },
    payload: { number: 42, action, pull_request: { head, state } },
  };
  const github = {
    paginate: async () => comments,
    rest: {
      pulls: { get: async () => ({ data: { head: current, state } }) },
      issues: {
        createComment: async ({ body }) => comments.push({ user: { login: 'github-actions[bot]' }, body }),
        updateComment: async ({ body }) => { comments[0].body = body; },
      },
    },
  };
  const trigger = { deploy: async inputs => events.push(inputs) };

  return { status: new PreviewStatus(context, github, trigger), comments, events, context };
}

test('dispatches the exact PR head and updates one comment', async () => {
  const { status, comments, events } = fixture();
  await status.run(digest);

  assert.deepEqual(events, [{ repository, pr: '42', revision: head.sha, digest }]);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /private cluster/);
});

test('closing skips the build and requests removal', async () => {
  const { status, comments, events } = fixture('closed');
  await status.run('');

  assert.equal(events[0].digest, '');
  assert.match(comments[0].body, /removed/);
});

test('stale runs and failed builds cannot deploy', async () => {
  const stale = fixture('opened', { ...head, sha: 'c'.repeat(40) });
  await stale.status.run(digest);
  assert.equal(stale.events.length, 0);

  const failed = fixture();
  await assert.rejects(failed.status.run(''), /Missing build/);
  assert.equal(failed.events.length, 0);
});

test('a fork cannot trigger a deployment', async () => {
  const { status, events, context } = fixture();
  context.payload.pull_request.head = { ...head, repo: { full_name: 'fork/app' } };
  await status.run(digest);
  assert.equal(events.length, 0);
});

test('probes health and links to the usable service endpoint', async t => {
  const { status, comments } = fixture();
  const probe = t.mock.method(globalThis, 'fetch', async () => ({ status: 200 }));

  const link = await status.run(digest, 'preview.example.org', '/health', '/mcp');

  assert.equal(probe.mock.calls[0].arguments[0], 'https://app-42.preview.example.org/health');
  assert.equal(link, 'https://app-42.preview.example.org/mcp');
  assert.ok(comments[0].body.includes(link));
});

test('withholds the URL if the public probe fails', async t => {
  const { status, comments } = fixture();
  t.mock.method(globalThis, 'fetch', async () => ({ status: 503 }));

  await assert.rejects(status.run(digest, 'preview.example.org'), /Preview failed/);
  assert.doesNotMatch(comments[0].body, /https:/);
});
