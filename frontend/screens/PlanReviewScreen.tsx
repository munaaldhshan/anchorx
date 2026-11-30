// frontend/screens/PlanReviewScreen.tsx
// Screen P3 of the "AI Insights + Study" design: step 2 of 3 — check the
// tasks the AI read (or add them by hand), then "Make my plan":
// POST /planner/tasks, then POST /planner/preview → the draft (P4).
// With reviewMode=saved (from P4's "Edit tasks") it edits the user's open
// tasks instead: changed ones are PATCHed, removed ones deleted, new ones added.
import React, { useEffect, useMemo, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, TextInput, Platform, Alert,
  ActivityIndicator, KeyboardAvoidingView,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { NavProps } from '../App';
import BottomSheet from '../components/BottomSheet';
import { MonthGrid } from '../components/CalendarGrid';
import { ui } from '../constants/theme';
import { useResponsive } from '../utils/responsive';
import { toDateStr } from '../store/sessions';
import {
  createTasks, previewPlan, listTasks, updateTask, deleteTask, DEFAULT_TASK_MINUTES,
  type DraftTask, type TaskKind, type NewTask, type StudyTask,
} from '../api/planner';
import { addDays, parseDay, monthLabel, shortDayMonth } from '../utils/dates';
import { hLight, hSelection } from '../utils/haptics';

const KINDS: { kind: TaskKind; label: string }[] = [
  { kind: 'EXAM', label: 'Exam' }, { kind: 'QUIZ', label: 'Quiz' },
  { kind: 'ASSIGNMENT', label: 'Assignment' }, { kind: 'STUDY', label: 'Study' },
];
const LEVELS: { value: 1 | 2 | 3; label: string }[] = [
  { value: 1, label: 'Easy' }, { value: 2, label: 'Medium' }, { value: 3, label: 'Hard' },
];
const STEP_MIN = 15;
const MIN_MIN  = 15;
const MAX_MIN  = 6000;

type Card = DraftTask & {
  key: string;
  source: 'AI' | 'MANUAL';
  timeTouched: boolean;   // hides "Suggested, change if needed" once edited
  error?: string;         // the server's message for this card
  id?: string;            // a saved task (edit mode)
  orig?: NewTask;         // its saved fields, to send only what changed
};

/** The fields the server stores, for diffing a saved task. */
const fieldsOf = (c: Card): NewTask => ({
  title: c.title.trim(), categoryId: c.categoryId ?? '', kind: c.kind,
  deadline: c.deadline, deadlineTime: c.deadlineTime, difficulty: c.difficulty,
  estimatedMinutes: c.estimatedMinutes,
});

const cardFromTask = (t: StudyTask): Card => {
  const card: Card = {
    key: `s${t.id}`, id: t.id,
    title: t.title, kind: t.kind, deadline: t.deadline, deadlineTime: t.deadlineTime,
    difficulty: t.difficulty, estimatedMinutes: t.estimatedMinutes,
    categoryId: t.categoryId, courseName: '', estimateSource: 'user',
    source: t.source, timeTouched: true,
  };
  return { ...card, orig: fieldsOf(card) };
};

const fmtTime = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60}m` : ''}` : `${m} min`);

function parseJSON<T>(raw: string | undefined, fallback: T): T {
  try { return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
}

export default function PlanReviewScreen({ nav }: { nav: NavProps }) {
  const { sidePadding } = useResponsive();
  const categories = nav.user.categories ?? [];
  const today = toDateStr(new Date());

  const blankCard = (): Card => ({
    key: `c${Date.now()}${Math.random()}`,
    title: '', kind: 'EXAM', deadline: addDays(today, 1), deadlineTime: null,
    difficulty: 2, estimatedMinutes: DEFAULT_TASK_MINUTES.EXAM,
    categoryId: categories[0]?.id ?? null, courseName: '', estimateSource: 'default',
    source: 'MANUAL', timeTouched: false,
  });

  const savedMode = nav.params.reviewMode === 'saved';

  // From P2: the AI's draft tasks (or none for "Add manually"), its questions and notice.
  // In saved mode the cards load from the server below.
  const [cards, setCards] = useState<Card[]>(() => {
    if (savedMode) return [];
    const drafts = parseJSON<DraftTask[]>(nav.params.draftTasks, []);
    if (drafts.length === 0) return [blankCard()];
    return drafts.map((t, i) => ({
      ...t,
      key: `d${i}`,
      deadline: t.deadline < today ? today : t.deadline,
      source: 'AI' as const,
      timeTouched: false,
    }));
  });
  const questions = useMemo(
    () => (savedMode ? [] : parseJSON<string[]>(nav.params.draftQuestions, [])),
    [savedMode, nav.params.draftQuestions],
  );
  const notice = savedMode ? '' : (nav.params.draftNotice || '');

  const [loadingSaved, setLoadingSaved] = useState(savedMode);
  const [removedIds,   setRemovedIds]   = useState<string[]>([]);

  useEffect(() => {
    if (!savedMode) return;
    listTasks(nav.token)
      .then(res => setCards(res.tasks.map(cardFromTask)))
      .catch((e: any) => {
        if (e?.status === 401) { nav.signOut(); return; }
        Alert.alert("Couldn't load your tasks", e?.message || 'Please try again.');
      })
      .finally(() => setLoadingSaved(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [busy,      setBusy]      = useState(false);
  const [savedOnce, setSavedOnce] = useState(false);   // tasks saved; a retry only rebuilds the plan
  const [dateFor,   setDateFor]   = useState<string | null>(null);
  const [view,      setView]      = useState({ y: 0, m: 0 });

  const update = (key: string, patch: Partial<Card>) =>
    setCards(cs => cs.map(c => (c.key === key ? { ...c, ...patch, error: undefined } : c)));

  const cycleSubject = (c: Card) => {
    if (categories.length === 0) return;
    hSelection();
    const i = categories.findIndex(x => x.id === c.categoryId);
    update(c.key, { categoryId: categories[(i + 1) % categories.length].id });
  };

  const cycleKind = (c: Card) => {
    hSelection();
    const i = KINDS.findIndex(k => k.kind === c.kind);
    const next = KINDS[(i + 1) % KINDS.length].kind;
    // An untouched default estimate follows the new type.
    update(c.key, {
      kind: next,
      ...(c.estimateSource === 'default' && !c.timeTouched ? { estimatedMinutes: DEFAULT_TASK_MINUTES[next] } : {}),
    });
  };

  const stepTime = (c: Card, dir: 1 | -1) => {
    hSelection();
    const next = Math.min(MAX_MIN, Math.max(MIN_MIN, c.estimatedMinutes + dir * STEP_MIN));
    update(c.key, { estimatedMinutes: next, timeTouched: true });
  };

  const openDate = (c: Card) => {
    hLight();
    const d = parseDay(c.deadline);
    setView({ y: d.getFullYear(), m: d.getMonth() });
    setDateFor(c.key);
  };

  const removeCard = (c: Card) => {
    hLight();
    setCards(cs => cs.filter(x => x.key !== c.key));
    if (c.id) setRemovedIds(ids => [...ids, c.id!]);   // deleted on "Make my plan"
  };
  const addCard    = () => { hLight(); setCards(cs => [...cs, blankCard()]); };

  // Every card needs a title and a subject.
  const missingSubject = cards.filter(c => !c.categoryId).length;
  const missingTitle   = cards.filter(c => !c.title.trim()).length;
  const blocked = loadingSaved || cards.length === 0 || missingSubject > 0 || missingTitle > 0;
  const makeLabel =
    cards.length === 0 ? 'Add a task first'
    : missingSubject > 0 ? `Pick a subject for ${missingSubject} task${missingSubject === 1 ? '' : 's'}`
    : missingTitle > 0 ? `Name ${missingTitle} task${missingTitle === 1 ? '' : 's'}`
    : 'Make my plan';

  const makePlan = async () => {
    if (blocked || busy) return;
    hLight();
    setBusy(true);
    try {
      if (savedMode) {
        // Apply only the edits; each saved task is updated where it is.
        for (const id of removedIds) await deleteTask(id, nav.token).catch(() => {});
        setRemovedIds([]);
        for (const c of cards.filter(x => x.id && x.orig)) {
          const now = fieldsOf(c);
          const patch: Partial<NewTask> = {};
          (Object.keys(now) as (keyof NewTask)[]).forEach(k => {
            if (now[k] !== c.orig![k]) (patch as any)[k] = now[k];
          });
          if (Object.keys(patch).length) {
            try {
              await updateTask(c.id!, patch, nav.token);
              setCards(cs => cs.map(x => (x.key === c.key ? { ...x, orig: now } : x)));
            } catch (e: any) {
              if (e?.status === 400) {
                setCards(cs => cs.map(x => (x.key === c.key ? { ...x, error: sentence(String(e.message).replace(/^task\./, '')) } : x)));
                return;
              }
              throw e;
            }
          }
        }
        const fresh = cards.filter(x => !x.id);
        if (fresh.length) {
          const res = await createTasks(fresh.map(c => ({ ...fieldsOf(c), categoryId: c.categoryId!, source: c.source })), nav.token);
          // They're saved now: keep them as saved cards so a retry doesn't add them again.
          setCards(cs => [...cs.filter(x => x.id), ...res.tasks.map(cardFromTask)]);
        }
      } else if (!savedOnce) {
        const tasks: NewTask[] = cards.map(c => ({
          title:            c.title.trim(),
          categoryId:       c.categoryId!,
          kind:             c.kind,
          deadline:         c.deadline,
          deadlineTime:     c.deadlineTime,
          difficulty:       c.difficulty,
          estimatedMinutes: c.estimatedMinutes,
          source:           c.source,
        }));
        await createTasks(tasks, nav.token);
        setSavedOnce(true);
      }
      await previewPlan(nav.token);
      nav.navigate('PlanPreview');
    } catch (e: any) {
      if (e?.status === 401) { nav.signOut(); return; }
      const msg: string = e?.message || 'Something went wrong. Please try again.';
      // Validation messages name the card: "tasks[1].deadline must not be in the past".
      const m = /tasks\[(\d+)\]\.?(.*)$/.exec(msg);
      if (e?.status === 400 && m && cards[Number(m[1])]) {
        const key = cards[Number(m[1])].key;
        setCards(cs => cs.map(c => (c.key === key ? { ...c, error: sentence(m[2] || msg) } : c)));
      } else {
        Alert.alert(
          savedOnce ? 'Tasks saved, plan not ready' : "Couldn't make your plan",
          e?.status === 429 ? 'Slow down — try again in a minute.' : msg,
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const dateCard = cards.find(c => c.key === dateFor) ?? null;
  const t = parseDay(today);
  const atFirstMonth = view.y === t.getFullYear() && view.m === t.getMonth();

  const renderCard = (c: Card) => {
    const subject = categories.find(x => x.id === c.categoryId);
    const missing = !subject;
    const note = c.error
      ? { text: c.error, danger: true }
      : missing
      ? { text: c.courseName ? `The AI read "${c.courseName}" — pick a subject.` : 'Pick a subject.', danger: true }
      : c.estimateSource === 'default' && !c.timeTouched
      ? { text: 'Suggested study time, change if needed.', danger: false }
      : null;
    return (
      <View key={c.key} style={[styles.card, (missing || c.error) && styles.cardError]}>
        <View style={styles.cardTop}>
          <TextInput
            style={styles.titleInput}
            value={c.title}
            onChangeText={v => update(c.key, { title: v })}
            placeholder="Task name, e.g. Physics quiz"
            placeholderTextColor={ui.color.textMuted}
            maxLength={100}
            multiline
            accessibilityLabel="Task name"
          />
          <TouchableOpacity style={styles.removeBtn} onPress={() => removeCard(c)} accessibilityLabel={`Remove ${c.title || 'task'}`}>
            <Ionicons name="close" size={14} color={ui.color.textMuted} />
          </TouchableOpacity>
        </View>

        <View style={styles.grid}>
          <View style={styles.field}>
            <Text style={styles.fieldLabel}>SUBJECT</Text>
            <TouchableOpacity
              style={[styles.box, missing && styles.boxError]}
              onPress={() => cycleSubject(c)}
              accessibilityLabel="Change subject"
              accessibilityHint="Tap to go to the next subject"
            >
              <Text style={[styles.boxText, missing && styles.boxTextError]} numberOfLines={1}>
                {subject?.name ?? (categories.length ? 'Pick one' : 'No subjects')}
              </Text>
            </TouchableOpacity>
          </View>
          <View style={styles.field}>
            <Text style={styles.fieldLabel}>TYPE</Text>
            <TouchableOpacity style={styles.box} onPress={() => cycleKind(c)} accessibilityLabel="Change type">
              <Text style={styles.boxText}>{KINDS.find(k => k.kind === c.kind)!.label}</Text>
            </TouchableOpacity>
          </View>
          <View style={styles.field}>
            <Text style={styles.fieldLabel}>DEADLINE</Text>
            <TouchableOpacity style={styles.box} onPress={() => openDate(c)} accessibilityLabel="Change deadline">
              <Text style={styles.boxText}>{shortDayMonth(c.deadline)}</Text>
            </TouchableOpacity>
          </View>
          <View style={styles.field}>
            <Text style={styles.fieldLabel}>STUDY TIME</Text>
            <View style={[styles.box, styles.stepBox]}>
              <TouchableOpacity style={styles.stepBtn} onPress={() => stepTime(c, -1)} disabled={c.estimatedMinutes <= MIN_MIN} accessibilityLabel="Less time">
                <Text style={styles.stepBtnText}>−</Text>
              </TouchableOpacity>
              <Text style={styles.stepValue}>{fmtTime(c.estimatedMinutes)}</Text>
              <TouchableOpacity style={styles.stepBtn} onPress={() => stepTime(c, 1)} disabled={c.estimatedMinutes >= MAX_MIN} accessibilityLabel="More time">
                <Text style={styles.stepBtnText}>+</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>

        <View>
          <Text style={styles.fieldLabel}>DIFFICULTY</Text>
          <View style={styles.levels}>
            {LEVELS.map(l => {
              const on = c.difficulty === l.value;
              return (
                <TouchableOpacity
                  key={l.value}
                  style={[styles.level, on && styles.levelOn]}
                  onPress={() => { hSelection(); update(c.key, { difficulty: l.value }); }}
                  accessibilityState={{ selected: on }}
                >
                  <Text style={[styles.levelText, on && styles.levelTextOn]}>{l.label}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        {note && <Text style={[styles.note, note.danger && styles.noteDanger]}>{note.text}</Text>}
      </View>
    );
  };

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={styles.header}>
        <TouchableOpacity
          style={styles.headerBtn}
          onPress={() => nav.navigate(savedMode ? 'PlanPreview' : 'PlanInput')}
          accessibilityLabel="Back"
        >
          <Ionicons name="chevron-back" size={22} color={ui.color.ink} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>{savedMode ? 'Edit your tasks' : 'Check your tasks'}</Text>
      </View>

      <ScrollView
        contentContainerStyle={[styles.body, { paddingHorizontal: ui.space.l3 + sidePadding }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <Text style={styles.step}>STEP 2 OF 3</Text>

        {!!notice && (
          <View style={styles.hint}>
            <Ionicons name="information-circle-outline" size={16} color={ui.color.due.mark} />
            <Text style={styles.hintText}>{notice}</Text>
          </View>
        )}
        {questions.map((q, i) => (
          <View key={i} style={styles.hint}>
            <Ionicons name="sparkles" size={15} color={ui.color.due.mark} />
            <Text style={styles.hintText}>{q}</Text>
          </View>
        ))}

        {loadingSaved && <ActivityIndicator color={ui.color.textMuted} style={styles.loading} />}
        {cards.map(renderCard)}

        <TouchableOpacity style={styles.addBtn} onPress={addCard} disabled={busy}>
          <Text style={styles.addBtnText}>+ Add task</Text>
        </TouchableOpacity>
      </ScrollView>

      <View style={[styles.footer, { paddingHorizontal: ui.space.l3 + sidePadding }]}>
        <TouchableOpacity
          style={[styles.makeBtn, (blocked || busy) && styles.makeBtnOff]}
          onPress={makePlan}
          disabled={blocked || busy}
          activeOpacity={0.85}
        >
          {busy ? (
            <>
              <ActivityIndicator color={ui.color.onDark} />
              <Text style={styles.makeBtnText}>Making your plan…</Text>
            </>
          ) : (
            <Text style={styles.makeBtnText}>{makeLabel}</Text>
          )}
        </TouchableOpacity>
      </View>

      <BottomSheet visible={!!dateCard} onClose={() => setDateFor(null)} title="Deadline">
        {dateCard && (
          <>
            <View style={styles.monthNav}>
              <TouchableOpacity
                style={[styles.roundBtn, atFirstMonth && styles.roundBtnOff]}
                onPress={() => setView(v => { const d = new Date(v.y, v.m - 1, 1); return { y: d.getFullYear(), m: d.getMonth() }; })}
                disabled={atFirstMonth}
                accessibilityLabel="Previous month"
              >
                <Ionicons name="chevron-back" size={15} color={ui.color.ink} />
              </TouchableOpacity>
              <Text style={styles.monthText}>{monthLabel(view.y, view.m)}</Text>
              <TouchableOpacity
                style={styles.roundBtn}
                onPress={() => setView(v => { const d = new Date(v.y, v.m + 1, 1); return { y: d.getFullYear(), m: d.getMonth() }; })}
                accessibilityLabel="Next month"
              >
                <Ionicons name="chevron-forward" size={15} color={ui.color.ink} />
              </TouchableOpacity>
            </View>
            <MonthGrid
              year={view.y}
              month={view.m}
              today={today}
              selected={dateCard.deadline}
              minDate={today}
              onPick={d => { hSelection(); update(dateCard.key, { deadline: d }); setDateFor(null); }}
              cellHeight={40}
            />
          </>
        )}
      </BottomSheet>
    </KeyboardAvoidingView>
  );
}

/** "deadline must not be in the past" → "Deadline must not be in the past." */
function sentence(s: string): string {
  const t = s.trim();
  if (!t) return t;
  const out = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(out) ? out : `${out}.`;
}

const C = ui.color;

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: C.ground },

  header: {
    flexDirection: 'row', alignItems: 'center', gap: ui.space.xs,
    paddingHorizontal: ui.space.xl,
    paddingTop: Platform.OS === 'ios' ? 50 : 30,
    height: (Platform.OS === 'ios' ? 50 : 30) + 64,
  },
  headerBtn:   { width: ui.hit, height: ui.hit, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { ...ui.type.title, color: C.ink },

  body: { paddingBottom: ui.space.l3, gap: ui.space.lg },
  step: { fontSize: 12, fontWeight: '600', color: C.textMuted, paddingHorizontal: ui.space.xs },
  loading: { paddingVertical: ui.space.l6 },

  hint: {
    flexDirection: 'row', alignItems: 'flex-start', gap: ui.space.md,
    paddingVertical: ui.space.xl, paddingHorizontal: ui.space.xxl,
    borderRadius: ui.radius.lg, backgroundColor: C.due.bg,
  },
  hintText: { ...ui.type.bodySm, flex: 1, color: C.due.text },

  card: {
    backgroundColor: C.surface, borderRadius: ui.radius.xxl, padding: ui.space.xxl, gap: ui.space.xl,
    borderWidth: 1.5, borderColor: C.surface,
  },
  cardError:  { borderColor: C.danger.border },
  cardTop:    { flexDirection: 'row', alignItems: 'flex-start', gap: ui.space.md },
  titleInput: { flex: 1, fontSize: 15, fontWeight: '700', lineHeight: 20, color: C.ink, padding: 0, minHeight: 22 },
  removeBtn: {
    width: 30, height: 30, borderRadius: 15, backgroundColor: C.ground,
    alignItems: 'center', justifyContent: 'center',
  },

  grid:       { flexDirection: 'row', flexWrap: 'wrap', gap: ui.space.lg },
  field:      { width: '47.5%', flexGrow: 1 },
  fieldLabel: { fontSize: 11, fontWeight: '600', color: C.textMuted, marginBottom: ui.space.xs },
  box: {
    height: 38, borderRadius: ui.radius.sm, borderWidth: 1, borderColor: C.border,
    justifyContent: 'center', paddingHorizontal: ui.space.lg, backgroundColor: C.surface,
  },
  boxError:     { backgroundColor: C.danger.bg, borderColor: C.danger.border },
  boxText:      { fontSize: 13, fontWeight: '600', color: C.ink },
  boxTextError: { color: C.danger.text },
  stepBox:      { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: ui.space.xs },
  stepBtn: {
    width: 30, height: 30, borderRadius: ui.radius.xs, backgroundColor: C.ground,
    alignItems: 'center', justifyContent: 'center',
  },
  stepBtnText: { fontSize: 16, fontWeight: '700', color: C.ink },
  stepValue:   { fontSize: 13, fontWeight: '700', color: C.ink },

  levels:      { flexDirection: 'row', gap: ui.space.sm },
  level: {
    flex: 1, height: 34, borderRadius: ui.radius.sm, borderWidth: 1, borderColor: C.border,
    alignItems: 'center', justifyContent: 'center', backgroundColor: C.surface,
  },
  levelOn:     { backgroundColor: C.inkStrong, borderColor: C.inkStrong },
  levelText:   { fontSize: 12, fontWeight: '600', color: C.ink },
  levelTextOn: { color: C.onDark },

  note:       { fontSize: 12, color: C.textMuted },
  noteDanger: { color: C.danger.text },

  addBtn: {
    height: 48, borderRadius: ui.radius.lg, borderWidth: 1.5, borderStyle: 'dashed', borderColor: C.textSubtle,
    alignItems: 'center', justifyContent: 'center',
  },
  addBtnText: { fontSize: 14, fontWeight: '600', color: C.ink },

  footer:  { paddingTop: ui.space.md, paddingBottom: Platform.OS === 'ios' ? 28 : ui.space.l6 },
  makeBtn: {
    height: 52, borderRadius: ui.radius.xl, backgroundColor: C.inkStrong,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: ui.space.md,
  },
  makeBtnOff:  { backgroundColor: C.textSubtle },
  makeBtnText: { ...ui.type.button, color: C.onDark },

  monthNav:   { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  monthText:  { ...ui.type.buttonSm, color: C.ink },
  roundBtn: {
    width: 32, height: 32, borderRadius: 16, backgroundColor: C.ground,
    alignItems: 'center', justifyContent: 'center',
  },
  roundBtnOff: { opacity: 0.4 },
});
