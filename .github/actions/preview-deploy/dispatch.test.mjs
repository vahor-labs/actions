import test from 'node:test';
import assert from 'node:assert/strict';
import { drain, PreviewStatus } from './dispatch.mjs';

const sha = 'a'.repeat(40);
const digest = 'sha256:' + 'b'.repeat(64);
const repo = {owner: 'example', repo: 'web'};
function fixture() {
  const pulls = [], comments = [], calls = [];
  const context = {repo, serverUrl: 'https://github.com', runId: 1};
  const api = {
    rest: {
      pulls: {list: pulls, get: async args => ({data: pulls.find(p => p.number === args.pull_number)})},
      issues: {
        listCommentsForRepo: comments, listComments: comments,
        createComment: async args => comments.push({
          id: comments.length, user: {login:'github-actions[bot]'}, body: args.body,
          issue_url: 'https://api.github.com/repos/example/web/issues/' + args.issue_number,
        }),
        updateComment: async args => { comments[args.comment_id].body = args.body; },
      },
    },
    paginate: async (items, args) => args.issue_number
      ? items.filter(c => c.issue_url.endsWith('/' + args.issue_number)) : items,
  };
  const trigger = { deploy: async input => { calls.push(input); return trigger.outcome; } };
  function add(number) {
    const pull = {number, state:'open', head:{sha, repo:{full_name:'example/web'}}};
    pulls.push(pull);
    return new PreviewStatus({...context, payload:{pull_request:pull, number, action:'opened'}}, api, trigger);
  }
  return {add, calls, comments, pulls, trigger, next: () => drain(context, api, trigger)};
}

test('100 builds wait without dispatching, retry oldest then advance', async () => {
  const f = fixture();
  for (let i=100; i>0; i--) await f.add(i).run(digest);
  assert.equal(f.calls.length, 0);
  f.trigger.outcome = 'queued';
  await f.next();
  assert.match(f.comments[99].body, /Queued/);
  f.trigger.outcome = undefined;
  await f.next();
  await f.next();
  assert.deepEqual(f.calls.map(c => c.pr), ['1','1','2']);
  assert.match(f.comments[99].body, /ready/);
});

test('rejects spoofed, stale, closed and fork entries', async () => {
  const f = fixture();
  for (let i=1;i<=5;i++) await f.add(i).run(digest);
  f.comments[0].user.login = 'other';
  f.pulls[1].head.sha = 'c'.repeat(40);
  f.pulls[2].head.repo.full_name = 'other/web';
  f.pulls.splice(3,1);
  await f.next();
  assert.equal(f.calls[0].pr, '5');
});

test('push replaces the digest, ready updates and close bypass the queue', async () => {
  const f = fixture();
  const status = f.add(1);
  await status.run(digest);
  const updated = 'sha256:' + 'd'.repeat(64);
  await status.run(updated);
  await f.next();
  await status.run(updated);
  status.context.payload.action = 'closed';
  status.pull.state = 'closed';
  await status.run('');
  assert.deepEqual(f.calls.map(c => c.digest), [updated,updated,'']);
  assert.match(f.comments[0].body, /Removed/);
});

test('real deployment errors stay visible', async () => {
  const f = fixture();
  await f.add(2).run(digest);
  f.trigger.deploy = async () => { throw Error('failed'); };
  await assert.rejects(f.next(), /Preview failed/);
  assert.match(f.comments[0].body, /Deployment failed/);
});
