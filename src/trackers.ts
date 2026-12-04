import type { Config } from './config.ts';
import { kanvilRules, openKanvil } from './kanvil.ts';
import type { Tracker, TrackerRules } from './tracker.ts';

// The configured tracker implementation, chosen by `tracker.kind`.
export function openTracker(c: Pick<Config, 'tracker' | 'projects'>): Tracker {
  switch (c.tracker.kind) { case 'kanvil': return openKanvil(c.tracker, c.projects); }
}
export function trackerRules(c: Pick<Config, 'tracker'>): TrackerRules {
  switch (c.tracker.kind) { case 'kanvil': return kanvilRules(c.tracker); }
}
