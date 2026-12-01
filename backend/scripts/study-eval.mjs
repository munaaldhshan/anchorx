// Evaluation of the study assistant (RAG) — docs/study.md, "Evaluation".
//
// A synthetic 8-page lecture, 32 labeled questions (the page that answers
// each) and 8 questions the notes can't answer. In-memory MongoDB: nothing
// touches your real database.
//
//   Retrieval   Recall@1/3/5 = the right page is in the top 1/3/5 results;
//               MRR; not-found accuracy = unanswerable questions get
//               "found: false" (no LLM call, no invented answer).
//   Answers     (--answers) the full pipeline: answered with a citation of
//               the right page; unanswerable → "not in your notes".
//   Cache       every question asked again (exact) plus 6 paraphrases: hits
//               and model calls saved.
//
// Run from backend/:
//   npm run ai:eval:study -- --offline          free. Keyword retrieval (no
//                                               embeddings); fake model for
//                                               answers — answer quality NOT real.
//   npm run ai:eval:study                       real embeddings (GEMINI_API_KEY):
//                                               hybrid retrieval. ~45 embed calls.
//   npm run ai:eval:study -- --answers          + real answers (~40 more model calls).
const offline = process.argv.includes('--offline');
const withAnswers = process.argv.includes('--answers') || offline;

process.env.NODE_ENV ??= 'development';
process.env.LOG_LEVEL ??= 'silent';
process.env.AI_DAILY_LIMIT = '100000';
if (offline) {
  delete process.env.GEMINI_API_KEY;
  process.env.LLM_API_KEY = 'offline';
  process.env.LLM_MAX_RETRIES = '0';
  process.env.LLM_RPM_OPENAI = '0';
  process.env.LLM_TPM_OPENAI = '0';
}

const { MongoMemoryServer } = await import('mongodb-memory-server');
const mongoose = (await import('mongoose')).default;
const User = (await import('../models/User.js')).default;
const Course = (await import('../models/Course.js')).default;
const StudyMaterial = (await import('../models/StudyMaterial.js')).default;
const MaterialChunk = (await import('../models/MaterialChunk.js')).default;
const AIUsage = (await import('../models/AIUsage.js')).default;
const { chunkPages } = await import('../services/study/chunker.js');
const { searchCourse } = await import('../services/study/search.js');
const { answerQuestion } = await import('../services/study/answer.js');
const { isEmbeddingAvailable } = await import('../services/study/embeddings.js');

if (offline) {
  // Fake model: cites the first source. Exercises the pipeline and the cache only.
  globalThis.fetch = async () => ({
    ok: true, status: 200, headers: { get: () => null },
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ notFound: false, answer: 'From your notes [S1].', citations: [1] }) } }], usage: { prompt_tokens: 900, completion_tokens: 80 } }),
  });
}

// ─── Synthetic lecture: Databases, 8 pages ───────────────────────────────────
const PAGES = [
  'Introduction to relational databases. A relation is a table made of rows (tuples) and columns (attributes). A primary key uniquely identifies each row. A foreign key references the primary key of another table and enforces referential integrity.',
  'Normalization removes redundancy and update anomalies. First normal form (1NF) requires atomic values and no repeating groups. Second normal form (2NF) removes partial dependencies on a composite key. Third normal form (3NF) removes transitive dependencies between non-key attributes.',
  'SQL joins combine rows from two tables. An inner join returns only rows with a match in both tables. A left outer join returns every row of the left table, with NULL where the right table has no match. A cross join returns the Cartesian product of both tables.',
  'Indexes speed up reads. A B-tree index keeps keys sorted, so it supports equality and range queries. A hash index supports equality lookups only. Every index slows down inserts and updates because the index must be maintained as well.',
  'Transactions group operations into one unit of work. ACID stands for atomicity, consistency, isolation and durability. Atomicity means all or nothing. Durability means committed changes survive a crash, usually through a write-ahead log.',
  'Concurrency control. Two-phase locking (2PL) has a growing phase that acquires locks and a shrinking phase that releases them. A deadlock happens when two transactions wait for each other; the DBMS detects it with a wait-for graph and aborts one victim.',
  'Isolation levels trade consistency for speed. Read uncommitted allows dirty reads. Read committed prevents dirty reads but allows non-repeatable reads. Repeatable read prevents non-repeatable reads. Serializable also prevents phantom reads.',
  'NoSQL databases. Document stores such as MongoDB keep JSON-like documents with flexible schemas. Key-value stores map a key to a value. The CAP theorem says a distributed system cannot guarantee consistency, availability and partition tolerance at the same time.',
];

// [question, page that answers it]
const QUESTIONS = [
  ['What is a primary key?', 1], ['What does a foreign key do?', 1], ['What is a relation in a relational database?', 1], ['What is referential integrity?', 1],
  ['What is normalization for?', 2], ['What does first normal form require?', 2], ['What does 2NF remove?', 2], ['What is third normal form?', 2],
  ['What does an inner join return?', 3], ['How does a left outer join work?', 3], ['What is a cross join?', 3], ['How do I combine rows from two tables?', 3],
  ['Why do indexes speed up reads?', 4], ['Can a hash index do range queries?', 4], ['What is a B-tree index?', 4], ['Why do indexes slow down inserts?', 4],
  ['What does ACID stand for?', 5], ['What is atomicity?', 5], ['What is durability in transactions?', 5], ['What is a write-ahead log used for?', 5],
  ['What is two-phase locking?', 6], ['What is a deadlock?', 6], ['How does the DBMS detect a deadlock?', 6], ['What is the growing phase of 2PL?', 6],
  ['What is a dirty read?', 7], ['Which isolation level prevents phantom reads?', 7], ['What does read committed allow?', 7], ['What are isolation levels?', 7],
  ['What is a document store?', 8], ['What is a key-value store?', 8], ['What does the CAP theorem say?', 8], ['How does MongoDB store data?', 8],
];
const UNANSWERABLE = [
  'What is photosynthesis?', 'Who won the 2018 World Cup?', 'Explain integration by parts', 'What is the capital of Australia?',
  'How do neural networks learn?', 'What is the French Revolution?', 'Explain Newton\'s second law', 'What is mitosis?',
];
const PARAPHRASES = [
  ['what is a primary key', 1], ['WHAT DOES ACID STAND FOR', 5], ['What is a deadlock??', 6],
  ['Explain what a primary key is', 1], ['What do the letters ACID mean?', 5], ['When does a deadlock happen?', 6],
];

const pct = (a, n) => `${a}/${n} (${Math.round(100 * a / n)}%)`;

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri());
try {
  const user = await User.create({ email: 'study-eval@example.test', name: 'Eval Student', settings: { aiMemory: false } });
  const course = await Course.create({ userId: user._id, name: 'Databases' });
  const material = await StudyMaterial.create({ userId: user._id, courseId: course._id, fileName: 'databases.pdf', mimeType: 'application/pdf', sizeBytes: 1, status: 'READY', pageCount: PAGES.length });
  const chunks = chunkPages(PAGES.map((text, i) => ({ page: i + 1, text })));
  await MaterialChunk.insertMany(chunks.map(c => ({ ...c, userId: user._id, courseId: course._id, materialId: material._id })));
  const mode = isEmbeddingAvailable() ? 'hybrid (embeddings + keywords)' : 'keyword only (no embeddings)';

  // ─── Retrieval ──────────────────────────────────────────────────────────
  let r1 = 0, r3 = 0, r5 = 0, rr = 0, missedFound = 0;
  const misses = [];
  for (const [q, page] of QUESTIONS) {
    const res = await searchCourse({ userId: user._id, courseId: course._id, query: q, limit: 5 });
    const rank = res.results.findIndex(x => x.page === page) + 1;
    if (!res.found) missedFound++;
    if (rank === 1) r1++;
    if (rank >= 1 && rank <= 3) r3++;
    if (rank >= 1) { r5++; rr += 1 / rank; } else misses.push(`"${q}" → expected p.${page}, got ${res.results.map(x => `p.${x.page}`).join(', ') || 'nothing'}`);
  }
  let notFoundOk = 0;
  const leaks = [];
  for (const q of UNANSWERABLE) {
    const res = await searchCourse({ userId: user._id, courseId: course._id, query: q, limit: 5 });
    if (!res.found) notFoundOk++; else leaks.push(`"${q}" → p.${res.results[0].page} (similarity ${res.results[0].similarity ?? 'n/a'})`);
  }
  const n = QUESTIONS.length;
  console.log(`\nStudy assistant evaluation — ${n} answerable + ${UNANSWERABLE.length} unanswerable questions, ${PAGES.length}-page lecture`);
  console.log(`Retrieval mode: ${mode}${offline ? '  [OFFLINE]' : ''}\n`);
  console.table({
    'Recall@1': pct(r1, n), 'Recall@3': pct(r3, n), 'Recall@5': pct(r5, n), MRR: (rr / n).toFixed(3),
    'Not-found accuracy (unanswerable)': pct(notFoundOk, UNANSWERABLE.length),
    'Answerable but nothing found': pct(missedFound, n),
  });
  if (misses.length) { console.log('Retrieval misses:'); misses.forEach(m => console.log(`  ${m}`)); }
  if (leaks.length) { console.log('Unanswerable questions that matched something:'); leaks.forEach(m => console.log(`  ${m}`)); }

  // ─── Answers + cache ────────────────────────────────────────────────────
  if (withAnswers) {
    const callsSoFar = async () => (await AIUsage.findOne({ userId: user._id }).lean())?.byTask?.study_answer ?? 0;
    // Live: pace like real use (~6.5 s per model call) so calls never queue
    // behind the 10-calls/min free-tier limiter and fall back.
    const ask = async (q) => {
      const b = await callsSoFar();
      const a = await answerQuestion({ user, course, question: q });
      if (!offline) {
        const used = (await callsSoFar()) - b;
        await new Promise(r => setTimeout(r, used * 6_500));
      }
      return a;
    };
    const before = await callsSoFar();
    let cited = 0, citedByModel = 0, byModel = 0, fallbacks = 0, answered = 0, nfOk = 0, generalOk = 0, declined = 0;
    for (const [q, page] of QUESTIONS) {
      const a = await ask(q);
      if (a.source === 'llm') byModel++;
      if (a.source === 'fallback') fallbacks++;
      if (a.status === 'answered') {
        answered++;
        const right = a.citations.some(c => c.page === page);
        if (right) cited++;
        if (right && a.source === 'llm') citedByModel++;
      }
    }
    for (const q of UNANSWERABLE) {
      const a = await ask(q);
      if (a.status !== 'answered') nfOk++;           // never presented as coming from the notes
      if (a.status === 'general') generalOk++;
      if (a.status === 'not_found') declined++;
      if (a.source === 'fallback') fallbacks++;
    }
    const firstPassCalls = (await callsSoFar()) - before;

    let hits = 0, paraHits = 0;
    for (const [q] of QUESTIONS) if ((await ask(q)).source === 'cache') hits++;
    for (const [q] of PARAPHRASES) if ((await ask(q)).source === 'cache') paraHits++;
    const secondPassCalls = (await callsSoFar()) - before - firstPassCalls;

    console.log(`\nAnswers${offline ? '  [OFFLINE: fake model — citation accuracy is NOT real]' : ''}`);
    console.table({
      'Answered (answerable)': pct(answered, n),
      'Written by the model (not fallback)': pct(byModel, n),
      'Fallback answers (model failed), all 40': fallbacks,
      'Cites the right page (any answer)': pct(cited, n),
      'Cites the right page (model answers only)': pct(citedByModel, byModel || 1),
      'Unanswerable: never claims the notes': pct(nfOk, UNANSWERABLE.length),
      '  … of which general explanation ("Not from your notes")': generalOk,
      '  … of which declined (off-topic or no model)': declined,
      'Answer model calls, first pass': firstPassCalls,
    });
    console.log('Cache');
    console.table({
      'Exact repeats served from cache': pct(hits, n),
      'Paraphrases served from cache': pct(paraHits, PARAPHRASES.length),
      'Answer model calls, repeat pass': secondPassCalls,
      'Answer model calls saved': (n + PARAPHRASES.length) - secondPassCalls,
    });
    if (!isEmbeddingAvailable()) console.log('(Similar-question cache needs embeddings; offline only exact/normalized repeats can hit.)');
  }
} finally {
  await mongoose.disconnect();
  await mongod.stop();
}
