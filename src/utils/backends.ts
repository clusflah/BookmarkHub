import { Setting } from './setting';
import { decryptPayload, encryptPayload, isEncryptedPayload } from './crypto';

// A backend stores one opaque string (the sync payload, possibly encrypted).
// get() returns null when nothing has been stored yet.
export interface SyncBackend {
  readonly name: string;
  get(): Promise<string | null>;
  put(content: string, message: string): Promise<void>;
}

function requireFields(setting: Setting, fields: Array<[string, string]>): void {
  for (const [label, value] of fields) {
    if (!value || !String(value).trim()) throw new Error(`${label} is not configured`);
  }
}

async function ensureOk(resp: Response, what: string): Promise<Response> {
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`${what} failed: HTTP ${resp.status} ${body.slice(0, 200)}`);
  }
  return resp;
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToUtf8(b64: string): string {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// ---------------------------------------------------------------- GitHub Gist
class GistBackend implements SyncBackend {
  readonly name = 'GitHub Gist';
  constructor(private setting: Setting) {}
  private headers() {
    return {
      Authorization: `Bearer ${this.setting.githubToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json;charset=utf-8',
    };
  }
  private validate() {
    requireFields(this.setting, [
      ['GitHub Token', this.setting.githubToken],
      ['Gist ID', this.setting.gistID],
      ['Gist File Name', this.setting.gistFileName],
    ]);
  }
  async get(): Promise<string | null> {
    this.validate();
    const resp = await ensureOk(
      await fetch(`${this.setting.githubURL}/gists/${this.setting.gistID}`, {
        headers: this.headers(),
        cache: 'no-store',
      }),
      'Fetch gist',
    );
    const data = await resp.json();
    const file = data?.files?.[this.setting.gistFileName];
    if (!file) return null;
    if (file.truncated && file.raw_url) {
      const raw = await ensureOk(await fetch(file.raw_url, { cache: 'no-store' }), 'Fetch gist file');
      return raw.text();
    }
    return file.content ?? null;
  }
  async put(content: string, message: string): Promise<void> {
    this.validate();
    await ensureOk(
      await fetch(`${this.setting.githubURL}/gists/${this.setting.gistID}`, {
        method: 'PATCH',
        headers: this.headers(),
        body: JSON.stringify({
          description: message,
          files: { [this.setting.gistFileName]: { content } },
        }),
      }),
      'Update gist',
    );
  }
}

// ------------------------------------------------- GitHub / Gitee repo file
class RepoFileBackend implements SyncBackend {
  readonly name: string;
  constructor(private setting: Setting, private kind: 'github' | 'gitee') {
    this.name = kind === 'github' ? 'GitHub Repository' : 'Gitee Repository';
  }
  private get token() {
    return this.kind === 'github' ? this.setting.githubToken : this.setting.giteeToken;
  }
  private get apiBase() {
    return this.kind === 'github' ? this.setting.githubURL : 'https://gitee.com/api/v5';
  }
  private fileUrl() {
    const path = this.setting.repoPath.split('/').map(encodeURIComponent).join('/');
    return `${this.apiBase}/repos/${encodeURIComponent(this.setting.repoOwner)}/${encodeURIComponent(this.setting.repoName)}/contents/${path}`;
  }
  private headers(): Record<string, string> {
    return this.kind === 'github'
      ? {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json;charset=utf-8',
        }
      : { 'Content-Type': 'application/json;charset=utf-8' };
  }
  private validate() {
    requireFields(this.setting, [
      [`${this.name} Token`, this.token],
      ['Repository Owner', this.setting.repoOwner],
      ['Repository Name', this.setting.repoName],
      ['Repository Path', this.setting.repoPath],
    ]);
  }
  private async fetchFile(): Promise<{ content: string; sha: string } | null> {
    const url = new URL(this.fileUrl());
    if (this.setting.repoBranch) url.searchParams.set('ref', this.setting.repoBranch);
    if (this.kind === 'gitee') url.searchParams.set('access_token', this.token);
    const resp = await fetch(url.toString(), { headers: this.headers(), cache: 'no-store' });
    if (resp.status === 404) return null;
    await ensureOk(resp, `Fetch ${this.name} file`);
    const data = await resp.json();
    if (!data?.content) return null;
    return { content: base64ToUtf8(data.content), sha: data.sha };
  }
  async get(): Promise<string | null> {
    this.validate();
    return (await this.fetchFile())?.content ?? null;
  }
  async put(content: string, message: string): Promise<void> {
    this.validate();
    const existing = await this.fetchFile();
    const body: Record<string, unknown> = {
      message,
      content: utf8ToBase64(content),
      branch: this.setting.repoBranch || undefined,
    };
    if (existing?.sha) body.sha = existing.sha;
    if (this.kind === 'gitee') body.access_token = this.token;
    await ensureOk(
      await fetch(this.fileUrl(), {
        method: existing ? 'PUT' : 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
      }),
      `Update ${this.name} file`,
    );
  }
}

// ------------------------------------------------------------------- GitLab
class GitLabBackend implements SyncBackend {
  readonly name = 'GitLab Repository';
  constructor(private setting: Setting) {}
  private fileUrl() {
    const base = this.setting.gitlabURL.replace(/\/$/, '');
    const project = encodeURIComponent(this.setting.gitlabProject);
    const path = encodeURIComponent(this.setting.gitlabPath);
    return `${base}/api/v4/projects/${project}/repository/files/${path}`;
  }
  private headers() {
    return {
      'PRIVATE-TOKEN': this.setting.gitlabToken,
      'Content-Type': 'application/json;charset=utf-8',
    };
  }
  private validate() {
    requireFields(this.setting, [
      ['GitLab Token', this.setting.gitlabToken],
      ['GitLab Project', this.setting.gitlabProject],
      ['GitLab Path', this.setting.gitlabPath],
    ]);
  }
  async get(): Promise<string | null> {
    this.validate();
    const url = `${this.fileUrl()}?ref=${encodeURIComponent(this.setting.gitlabBranch || 'main')}`;
    const resp = await fetch(url, { headers: this.headers(), cache: 'no-store' });
    if (resp.status === 404) return null;
    await ensureOk(resp, 'Fetch GitLab file');
    const data = await resp.json();
    return data?.content ? base64ToUtf8(data.content) : null;
  }
  async put(content: string, message: string): Promise<void> {
    this.validate();
    const exists = (await this.get()) !== null;
    await ensureOk(
      await fetch(this.fileUrl(), {
        method: exists ? 'PUT' : 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          branch: this.setting.gitlabBranch || 'main',
          content,
          commit_message: message,
        }),
      }),
      'Update GitLab file',
    );
  }
}

// ------------------------------------------------------------------- WebDAV
class WebDavBackend implements SyncBackend {
  readonly name = 'WebDAV';
  constructor(private setting: Setting) {}
  private headers(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.setting.webdavUsername) {
      headers.Authorization =
        'Basic ' + btoa(`${this.setting.webdavUsername}:${this.setting.webdavPassword}`);
    }
    return headers;
  }
  private validate() {
    requireFields(this.setting, [['WebDAV URL', this.setting.webdavURL]]);
  }
  async get(): Promise<string | null> {
    this.validate();
    const resp = await fetch(this.setting.webdavURL, {
      headers: this.headers(),
      cache: 'no-store',
    });
    if (resp.status === 404) return null;
    await ensureOk(resp, 'Fetch WebDAV file');
    return resp.text();
  }
  async put(content: string): Promise<void> {
    this.validate();
    // Best effort: create parent collections (Synology/Nextcloud return
    // 405 when the collection already exists, which is fine).
    try {
      const url = new URL(this.setting.webdavURL);
      const parts = url.pathname.split('/').filter(Boolean);
      let current = '';
      for (const part of parts.slice(0, -1)) {
        current += '/' + part;
        await fetch(url.origin + current, { method: 'MKCOL', headers: this.headers() });
      }
    } catch {
      /* parent creation is best-effort; the PUT below reports real errors */
    }
    await ensureOk(
      await fetch(this.setting.webdavURL, {
        method: 'PUT',
        headers: { ...this.headers(), 'Content-Type': 'application/json;charset=utf-8' },
        body: content,
      }),
      'Upload WebDAV file',
    );
  }
}

// ------------------------------------------------------------ S3-compatible
class S3Backend implements SyncBackend {
  readonly name = 'S3';
  constructor(private setting: Setting) {}
  private validate() {
    requireFields(this.setting, [
      ['S3 Endpoint', this.setting.s3Endpoint],
      ['S3 Bucket', this.setting.s3Bucket],
      ['S3 Access Key', this.setting.s3AccessKey],
      ['S3 Secret Key', this.setting.s3SecretKey],
    ]);
  }
  private objectUrl(): URL {
    const endpoint = this.setting.s3Endpoint.replace(/\/$/, '');
    const key = this.setting.s3Key.split('/').map(encodeURIComponent).join('/');
    return new URL(`${endpoint}/${encodeURIComponent(this.setting.s3Bucket)}/${key}`);
  }
  private async signedFetch(method: 'GET' | 'PUT', body?: string): Promise<Response> {
    const url = this.objectUrl();
    const region = this.setting.s3Region || 'auto';
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = await sha256Hex(body ?? '');

    const canonicalHeaders =
      `host:${url.host}\n` +
      `x-amz-content-sha256:${payloadHash}\n` +
      `x-amz-date:${amzDate}\n`;
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = [
      method,
      url.pathname,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');

    let key: ArrayBuffer | Uint8Array = new TextEncoder().encode('AWS4' + this.setting.s3SecretKey);
    for (const part of [dateStamp, region, 's3', 'aws4_request']) {
      key = await hmac(key, part);
    }
    const signature = toHex(new Uint8Array(await hmac(key, stringToSign)));
    const authorization =
      `AWS4-HMAC-SHA256 Credential=${this.setting.s3AccessKey}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return fetch(url.toString(), {
      method,
      headers: {
        Authorization: authorization,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
        ...(body !== undefined ? { 'Content-Type': 'application/json;charset=utf-8' } : {}),
      },
      body,
      cache: 'no-store',
    });
  }
  async get(): Promise<string | null> {
    this.validate();
    const resp = await this.signedFetch('GET');
    if (resp.status === 404) return null;
    await ensureOk(resp, 'Fetch S3 object');
    return resp.text();
  }
  async put(content: string): Promise<void> {
    this.validate();
    await ensureOk(await this.signedFetch('PUT', content), 'Upload S3 object');
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return toHex(new Uint8Array(digest));
}

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(data));
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------------------ factory
export function createBackend(setting: Setting): SyncBackend {
  switch (setting.backendType) {
    case 'github':
      return new RepoFileBackend(setting, 'github');
    case 'gitee':
      return new RepoFileBackend(setting, 'gitee');
    case 'gitlab':
      return new GitLabBackend(setting);
    case 'webdav':
      return new WebDavBackend(setting);
    case 's3':
      return new S3Backend(setting);
    case 'gist':
    default:
      return new GistBackend(setting);
  }
}

/** Backend wrapper that transparently encrypts/decrypts the payload. */
export class EncryptedBackend implements SyncBackend {
  readonly name: string;
  constructor(private inner: SyncBackend, private setting: Setting) {
    this.name = inner.name;
  }
  async get(): Promise<string | null> {
    const content = await this.inner.get();
    if (content === null) return null;
    if (isEncryptedPayload(content)) {
      return decryptPayload(content, this.setting.encryptPassword);
    }
    return content;
  }
  async put(content: string, message: string): Promise<void> {
    const payload =
      this.setting.encryptEnabled && this.setting.encryptPassword
        ? await encryptPayload(content, this.setting.encryptPassword)
        : content;
    return this.inner.put(payload, message);
  }
}

export function createConfiguredBackend(setting: Setting): SyncBackend {
  return new EncryptedBackend(createBackend(setting), setting);
}
