// frontend/api/planner.ts
// Typed calls for the Study Planner / Calendar backend (docs/planner-frontend.md).
// Functions are added as their screens are built.

import { apiFetch } from './client';
import type { RawSessionRecord } from '../store/sessions';

export type TaskKind = 'EXAM' | 'QUIZ' | 'ASSIGNMENT' | 'STUDY';
export type BlockStatus = 'PLANNED' | 'IN_PROGRESS' | 'DONE' | 'MISSED' | 'SKIPPED';

export type StudyTask = {
  id: string; categoryId: string; title: string; kind: TaskKind;
  deadline: string;            // YYYY-MM-DD (user's local day)
  deadlineTime: string | null; // "HH:MM"
  difficulty: 1 | 2 | 3;
  estimatedMinutes: number; completedMinutes: number; remainingMinutes: number;
  status: 'OPEN' | 'DONE' | 'CANCELLED'; source: 'AI' | 'MANUAL';
};

export type PlanBlock = {
  id: string; taskId: string; taskTitle: string | null; categoryId: string;
  dateStr: string; startMinute: number; startTime: string; endTime: string;
  durationMinutes: number; kind: 'STUDY' | 'REVIEW'; status: BlockStatus;
  sessionId: string | null; locked: boolean;
};

export type PlanWarning = {
  code: 'NOT_ENOUGH_TIME' | 'DEADLINE_TOO_SOON' | 'PLAN_CHANGED' | string;   // PLAN_CHANGED → offer "Update plan"
  taskId: string | null; minutes: number | null; message: string;
};

export type StudyPlan = {
  id: string; status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED'; reason: 'PREVIEW' | 'REPLAN';
  timezone: string; generatedAt: string; approvedAt: string | null;
  explanation: string; explanationSource: 'llm' | 'fallback';
  warnings: PlanWarning[];
  totals: { blocks: number; minutes: number };
  blocks: PlanBlock[];
  replanSuggested?: boolean;   // on GET /plan and after edits
};

/** GET /planner/plan → the ACTIVE plan (missed blocks refreshed) or null. */
export function getActivePlan(token: string | null = null): Promise<{ plan: StudyPlan | null }> {
  return apiFetch(`/planner/plan`, token);
}

/** Skip a block. → the updated active plan. */
export function skipBlock(blockId: string, token: string | null = null): Promise<{ plan: StudyPlan }> {
  return apiFetch(`/planner/blocks/${blockId}`, token, { method: 'PATCH', body: JSON.stringify({ action: 'skip' }) });
}

/** Move a block (startMinute = minutes from midnight, multiple of 5). 400 = past / after deadline / overlap. */
export function moveBlock(blockId: string, dateStr: string, startMinute: number, token: string | null = null): Promise<{ plan: StudyPlan }> {
  return apiFetch(`/planner/blocks/${blockId}`, token, {
    method: 'PATCH', body: JSON.stringify({ action: 'move', dateStr, startMinute }),
  });
}

/** POST /planner/preview → a new DRAFT plan from the open tasks (replaces any earlier draft). */
export function previewPlan(token: string | null = null): Promise<{ plan: StudyPlan }> {
  return apiFetch(`/planner/preview`, token, { method: 'POST', body: JSON.stringify({}) });
}

/** A new DRAFT that keeps done and moved blocks. */
export function replan(token: string | null = null): Promise<{ plan: StudyPlan }> {
  return apiFetch(`/planner/replan`, token, { method: 'POST', body: JSON.stringify({}) });
}

export type CalendarFeed = {
  from: string; to: string; today: string;
  sessions: RawSessionRecord[];   // same shape as GET /sessions
  deadlines: StudyTask[];
  blocks: PlanBlock[];
  replanSuggested: boolean;
};

/** A task the AI read from the user's text — not saved until they confirm it. */
export type DraftTask = {
  title: string; kind: TaskKind;
  deadline: string; deadlineTime: string | null;
  difficulty: 1 | 2 | 3; estimatedMinutes: number;
  categoryId: string | null;   // null → the user must pick a subject
  courseName: string;          // what the AI read (hint)
  estimateSource: 'user' | 'default';
};

export type ParseResult = {
  tasks: DraftTask[]; questions: string[];
  source: 'llm' | 'fallback'; unavailableReason: 'daily_limit' | 'service_unavailable' | null;
};

export const MAX_PARSE_TEXT = 2000;

/** POST /planner/parse { text } → draft tasks. Nothing is saved. */
export function parseStudyText(text: string, token: string | null = null): Promise<ParseResult> {
  return apiFetch(`/planner/parse`, token, { method: 'POST', body: JSON.stringify({ text }) });
}

export type NewTask = {
  title: string; categoryId: string; kind: TaskKind;
  deadline: string;              // YYYY-MM-DD, today or later
  deadlineTime?: string | null;  // "HH:MM"
  difficulty?: 1 | 2 | 3;
  estimatedMinutes: number;      // 15–6000
  source?: 'AI' | 'MANUAL';
};

/** Default study minutes for a task added by hand: the backend's medium-difficulty
 *  defaults (services/planner/ai.js → DEFAULT_MINUTES). */
export const DEFAULT_TASK_MINUTES: Record<TaskKind, number> = {
  EXAM: 360, QUIZ: 120, ASSIGNMENT: 180, STUDY: 90,
};

/** POST /planner/tasks → the created tasks. 400 = validation (`message`), 409 = too many open tasks. */
export function createTasks(tasks: NewTask[], token: string | null = null): Promise<{ tasks: StudyTask[] }> {
  return apiFetch(`/planner/tasks`, token, { method: 'POST', body: JSON.stringify({ tasks }) });
}

/** GET /planner/tasks: open tasks by default, sorted by deadline. */
export function listTasks(
  token: string | null = null, status: 'OPEN' | 'DONE' | 'CANCELLED' | 'ALL' = 'OPEN',
): Promise<{ tasks: StudyTask[] }> {
  return apiFetch(`/planner/tasks?status=${status}`, token);
}

/** PATCH /planner/tasks/:id with only the changed fields. */
export function updateTask(id: string, patch: Partial<NewTask>, token: string | null = null): Promise<{ task: StudyTask }> {
  const { source: _ignored, ...fields } = patch;   // source can't be changed
  return apiFetch(`/planner/tasks/${id}`, token, { method: 'PATCH', body: JSON.stringify(fields) });
}

/** Study hours. Times are minutes from midnight; weekday 0 = Sunday. */
export type PlannerSettings = {
  windows: { weekday: number; start: number; end: number }[];
  maxDailyMinutes: number;   // 30–960
  sessionLength: number;     // 15–180
  breakBetween: number;      // 0–60
  noStudyAfter: number;      // 60–1440
};

export function getPlannerSettings(token: string | null = null): Promise<PlannerSettings> {
  return apiFetch(`/planner/settings`, token);
}

/** PUT /planner/settings with only the changed fields → the saved settings. */
export function savePlannerSettings(patch: Partial<PlannerSettings>, token: string | null = null): Promise<PlannerSettings> {
  return apiFetch(`/planner/settings`, token, { method: 'PUT', body: JSON.stringify(patch) });
}

/** GET /planner/draft → the pending draft, if any. */
export function getDraft(token: string | null = null): Promise<{ plan: StudyPlan | null }> {
  return apiFetch(`/planner/draft`, token);
}

/** POST /planner/plans/:id/approve → the now-ACTIVE plan. */
export function approvePlan(id: string, token: string | null = null): Promise<{ plan: StudyPlan }> {
  return apiFetch(`/planner/plans/${id}/approve`, token, { method: 'POST', body: JSON.stringify({}) });
}

export function deleteTask(id: string, token: string | null = null): Promise<{ deleted: true }> {
  return apiFetch(`/planner/tasks/${id}`, token, { method: 'DELETE' });
}

/** Past sessions + deadlines + planned blocks for [from, to] (YYYY-MM-DD, ≤ 92 days). */
export function getCalendar(from: string, to: string, token: string | null = null): Promise<CalendarFeed> {
  return apiFetch<CalendarFeed>(`/planner/calendar?from=${from}&to=${to}`, token);
}
