// End-to-end benchmark: the multi-agent assistant team vs single-agent
// baselines (docs/orchestrator.md, "Team vs single agent").
//
// Same ~20 student requests, three set-ups, each on a fresh copy of the same
// seeded student (in-memory MongoDB — nothing touches your real database):
//   1. Single agent   — the focus coach answers everything (the app before
//                       the orchestrator).
//   2. All agents     — every agent runs on every message (no routing).
//   3. Team (ours)    — router picks agents; they run in parallel; merged
//                       and validated; intervention nudges alongside.
// Metrics per set-up:
//   answered  — every area the request needed got an "ok" answer from the
//               right agent (study: an answer from the notes or a quiz offer;
//               off-topic: no agent ran)
//   extra     — requests where an agent ran that wasn't needed (wasted cost)
//   llmCalls / tokens — counted by the per-user quota (llm/userQuota.js)
//   avg / p95 latency
//
// Run from backend/:
//   npm run ai:eval:team -- --offline   free; fake model replies. Checks the
//                                       pipeline and counts calls — latency
//                                       and answer quality are NOT real.
//   npm run ai:eval:team                real models (GEMINI_API_KEY and/or
//                                       LLM_API_KEY in .env). About 60-90
//                                       model calls; free-tier rate limits
//                                       add queueing time to latency.
const offline = process.argv.includes('--offline');

process.env.NODE_ENV ??= 'development';
process.env.AI_DAILY_LIMIT = '100000';     // count usage, never block
process.env.LOG_LEVEL ??= 'silent';
if (offline) {
  delete process.env.GEMINI_API_KEY;
  process.env.LLM_API_KEY = 'offline';
  process.env.LLM_MAX_RETRIES = '0';
  process.env.LLM_RPM_OPENAI = '0';    // the fake model has no rate limit
  process.env.LLM_TPM_OPENAI = '0';
}

const { MongoMemoryServer } = await import('mongodb-memory-server');
const mongoose = (await import('mongoose')).default;
const User = (await import('../models/User.js')).default;
const Course = (await import('../models/Course.js')).default;
const StudyMaterial = (await import('../models/StudyMaterial.js')).default;
const MaterialChunk = (await import('../models/MaterialChunk.js')).default;
const StudyTask = (await import('../models/StudyTask.js')).default;
const StudyPlan = (await import('../models/StudyPlan.js')).default;
const AIUsage = (await import('../models/AIUsage.js')).default;
const { runAssistantTurn } = await import('../services/orchestrator/orchestrator.js');
const { AGENTS, keywordAreas } = await import('../services/orchestrator/router.js');
const { userTodayStr, shiftDateStr } = await import('../utils/datetime.js');

// ─── Offline fake model (OpenAI-compatible replies) ──────────────────────────
if (offline) {
  const reply = (obj) => ({
    ok: true, status: 200, headers: { get: () => null },
    json: async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }], usage: { prompt_tokens: 400, completion_tokens: 80 } }),
  });
  globalThis.fetch = async (_url, opts) => {
    const msgs = JSON.parse(opts.body).messages;
    const system = msgs[0].content;
    if (system.includes('You route a student')) {
      const areas = keywordAreas(msgs.at(-1).content);
      return reply({ focus: areas.includes('focus'), planner: areas.includes('planner'), study: areas.includes('study'), offTopic: areas.length === 0 });
    }
    if (system.includes('Anchor focus coach')) return reply({ action: 'answer', toolCall: { name: 'none', arguments: '{}' }, sections: [{ kind: 'ai_suggestion', text: 'Try shorter sessions.' }], dataGaps: [] });
    if (system.includes("turn a student's description")) return reply({ tasks: [], questions: [] });
    if (system.startsWith('You are a study assistant')) return reply({ notFound: false, answer: 'From your notes [S1].', citations: [1] });
    return reply({});
  };
}

// ─── Requests: [message, areas a good answer needs] ──────────────────────────
const CASES = [
  ['Why was my focus low this week?', ['focus']],
  ['When do I focus best?', ['focus']],
  ['Why do I keep stopping sessions early?', ['focus']],
  ['What is my current streak?', ['focus']],
  ["What's my next session?", ['planner']],
  ['Physics exam on Thursday, chapter 4 is hard', ['planner']],
  ['I missed yesterday, can you reschedule?', ['planner']],
  ['Make me a study plan for my finals', ['planner']],
  ['Explain normalization', ['study']],
  ['What is a left join?', ['study']],
  ['Summarize my lecture notes on indexes', ['study']],
  ['Quiz me on joins', ['study']],
  ['What are B-tree indexes used for?', ['study']],
  ['Explain normalization', ['study']],                         // repeat: answer cache
  ['Why was I distracted this week, and plan my exam week', ['focus', 'planner']],
  ['My focus has been bad, can you schedule shorter sessions before my quiz?', ['focus', 'planner']],
  ['Explain joins and plan time to study them before Thursday', ['planner', 'study']],
  ['hello', []],
  ['tell me a joke', []],
  ['thanks!', []],
];

// ─── Seed: one student with notes, a task and a plan ─────────────────────────
const NOTES = [
  'Normalization removes redundancy from database tables. First normal form requires atomic values; second normal form removes partial dependencies.',
  'Indexes speed up lookups. A B-tree index keeps keys sorted, so equality and range queries are fast; every index slows down writes a little.',
  'Joins combine rows from two tables. An inner join keeps only matching rows; a left join keeps every row of the left table and fills missing matches with NULL.',
];
let seq = 0;
async function seedStudent() {
  const user = await User.create({ email: `team-eval-${seq++}@example.test`, name: 'Eval Student', categories: [{ id: 'cat-db', name: 'Databases', color: '#3366ff' }] });
  const course = await Course.create({ userId: user._id, name: 'Databases' });
  const material = await StudyMaterial.create({ userId: user._id, courseId: course._id, fileName: 'db-lecture.pdf', mimeType: 'application/pdf', sizeBytes: 1000, status: 'READY', pageCount: NOTES.length, chunkCount: NOTES.length });
  await MaterialChunk.insertMany(NOTES.map((text, i) => ({ userId: user._id, courseId: course._id, materialId: material._id, page: i + 1, chunkIndex: i, text })));
  const today = userTodayStr('UTC');
  const task = await StudyTask.create({ userId: user._id, categoryId: 'cat-db', title: 'Databases exam', kind: 'EXAM', deadline: shiftDateStr(today, 5), estimatedMinutes: 300 });
  await StudyPlan.create({ userId: user._id, status: 'ACTIVE', timezone: 'UTC', approvedAt: new Date(),
    blocks: [1, 2, 3].map(d => ({ taskId: task._id, categoryId: 'cat-db', dateStr: shiftDateStr(today, d), startMinute: 600, durationMinutes: 50, status: 'PLANNED' })) });
  return user;
}

// ─── Scoring ─────────────────────────────────────────────────────────────────
function areaOk(part) {
  if (!part || part.status !== 'ok') return false;
  if (part.agent === 'study') return part.kind === 'quiz_suggestion' || part.answerStatus === 'answered' || part.answerStatus === 'general';
  return true;
}
function judge(expected, parts) {
  const ran = parts.map(p => p.agent);
  const answered = expected.length === 0 ? ran.length === 0 : expected.every(a => areaOk(parts.find(p => p.agent === a)));
  const extra = ran.some(a => !expected.includes(a));
  return { answered, extra };
}
const pct = (a, n) => `${a}/${n} (${Math.round(100 * a / n)}%)`;
const p95 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]; };

// Live runs are paced like real use: after each request, wait ~6.5 s per model
// call it made, so the next one never queues behind the 10-calls/min free-tier
// limiter (llm/config.js). Latency then measures the models, not the queue.
const PACE_MS_PER_CALL = 6_500;
const callsOf = async (userId) => (await AIUsage.findOne({ userId }).lean())?.calls ?? 0;

async function runSetup(name, only) {
  const user = await seedStudent();
  const rows = [];
  for (const [message, expected] of CASES) {
    const before = offline ? 0 : await callsOf(user._id);
    const t = Date.now();
    const out = await runAssistantTurn({ user, message, only });
    rows.push({ message, expected, ...judge(expected, out.parts), ms: Date.now() - t, agents: out.parts.map(p => `${p.agent}:${p.status}`).join(' ') });
    if (!offline) {
      const used = (await callsOf(user._id)) - before;
      process.stdout.write(`  ${name}: ${rows.length}/${CASES.length} (${used} calls)\r`);
      await new Promise(r => setTimeout(r, used * PACE_MS_PER_CALL));
    }
  }
  const usage = await AIUsage.findOne({ userId: user._id }).lean();
  const n = rows.length;
  return {
    rows,
    summary: {
      setup: name,
      answered: pct(rows.filter(r => r.answered).length, n),
      extra: rows.filter(r => r.extra).length,
      llmCalls: usage?.calls ?? 0,
      tokens: (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0),
      avgMs: Math.round(rows.reduce((a, r) => a + r.ms, 0) / n),
      p95Ms: p95(rows.map(r => r.ms)),
    },
  };
}

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri());
try {
  const results = [
    await runSetup('Single agent (coach only)', ['focus']),
    await runSetup('All agents, every message', [...AGENTS]),
    await runSetup('Team (router + parallel)', undefined),
  ];
  console.log(`\nAssistant team benchmark — ${CASES.length} requests${offline ? '  [OFFLINE: fake model; latency and answer quality are not real]' : ''}\n`);
  console.table(results.map(r => r.summary));
  const team = results[2].rows;
  const misses = team.filter(r => !r.answered);
  console.log(`\nTeam misses (${misses.length}):`);
  for (const r of misses) console.log(`  "${r.message}"  needed ${r.expected.join('+') || '(none)'}, got ${r.agents || '(none)'}`);
  console.log('\nanswered = every needed area got an ok answer (off-topic: no agent ran). extra = an unneeded agent ran.');
} finally {
  await mongoose.disconnect();
  await mongod.stop();
}
