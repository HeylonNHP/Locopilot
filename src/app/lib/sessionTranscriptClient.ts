import type { ChatMessage } from '@/app/lib/chatStore';

/** The saved history of a conversation. Throws rather than returning a stand-in. */
export async function fetchSessionTranscript(sessionId: number): Promise<ChatMessage[]> {
  const res = await fetch(`/api/sessions/${sessionId}`);
  if (!res.ok) throw new Error(`the server answered ${res.status}`);
  const data = (await res.json()) as { messages?: unknown };
  if (!Array.isArray(data.messages)) throw new Error('the server sent no messages');
  return data.messages as ChatMessage[];
}
