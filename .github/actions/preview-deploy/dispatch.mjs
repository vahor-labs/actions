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

  async installationToken(credentials, access) {
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const header = encode({ alg: 'RS256', typ: 'JWT' });
    const claims = encode({ iss: credentials.PREVIEW_APP_ID, iat: now - 60, exp: now + 300 });
    const data = header + '.' + claims;
    const signature = createSign('RSA-SHA256').update(data).sign(credentials.PREVIEW_PRIVATE_KEY, 'base64url');

    const installation = credentials.PREVIEW_INSTALLATION_ID;
    const { token } = await request(`${github}/app/installations/${installation}/access_tokens`, data + '.' + signature, {
      repositories: [credentials.PREVIEW_REPOSITORY.split('/')[1]],
      permissions: { actions: access },
    });

    return token;
  }

  async withActions(access, operation) {
    const credentials = await this.credentials();
    const token = await this.installationToken(credentials, access);
    const actions = `${github}/repos/${credentials.PREVIEW_REPOSITORY}/actions`;
    try {
      return await operation((path, body) => request(actions + path, token, body));
    } finally {
      await request(github + '/installation/token', token, undefined, 'DELETE');
    }
  }

  async outcome(api, id) {
    const run = await api('/runs/' + id);
    if (run.path !== '.github/workflows/reconcile-previews.yml' || run.head_branch !== 'main') {
      throw new Error('Unexpected infrastructure workflow');
    }
    if (run.status !== 'completed') return 'pending';
    if (run.conclusion !== 'success') return 'failed';

    const { jobs } = await api('/runs/' + id + '/jobs');
    const marker = jobs.flatMap(job => job.steps || []).find(step => step.name === 'Preview queued');
    if (!marker) throw new Error('Missing preview outcome');
    if (marker.conclusion === 'success') return 'queued';
    if (marker.conclusion === 'skipped') return 'ready';
    throw new Error('Unexpected preview outcome');
  }

  async deploy(inputs, onStarted) {
    return this.withActions('write', async api => {
      const result = await api('/workflows/reconcile-previews.yml/dispatches', { ref: 'main', inputs });
      const id = result.workflow_run_id;
      if (!Number.isSafeInteger(id)) throw new Error('Missing workflow run ID');
      if (onStarted && !await onStarted(id)) return 'pending';

      for (let attempt = 0; attempt < 180; attempt++) {
        await sleep(5000);
        const outcome = await this.outcome(api, id);
        if (outcome !== 'pending') return outcome;
      }
      return 'pending';
    });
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
    if (this.marker && !existing?.body.includes(this.marker)) return false;
    const { data: current } = await this.github.rest.pulls.get({ ...repo, pull_number: this.number });

    if (current.head.sha !== this.pull.head.sha || current.state !== this.pull.state) return false;

    const body = marker + '\n' + this.comment(status, current.head.sha, url);
    if (existing) await this.github.rest.issues.updateComment({ ...repo, comment_id: existing.id, body });
    else await this.github.rest.issues.createComment({ ...args, body });

    return true;
  }

  reportBuildFailure() {
    const { owner, repo } = this.context.repo;
    if (this.pull?.state !== 'open' || this.pull.head.repo?.full_name !== `${owner}/${repo}`) return;
    return this.update('🔴 Build failed');
  }

  async run(digest, ...options) {
    const { repo } = this.context;
    const repository = repo.owner + '/' + repo.repo;
    const pull = this.pull;
    if (pull && pull.head.repo?.full_name !== repository) return;
    if (pull?.state === 'closed') {
      if (!await this.deploy('', ...options)) return;
    } else if (pull && !/^sha256:[a-f0-9]{64}$/.test(digest)) {
      await this.reportBuildFailure();
      throw new Error('Missing build digest');
    }

    const api = this.github;
    const comments = await api.paginate(api.rest.issues.listCommentsForRepo, { ...repo, per_page: 100 });
    const waiting = new Map();
    const deploying = new Map();
    for (const comment of comments) {
      if (!isStatus(comment)) continue;
      const number = Number(comment.issue_url.split('/').pop());
      if (number === this.number && pull?.state === 'open' && /🟢 Ready|Preview ready on the private cluster/.test(comment.body)) {
        return this.deploy(digest, ...options);
      }
      const active = /<!-- preview-deploying ([1-9][0-9]*) ([a-f0-9]{40}) (sha256:[a-f0-9]{64}) -->/.exec(comment.body);
      if (active) deploying.set(number, active);
      const match = /<!-- preview-image ([a-f0-9]{40}) (sha256:[a-f0-9]{64}) -->/.exec(comment.body);
      if (match) waiting.set(number, match);
    }

    // Only cleanup and periodic retries promote another PR.
    if (waiting.size || (!pull && deploying.size)) {
      const pulls = await api.paginate(api.rest.pulls.list, { ...repo, state: 'open', per_page: 100 });
      if (!pull && deploying.size) {
        const pending = pulls.filter(candidate =>
          candidate.state === 'open' &&
          candidate.head.repo?.full_name === repository &&
          deploying.get(candidate.number)?.[2] === candidate.head.sha);
        if (pending.length) await this.sync(pending, deploying, options);
      }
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

  async sync(pulls, deploying, options) {
    // Read existing runs only. Newly queued images become eligible on the next pass.
    await this.trigger.withActions('read', async actions => {
      const errors = [];
      for (const pull of pulls) {
        const [marker, id, , image] = deploying.get(pull.number);
        const status = new PreviewStatus(this.context, this.github, this.trigger, pull);
        status.marker = marker;
        try {
          const outcome = await this.trigger.outcome(actions, id);
          await status.finish(outcome, image, ...options);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Preview status checks failed');
    });
  }

  queue(digest) {
    return this.update('🕓 Queued <!-- preview-image ' + this.pull.head.sha + ' ' + digest + ' -->');
  }

  async deploy(digest, ...options) {
    const { repo } = this.context;
    const repository = repo.owner + '/' + repo.repo;

    const pull = this.pull;
    if (pull.head.repo?.full_name !== repository) return;

    const closed = pull.state === 'closed';
    if (pull === this.context.payload.pull_request && !await this.update(closed ? '🟡 Removing' : '🟡 Deploying')) return;

    const record = async id => {
      const marker = `<!-- preview-deploying ${id} ${pull.head.sha} ${digest} -->`;
      if (!await this.update('🟡 Deploying ' + marker)) return false;
      this.marker = marker;
      return true;
    };

    let outcome;
    try {
      outcome = await this.trigger.deploy({
        repository, pr: String(this.number), revision: pull.head.sha, digest: closed ? '' : digest,
      }, closed ? undefined : record);
    } catch (error) {
      // A failure to read the run does not mean the deployment failed.
      if (!this.marker) await this.update(closed ? '🔴 Cleanup failed' : '🔴 Deployment failed');
      throw error;
    }
    return this.finish(outcome, digest, ...options);
  }

  async finish(outcome, digest, publicBase, healthPath = "/", linkPath = "/") {
    const closed = this.pull.state === 'closed';
    if (outcome === 'pending' && !closed) return;
    if (outcome === 'failed' || (closed && outcome !== 'ready')) {
      await this.update(closed ? '🔴 Cleanup failed' : '🔴 Deployment failed');
      throw new Error('Preview failed. Check the infrastructure workflow.');
    }
    if (closed) return this.update('⚪ Removed');
    if (outcome === 'queued') return this.queue(digest);
    const { repo } = this.context;
    if (!publicBase) return this.update('Preview ready on the private cluster');

    const slug = repo.repo.toLowerCase().replaceAll('.', '-');
    const origin = `https://${slug}-${this.number}.${publicBase}`;
    const url = origin + (linkPath || "/");
    const response = await fetch(origin + (healthPath || "/"), { redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (response.status !== 200) throw new Error('HTTPS verification failed');

    if (await this.update('🟢 Ready', url)) return url;
  }
}

function isStatus(comment) {
  return comment.user?.login === 'github-actions[bot]' && comment.body?.startsWith('<!-- vahor-preview-status -->');
}
