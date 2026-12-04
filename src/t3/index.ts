import { T3 } from './clients.ts';
import { hookPath, milestoneHooks } from './milestones.ts';
import type { Runtime } from '../runtime.ts';
import type { Config } from '../config.ts';

export { t3Runtime as t3Presentation } from './presentation.ts';
export const t3Milestones = { path: hookPath, open: milestoneHooks };
export function openT3(config: Config['runtime'], options?: { persistent?: boolean }): Runtime {
  return new T3(config, options);
}
