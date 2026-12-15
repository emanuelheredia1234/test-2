import type { AgentTool, ToolGroup } from '../types';
import { ACCOUNT_TOOLS } from './accounts';
import { BROWSER_TOOLS } from './browser';
import { CONTROL_TOOLS } from './control';
import { FILE_TOOLS } from './files';
import { HUMAN_TOOLS } from './human';
import { MEMORY_TOOLS } from './memory';
import { RESEARCH_TOOLS } from './research';
import { SELLING_TOOLS } from './selling';
import { TASK_TOOLS } from './tasks';

export const ALL_TOOLS: AgentTool[] = [
  ...BROWSER_TOOLS,
  ...RESEARCH_TOOLS,
  ...MEMORY_TOOLS,
  ...TASK_TOOLS,
  ...SELLING_TOOLS,
  ...FILE_TOOLS,
  ...ACCOUNT_TOOLS,
  ...HUMAN_TOOLS,
  ...CONTROL_TOOLS,
];

/** The tools of the given groups, in catalogue order. */
export function getTools(groups: ToolGroup[]): AgentTool[] {
  const wanted = new Set(groups);
  return ALL_TOOLS.filter((t) => wanted.has(t.group));
}

// For the supervisor: the same memory de-duplication as save_memory, and the metrics text the agent sees.
export { upsertMemory, type MemoryUpsert } from './memory';
export { formatMetrics } from './selling';
