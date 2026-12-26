// Unit tests for the pure sync logic (merge + crypto).
// Compiles the TypeScript utils to a temp dir with the project's tsc,
// then runs assertions against the compiled output. No browser needed.
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = mkdtempSync(join(tmpdir(), 'bookmarkhub-test-'));
execFileSync(
  process.execPath,
  [
    join(root, 'node_modules/typescript/bin/tsc'),
    join(root, 'src/utils/merge.ts'),
    join(root, 'src/utils/crypto.ts'),
    '--outDir', outDir,
    '--module', 'commonjs',
    '--target', 'es2022',
    '--moduleResolution', 'node',
    '--skipLibCheck',
  ],
  { stdio: 'inherit' },
);

const require = createRequire(import.meta.url);
const { mergeTrees, countBookmarks, exceedsDeleteThreshold, treeEquals } = require(join(outDir, 'merge.js'));
const { encryptPayload, decryptPayload, isEncryptedPayload } = require(join(outDir, 'crypto.js'));

const bm = (title, url) => ({ title, url });
const folder = (title, children) => ({ title, children });
const rootFolder = (children) => [folder('ToolbarFolder', children)];

let passed = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`ok - ${name}`); });
}

await check('first sync (no base) is a union, nothing deleted', () => {
  const local = rootFolder([bm('A', 'https://a.example')]);
  const remote = rootFolder([bm('B', 'https://b.example')]);
  const merged = mergeTrees(local, remote, null);
  assert.equal(countBookmarks(merged), 2);
});

await check('local addition and remote addition both survive', () => {
  const base = rootFolder([bm('A', 'https://a.example')]);
  const local = rootFolder([bm('A', 'https://a.example'), bm('L', 'https://l.example')]);
  const remote = rootFolder([bm('A', 'https://a.example'), bm('R', 'https://r.example')]);
  assert.equal(countBookmarks(mergeTrees(local, remote, base)), 3);
});

await check('remote deletion propagates when local unchanged', () => {
  const base = rootFolder([bm('A', 'https://a.example'), bm('B', 'https://b.example')]);
  const local = rootFolder([bm('A', 'https://a.example'), bm('B', 'https://b.example')]);
  const remote = rootFolder([bm('A', 'https://a.example')]);
  const merged = mergeTrees(local, remote, base);
  assert.equal(countBookmarks(merged), 1);
  assert.equal(merged[0].children[0].title, 'A');
});

await check('local deletion propagates when remote unchanged', () => {
  const base = rootFolder([bm('A', 'https://a.example'), bm('B', 'https://b.example')]);
  const local = rootFolder([bm('B', 'https://b.example')]);
  const remote = rootFolder([bm('A', 'https://a.example'), bm('B', 'https://b.example')]);
  assert.equal(countBookmarks(mergeTrees(local, remote, base)), 1);
});

await check('edit beats delete (remote rename vs local delete)', () => {
  const base = rootFolder([bm('A', 'https://a.example')]);
  const local = rootFolder([]);
  const remote = rootFolder([bm('A renamed', 'https://a.example')]);
  const merged = mergeTrees(local, remote, base);
  assert.equal(countBookmarks(merged), 1);
  assert.equal(merged[0].children[0].title, 'A renamed');
});

await check('rename on one side is kept, not duplicated', () => {
  const base = rootFolder([bm('A', 'https://a.example')]);
  const local = rootFolder([bm('A local', 'https://a.example')]);
  const remote = rootFolder([bm('A', 'https://a.example')]);
  const merged = mergeTrees(local, remote, base);
  assert.equal(countBookmarks(merged), 1);
  assert.equal(merged[0].children[0].title, 'A local');
});

await check('nested folders merge recursively', () => {
  const base = rootFolder([folder('Dev', [bm('A', 'https://a.example')])]);
  const local = rootFolder([folder('Dev', [bm('A', 'https://a.example'), bm('L', 'https://l.example')])]);
  const remote = rootFolder([folder('Dev', [bm('A', 'https://a.example'), bm('R', 'https://r.example')])]);
  assert.equal(countBookmarks(mergeTrees(local, remote, base)), 3);
});

await check('duplicate URLs in same folder are preserved', () => {
  const base = rootFolder([bm('A', 'https://a.example'), bm('A copy', 'https://a.example')]);
  const merged = mergeTrees(base, base, base);
  assert.equal(countBookmarks(merged), 2);
});

await check('identical trees merge to themselves', () => {
  const tree = rootFolder([folder('Dev', [bm('A', 'https://a.example')]), bm('B', 'https://b.example')]);
  assert.ok(treeEquals(mergeTrees(tree, tree, tree), tree));
});

await check('delete threshold', () => {
  assert.equal(exceedsDeleteThreshold(100, 60, 30), true);
  assert.equal(exceedsDeleteThreshold(100, 80, 30), false);
  assert.equal(exceedsDeleteThreshold(100, 0, 0), false); // disabled
  assert.equal(exceedsDeleteThreshold(0, 0, 30), false);
  assert.equal(exceedsDeleteThreshold(10, 20, 30), false); // growth
});

await check('encryption round-trip', async () => {
  const plain = JSON.stringify({ bookmarks: [{ title: '秘密', url: 'https://example.com' }] });
  const encrypted = await encryptPayload(plain, 'correct horse battery staple');
  assert.ok(isEncryptedPayload(encrypted));
  assert.ok(!encrypted.includes('example.com'));
  assert.equal(await decryptPayload(encrypted, 'correct horse battery staple'), plain);
});

await check('wrong password fails decryption', async () => {
  const encrypted = await encryptPayload('hello', 'right-password');
  await assert.rejects(() => decryptPayload(encrypted, 'wrong-password'));
});

await check('plain payload passes through decrypt unchanged', async () => {
  assert.equal(isEncryptedPayload('{"bookmarks":[]}'), false);
  assert.equal(await decryptPayload('{"bookmarks":[]}', ''), '{"bookmarks":[]}');
});

console.log(`\n${passed} tests passed`);
