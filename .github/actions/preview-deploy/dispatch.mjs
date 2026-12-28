import { createSign } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const vault = 'https://eu.infisical.com';
const github = 'https://api.github.com';

async function request(url, token, body, method = body ? 'POST' : 'GET') {
  const response = await fetch(url, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
      ...(url.startsWith(github + '/') ? { 'X-GitHub-Api-Version': '2026-03-10' } : {}),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  });

  if (!response.ok) throw new Error(`Preview API returned HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

export class PreviewTrigger {
  async credentials() {
    const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
    url.searchParams.set('audience', vault + '/preview-trigger');
    const { value: jwt } = await request(url.href, process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);

    const { accessToken } = await request(vault + '/api/v1/auth/oidc-auth/login', '', {
      identityId: process.env.TRIGGER_IDENTITY,
      jwt,
    });

    const query = new URLSearchParams({
      projectId: process.env.TRIGGER_PROJECT,
      environment: 'prod',
      secretPath: '/github/previews',
    });
    const { secrets } = await request(vault + '/api/v4/secrets?' + query, accessToken);

    return Object.fromEntries(secrets.map(secret => [secret.secretKey, secret.secretValue]));
  }

  async installationToken(credentials) {
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const header = encode({ alg: 'RS256', typ: 'JWT' });
    const claims = encode({ iss: credentials.PREVIEW_APP_ID, iat: now - 60, exp: now + 300 });
    const data = header + '.' + claims;
    const signature = createSign('RSA-SHA256').update(data).sign(credentials.PREVIEW_PRIVATE_KEY, 'base64url');

    const installation = credentials.PREVIEW_INSTALLATION_ID;
    const { token } = await request(`${github}/app/installations/${installation}/access_tokens`, data + '.' + signature, {
      permissions: { actions: 'write' },
    });

    return token;
  }

  async deploy(inputs) {
    const credentials = await this.credentials();
    const token = await this.installationToken(credentials);
    const actions = `${github}/repos/${credentials.PREVIEW_REPOSITORY}/actions`;

    try {
      const result = await request(actions + '/workflows/reconcile-previews.yml/dispatches', token, {
        ref: 'main',
        inputs,
      });

      if (!Number.isSafeInteger(result.workflow_run_id)) throw new Error('Missing workflow run ID');

      for (let attempt = 0; attempt < 180; attempt++) {
        await sleep(5000);
        const run = await request(actions + '/runs/' + result.workflow_run_id, token);
        if (run.status !== 'completed') continue;
        if (run.conclusion !== 'success') throw new Error('Deployment did not succeed');

        const { jobs } = await request(actions + '/runs/' + result.workflow_run_id + '/jobs', token);
        const marker = jobs.flatMap(job => job.steps || []).find(step => step.name === 'Preview queued');
        if (marker?.conclusion === 'success') return 'queued';
        return;
      }

      throw new Error('Preview deployment timed out');
    } finally {
      await request(github + '/installation/token', token, undefined, 'DELETE');
    }
  }
}

export class PreviewStatus {
  constructor(context, github, trigger, pull = context.payload.pull_request) {
    this.context = context;
    this.github = github;
    this.trigger = trigger;
    this.pull = pull;
    this.number = pull?.number;
  }

  comment(status, sha, url) {
    const { repo, runId, serverUrl } = this.context;
    const project = `${serverUrl}/${repo.owner}/${repo.repo}`;
    const logs = `${project}/actions/runs/${runId}`;
    const commit = `[${sha.slice(0, 7)}](${project}/commit/${sha})`;
    const link = url ? `[Visit preview ↗](${url})` : '—';

    return [
      '### Preview deployment',
      '',
      '| Project | Status | Revision | Preview |',
      '| :--- | :--- | :--- | :--- |',
      `| ${repo.repo} | ${status} | ${commit} | ${link} |`,
      '',
      `[Build and deployment logs](${logs}) · Updated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    ].join('\n');
  }

  async update(status, url) {
    const { repo } = this.context;
    const args = { ...repo, issue_number: this.number };
    const marker = '<!-- vahor-preview-status -->';
    const comments = await this.github.paginate(this.github.rest.issues.listComments, args);
    const existing = comments.find(isStatus);
    const { data: current } = await this.github.rest.pulls.get({ ...repo, pull_number: this.number });

    if (current.head.sha !== this.pull.head.sha || current.state !== this.pull.state) return false;

    const body = marker + '\n' + this.comment(status, current.head.sha, url);
    if (existing) await this.github.rest.issues.updateComment({ ...repo, comment_id: existing.id, body });
    else await this.github.rest.issues.createComment({ ...args, body });

    return true;
  }

  async run(digest, ...options) {
    const { repo } = this.context;
    const repository = repo.owner + '/' + repo.repo;
    const pull = this.pull;
    if (pull && pull.head.repo?.full_name !== repository) return;
    if (pull?.state === 'closed') {
      if (!await this.deploy('', ...options)) return;
    } else if (pull && !/^sha256:[a-f0-9]{64}$/.test(digest)) {
      await this.update('🔴 Build failed');
      throw new Error('Missing build digest');
    }

    const api = this.github;
    const comments = await api.paginate(api.rest.issues.listCommentsForRepo, { ...repo, per_page: 100 });
    const waiting = new Map();
    for (const comment of comments) {
      if (!isStatus(comment)) continue;
      const number = Number(comment.issue_url.split('/').pop());
      if (number === this.number && pull?.state === 'open' && /🟢 Ready|Preview ready on the private cluster/.test(comment.body)) {
        return this.deploy(digest, ...options);
      }
      const match = /<!-- preview-image ([a-f0-9]{40}) (sha256:[a-f0-9]{64}) -->/.exec(comment.body);
      if (match) waiting.set(number, match);
    }

    // Only cleanup and periodic retries promote another PR.
    if (waiting.size) {
      const pulls = await api.paginate(api.rest.pulls.list, { ...repo, state: 'open', per_page: 100 });
      for (const candidate of pulls.sort((a, b) => a.number - b.number)) {
        const entry = waiting.get(candidate.number);
        if (!entry || entry[1] !== candidate.head.sha || candidate.head.repo?.full_name !== repository) continue;
        if (pull?.state === 'open') {
          if (candidate.number < this.number) return this.queue(digest);
          break;
        }
        const next = new PreviewStatus(this.context, api, this.trigger, candidate);
        return next.deploy(entry[2], ...options);
      }
    }
    if (pull?.state === 'open') return this.deploy(digest, ...options);
  }

  queue(digest) {
    return this.update('🕓 Queued <!-- preview-image ' + this.pull.head.sha + ' ' + digest + ' -->');
  }

  async deploy(digest, publicBase, healthPath = "/", linkPath = "/") {
    const { repo } = this.context;
    const repository = repo.owner + '/' + repo.repo;

    const pull = this.pull;
    if (pull.head.repo?.full_name !== repository) return;

    const closed = pull.state === 'closed';
    if (pull === this.context.payload.pull_request && !await this.update(closed ? '🟡 Removing' : '🟡 Deploying')) return;

    try {
      const outcome = await this.trigger.deploy({ repository, pr: String(this.number), revision: pull.head.sha, digest: closed ? '' : digest });
      if (closed) return await this.update('⚪ Removed');
      if (outcome === 'queued') {
        await this.queue(digest);
        return;
      }
      if (!publicBase) return await this.update('Preview ready on the private cluster');

      const slug = repo.repo.toLowerCase().replaceAll('.', '-');
      const origin = `https://${slug}-${this.number}.${publicBase}`;
      const url = origin + (linkPath || "/");
      const response = await fetch(origin + (healthPath || "/"), { redirect: 'error', signal: AbortSignal.timeout(15000) });
      if (response.status !== 200) throw new Error('HTTPS verification failed');

      if (await this.update('🟢 Ready', url)) return url;
    } catch {
      await this.update(closed ? '🔴 Cleanup failed' : '🔴 Deployment failed');
      throw new Error('Preview failed. Check the infrastructure workflow.');
    }
  }
}

function isStatus(comment) {
  return comment.user?.login === 'github-actions[bot]' && comment.body?.startsWith('<!-- vahor-preview-status -->');
}
