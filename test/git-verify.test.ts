import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyCommits } from '../src/git-verify.ts';
import { gitTemplate } from './git-template.ts';
import { createTempDir, git, installFakeGh, setEnv } from './test-env.ts';

const signed = gitTemplate(repo => {
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'maintenance.auto', 'false');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.test');
  git(repo, 'commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', 'base');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const key = join(repo, 'signing');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  writeFileSync(join(repo, 'allowed'), 'test@example.test ' + readFileSync(key + '.pub', 'utf8'));
  git(repo, 'config', 'gpg.format', 'ssh');
  git(repo, 'config', 'user.signingkey', key);
  git(repo, 'config', 'gpg.ssh.allowedSignersFile', join(repo, 'allowed'));
  git(repo, 'commit', '-qS', '--allow-empty', '-m', 'change');
}, ['.git/config']);

function fixture(t: TestContext) {
  setEnv(t, 'GIT_CONFIG_GLOBAL', '/dev/null');
  for (const field of ['AUTHOR_NAME', 'AUTHOR_EMAIL', 'COMMITTER_NAME', 'COMMITTER_EMAIL']) setEnv(t, 'GIT_' + field, undefined);
  const repo = createTempDir(t);
  signed(repo);
  return repo;
}

test('a signed tip cannot hide a reworded unsigned outgoing commit', async t => {
  const repo = fixture(t);
  git(repo, 'commit', '--amend', '--allow-empty', '--no-gpg-sign', '-qm', 'reworded');
  const unsigned = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'commit', '-qS', '--allow-empty', '-m', 'tip');
  await assert.rejects(verifyCommits(repo, 'origin/main'), new RegExp(unsigned + '.*signature'));
});

for (const role of ['author', 'committer']) test(`reject a signed outgoing commit with the wrong ${role}`, async t => {
  const repo = fixture(t);
  setEnv(t, 'GIT_' + role.toUpperCase() + '_EMAIL', 'wrong@example.test');
  git(repo, 'commit', '-qS', '--allow-empty', '-m', 'wrong identity');
  await assert.rejects(verifyCommits(repo, 'origin/main'), new RegExp(role));
});

test('GitHub must verify the same commit that passed local SSH verification', async t => {
  const repo = fixture(t), head = git(repo, 'rev-parse', 'HEAD');
  installFakeGh(t, repo, `#!/bin/sh
[ "$*" = "api repos/fixture/repo/commits/${head}" ] || exit 2
cat "${repo}/response"
`);
  const verify = () => verifyCommits(repo, 'origin/main', 'fixture/repo');
  const reply = (verified: boolean) => writeFileSync(join(repo, 'response'), JSON.stringify({ sha: head, commit: { verification: { verified, reason: verified ? 'valid' : 'unknown_key' } } }));
  reply(false);
  await assert.rejects(verify(), /GitHub.*unknown_key/);
  reply(true);
  assert.deepEqual(await verify(), [head]);
});
