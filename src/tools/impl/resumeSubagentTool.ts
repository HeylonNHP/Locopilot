import type { ToolSchema } from '@/tools/tools';

export const resumeSubagentToolSchema: ToolSchema = {
  name: 'resume_subagent',
  description:
    'Continue a sub-agent that was stopped or failed, from exactly where it left off. It keeps everything it had already done and read, so nothing is repeated. Use the handle (sa_…) that the run_subagents result printed under "Saved run". Prefer this to doing that agent\'s work yourself or starting it again from scratch. Add an instruction when the agent should change course (for example, avoid the step that failed). A run that already finished cannot be resumed: use run_subagents for new work.',
  parameters: {
    type: 'object',
    properties: {
      handle: {
        type: 'string',
        description:
          'The saved run to continue, exactly as printed (for example "sa_3fa91c0b72de").',
      },
      instruction: {
        type: 'string',
        description:
          'Optional new direction for the agent, given after it is told it was interrupted.',
      },
    },
    required: ['handle'],
  },
};

export function getToolPrompt(): string {
  const s = resumeSubagentToolSchema;
  return `- ${s.name}(handle, instruction?)\n   ${s.description}\n\n`;
}
