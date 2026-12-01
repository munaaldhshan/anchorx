// Subject Assistant: courses, uploads and per-page text extraction.
// PDFs are real (built in memory); the Gemini OCR call is faked via fetch.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import StudyMaterial from '../models/StudyMaterial.js';
import MaterialPage from '../models/MaterialPage.js';
import Course from '../models/Course.js';
import { makePdf } from './helpers/makePdf.js';
import { sniffMimeType } from '../routes/study.js';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

const app = createApp();

/** Fake Gemini OCR: answers `{ pages: [...] }` with the given text per page. */
function ocrReturns(byPage) {
  fetchMock.mockImplementation(async (_url, opts) => {
    const body = JSON.parse(opts.body);
    const asked = body.contents[0].parts[1].text;
    const pages = Object.entries(byPage)
      .filter(([p]) => asked.includes('image') || asked.includes(p))
      .map(([page, text]) => ({ page: Number(page), text }));
    return {
      ok: true, status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ pages }) }] } }],
        usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 50 },
      }),
    };
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  for (const k of ['GEMINI_API_KEY', 'AI_DAILY_LIMIT']) delete process.env[k];
});

let seq = 0;
async function makeUser() {
  const reg = await request(app).post('/api/auth/register')
    .send({ name: 'Study User', email: `study-${seq++}@example.test`, password: 'sup3rsecret' });
  return { token: reg.body.accessToken, userId: reg.body.user.id };
}
const authed = (method, url, token) => request(app)[method](url).set('Authorization', `Bearer ${token}`);
async function makeCourse(token, name = 'Databases') {
  const r = await authed('post', '/api/study/courses', token).send({ name });
  expect(r.status).toBe(201);
  return r.body.course;
}
const uploadFile = (token, courseId, buffer, filename = 'lecture.pdf') =>
  authed('post', `/api/study/courses/${courseId}/materials`, token).attach('file', buffer, filename);

/** Poll until processing ends. */
async function waitReady(token, materialId) {
  for (let i = 0; i < 100; i++) {
    const r = await authed('get', `/api/study/materials/${materialId}`, token);
    if (r.body.material.status !== 'PROCESSING') return r.body.material;
    await new Promise(res => setTimeout(res, 50));
  }
  throw new Error('material still PROCESSING');
}

const LECTURE = [
  'Normalization removes redundancy from tables.\nFirst normal form (1NF) requires atomic values.',
  '',   // scanned page: no text layer
  'Joins combine rows from two tables: INNER JOIN keeps matching rows, LEFT JOIN keeps all left rows.',
];
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

// ─── Courses ─────────────────────────────────────────────────────────────────
describe('courses', () => {
  it('creates, lists, renames and deletes courses', async () => {
    const u = await makeUser();
    const c = await makeCourse(u.token);
    expect(c).toMatchObject({ name: 'Databases', categoryId: null, materialCount: 0 });

    const renamed = await authed('patch', `/api/study/courses/${c.id}`, u.token).send({ name: 'Database Systems' });
    expect(renamed.body.course.name).toBe('Database Systems');
    expect((await authed('get', '/api/study/courses', u.token)).body.courses.map(x => x.name)).toEqual(['Database Systems']);

    expect((await authed('delete', `/api/study/courses/${c.id}`, u.token)).body).toEqual({ deleted: true });
    expect((await authed('get', '/api/study/courses', u.token)).body.courses).toEqual([]);
  });

  it('validates input and allows more than 3 courses', async () => {
    const u = await makeUser();
    for (const name of ['A', 'B', 'C', 'D', 'E']) await makeCourse(u.token, name);   // not capped at 3 like categories
    expect((await authed('post', '/api/study/courses', u.token).send({ name: '' })).status).toBe(400);
    expect((await authed('post', '/api/study/courses', u.token).send({ name: 'X', categoryId: 'not-mine' })).status).toBe(400);
    expect((await authed('post', '/api/study/courses', u.token).send({ name: 'X', userId: 'other' })).status).toBe(400);
  });

  it('finds or creates the course for one of my categories (by-category)', async () => {
    const u = await makeUser();
    const cats = (await authed('get', '/api/user/categories', u.token)).body;
    const cat = cats[0];

    const first = await authed('get', `/api/study/courses/by-category/${cat.id}`, u.token);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ created: true, course: { name: cat.name, categoryId: cat.id, materialCount: 0, pageCount: 0 } });

    // Same course every time after that, with its counts.
    const m = (await uploadFile(u.token, first.body.course.id, makePdf(['Normalization removes redundancy from tables.']))).body.material;
    await waitReady(u.token, m.id);
    const again = await authed('get', `/api/study/courses/by-category/${cat.id}`, u.token);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ created: false, course: { id: first.body.course.id, materialCount: 1, pageCount: 1 } });

    // An older course already linked to the category is reused, not duplicated.
    const other = cats[1];
    const linked = (await authed('post', '/api/study/courses', u.token).send({ name: 'My own name', categoryId: other.id })).body.course;
    const reuse = await authed('get', `/api/study/courses/by-category/${other.id}`, u.token);
    expect(reuse.body).toMatchObject({ created: false, course: { id: linked.id, name: 'My own name' } });
    expect(await Course.countDocuments({ userId: u.userId })).toBe(2);
  });

  it("by-category only reaches my own categories and courses", async () => {
    const a = await makeUser();
    const b = await makeUser();
    const aCat = (await authed('get', '/api/user/categories', a.token)).body[0];
    const bCat = (await authed('get', '/api/user/categories', b.token)).body[0];
    expect((await authed('get', '/api/study/courses/by-category/not-a-category', a.token)).status).toBe(400);
    expect((await request(app).get(`/api/study/courses/by-category/${aCat.id}`)).status).toBe(401);

    const aCourse = (await authed('get', `/api/study/courses/by-category/${aCat.id}`, a.token)).body.course;
    const bCourse = (await authed('get', `/api/study/courses/by-category/${bCat.id}`, b.token)).body.course;
    expect(bCourse.id).not.toBe(aCourse.id);   // each user gets their own course, even for the same category name
    expect(await Course.countDocuments({ userId: a.userId })).toBe(1);
  });

  it("hides another user's course (404)", async () => {
    const a = await makeUser();
    const b = await makeUser();
    const c = await makeCourse(a.token);
    expect((await authed('patch', `/api/study/courses/${c.id}`, b.token).send({ name: 'mine' })).status).toBe(404);
    expect((await uploadFile(b.token, c.id, makePdf(['hello world, this is some text']))).status).toBe(404);
    expect((await authed('delete', `/api/study/courses/${c.id}`, b.token)).status).toBe(404);
  });
});

// ─── Uploads and extraction ──────────────────────────────────────────────────
describe('uploading materials', () => {
  it('extracts text per page and reads scanned pages with OCR', async () => {
    process.env.GEMINI_API_KEY = 'gk';
    ocrReturns({ 2: 'Second normal form (2NF): no partial dependency on part of a composite key.' });
    const u = await makeUser();
    const c = await makeCourse(u.token);

    const up = await uploadFile(u.token, c.id, makePdf(LECTURE));
    expect(up.status).toBe(202);
    expect(up.body.material).toMatchObject({ status: 'PROCESSING', fileName: 'lecture.pdf', mimeType: 'application/pdf' });

    const m = await waitReady(u.token, up.body.material.id);
    expect(m).toMatchObject({ status: 'READY', pageCount: 3, textPages: 2, ocrPages: 1, emptyPages: 0 });
    const ocrCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes(':generateContent'));
    expect(ocrCalls).toHaveLength(1);   // one OCR call for the scanned page (embeddings are separate calls)
    expect(JSON.parse(ocrCalls[0][1].body).contents[0].parts[1].text).toContain('pages 2 of this PDF');

    const pages = (await authed('get', `/api/study/materials/${m.id}/pages`, u.token)).body.pages;
    expect(pages.map(p => [p.page, p.source])).toEqual([[1, 'text'], [2, 'ocr'], [3, 'text']]);
    expect(pages[0].text).toContain('First normal form (1NF)');
    expect(pages[1].text).toContain('2NF');

    const list = (await authed('get', '/api/study/courses', u.token)).body.courses[0];
    expect(list).toMatchObject({ materialCount: 1, pageCount: 3 });
  });

  it('keeps scanned pages empty (but succeeds) when no OCR key is set', async () => {
    const u = await makeUser();
    const c = await makeCourse(u.token);
    const up = await uploadFile(u.token, c.id, makePdf(LECTURE));
    const m = await waitReady(u.token, up.body.material.id);
    expect(m).toMatchObject({ status: 'READY', pageCount: 3, textPages: 2, ocrPages: 0, emptyPages: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads a photo of notes with OCR', async () => {
    process.env.GEMINI_API_KEY = 'gk';
    ocrReturns({ 1: 'Board notes: a primary key uniquely identifies each row in a table.' });
    const u = await makeUser();
    const c = await makeCourse(u.token);
    const up = await uploadFile(u.token, c.id, PNG, 'board.png');
    expect(up.body.material.mimeType).toBe('image/png');
    const m = await waitReady(u.token, up.body.material.id);
    expect(m).toMatchObject({ status: 'READY', pageCount: 1, ocrPages: 1 });
  });

  it('fails a photo with a clear message when it has no readable text', async () => {
    const u = await makeUser();
    const c = await makeCourse(u.token);
    const up = await uploadFile(u.token, c.id, PNG, 'blank.png');
    const m = await waitReady(u.token, up.body.material.id);
    expect(m).toMatchObject({ status: 'FAILED', error: "Couldn't find any readable text in this file." });
    expect(await MaterialPage.countDocuments({ materialId: m.id })).toBe(0);
  });

  it('fails a broken PDF with a clear message', async () => {
    const u = await makeUser();
    const c = await makeCourse(u.token);
    const up = await uploadFile(u.token, c.id, Buffer.from('%PDF-1.4\nthis is not really a pdf at all'));
    const m = await waitReady(u.token, up.body.material.id);
    expect(m).toMatchObject({ status: 'FAILED', error: "Couldn't read this file. Make sure it's a valid PDF." });
  });

  it('checks the real file type, not the name', async () => {
    const u = await makeUser();
    const c = await makeCourse(u.token);
    const r = await uploadFile(u.token, c.id, Buffer.from('just some text pretending to be a pdf'), 'notes.pdf');
    expect(r.status).toBe(400);
    expect(sniffMimeType(makePdf(['x']))).toBe('application/pdf');
    expect(sniffMimeType(PNG)).toBe('image/png');
  });

  it('rejects files over 20 MB and requests without a file', async () => {
    const u = await makeUser();
    const c = await makeCourse(u.token);
    expect((await uploadFile(u.token, c.id, Buffer.alloc(21 * 1024 * 1024, 0x25))).status).toBe(413);
    expect((await authed('post', `/api/study/courses/${c.id}/materials`, u.token).send({})).status).toBe(400);
  });

  it('reports an interrupted upload as FAILED', async () => {
    const u = await makeUser();
    const c = await makeCourse(u.token);
    const m = await StudyMaterial.create({
      userId: u.userId, courseId: c.id, fileName: 'old.pdf', mimeType: 'application/pdf', sizeBytes: 10,
      createdAt: new Date(Date.now() - 60 * 60_000),
    });
    const r = await authed('get', `/api/study/materials/${m._id}`, u.token);
    expect(r.body.material).toMatchObject({ status: 'FAILED', error: 'Processing was interrupted. Please upload the file again.' });
  });
});

// ─── Deletion ────────────────────────────────────────────────────────────────
describe('deleting', () => {
  it('deleting a material removes its text; deleting a course removes everything in it', async () => {
    const u = await makeUser();
    const c = await makeCourse(u.token);
    const a = await waitReady(u.token, (await uploadFile(u.token, c.id, makePdf(LECTURE))).body.material.id);
    const b = await waitReady(u.token, (await uploadFile(u.token, c.id, makePdf(LECTURE))).body.material.id);
    expect(await MaterialPage.countDocuments({ userId: u.userId })).toBe(6);

    expect((await authed('delete', `/api/study/materials/${a.id}`, u.token)).body).toEqual({ deleted: true });
    expect(await MaterialPage.countDocuments({ materialId: a.id })).toBe(0);
    expect(await MaterialPage.countDocuments({ materialId: b.id })).toBe(3);

    await authed('delete', `/api/study/courses/${c.id}`, u.token);
    expect(await StudyMaterial.countDocuments({ userId: u.userId })).toBe(0);
    expect(await MaterialPage.countDocuments({ userId: u.userId })).toBe(0);
  });

  it("hides another user's material and its text (404)", async () => {
    const a = await makeUser();
    const b = await makeUser();
    const c = await makeCourse(a.token);
    const m = await waitReady(a.token, (await uploadFile(a.token, c.id, makePdf(LECTURE))).body.material.id);
    expect((await authed('get', `/api/study/materials/${m.id}`, b.token)).status).toBe(404);
    expect((await authed('get', `/api/study/materials/${m.id}/pages`, b.token)).status).toBe(404);
    expect((await authed('delete', `/api/study/materials/${m.id}`, b.token)).status).toBe(404);
  });

  it('account deletion removes all study data', async () => {
    const u = await makeUser();
    const c = await makeCourse(u.token);
    await waitReady(u.token, (await uploadFile(u.token, c.id, makePdf(LECTURE))).body.material.id);
    await authed('delete', '/api/user/me', u.token);
    expect(await Course.countDocuments({ userId: u.userId })).toBe(0);
    expect(await StudyMaterial.countDocuments({ userId: u.userId })).toBe(0);
    expect(await MaterialPage.countDocuments({ userId: u.userId })).toBe(0);
  });
});
