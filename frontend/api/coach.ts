// frontend/api/coach.ts
// AI Focus Coach (docs/ai-focus-coach.md): answers about the user's own focus data.
import { apiFetch } from './client';

export type CoachSection = { kind: 'measured_data' | 'ai_suggestion'; text: string };

export type CoachUserMessage = { id: string; role: 'user'; content: string; createdAt: string };
export type CoachAssistantMessage = {
  id: string; role: 'assistant';
  status: 'ok' | 'unavailable';
  sections: CoachSection[];
  dataGaps: string[];
  unavailableReason?: 'daily_limit' | 'service_unavailable';
  notice?: string;
  feedback: 'up' | 'down' | null;
  createdAt: string;
};
export type CoachMessage = CoachUserMessage | CoachAssistantMessage;

export type CoachConversation = {
  id: string; title: string; createdAt: string; updatedAt: string;
  messageCount: number; messages?: CoachMessage[];
};

/** Start a conversation with its first message. 409 = too many conversations. */
export function startCoachConversation(message: string, token: string | null = null) {
  return apiFetch<{ conversation: CoachConversation; reply: CoachAssistantMessage }>(
    '/ai/coach/conversations', token, { method: 'POST', body: JSON.stringify({ message }) },
  );
}

/** Send a message (1–1000 chars). 409 = conversation full, 429 = too many messages. */
export function sendCoachMessage(conversationId: string, message: string, token: string | null = null) {
  return apiFetch<{ reply: CoachAssistantMessage; messageCount: number }>(
    `/ai/coach/conversations/${conversationId}/messages`, token,
    { method: 'POST', body: JSON.stringify({ message }) },
  );
}

export function rateCoachMessage(
  conversationId: string, messageId: string, rating: 'up' | 'down' | null, token: string | null = null,
) {
  return apiFetch<{ id: string; feedback: 'up' | 'down' | null }>(
    `/ai/coach/conversations/${conversationId}/messages/${messageId}/feedback`, token,
    { method: 'PUT', body: JSON.stringify({ rating }) },
  );
}
