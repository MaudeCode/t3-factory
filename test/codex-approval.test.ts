import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZodError } from 'zod';
import { codexApprovalCommand, codexReactionApproval, type PrReaction, type ReviewProof } from '../src/codex-approval.ts';

test('approval commands preserve a leading dot and reject invalid repository paths', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-approval-')), file = join(dir, 'proof.json');
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
  const head = 'a'.repeat(40), repository = 'MaudeCode/.github';
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
case "$1 $2" in
  "api repos/${repository}/pulls/13") echo '{"state":"open","head":{"sha":"${head}"}}' ;;
  "api repos/${repository}/issues/13/reactions?per_page=100") echo '[[]]' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  process.env.PATH = dir;
  for (const mode of ['approval-record', 'approval-check'] as const) {
    for (const invalid of ['owner/..', 'owner/.', 'owner/a/b', 'owner/', '.owner/repo', 'owner/a?b', 'owner/a%2fb']) {
      await assert.rejects(codexApprovalCommand(mode, invalid, '13', file), ZodError, invalid);
    }
  }
  assert.partialDeepStrictEqual(await codexApprovalCommand('approval-record', repository, '13', file), { recorded: true, head });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).repository, repository);
  assert.deepEqual(await codexApprovalCommand('approval-check', repository, '13', file), {
    approved: false, head, reason: 'No fresh Codex PR-body thumbs-up for the recorded head',
  });
});

test('only a fresh Codex PR-body thumbs-up can approve the recorded head', () => {
  const proof: ReviewProof = { repository: 'fixture/repo', number: 1, head: 'a'.repeat(40), observedAt: '2026-09-12T02:00:00.000Z', existingReactionIds: [1] };
  const reaction: PrReaction = { id: 2, content: '+1', created_at: '2026-09-12T02:01:00Z', user: { id: 199175422, login: 'chatgpt-codex-connector[bot]' } };
  assert.equal(codexReactionApproval(proof, proof.head, [reaction]).approved, true);
  assert.equal(codexReactionApproval(proof, 'b'.repeat(40), [reaction]).approved, false);
  for (const invalid of [
    { ...reaction, id: 1 },
    { ...reaction, created_at: '2026-09-12T01:59:00Z' },
    { ...reaction, content: 'eyes' },
    { ...reaction, user: { id: 123, login: 'chatgpt-codex-connector[bot]' } },
    { ...reaction, user: { id: 199175422, login: 'someone-else' } },
  ]) assert.equal(codexReactionApproval(proof, proof.head, [invalid]).approved, false);
  assert.equal(codexReactionApproval(proof, proof.head, []).approved, false);
});
