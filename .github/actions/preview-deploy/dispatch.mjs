import { createSign } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const vault = 'https://eu.infisical.com';
const api = 'https://api.github.com';

async function request(url, token, body, method = body ? 'POST' : 'GET') {
  const response = await fetch(url, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
      ...(url.startsWith(api + '/') ? { 'X-GitHub-Api-Version': '2026-03-10' } : {}),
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
    const { token } = await request(`${api}/app/installations/${installation}/access_tokens`, data + '.' + signature, {
      permissions: { actions: 'write' },
    });

    return token;
  }

  async deploy(inputs) {
    const credentials = await this.credentials();
    const token = await this.installationToken(credentials);
    const actions = `${api}/repos/${credentials.PREVIEW_REPOSITORY}/actions`;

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

        return;
      }

      throw new Error('Preview deployment timed out');
    } finally {
      await request(api + '/installation/token', token, undefined, 'DELETE');
    }
  }
}

export class PreviewStatus {
  constructor(context, github, trigger) {
    this.context = context;
    this.github = github;
    this.trigger = trigger;
  }

  async update(message) {
    const { payload, repo } = this.context;
    const args = { ...repo, issue_number: payload.number };
    const marker = '<!-- vahor-preview-status -->';
    const comments = await this.github.paginate(this.github.rest.issues.listComments, args);
    const existing = comments.find(item => item.user?.login === 'github-actions[bot]' && item.body?.includes(marker));
    const { data: current } = await this.github.rest.pulls.get({ ...repo, pull_number: payload.number });

    if (current.head.sha !== payload.pull_request.head.sha || current.state !== payload.pull_request.state) return false;

    const body = marker + '\n' + message + ' · `' + current.head.sha.slice(0, 7) + '`';
    if (existing) await this.github.rest.issues.updateComment({ ...repo, comment_id: existing.id, body });
    else await this.github.rest.issues.createComment({ ...args, body });

    return true;
  }

  async run(digest, publicBase, healthPath = "/", linkPath = "/") {
    const { payload, repo } = this.context;
    const repository = repo.owner + '/' + repo.repo;
    const pull = payload.pull_request;
    if (pull.head.repo?.full_name !== repository) return;

    const closed = payload.action === 'closed';
    if (!closed && !/^sha256:[a-f0-9]{64}$/.test(digest)) {
      await this.update('Preview build failed');
      throw new Error('Missing build digest');
    }

    if (!await this.update(closed ? 'Removing preview' : 'Deploying preview')) return;

    try {
      await this.trigger.deploy({ repository, pr: String(payload.number), revision: pull.head.sha, digest: closed ? '' : digest });
      if (closed) return await this.update('Preview removed');
      if (!publicBase) return await this.update('Preview ready on the private cluster');

      const slug = repo.repo.toLowerCase().replaceAll('.', '-');
      const origin = `https://${slug}-${payload.number}.${publicBase}`;
      const url = origin + (linkPath || "/");
      const response = await fetch(origin + (healthPath || "/"), { redirect: 'error', signal: AbortSignal.timeout(15000) });
      if (response.status !== 200) throw new Error('HTTPS verification failed');

      if (await this.update(`[Open preview](${url})`)) return url;
    } catch {
      await this.update(closed ? 'Preview cleanup failed' : 'Preview deployment failed');
      throw new Error('Preview failed. Check the infrastructure workflow.');
    }
  }
}
