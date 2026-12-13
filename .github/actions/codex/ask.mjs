import { formatReview, openThreads, previousReview } from './review.mjs';
import { runWorker } from './worker.mjs';

function authorize(context) {
  const { action, comment, repository, workflow_run: run } = context.payload;
  if (!repository.private || ![17593209, 327151479].includes(repository.owner.id) ||
      context.ref !== 'refs/heads/main' || repository.default_branch !== 'main') {
    throw new Error('Unauthorized repository');
  }
  if (context.eventName === 'issue_comment' && action === 'created' &&
      comment.user.type === 'User' && comment.user.id === 17593209 && /^\/codex\s+\S/.test(comment.body)) return;
  if (context.eventName === 'workflow_run' && action === 'completed' && run.event === 'pull_request' &&
      run.head_repository?.id === repository.id && run.actor.type === 'Bot' &&
      run.actor.id === 360378568 && run.head_branch.startsWith('renovate/')) return;
  throw new Error('Unauthorized Codex request');
}

async function currentHead(context, github, pull) {
  const { repository, workflow_run: run } = context.payload;
  const { data: pr } = await github.rest.pulls.get(pull);
  if (pr.head.repo?.id !== repository.id || pr.base.ref !== 'main' || pr.base.sha !== context.sha ||
      pr.state !== 'open' || (run && (pr.draft || pr.user.id !== run.actor.id ||
        pr.head.sha !== run.head_sha || pr.head.ref !== run.head_branch))) {
    throw new Error('Ineligible or stale PR');
  }
  return pr.head.sha;
}

async function conversation(context, github) {
  const { issue, comment } = context.payload;
  const data = await github.paginate(github.rest.issues.listComments, {
    ...context.repo, issue_number: issue.number, per_page: 100,
  });
  return data.filter(c => c.id < comment.id && (
    (c.user?.id === 17593209 && c.body?.startsWith('/codex ')) ||
    (c.user?.login === 'github-actions[bot]' && c.body?.startsWith('<!-- codex-answer:'))
  )).slice(-12).map(c => ({ author: c.user.login, text: c.body.slice(0, 2500) }));
}

function manualReview({ issue, comment }) {
  return issue?.pull_request && /^\/codex\s+review(?:\s|$)/i.test(comment.body);
}

async function reviewRequest(context, github, base, number, head) {
  const pull = { ...context.repo, pull_number: number };
  const last = await previousReview(github, pull);
  const run = context.payload.workflow_run;
  if (last?.commit_id === head && run?.run_attempt === 1) return;

  const threads = await openThreads(github, pull);
  const answer = runWorker({
    ...base, number, head, review: true, renovate: Boolean(run),
    previous: last?.commit_id, priorReview: last?.body.slice(0, 5000),
    threads: threads.slice(0, 30), unresolved: threads.length,
  });
  return { number, head, result: JSON.parse(answer) };
}

// Only the read-only job can call the worker. Carry its response as data across jobs.
export async function prepare(context, github) {
  authorize(context);
  const { repository, workflow_run: run, issue, comment } = context.payload;
  const base = { repository: repository.full_name, revision: context.sha };
  if (!run) {
    const pull = { ...context.repo, pull_number: issue.number };
    const head = issue.pull_request ? await currentHead(context, github, pull) : null;
    const request = {
      ...base, number: issue.number, head, title: issue.title, body: issue.body ?? '',
      history: await conversation(context, github), question: comment.body.slice(6).trim(),
    };
    if (manualReview(context.payload)) return reviewRequest(context, github, request, issue.number, head);
    if (head) request.priorReview = (await previousReview(github, pull))?.body.slice(0, 5000);
    const answer = runWorker(request);
    if (!answer || answer.length > 60000) throw new Error('Invalid worker response');
    return { head, answer };
  }

  const { data: pulls } = await github.rest.pulls.list({
    ...context.repo, state: 'open', base: 'main', head: context.repo.owner + ':' + run.head_branch,
  });
  const pr = pulls.find(p => p.head.sha === run.head_sha && p.head.repo?.id === repository.id);
  if (!pr || pr.draft || pr.user.id !== run.actor.id || pr.base.sha !== context.sha) return;

  return reviewRequest(context, github, { ...base, title: pr.title }, pr.number, pr.head.sha);
}

export async function publish(context, github, response) {
  authorize(context);
  const { issue, comment, workflow_run: run } = context.payload;
  if (!run && !manualReview(context.payload)) {
    const pull = { ...context.repo, pull_number: issue.number };
    if (issue.pull_request && await currentHead(context, github, pull) !== response.head) {
      throw new Error('PR changed during review');
    }
    await github.rest.issues.createComment({
      ...context.repo, issue_number: issue.number,
      body: `<!-- codex-answer:${comment.id} -->\nCodex · ${response.head ?? context.sha}\n\n${response.answer}`,
    });
    return;
  }

  const pull = { ...context.repo, pull_number: issue?.number ?? response.number };
  const last = await previousReview(github, pull);
  if (run?.run_attempt === 1 && last?.commit_id === run.head_sha) return;
  const threads = await openThreads(github, pull);
  const review = await formatReview(github, pull, response.head, response.result, threads);
  const head = await currentHead(context, github, pull);
  if (head !== response.head) throw new Error('PR changed during review');
  const { data } = await github.rest.pulls.createReview({
    ...pull, commit_id: head, event: 'COMMENT', body: review.body, comments: review.comments,
  });
  if (review.approved && run?.conclusion === 'success' && data.commit_id === head) {
    return { number: response.number, review: data.id };
  }
}
