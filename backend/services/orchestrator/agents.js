// Agents for the AI assistant orchestrator. Each is a plain async function
// with a fixed result shape: { agent, status: 'ok'|'unavailable', ... }.
//
//   focusAgent        → the AI Focus Coach (grounded tool calling, read-only)
//   plannerAgent      → reads new deadlines from the message (AI parse) or
//                       summarizes the active plan. Never writes: new tasks
//                       come back as a REVIEW_TASKS action the user confirms.
//   interventionAgent → rules only, no LLM: nudges from the user's own data
//                       (missed plan blocks, sessions stopped early, a close
//                       deadline with work left). Every number comes from data.
//                       With consent it also uses learning memory (a weak
//                       topic → "quiz yourself") and reads the latest saved
//                       focus-risk prediction (never re-runs that model).
//   studyAgent        → answers from the student's own course notes (RAG) with
//                       page citations; "quiz me" returns a START_QUIZ action
//                       instead of generating one (the app creates it on tap).
import Session from '../../models/Session.js';
import StudyTask from '../../models/StudyTask.js';
import StudyPlan from '../../models/StudyPlan.js';
import Course from '../../models/Course.js';
import UserMemory from '../../models/UserMemory.js';
import FocusRiskPrediction from '../../models/FocusRiskPrediction.js';
import { answerQuestion } from '../study/answer.js';
import { searchCourse } from '../study/search.js';
import { embedQuery } from '../study/embeddings.js';
import { generalAnswer, GENERAL_NOTICE, OUT_OF_SCOPE_TEXT } from '../study/general.js';
import { isMemoryEnabled, relevantMemory } from '../memory/memoryService.js';
import { runCoachTurn } from '../coach/coachService.js';
import { parseStudyRequest } from '../planner/ai.js';
import { getActivePlan, replanSuggested, blockEndsAt } from '../planner/planService.js';
import { resolveTimezone, userTodayStr, shiftDateStr, diffDays } from '../../utils/datetime.js';

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dayLabel = (dateStr, today) => {
  if (dateStr === today) return 'today';
  if (dateStr === shiftDateStr(today, 1)) return 'tomorrow';
  const d = new Date(`${dateStr}T12:00:00Z`);
  return `${WEEKDAY[d.getUTCDay()]} ${d.getUTCDate()}`;
};
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// ─── Focus (coach) ───────────────────────────────────────────────────────────

export async function focusAgent({ user, message, log }) {
  const r = await runCoachTurn({ user, history: [], message, log });
  if (r.status !== 'ok') return { agent: 'focus', status: 'unavailable', reason: r.unavailableReason ?? 'service_unavailable' };
  return { agent: 'focus', status: 'ok', sections: r.sections, dataGaps: r.dataGaps };
}

// ─── Planner ─────────────────────────────────────────────────────────────────

const STATUS_RE = /\b(my plan|next (?:study )?session|what(?:'s| is) (?:next|planned)|today'?s plan|missed|planned for)\b/i;

/** Deterministic summary of the active plan (no LLM). */
export async function planStatus(user) {
  const tz = resolveTimezone(user);
  const today = userTodayStr(tz);
  const plan = await getActivePlan(user._id);
  if (!plan) {
    return { kind: 'plan_status', text: "You don't have a study plan yet. Tell me your exams or assignments and I'll draft one.", actions: [{ type: 'START_PLAN' }] };
  }
  const now = new Date();
  const titles = Object.fromEntries((await StudyTask.find({ userId: user._id, _id: { $in: plan.blocks.map(b => b.taskId) } }, { title: 1 }).lean())
    .map(t => [String(t._id), t.title]));
  const upcoming = plan.blocks
    .filter(b => b.status === 'PLANNED' && blockEndsAt(b, plan.timezone) > now)
    .sort((a, b) => (a.dateStr === b.dateStr ? a.startMinute - b.startMinute : a.dateStr < b.dateStr ? -1 : 1))
    .slice(0, 3);
  const missed = plan.blocks.filter(b => b.status === 'MISSED').length;

  const lines = upcoming.map(b => `${dayLabel(b.dateStr, today)} ${hhmm(b.startMinute)} – ${titles[String(b.taskId)] ?? 'Study'} (${b.durationMinutes} min)`);
  let text = upcoming.length ? `Your next sessions: ${lines.join('; ')}.` : 'There are no more sessions planned.';
  if (missed) text += ` ${missed} planned session${missed === 1 ? ' was' : 's were'} missed.`;
  const actions = [{ type: 'OPEN_PLAN' }];
  if (replanSuggested(plan)) actions.push({ type: 'REPLAN' });
  return { kind: 'plan_status', text, upcoming: upcoming.map(b => ({ id: String(b._id), dateStr: b.dateStr, startMinute: b.startMinute, durationMinutes: b.durationMinutes, taskTitle: titles[String(b.taskId)] ?? null })), actions };
}

export async function plannerAgent({ user, message, log }) {
  if (STATUS_RE.test(message)) return { agent: 'planner', status: 'ok', ...(await planStatus(user)) };

  const tz = resolveTimezone(user);
  const memory = await relevantMemory(user);   // empty without consent
  const parsed = await parseStudyRequest({
    text: message, today: userTodayStr(tz), tz, categories: user.categories ?? [], userId: user._id, log,
    hardTopics: memory.weakTopics,
  });
  if (parsed.source !== 'llm') {
    return { agent: 'planner', status: 'unavailable', reason: parsed.reason === 'user_daily_limit' ? 'daily_limit' : 'service_unavailable', actions: [{ type: 'OPEN_PLAN' }] };
  }
  if (parsed.tasks.length === 0) {
    // Nothing new to add — answer with the plan instead, plus any questions.
    return { agent: 'planner', status: 'ok', ...(await planStatus(user)), questions: parsed.questions };
  }
  return {
    agent: 'planner', status: 'ok', kind: 'review_tasks',
    text: `I found ${parsed.tasks.length} ${parsed.tasks.length === 1 ? 'task' : 'tasks'}. Check ${parsed.tasks.length === 1 ? 'it' : 'them'}, then I'll build your plan.`,
    tasks: parsed.tasks,
    questions: parsed.questions,
    actions: [{ type: 'REVIEW_TASKS', tasks: parsed.tasks }],
  };
}

// ─── Intervention (rules only) ───────────────────────────────────────────────

export const INTERVENTION_LOOKBACK_DAYS = 7;

/** Nudges from the user's own data. No LLM, no writes. */
export async function interventionAgent({ user }) {
  const tz = resolveTimezone(user);
  const today = userTodayStr(tz);
  const since = new Date(Date.now() - INTERVENTION_LOOKBACK_DAYS * 86_400_000);
  const [plan, ended, tasks] = await Promise.all([
    StudyPlan.findOne({ userId: user._id, status: 'ACTIVE' }),
    Session.find({ userId: user._id, status: { $in: ['COMPLETED', 'ABANDONED'] }, startedAt: { $gte: since } }, { status: 1 }).lean(),
    StudyTask.find({ userId: user._id, status: 'OPEN', deadline: { $gte: today, $lte: shiftDateStr(today, 2) } }).lean(),
  ]);
  const nudges = [];

  if (plan && replanSuggested(plan)) {
    const since2 = plan.approvedAt ?? plan.generatedAt;
    const n = plan.blocks.filter(b => b.status === 'MISSED' && blockEndsAt(b, plan.timezone) > since2).length;
    nudges.push({ code: 'MISSED_BLOCKS', text: `You missed ${n} planned session${n === 1 ? '' : 's'} since your plan was approved. Want an updated plan?`, action: { type: 'REPLAN' } });
  }

  const abandoned = ended.filter(s => s.status === 'ABANDONED').length;
  if (abandoned >= 3 && abandoned >= ended.length - abandoned) {
    nudges.push({ code: 'STOPPED_EARLY', text: `${abandoned} of your last ${ended.length} sessions were stopped early. Shorter sessions may be easier to finish.` });
  }

  for (const t of tasks.sort((a, b) => (a.deadline < b.deadline ? -1 : 1))) {
    const left = Math.max(0, t.estimatedMinutes - t.completedMinutes);
    if (left <= 0) continue;
    const days = diffDays(today, t.deadline);
    const when = days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
    nudges.push({ code: 'DEADLINE_SOON', text: `${t.title} is due ${when} and still needs about ${left} minutes.`, action: { type: 'OPEN_PLAN' } });
    break;   // the closest one is enough
  }

  // Focus risk: the latest SAVED prediction for a session not started yet.
  // Reading it (instead of calling predictForUser) keeps this free and avoids
  // storing a new prediction on every assistant message.
  const risk = await FocusRiskPrediction.findOne(
    { userId: user._id, createdAt: { $gte: new Date(Date.now() - FOCUS_RISK_MAX_AGE_MS) } },
  ).sort({ createdAt: -1 }).lean();
  if (risk?.shouldWarn && !risk.sessionId && risk.state === 'prediction_available' && risk.riskLevel) {
    const mins = risk.inputs?.plannedMinutes;
    nudges.push({ code: 'FOCUS_RISK', text: `Your last ${mins ? `${mins}-minute ` : ''}session setup has a ${risk.riskLevel} risk of being stopped early. A shorter session or a planned break may help.` });
  }

  // Learning memory (consent only): the most recent weak topic → quiz offer.
  if (isMemoryEnabled(user)) {
    const weak = await UserMemory.findOne({ userId: user._id, kind: 'weak_topic', topic: { $ne: null }, courseId: { $ne: null } })
      .sort({ updatedAt: -1 }).lean();
    if (weak && await Course.exists({ _id: weak.courseId, userId: user._id })) {
      nudges.push({ code: 'WEAK_TOPIC', text: `You found "${weak.topic}" hard last time. Want a quick quiz on it?`,
        action: { type: 'START_QUIZ', courseId: String(weak.courseId), topic: weak.topic } });
    }
  }
  return { agent: 'intervention', status: 'ok', nudges };
}

export const FOCUS_RISK_MAX_AGE_MS = 24 * 3_600_000;

// ─── Study (course notes, RAG) ───────────────────────────────────────────────

export const MAX_COURSES_SEARCHED = 5;
const QUIZ_RE = /\b(quiz me|test me|make (?:me )?(?:a )?(?:quiz|flashcards?)|flashcards?)\b/i;
const QUIZ_TOPIC_RE = /\b(?:on|about)\s+(.{2,60}?)\s*[?.!]*$/i;

/** The course a message is about: the given one, the only one, or the best search match. */
async function pickCourse({ user, message, courseId, log }) {
  if (courseId) {
    const course = await Course.findOne({ _id: courseId, userId: user._id });
    return course ? { course } : { error: 'course_not_found' };
  }
  const courses = await Course.find({ userId: user._id }).sort({ updatedAt: -1 }).limit(MAX_COURSES_SEARCHED);
  if (!courses.length) return { error: 'no_courses' };
  if (courses.length === 1) return { course: courses[0] };
  // One embedding for the question, reused for every course and for the answer.
  const vector = await embedQuery(message, { userId: user._id, log });
  let best = null;
  for (const course of courses) {
    const r = await searchCourse({ userId: user._id, courseId: course._id, query: message, limit: 1, vector, log });
    if (r.found && (!best || r.results[0].score > best.score)) best = { course, score: r.results[0].score };
  }
  return { course: best?.course ?? courses[0], vector };
}

export async function studyAgent({ user, message, log, courseId = null }) {
  const picked = await pickCourse({ user, message, courseId, log });
  if (picked.error === 'no_courses') {
    const notice = 'Add a course and upload your lecture notes in Study, then I can answer from them.';
    // No notes yet: a study topic still gets a labelled general explanation.
    const g = QUIZ_RE.test(message) ? null : await generalAnswer({ question: message, userId: user._id, log });
    if (g?.status === 'general') {
      return { agent: 'study', status: 'ok', kind: 'answer', answerStatus: 'general', text: g.text, citations: [], cached: false,
        notice: GENERAL_NOTICE, actions: [{ type: 'OPEN_STUDY' }] };
    }
    if (g?.status === 'out_of_scope') {
      return { agent: 'study', status: 'ok', kind: 'answer', answerStatus: 'not_found', text: OUT_OF_SCOPE_TEXT, citations: [], cached: false };
    }
    return { agent: 'study', status: 'unavailable', reason: 'no_courses', notice, actions: [{ type: 'OPEN_STUDY' }] };
  }
  if (picked.error) return { agent: 'study', status: 'unavailable', reason: picked.error };
  const { course } = picked;
  const base = { agent: 'study', status: 'ok', courseId: String(course._id), courseName: course.name };

  if (QUIZ_RE.test(message)) {
    const topic = message.match(QUIZ_TOPIC_RE)?.[1]?.trim() || null;
    return { ...base, kind: 'quiz_suggestion',
      text: topic ? `Ready for a quiz on "${topic}" from your ${course.name} notes.` : `Ready for a quiz from your ${course.name} notes.`,
      actions: [{ type: 'START_QUIZ', courseId: base.courseId, topic }] };
  }

  const answer = await answerQuestion({ user, course, question: message, vector: picked.vector, log });
  return { ...base, kind: 'answer', answerStatus: answer.status, text: answer.text, citations: answer.citations,
    cached: answer.source === 'cache', actions: [{ type: 'OPEN_COURSE', courseId: base.courseId }] };
}

export const AGENT_FUNCTIONS = { focus: focusAgent, planner: plannerAgent, study: studyAgent };
