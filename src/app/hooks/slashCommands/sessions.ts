import type { SlashCommandContext, SlashCommandHandler } from './types';

/** Puts the empty new-chat view on screen. */
function showNewChat({ dispatch }: SlashCommandContext): void {
  dispatch({ type: 'CLEAR_MESSAGES' });
  dispatch({ type: 'SET_CURRENT_SESSION', id: null });
}

/** `/new`: starts a new conversation. */
export const newCommand: SlashCommandHandler = async (_args, ctx) => {
  showNewChat(ctx);
  await ctx.loadSessions();
  ctx.addSystem('Started a new conversation.');
};

/** `/sessions`: lists the saved conversations. */
export const sessionsCommand: SlashCommandHandler = (_args, { addSystem, refs }) => {
  const sessions = refs.sessionsRef.current;
  if (sessions.length === 0) {
    addSystem('No saved sessions yet.');
    return;
  }
  addSystem(
    `Saved sessions:\n${sessions
      .map((s) => `[${s.id}] ${s.name} (${s.model})`)
      .join('\n')}\n\nClick a session in the sidebar to switch.`
  );
};

/** `/delete <id>`: deletes a saved conversation; bare, it lists them. */
export const deleteCommand: SlashCommandHandler = async (args, ctx) => {
  const { addSystem, refs } = ctx;
  const sessions = refs.sessionsRef.current;
  if (sessions.length === 0) {
    addSystem('No saved sessions to delete.');
    return;
  }
  if (!args) {
    addSystem(
      `Usage: /delete <session_id>\nSessions:\n${sessions
        .map((s) => `[${s.id}] ${s.name}`)
        .join('\n')}`
    );
    return;
  }
  const id = Number.parseInt(args, 10);
  if (Number.isNaN(id)) {
    addSystem('Usage: /delete <session_id>');
    return;
  }
  try {
    const res = await fetch(`/api/sessions/${id}`, { method: 'DELETE' });
    // fetch only rejects on network failure — a 404/500 resolves
    // normally, so the status has to be checked or the command
    // would report "Deleted session N." for a session that is
    // still there.
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    await ctx.loadSessions();
    if (refs.sessionIdRef.current === id) {
      showNewChat(ctx);
    }
    addSystem(`Deleted session ${id}.`);
  } catch {
    addSystem(`Failed to delete session ${id}.`);
  }
};
