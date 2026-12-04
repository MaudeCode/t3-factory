import { projectRuns, v2Thread } from './v2-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcile } from '../src/scheduler.ts';
import { Store, type Job } from '../src/store.ts';
import type { T3 } from '../src/t3/clients.ts';
import type { Tracker } from '../src/tracker.ts';
import type { Config } from '../src/config.ts';

const primary = 'https://github.com/fixture/app/pull/1';
const supporting = 'https://github.com/fixture/infra/pull/1';
const cases = [
  { name: 'accepts merged PRs in both repositories', urls: [supporting, primary], reason: 'Delivered in app and infrastructure' },
  { name: 'requires the supporting PR to be merged', urls: [primary, supporting], open: true, error: 'Completion report PR is not merged: fixture/infra#1' },
  { name: 'requires a PR in the ticket repository', urls: [supporting], error: 'Completion report must include a PR in fixture/app' },
  { name: 'requires the primary PR to target the release branch', urls: [supporting, primary], base: 'other', error: 'Completed PR targets the wrong release branch' },
  { name: 'keeps CI repair confined to its repository', kind: 'repair', urls: [primary, supporting], error: 'Completion report PR belongs to the wrong repository' },
  { name: 'rejects a supporting URL outside GitHub', urls: [primary, 'https://example.test/fixture/infra/pull/1'], error: 'Completion report PR is not a GitHub pull request URL' },
] as const;

for (const scenario of cases) {
  test(`completion report ${scenario.name}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-completion-'));
    const oldPath = process.env.PATH;
    process.env.PATH = `${dir}:${oldPath ?? ''}`;
    const store = new Store(join(dir, 'state'));
    t.after(() => {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const mergeCommit = { oid: 'a'.repeat(40) };
    const app = { state: 'MERGED', baseRefName: 'base' in scenario ? scenario.base : 'release', mergeCommit };
    const infra = 'open' in scenario ? { state: 'OPEN', baseRefName: 'main', mergeCommit: null } : { state: 'MERGED', baseRefName: 'main', mergeCommit };
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
case "$1 $2 $3 $4 $5" in
  'pr view 1 --repo fixture/app') printf '%s\n' '${JSON.stringify(app)}';;
  'pr view 1 --repo fixture/infra') printf '%s\n' '${JSON.stringify(infra)}';;
  *) exit 1;;
esac
`, { mode: 0o755 });
    const project = { trackerProjectId: 'project', githubRepo: 'fixture/app', baseBranch: 'release', doneStatuses: ['done'] };
    const config = { projects: [project] } as Config;
    const job: Job = {
      id: 'job', kind: 'kind' in scenario ? scenario.kind : 'ticket', projectId: project.trackerProjectId, taskId: 'task',
      ticketKey: 'APP-1', threadId: 'thread', messageId: 'initial', createdAt: '2026-01-01T00:00:00Z', state: 'waiting',
      lastPersonalActivity: null, completedAt: null, reason: 'Previous verification failed', prUrls: [], reportPath: join(dir, 'report.json'),
    };
    const reason = 'reason' in scenario ? scenario.reason : 'Delivered';
    writeFileSync(job.reportPath, JSON.stringify({ jobId: job.id, status: 'complete', reason, prUrls: scenario.urls }));
    store.save(job);
    const kanvil = { task: async () => ({ status: 'done' }) } as unknown as Tracker;
    const thread = v2Thread({ id: job.threadId, status: 'completed' });
    await reconcile(config, store, {} as T3, kanvil, projectRuns([thread]), false, false);
    const saved = store.job(job.id)!;
    const rejected = 'error' in scenario;
    assert.deepEqual([saved.state, saved.reason, saved.prUrls], [rejected ? 'waiting' : 'complete', rejected ? scenario.error : reason, scenario.urls]);
  });
}
