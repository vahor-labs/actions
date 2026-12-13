import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function runWorker(request) {
  const { CODEX_DESTINATION, CODEX_HOSTS, CODEX_KEY, CODEX_TOKEN } = process.env;
  if (!/^[\w-]+@[\w.-]+$/.test(CODEX_DESTINATION) || CODEX_DESTINATION.startsWith('-')) {
    throw new Error('Invalid worker destination');
  }

  const dir = mkdtempSync(join(tmpdir(), 'codex-'));
  try {
    writeFileSync(join(dir, 'key'), CODEX_KEY.trim() + '\n', { mode: 0o600 });
    writeFileSync(join(dir, 'hosts'), CODEX_HOSTS.trim() + '\n');
    const result = spawnSync('ssh', [
      '-F', '/dev/null', '-T', '-i', join(dir, 'key'),
      '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
      '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=' + join(dir, 'hosts'),
      CODEX_DESTINATION,
    ], {
      input: JSON.stringify({ ...request, token: CODEX_TOKEN }),
      encoding: 'utf8',
      timeout: 900_000,
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { PATH: process.env.PATH },
    });
    if (result.status !== 0) throw new Error('Codex worker failed');
    return result.stdout.trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function ask(context, github) {
  const { action, comment, issue, repository } = context.payload;
  if (context.eventName !== 'issue_comment' || action !== 'created' || !repository.private ||
      comment.user.type !== 'User' || String(comment.user.id) !== process.env.CODEX_ACTOR ||
      context.ref !== 'refs/heads/' + repository.default_branch) {
    throw new Error('Unauthorized Codex request');
  }

  const match = /^\/codex\s+([\s\S]+)$/.exec(comment.body.trim());
  if (!match) throw new Error('Expected /codex followed by a question');

  const pull = { ...context.repo, pull_number: issue.number };
  const getHead = async () => {
    const { data } = await github.rest.pulls.get(pull);
    if (data.head.repo?.id !== repository.id || data.base.ref !== repository.default_branch) {
      throw new Error('Only same-repository PRs targeting the default branch are supported');
    }
    return data.head.sha;
  };

  const head = issue.pull_request ? await getHead() : null;
  const answer = runWorker({
    repository: repository.full_name, revision: context.sha, head,
    number: issue.number, title: issue.title, body: issue.body ?? '', question: match[1],
  });
  if (!answer || answer.length > 60000) throw new Error('Invalid worker response');
  if (head && await getHead() !== head) throw new Error('PR changed during review');

  await github.rest.issues.createComment({
    ...context.repo, issue_number: issue.number,
    body: `Codex · ${head ?? context.sha}\n\n${answer}`,
  });
}

// A completed check can refer to an old revision or a closed PR.
export async function review(context, github) {
  const { repository, workflow_run: run, action } = context.payload;
  const bot = process.env.CODEX_BOT;
  if (context.eventName !== 'workflow_run' || action !== 'completed' || !repository.private ||
      run.event !== 'pull_request' || run.head_repository?.id !== repository.id ||
      run.actor.type !== 'Bot' || String(run.actor.id) !== bot ||
      context.ref !== 'refs/heads/' + repository.default_branch) {
    throw new Error('Unauthorized automatic review');
  }

  const { data: pulls } = await github.rest.pulls.list({
    ...context.repo, state: 'open', base: repository.default_branch,
    head: context.repo.owner + ':' + run.head_branch,
  });
  const pr = pulls.find(p => p.head.sha === run.head_sha && p.head.repo?.id === repository.id);
  if (!pr || pr.draft || pr.user.id !== run.actor.id) return;

  const pull = { ...context.repo, pull_number: pr.number };
  const marker = `<!-- codex-review:${pr.head.sha} -->`;
  const reviews = await github.paginate(github.rest.pulls.listReviews, pull);
  if (run.run_attempt === 1 && reviews.some(r =>
    r.user?.login === 'github-actions[bot]' && r.body?.startsWith(marker))) return;

  const response = runWorker({
    repository: repository.full_name, revision: context.sha, head: pr.head.sha,
    number: pr.number, title: pr.title, review: true,
  });
  const { verdict, summary } = JSON.parse(response);
  if (!['approve', 'manual'].includes(verdict) ||
      typeof summary !== 'string' || !summary.trim() || summary.length > 60000) {
    throw new Error('Invalid review response');
  }

  const { data: current } = await github.rest.pulls.get(pull);
  if (current.state !== 'open' || current.draft || current.head.sha !== pr.head.sha ||
      current.base.ref !== repository.default_branch || current.base.sha !== context.sha) return;

  await github.rest.pulls.createReview({
    ...pull, commit_id: pr.head.sha, event: 'COMMENT',
    body: `${marker}\nCodex · ${verdict === 'approve' ? 'Looks good' : 'Manual review needed'}\n\n${summary}`,
  });
  if (verdict === 'approve' && run.conclusion === 'success') return pr.number;
}
