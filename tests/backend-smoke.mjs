// Backend smoke tests against a local mock HTTP server.
// Covers WebDAV, GitHub repository file, S3 SigV4 signing, and the
// encryption wrapper. No real accounts or network access needed.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Compile inside the repo so node_modules resolution works for imports.
const outDir = mkdtempSync(join(root, '.test-tmp-'));
try {
  execFileSync(
    process.execPath,
    [
      join(root, 'node_modules/typescript/bin/tsc'),
      join(root, 'src/utils/backends.ts'),
      '--outDir', outDir,
      '--module', 'commonjs',
      '--target', 'es2022',
      '--moduleResolution', 'node',
      '--skipLibCheck',
      '--esModuleInterop',
    ],
    { stdio: 'inherit' },
  );

  // Repo package.json is type:module; compiled output is CommonJS.
  writeFileSync(join(outDir, 'package.json'), '{"type":"commonjs"}');
  const require = createRequire(import.meta.url);
  const { createBackend, createConfiguredBackend } = require(join(outDir, 'backends.js'));

  const store = new Map();
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const key = `${req.method} ${req.url.split('?')[0]}`;

      if (req.method === 'MKCOL') { res.writeHead(405).end(); return; }

      // GitHub contents API
      if (req.url.startsWith('/repos/')) {
        if (req.method === 'GET') {
          const existing = store.get('github-file');
          if (!existing) { res.writeHead(404).end('{}'); return; }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            content: Buffer.from(existing).toString('base64'),
            sha: 'abc123',
          }));
          return;
        }
        const parsed = JSON.parse(body);
        store.set('github-file', Buffer.from(parsed.content, 'base64').toString('utf8'));
        store.set('github-message', parsed.message);
        store.set('github-sha', parsed.sha ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
        return;
      }

      // WebDAV + S3: plain object store keyed by path
      if (req.method === 'GET') {
        const existing = store.get(req.url);
        if (existing === undefined) { res.writeHead(404).end(); return; }
        res.writeHead(200).end(existing);
        return;
      }
      if (req.method === 'PUT') {
        store.set(req.url, body);
        res.writeHead(201).end();
        return;
      }
      res.writeHead(400).end(key);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  let passed = 0;
  const check = async (name, fn) => { await fn(); passed++; console.log(`ok - ${name}`); };

  try {
    await check('WebDAV get/put round-trip with basic auth', async () => {
      const backend = createBackend({
        backendType: 'webdav',
        webdavURL: `${base}/dav/BookmarkHub.json`,
        webdavUsername: 'sorin',
        webdavPassword: 'secret',
      });
      assert.equal(await backend.get(), null);
      await backend.put('{"bookmarks":[]}', 'msg');
      assert.equal(await backend.get(), '{"bookmarks":[]}');
      const put = seen.find((r) => r.method === 'PUT' && r.url === '/dav/BookmarkHub.json');
      assert.equal(put.headers.authorization, 'Basic ' + Buffer.from('sorin:secret').toString('base64'));
    });

    await check('GitHub repo file create then update with sha + commit message', async () => {
      const backend = createBackend({
        backendType: 'github',
        githubURL: base,
        githubToken: 'token',
        repoOwner: 'me',
        repoName: 'bookmarks',
        repoBranch: 'main',
        repoPath: 'BookmarkHub.json',
      });
      assert.equal(await backend.get(), null);
      await backend.put('first', 'BookmarkHub sync: 1 bookmarks');
      assert.equal(store.get('github-file'), 'first');
      assert.match(store.get('github-message'), /BookmarkHub sync/);
      await backend.put('second', 'BookmarkHub sync: 2 bookmarks');
      assert.equal(store.get('github-file'), 'second');
      assert.equal(store.get('github-sha'), 'abc123');
      assert.equal(await backend.get(), 'second');
    });

    await check('S3 SigV4 signed get/put round-trip', async () => {
      const backend = createBackend({
        backendType: 's3',
        s3Endpoint: base,
        s3Region: 'auto',
        s3Bucket: 'my-bucket',
        s3Key: 'BookmarkHub.json',
        s3AccessKey: 'AKIDEXAMPLE',
        s3SecretKey: 'secret-key',
      });
      assert.equal(await backend.get(), null);
      await backend.put('s3-payload', 'msg');
      assert.equal(await backend.get(), 's3-payload');
      const put = seen.find((r) => r.method === 'PUT' && r.url === '/my-bucket/BookmarkHub.json');
      assert.match(put.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    });

    await check('encryption wrapper stores envelope, reads back plain', async () => {
      const backend = createConfiguredBackend({
        backendType: 'webdav',
        webdavURL: `${base}/dav/encrypted.json`,
        webdavUsername: '',
        webdavPassword: '',
        encryptEnabled: true,
        encryptPassword: 'pw-123456',
      });
      await backend.put('{"bookmarks":[{"title":"x","url":"https://x.example"}]}', 'msg');
      const stored = store.get('/dav/encrypted.json');
      assert.ok(stored.includes('BookmarkHubEncrypted'));
      assert.ok(!stored.includes('x.example'));
      assert.equal(await backend.get(), '{"bookmarks":[{"title":"x","url":"https://x.example"}]}');
    });
  } finally {
    server.close();
  }

  console.log(`\n${passed} backend tests passed`);
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
