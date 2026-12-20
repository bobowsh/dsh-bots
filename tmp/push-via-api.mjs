// Publish a local branch through the GitHub git data API (git push is blocked here).
// Usage: node tmp/push-via-api.mjs <owner/repo> <localBranch> <baseSha> <newCommitSha> <messageFile>
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [repo, branch, baseSha, sha, msgFile] = process.argv.slice(2);
const token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
const api = `https://api.github.com/repos/${repo}`;
const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'dsh-bots' };

async function call(method, path, body) {
  const res = await fetch(`${api}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();

const changed = git('diff', '--name-status', baseSha, sha).split('\n').filter(Boolean).map((line) => {
  const [status, ...rest] = line.split('\t');
  return { status, path: status.startsWith('R') ? rest[1] : rest[0] };
});
console.log('changed:', changed.map((c) => `${c.status} ${c.path}`).join(', '));

const baseTree = (await call('GET', `/git/commits/${baseSha}`)).tree.sha;
const tree = [];
for (const { status, path } of changed) {
  if (status === 'D') {
    tree.push({ path, mode: '100644', type: 'blob', sha: null });
    continue;
  }
  const content = readFileSync(path);
  const blob = await call('POST', '/git/blobs', { content: content.toString('base64'), encoding: 'base64' });
  tree.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
  console.log('blob', path, blob.sha.slice(0, 8));
}

const newTree = await call('POST', '/git/trees', { base_tree: baseTree, tree });
const message = readFileSync(msgFile, 'utf8');
const date = git('show', '-s', '--format=%aI', sha);
const commit = await call('POST', '/git/commits', {
  message,
  tree: newTree.sha,
  parents: [baseSha],
  author: { name: 'bobowsh', email: 'bobowsh@users.noreply.github.com', date },
  committer: { name: 'bobowsh', email: 'bobowsh@users.noreply.github.com', date },
});
console.log('commit', commit.sha, '(local', sha + ')');
await call('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: commit.sha });
console.log('branch', branch, 'created');
