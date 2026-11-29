// frontend/api/assistant.ts
// The app's assistant (docs/orchestrator.md): one message in, one merged answer
// from the focus coach, the study planner and (later) the study agent.
// Stateless: each message is answered on its own.
import { apiFetch } from './client';
import type { CoachSection } from './coach';

export type AssistantAgent = 'focus' | 'planner' | 'study';

export type AssistantPart =
  | { agent: 'focus'; status: 'ok'; sections: CoachSection[]; dataGaps: string[] }
  | { agent: 'planner'; status: 'ok'; kind: 'review_tasks' | 'plan_status' | string; text: string; tasks?: unknown[]; questions?: string[]; upcoming?: unknown[] }
  | { agent: AssistantAgent; status: 'unavailable'; reason?: 'daily_limit' | 'timeout' | 'error' | 'not_available_yet' | string; notice?: string };

export type AssistantNudge  = { code: 'MISSED_BLOCKS' | 'STOPPED_EARLY' | 'DEADLINE_SOON' | string; text: string };
export type AssistantAction =
  | { type: 'REVIEW_TASKS'; tasks: unknown[] }
  | { type: 'OPEN_PLAN' } | { type: 'REPLAN' } | { type: 'START_PLAN' };

export type AssistantReply = {
  route: { agents: AssistantAgent[]; source: 'rules' | 'llm' | 'fallback' };
  parts: AssistantPart[];
  nudges: AssistantNudge[];
  actions: AssistantAction[];
  notice?: string;          // only when the message is off-topic
  latencyMs?: number;
};

/** POST /ai/assistant { message } (1–1000 chars). 429 = more than 10 a minute. */
export function askAssistant(message: string, token: string | null = null): Promise<AssistantReply> {
  return apiFetch<AssistantReply>('/ai/assistant', token, { method: 'POST', body: JSON.stringify({ message }) });
}
