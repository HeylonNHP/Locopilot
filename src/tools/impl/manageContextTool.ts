import type { ToolSchema } from '@/tools/tools';

export const manageContextToolSchema: ToolSchema = {
  name: 'manage_context',
  description:
    'Remove your own stale material from this conversation to free context room before compaction has to summarise it: tool results, long tool arguments, your earlier reply text and thinking. User messages cannot be removed. Each tool call stays visible, with a short stub in place of what was removed; the user still sees the original. Call action="list" to get ids and sizes, then action="prune" with several ids at once. Remove what no longer matters for the task (superseded file reads, finished build or test output, dead-end searches), and write down anything you still need from it first. action="restore" undoes a removal until the next compaction.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'prune', 'restore'],
        description: 'What to do.',
      },
      ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'For prune and restore: ids exactly as action="list" returned them.',
      },
    },
    required: ['action'],
  },
};

export function getToolPrompt(): string {
  const s = manageContextToolSchema;
  return `- ${s.name}(action, ids?)\n   ${s.description}\n\n`;
}
