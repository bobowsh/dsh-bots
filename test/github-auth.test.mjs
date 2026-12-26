import test from 'node:test';
import assert from 'node:assert/strict';
import { createGithubAuth, ghCandidates, redactSecrets, GithubAuthError } from '../lib/github-auth.mjs';

const WIN_GH = 'C:\\Program Files\\GitHub CLI\\gh.exe';

/** A gh stand-in: records every call and answers through `onCall`. */
function fakeGh(onCall) {
  const calls = [];
  const execFile = (file, args, opts, cb) => {
    calls.push({ file, args: [...args], opts });
    onCall({ file, args, opts, cb });
  };
  return { calls, execFile };
}

const failingExists = () => false;

test('github-auth: GITHUB_TOKEN in the server environment is used for github.com without any app or gh call', async () => {
  const gh = fakeGh(() => assert.fail('gh must not be called when an env token exists'));
  const auth = createGithubAuth({ env: { GITHUB_TOKEN: 'ghp_env_secret' }, platform: 'win32', existsSync: failingExists, execFile: gh.execFile });
  const source = await auth.sourceFor('acme/site');
  assert.deepEqual(source, { repo: 'acme/site', token: 'ghp_env_secret', apiBase: 'https://api.github.com/', source: 'env' });
  assert.equal(gh.calls.length, 0);
  const resolved = await auth.resolve('acme/site');
  assert.equal(resolved.ok, true);
  assert.equal(resolved.source.token, 'ghp_env_secret');
});

test('github-auth: GH_TOKEN is the fallback, and GITHUB_TOKEN wins when both are set', async () => {
  const gh = fakeGh(() => assert.fail('gh must not be called'));
  const ghOnly = createGithubAuth({ env: { GH_TOKEN: 'ghp_fallback' }, existsSync: failingExists, execFile: gh.execFile });
  assert.equal((await ghOnly.sourceFor('acme/site')).token, 'ghp_fallback');
  const both = createGithubAuth({ env: { GITHUB_TOKEN: 'ghp_first', GH_TOKEN: 'ghp_second' }, existsSync: failingExists, execFile: gh.execFile });
  assert.equal((await both.sourceFor('acme/site')).token, 'ghp_first');
});

test('github-auth: an env token is never sent to another host named by projects.repo', async () => {
  const gh = fakeGh(({ cb }) => cb(Object.assign(new Error('not found'), { code: 'ENOENT' })));
  const auth = createGithubAuth({ env: { GITHUB_TOKEN: 'ghp_env_secret', PATH: '' }, platform: 'win32', existsSync: () => false, execFile: gh.execFile });
  const result = await auth.resolve('evil.example.com/o/r');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'gh-missing');
  assert.equal(gh.calls.length, 0, 'the env token is not even attempted for another host');
  assert.equal(JSON.stringify(result).includes('ghp_env_secret'), false);
});

test('github-auth: finds gh outside PATH at the default Windows install folder', async () => {
  const gh = fakeGh(({ cb }) => cb(null, 'gho_gh_cli_secret\n', ''));
  const auth = createGithubAuth({
    env: { PATH: 'D:\\LinkBots\\runtime; C:\\Windows\\System32' },
    platform: 'win32',
    home: 'C:\\Users\\tester',
    existsSync: (p) => p === WIN_GH,
    execFile: gh.execFile,
  });
  assert.equal(auth.findGh(), WIN_GH);
  const source = await auth.sourceFor('acme/site');
  assert.deepEqual(source, { repo: 'acme/site', token: 'gho_gh_cli_secret', apiBase: 'https://api.github.com/', source: 'gh' });
  assert.equal(gh.calls[0].file, WIN_GH);
  assert.deepEqual(gh.calls[0].args, ['auth', 'token', '--hostname', 'github.com']);
  assert.equal(gh.calls[0].opts.env.GH_PROMPT_DISABLED, '1', 'gh must never wait for interactive input');
});

test('github-auth: ghCandidates checks PATH first, then common Windows and Unix folders', () => {
  const win = ghCandidates({ env: { PATH: 'D:\\tools', ProgramFiles: 'C:\\PF', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', USERPROFILE: 'C:\\Users\\u' }, platform: 'win32', home: 'C:\\Users\\u' });
  assert.equal(win[0], 'D:\\tools\\gh.exe');
  assert.ok(win.includes('C:\\PF\\GitHub CLI\\gh.exe'));
  assert.ok(win.includes('C:\\Users\\u\\AppData\\Local\\GitHub CLI\\gh.exe'));
  assert.ok(win.includes('C:\\Program Files\\GitHub CLI\\gh.exe'));
  assert.equal(win.some((p) => /\.(cmd|bat)$/i.test(p)), false, 'batch shims are not spawned without a shell');
  const nix = ghCandidates({ env: { PATH: '/usr/local/bin:/usr/bin' }, platform: 'linux', home: '/home/u' });
  assert.equal(nix[0], '/usr/local/bin/gh');
  assert.ok(nix.includes('/opt/homebrew/bin/gh'));
});

test('github-auth: gh login for the project host is used, cached, refreshed after the TTL, and clear() drops it', async () => {
  let clock = 1_000;
  let n = 0;
  const gh = fakeGh(({ cb }) => cb(null, `gho_token_${++n}\n`, ''));
  const auth = createGithubAuth({
    env: { PATH: '' },
    platform: 'win32',
    existsSync: (p) => p === WIN_GH,
    execFile: gh.execFile,
    now: () => clock,
    tokenTtlMs: 1_000,
    failureTtlMs: 100,
  });
  assert.equal((await auth.sourceFor('acme/site')).token, 'gho_token_1');
  assert.equal((await auth.sourceFor('acme/site')).token, 'gho_token_1', 'cached within the TTL');
  assert.equal(gh.calls.length, 1);
  clock += 1_001;
  assert.equal((await auth.sourceFor('acme/site')).token, 'gho_token_2', 'refreshed after the TTL');
  assert.equal(gh.calls.length, 2);
  auth.clear();
  assert.equal((await auth.sourceFor('acme/site')).token, 'gho_token_3');
  assert.equal(gh.calls.length, 3);
});

test('github-auth: gh not logged in is no-token with an actionable message and no secret leaked', async () => {
  const gh = fakeGh(({ cb }) => {
    const err = Object.assign(new Error('exit 1'), { code: 1 });
    cb(err, '', 'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n');
  });
  const auth = createGithubAuth({ env: { PATH: '' }, platform: 'win32', existsSync: (p) => p === WIN_GH, execFile: gh.execFile });
  const result = await auth.resolve('acme/site');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-token');
  assert.match(result.message, /Not logged in to GitHub for github\.com/);
  assert.match(result.message, /gh auth login/);
  assert.match(result.message, /GITHUB_TOKEN/);
  assert.equal(result.message.includes('gh auth login'.repeat(3)), false, 'stderr is not dumped verbatim');
});

test('github-auth: gh missing is gh-missing, and says how to fix it', async () => {
  const gh = fakeGh(() => assert.fail('nothing to run'));
  const auth = createGithubAuth({ env: { PATH: '' }, platform: 'win32', existsSync: () => false, execFile: gh.execFile });
  const result = await auth.resolve('acme/site');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'gh-missing');
  assert.match(result.message, /GitHub CLI \(gh\) was not found/);
  assert.match(result.message, /GITHUB_TOKEN \/ GH_TOKEN/);
});

test('github-auth: gh disappearing between lookup and spawn is gh-missing too', async () => {
  const gh = fakeGh(({ cb }) => cb(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })));
  const auth = createGithubAuth({ env: { PATH: '' }, platform: 'win32', existsSync: (p) => p === WIN_GH, execFile: gh.execFile });
  const result = await auth.resolve('acme/site');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'gh-missing');
});

test('github-auth: other gh failures are gh-failed with redacted detail; a timeout is named', async () => {
  const leaky = fakeGh(({ cb }) => cb(Object.assign(new Error('exit 1'), { code: 1 }), '', 'HTTP 500: upstream said gho_abcdefghijklmnopqrstuvwxyz0123456789 failed'));
  const auth = createGithubAuth({ env: { PATH: '' }, platform: 'win32', existsSync: (p) => p === WIN_GH, execFile: leaky.execFile });
  const result = await auth.resolve('acme/site');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'gh-failed');
  assert.match(result.message, /HTTP 500/);
  assert.equal(result.message.includes('gho_abcdefghijklmnopqrstuvwxyz0123456789'), false, 'a token-like string in stderr is redacted');
  assert.equal(redactSecrets('x gho_abcdefghijk y github_pat_11ABCDEF_ZZZ z'), 'x <redacted> y <redacted> z');

  const slow = fakeGh(({ cb }) => cb(Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' })));
  const auth2 = createGithubAuth({ env: { PATH: '' }, platform: 'win32', existsSync: (p) => p === WIN_GH, execFile: slow.execFile });
  const timedOut = await auth2.resolve('acme/site');
  assert.equal(timedOut.reason, 'gh-failed');
  assert.match(timedOut.message, /timed out/);
});

test('github-auth: an empty token from gh is no-token; failures are briefly cached so panel polling does not spawn gh each time', async () => {
  let clock = 1_000;
  let calls = 0;
  const empty = fakeGh(({ cb }) => { calls += 1; cb(null, '  \n', ''); });
  const auth = createGithubAuth({ env: { PATH: '' }, platform: 'win32', existsSync: (p) => p === WIN_GH, execFile: empty.execFile, now: () => clock, failureTtlMs: 5_000 });
  assert.equal((await auth.resolve('acme/site')).reason, 'no-token');
  assert.equal((await auth.resolve('acme/site')).reason, 'no-token');
  assert.equal(calls, 1, 'the failure is cached for the failure TTL');
  clock += 5_001;
  await auth.resolve('acme/site');
  assert.equal(calls, 2, 'after the failure TTL it tries again');
});

test('github-auth: a source error is a GithubAuthError carrying a code; resolve without a repo is no-repo', async () => {
  const gh = fakeGh(({ cb }) => cb(Object.assign(new Error('exit 1'), { code: 1 }), '', 'not logged in'));
  const auth = createGithubAuth({ env: { PATH: '' }, platform: 'win32', existsSync: (p) => p === WIN_GH, execFile: gh.execFile });
  await assert.rejects(() => auth.sourceFor('acme/site'), (error) => error instanceof GithubAuthError && error.code === 'no-token');
  assert.equal(await auth.sourceFor(''), null);
  assert.deepEqual(await auth.resolve(''), { ok: false, reason: 'no-repo', message: 'the project has no repository' });
});

test('github-auth: an enterprise host asks gh for that host and uses its API base', async () => {
  const gh = fakeGh(({ cb }) => cb(null, 'gho_enterprise_token\n', ''));
  const auth = createGithubAuth({ env: { GITHUB_TOKEN: 'ghp_env_secret', PATH: '' }, platform: 'win32', existsSync: (p) => p === WIN_GH, execFile: gh.execFile });
  const source = await auth.sourceFor('ghe.example.com/acme/site');
  assert.deepEqual(source, { repo: 'ghe.example.com/acme/site', token: 'gho_enterprise_token', apiBase: 'https://ghe.example.com/api/v3/', source: 'gh' });
  assert.deepEqual(gh.calls[0].args, ['auth', 'token', '--hostname', 'ghe.example.com']);
});

test('github-auth: a github.com address is canonicalised to owner/repo and uses the github.com API base', async () => {
  const auth = createGithubAuth({ env: { GITHUB_TOKEN: 'ghp_env_secret' }, existsSync: failingExists, execFile: () => assert.fail('no gh needed') });
  for (const input of ['github.com/acme/site', 'https://github.com/acme/site', 'git@github.com:acme/site.git']) {
    const source = await auth.sourceFor(input);
    assert.deepEqual(source, { repo: 'acme/site', token: 'ghp_env_secret', apiBase: 'https://api.github.com/', source: 'env' }, input);
  }
});
