const bot = 'github-actions[bot]';

export async function previousReview(github, pull) {
  const reviews = await github.paginate(github.rest.pulls.listReviews, pull);
  return reviews.findLast(r => r.user?.login === bot && r.commit_id &&
    r.body?.startsWith('<!-- codex-review:' + r.commit_id + ' '));
}

export async function openThreads(github, pull) {
  const threads = [];
  let cursor;
  do {
    const { repository } = await github.graphql(`
      query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            reviewThreads(first: 50, after: $cursor) {
              pageInfo { hasNextPage endCursor }
              nodes {
                isResolved path line
                comments(first: 1) { nodes { body author { login } } }
              }
            }
          }
        }
      }`, { owner: pull.owner, repo: pull.repo, number: pull.pull_number, cursor });
    const page = repository.pullRequest.reviewThreads;
    for (const thread of page.nodes) {
      if (thread.isResolved) continue;
      const first = thread.comments.nodes[0];
      threads.push({
        path: thread.path, line: thread.line, body: first?.body.slice(0, 1000),
        ours: first?.author?.login === bot,
      });
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return threads;
}

// GitHub accepts RIGHT-side comments on lines in the new file's diff.
function addedLines(patch) {
  const added = new Set();
  let line;
  for (const row of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(row);
    if (hunk) line = Number(hunk[1]);
    else if (line && row.startsWith('+')) added.add(line++);
    else if (line && row.startsWith(' ')) line++;
  }
  return added;
}

export async function formatReview(github, pull, head, result, threads) {
  const { verdict, summary, findings } = result;
  if (!['approve', 'manual'].includes(verdict) ||
      typeof summary !== 'string' || !summary.trim() || summary.length > 12000 ||
      !Array.isArray(findings) || findings.length > 10) throw new Error('Invalid review response');

  const files = findings.length ? await github.paginate(github.rest.pulls.listFiles, pull) : [];
  const comments = [];
  const notes = [];
  for (const { path, line, body } of findings) {
    if (typeof path !== 'string' || !path || path.length > 512 || !Number.isSafeInteger(line) ||
        line < 1 || typeof body !== 'string' || !body.trim() || body.length > 3000) {
      throw new Error('Invalid inline finding');
    }
    const patch = files.find(file => file.filename === path)?.patch;
    if (threads.some(t => t.ours && t.path === path && t.line === line)) continue;
    if (patch && addedLines(patch).has(line)) comments.push({ path, line, side: 'RIGHT', body });
    else notes.push(`**${path}:${line}** — ${body}`);
  }

  if (threads.length) notes.push(`Unresolved review threads: ${threads.length}. Resolve them before merging.`);
  const approved = verdict === 'approve' && !findings.length && !threads.length;
  const marker = `<!-- codex-review:${head} ${approved ? 'approve' : 'manual'} -->`;
  const title = approved ? 'Looks good' : 'Manual review needed';
  const body = [marker, 'Codex · ' + title, summary, ...notes].join('\n\n');
  return { approved, body, comments };
}
