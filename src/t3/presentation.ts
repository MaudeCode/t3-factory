export const t3Runtime = {
  displayName: 'T3 Code',
  shortName: 'T3',
  schedulerName: 'T3 Factory',
  runLabel: 'T3 thread',
  runLocation: 'this new T3 thread',
  structuredInput: "T3's native structured input tool",
  prMonitoring: `PR monitoring: Register every PR you create or work on with T3's native link_pull_request tool. When waiting for CI or PR review, call watch_pull_request and end your turn; T3 will notify and resume this same job when the PR changes. A watch can drop with no notice, and a dropped watch never wakes you: before ending any turn that waits on a PR, and first at every resumption (a PR notification, a context compaction or any message), call list_thread_pull_requests and call watch_pull_request with until \"merged\" again for each PR you still wait on that shows watching: false. A \"required checks passed\" notification can arrive before the repository's gate check (such as CI Gate) exists, so read the exact head's checks before acting and verify the watch again while any are still running. Use unwatch_pull_request when handing the work back to the user. Use these tools even if the supplied skill recommends polling: do not run shell watch scripts, gh pr checks --watch, sleep loops, or background commands to monitor PRs. A PR notification is a reason to inspect fresh state, not permission to merge; preserve the supplied skill's exact-head CI, Codex approval proof, review, and merge gates. If a required native tool is unavailable or fails, report the concrete integration blocker instead of substituting a shell watcher. Native PR monitoring is ordinary job progress and needs no awaiting-human report or user question.`,
};
