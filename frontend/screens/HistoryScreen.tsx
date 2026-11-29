// frontend/screens/HistoryScreen.tsx
// Screen 2 of the "AI Insights + Study" design: the Calendar. One feed
// (GET /planner/calendar) shows past sessions, deadlines and planned study
// blocks in a Day / Week / Month view. Past sessions keep History's delete
// (long-press a session).
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, Platform, Alert,
  ActivityIndicator, RefreshControl,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { NavProps } from '../App';
import Card from '../components/Card';
import AddToCalendarSheet from '../components/AddToCalendarSheet';
import { DayMarkers, MarkerLegend, MonthGrid, type DayMarks } from '../components/CalendarGrid';
import { ui, courseColor } from '../constants/theme';
import { useResponsive } from '../utils/responsive';
import { toDateStr, computeStreak, normalizeBreakFields, type SessionRecord } from '../store/sessions';
import { apiFetch } from '../api/client';
import { getCalendar, deleteTask, type CalendarFeed, type PlanBlock, type StudyTask, type TaskKind } from '../api/planner';
import {
  addDays, mondayOf, firstOfMonth, lastOfMonth, parseDay, shortDay, dayMonth, longDay, monthLabel, clock12,
} from '../utils/dates';
import { hLight, hSelection } from '../utils/haptics';

type CalView = 'day' | 'week' | 'month';
const VIEWS: { id: CalView; label: string }[] = [
  { id: 'day', label: 'Day' }, { id: 'week', label: 'Week' }, { id: 'month', label: 'Month' },
];
const KIND_LABEL: Record<TaskKind, string> = { EXAM: 'Exam', QUIZ: 'Quiz', ASSIGNMENT: 'Assignment', STUDY: 'Study' };

type Feed = Omit<CalendarFeed, 'sessions'> & { sessions: SessionRecord[] };

type Row =
  | { type: 'due';  key: string; task: StudyTask }
  | { type: 'plan'; key: string; block: PlanBlock }
  | { type: 'done'; key: string; session: SessionRecord };

export default function HistoryScreen({ nav }: { nav: NavProps }) {
  const { sidePadding } = useResponsive();
  const categories = nav.user.categories ?? [];
  const clientToday = toDateStr(new Date());

  const [view,      setView]      = useState<CalView>('week');
  const [selDay,    setSelDay]    = useState(clientToday);
  const [weekStart, setWeekStart] = useState(mondayOf(clientToday));
  const [month,     setMonth]     = useState(() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() }; });
  const [feed,      setFeed]      = useState<Feed | null>(null);
  const [loading,   setLoading]   = useState(true);
  const [error,     setError]     = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [addOpen,   setAddOpen]   = useState(false);

  const today = feed?.today ?? clientToday;

  // The range the current view shows (the day view keeps its week, for the strip).
  const [from, to] = view === 'month'
    ? [firstOfMonth(month.y, month.m), lastOfMonth(month.y, month.m)]
    : [weekStart, addDays(weekStart, 6)];

  const load = useCallback(async () => {
    try {
      const f = await getCalendar(from, to, nav.token);
      setFeed({ ...f, sessions: f.sessions.map(normalizeBreakFields) });
      setError(false);
    } catch (e: any) {
      if (e?.status === 401) { nav.signOut(); return; }
      setError(true);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, to, nav.token]);

  useEffect(() => { load(); }, [load]);

  // ── Markers ──
  const marksByDay = useMemo(() => {
    const m: Record<string, DayMarks> = {};
    const mark = (d: string, k: keyof DayMarks) => { (m[d] ??= {})[k] = true; };
    feed?.sessions.forEach(s => { if (s.completed) mark(s.dateStr, 'done'); });
    feed?.deadlines.forEach(t => mark(t.deadline, 'due'));
    feed?.blocks.forEach(b => { if (b.status === 'PLANNED' && b.dateStr >= today) mark(b.dateStr, 'plan'); });
    return m;
  }, [feed, today]);
  const marksFor = (d: string) => marksByDay[d] ?? {};

  // ── Rows per day: due, then planned, then done ──
  const rowsFor = (d: string): Row[] => {
    if (!feed) return [];
    const rows: Row[] = [];
    feed.deadlines.filter(t => t.deadline === d)
      .forEach(t => rows.push({ type: 'due', key: `t${t.id}`, task: t }));
    // DONE blocks are already shown as their session.
    feed.blocks.filter(b => b.dateStr === d && b.status !== 'DONE')
      .forEach(b => rows.push({ type: 'plan', key: `b${b.id}`, block: b }));
    feed.sessions.filter(s => s.dateStr === d)
      .sort((a, b) => b.startTime.localeCompare(a.startTime))
      .forEach(s => rows.push({ type: 'done', key: `s${s.id}`, session: s }));
    return rows;
  };

  // Today and the days after it first, then past days, newest first.
  const viewDays = useMemo(() => {
    if (view === 'day') return [selDay];
    const days: string[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
    return [...days.filter(d => d >= today), ...days.filter(d => d < today).reverse()];
  }, [view, selDay, from, to, today]);

  const sections = viewDays
    .map(d => ({ day: d, rows: rowsFor(d) }))
    .filter(s => s.rows.length > 0);

  const dayLabel = (d: string) => {
    const prefix = d === today ? 'TODAY · ' : d === addDays(today, 1) ? 'TOMORROW · ' : d === addDays(today, -1) ? 'YESTERDAY · ' : '';
    return prefix + shortDay(d).toUpperCase();
  };

  // ── Stats for the range shown ──
  const sessionCount   = feed?.sessions.length ?? 0;
  const completedCount = feed?.sessions.filter(s => s.completed).length ?? 0;
  const plannedCount   = feed?.blocks.filter(b => b.status === 'PLANNED' && b.dateStr >= today).length ?? 0;
  const streak = computeStreak(nav.sessions);

  // ── Actions ──
  const pickView = (v: CalView) => {
    hSelection();
    if (v === 'day')   setWeekStart(mondayOf(selDay));
    if (v === 'month') { const d = parseDay(view === 'day' ? selDay : weekStart); setMonth({ y: d.getFullYear(), m: d.getMonth() }); }
    if (v === 'week' && view === 'month') {
      // Back to the week of the month's first day, or this week if it's this month.
      const first = firstOfMonth(month.y, month.m);
      setWeekStart(mondayOf(today >= first && today <= lastOfMonth(month.y, month.m) ? today : first));
    }
    setView(v);
  };

  const openDay = (d: string) => {
    hSelection();
    setSelDay(d);
    setWeekStart(mondayOf(d));
    setView('day');
  };

  const shiftWeek  = (n: number) => { hSelection(); setWeekStart(w => addDays(w, 7 * n)); };
  const shiftMonth = (n: number) => {
    hSelection();
    setMonth(v => { const d = new Date(v.y, v.m + n, 1); return { y: d.getFullYear(), m: d.getMonth() }; });
  };

  const removeTask = (t: StudyTask) =>
    Alert.alert('Remove from calendar?', `"${t.title}" will be removed, and the planner won't schedule study for it.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove', style: 'destructive', onPress: async () => {
          try { await deleteTask(t.id, nav.token); load(); }
          catch (e: any) { Alert.alert("Couldn't remove it", e?.message || 'Please try again.'); }
        },
      },
    ]);

  const deleteSession = (s: SessionRecord) =>
    Alert.alert('Delete Session', 'Remove this session from history?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete', style: 'destructive', onPress: () => {
          nav.deleteSession(s.id);
          setFeed(f => (f ? { ...f, sessions: f.sessions.filter(x => x.id !== s.id) } : f));
          apiFetch(`/sessions/${s.id}`, nav.token, { method: 'DELETE' })
            .catch(() => { nav.addSession(s); load(); });
        },
      },
    ]);

  // Start a planned block: Create Session prefilled (docs/planner-frontend.md §3.6).
  const startBlock = (b: PlanBlock) => {
    hLight();
    nav.navigate('CreateSession', {
      categoryId:  b.categoryId,
      customName:  b.taskTitle ?? 'Study',
      minutes:     String(b.durationMinutes),
      planBlockId: b.id,
    });
  };

  // ── Row rendering ──
  const renderRow = (r: Row) => {
    if (r.type === 'due') {
      const t = r.task;
      return (
        <View key={r.key} style={[styles.row, styles.rowDue]}>
          <View style={styles.rowText}>
            <View style={styles.rowTitleLine}>
              <View style={[styles.rowDot, { backgroundColor: courseColor(t.categoryId, categories) }]} />
              <Text style={styles.rowTitle} numberOfLines={1}>{t.title}</Text>
            </View>
            <Text style={styles.rowMeta}>
              {t.status === 'DONE' ? 'Done' : t.deadlineTime ? `Due ${clock12(t.deadlineTime)}` : 'Due'}
            </Text>
          </View>
          <View style={styles.pillDark}><Text style={styles.pillDarkText}>{KIND_LABEL[t.kind]}</Text></View>
          <TouchableOpacity style={styles.removeBtn} onPress={() => removeTask(t)} accessibilityLabel={`Remove ${t.title}`}>
            <Ionicons name="close" size={16} color={ui.color.textMuted} />
          </TouchableOpacity>
        </View>
      );
    }

    if (r.type === 'plan') {
      const b = r.block;
      const startable = b.status === 'PLANNED' && b.dateStr >= today;
      const statusPill =
        b.status === 'MISSED'      ? { label: 'Missed',      bg: ui.color.danger.bg,  fg: ui.color.danger.text }
        : b.status === 'SKIPPED'   ? { label: 'Skipped',     bg: ui.color.neutral.bg, fg: ui.color.neutral.text }
        : b.status === 'IN_PROGRESS' ? { label: 'In progress', bg: ui.color.plan.bg,  fg: ui.color.plan.text }
        : null;
      return (
        <View key={r.key} style={[styles.row, styles.rowPlan]}>
          <View style={styles.rowText}>
            <View style={styles.rowTitleLine}>
              <View style={[styles.rowDot, { backgroundColor: courseColor(b.categoryId, categories) }]} />
              <Text style={styles.rowTitle} numberOfLines={1}>{b.taskTitle ?? 'Study'}</Text>
            </View>
            <Text style={styles.rowMeta}>Planned by AI · {clock12(b.startTime)} · {b.durationMinutes} min</Text>
          </View>
          {startable && (
            <TouchableOpacity style={styles.startBtn} onPress={() => startBlock(b)} accessibilityLabel={`Start ${b.taskTitle ?? 'study block'}`}>
              <Ionicons name="play" size={10} color={ui.color.onDark} />
              <Text style={styles.startBtnText}>Start</Text>
            </TouchableOpacity>
          )}
          {statusPill && (
            <View style={[styles.pill, { backgroundColor: statusPill.bg }]}>
              <Text style={[styles.pillText, { color: statusPill.fg }]}>{statusPill.label}</Text>
            </View>
          )}
        </View>
      );
    }

    const s = r.session;
    const live = s.status === 'ACTIVE';
    const scored = s.completed && s.focusScore !== null;
    const breaks = s.breaksTaken > 0 ? ` · ${s.breaksTaken} break${s.breaksTaken === 1 ? '' : 's'}` : '';
    return (
      <TouchableOpacity
        key={r.key}
        style={[styles.row, styles.rowDone]}
        onLongPress={live ? undefined : () => deleteSession(s)}
        activeOpacity={0.85}
        accessibilityHint={live ? undefined : 'Long-press to delete'}
      >
        <View style={styles.rowText}>
          <View style={styles.rowTitleLine}>
            <View style={[styles.rowDot, { backgroundColor: ui.color.inkStrong }]} />
            <Text style={styles.rowTitle} numberOfLines={1}>{s.title}</Text>
          </View>
          <Text style={styles.rowMeta}>
            {s.duration} min · {s.startTime}{s.endTime ? `–${s.endTime}` : ''}{breaks}
          </Text>
        </View>
        {live ? (
          <View style={[styles.pill, { backgroundColor: ui.color.plan.bg }]}>
            <Text style={[styles.pillText, { color: ui.color.plan.text }]}>In progress</Text>
          </View>
        ) : scored ? (
          <View style={styles.pillDark}><Text style={styles.pillDarkText}>{s.focusScore}</Text></View>
        ) : (
          <View style={styles.pillOutline}><Text style={styles.pillOutlineText}>Abandoned</Text></View>
        )}
      </TouchableOpacity>
    );
  };

  // ── Week strip ──
  const weekDays = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
  const weekStrip = (
    <>
      <View style={styles.navRow}>
        <TouchableOpacity style={styles.roundBtn} onPress={() => shiftWeek(-1)} accessibilityLabel="Previous week">
          <Ionicons name="chevron-back" size={15} color={ui.color.ink} />
        </TouchableOpacity>
        <Text style={styles.navLabel}>{dayMonth(weekDays[0])} – {dayMonth(weekDays[6])}</Text>
        <TouchableOpacity style={styles.roundBtn} onPress={() => shiftWeek(1)} accessibilityLabel="Next week">
          <Ionicons name="chevron-forward" size={15} color={ui.color.ink} />
        </TouchableOpacity>
      </View>
      <View style={styles.weekRow}>
        {weekDays.map(d => {
          const sel = view === 'day' && d === selDay;
          const isToday = d === today;
          return (
            <TouchableOpacity
              key={d}
              style={styles.weekCell}
              onPress={() => openDay(d)}
              accessibilityLabel={longDay(d)}
              accessibilityState={{ selected: sel }}
            >
              <View style={[styles.weekNum, sel && styles.weekNumSel, (isToday || sel) && styles.weekNumRing]}>
                <Text style={[styles.weekNumText, sel && styles.weekNumTextSel]}>{parseDay(d).getDate()}</Text>
              </View>
              <DayMarkers marks={marksFor(d)} size={6} />
            </TouchableOpacity>
          );
        })}
      </View>
    </>
  );

  const monthBlock = (
    <>
      <View style={styles.navRow}>
        <TouchableOpacity style={styles.roundBtn} onPress={() => shiftMonth(-1)} accessibilityLabel="Previous month">
          <Ionicons name="chevron-back" size={15} color={ui.color.ink} />
        </TouchableOpacity>
        <Text style={styles.navLabel}>{monthLabel(month.y, month.m)}</Text>
        <TouchableOpacity style={styles.roundBtn} onPress={() => shiftMonth(1)} accessibilityLabel="Next month">
          <Ionicons name="chevron-forward" size={15} color={ui.color.ink} />
        </TouchableOpacity>
      </View>
      <MonthGrid year={month.y} month={month.m} today={today} marks={marksFor} onPick={openDay} />
    </>
  );

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.headerBtn} onPress={nav.openDrawer} accessibilityLabel="Open menu">
          <Ionicons name="chevron-back" size={22} color={ui.color.ink} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Calendar</Text>
        <TouchableOpacity style={styles.headerBtn} onPress={() => { hLight(); setAddOpen(true); }} accessibilityLabel="Add quiz, exam or assignment">
          <Ionicons name="add" size={24} color={ui.color.ink} />
        </TouchableOpacity>
      </View>

      <View style={[styles.segment, { marginHorizontal: ui.space.l3 + sidePadding }]}>
        {VIEWS.map(v => (
          <TouchableOpacity
            key={v.id}
            style={[styles.segBtn, view === v.id && styles.segBtnOn]}
            onPress={() => pickView(v.id)}
            accessibilityState={{ selected: view === v.id }}
          >
            <Text style={[styles.segText, view === v.id && styles.segTextOn]}>{v.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView
        contentContainerStyle={[styles.body, { paddingHorizontal: ui.space.l3 + sidePadding }]}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(); }} tintColor={ui.color.inkStrong} />}
      >
        <Card flat padding={0} style={styles.calCard}>
          <View style={styles.streakRow}>
            <View>
              <Text style={styles.streakNum}>{streak}</Text>
              <Text style={styles.streakLabel}>day streak</Text>
            </View>
            <Ionicons name="flame" size={22} color={ui.color.inkStrong} />
          </View>
          {view === 'month' ? monthBlock : weekStrip}
          <MarkerLegend />
        </Card>

        <View style={styles.statsRow}>
          {[
            { value: sessionCount,   label: 'Sessions' },
            { value: completedCount, label: 'Completed' },
            { value: plannedCount,   label: 'Planned ahead' },
          ].map(s => (
            <Card key={s.label} flat padding={ui.space.xl} style={styles.statCard}>
              <Text style={styles.statValue}>{s.value}</Text>
              <Text style={styles.statLabel}>{s.label}</Text>
            </Card>
          ))}
        </View>

        {loading && !feed && <ActivityIndicator color={ui.color.textMuted} style={styles.spinner} />}

        {error && (
          <TouchableOpacity style={styles.emptyBox} onPress={() => { setLoading(true); load(); }}>
            <Text style={styles.emptyText}>Couldn't load your calendar. Tap to try again.</Text>
          </TouchableOpacity>
        )}

        {sections.map(sec => (
          <View key={sec.day} style={styles.section}>
            <Text style={styles.sectionLabel}>{dayLabel(sec.day)}</Text>
            {sec.rows.map(renderRow)}
          </View>
        ))}

        {feed && !error && sections.length === 0 && (
          <View style={styles.emptyBox}>
            <Text style={styles.emptyText}>
              Nothing {view === 'day' ? 'on this day' : view === 'week' ? 'this week' : 'this month'}. Tap + to add a quiz, exam or assignment.
            </Text>
          </View>
        )}
      </ScrollView>

      <AddToCalendarSheet
        visible={addOpen}
        onClose={() => setAddOpen(false)}
        onAdded={() => load()}
        token={nav.token}
        categories={categories}
        today={today}
        marks={d => { const m = marksFor(d); return { due: m.due, plan: m.plan }; }}
      />
    </View>
  );
}

const C = ui.color;

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: C.ground },

  header: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: ui.space.xl,
    paddingTop: Platform.OS === 'ios' ? 50 : 30,
    height: (Platform.OS === 'ios' ? 50 : 30) + 64,
  },
  headerBtn:   { width: ui.hit, height: ui.hit, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { ...ui.type.title, color: C.ink },

  segment: {
    flexDirection: 'row', gap: ui.space.xs, padding: ui.space.xs,
    backgroundColor: C.segment, borderRadius: ui.radius.pill,
  },
  segBtn:    { flex: 1, height: 36, borderRadius: ui.radius.pill, alignItems: 'center', justifyContent: 'center' },
  segBtnOn:  { backgroundColor: C.inkStrong },
  segText:   { ...ui.type.buttonSm, color: C.ink },
  segTextOn: { color: C.onDark },

  body: { paddingTop: ui.space.xl, paddingBottom: 40, gap: ui.space.lg },

  calCard:     { paddingTop: ui.space.xxl, paddingHorizontal: ui.space.xxl, paddingBottom: ui.space.xl },
  streakRow:   { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  streakNum:   { ...ui.type.display, color: C.ink },
  streakLabel: { ...ui.type.caption, color: C.textMuted, marginTop: ui.space.xs },

  navRow:   { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: ui.space.xl },
  navLabel: { ...ui.type.buttonSm, color: C.ink },
  roundBtn: {
    width: 32, height: 32, borderRadius: 16, backgroundColor: C.ground,
    alignItems: 'center', justifyContent: 'center',
  },

  weekRow:  { flexDirection: 'row', gap: ui.space.xs, marginTop: ui.space.lg },
  weekCell: { flex: 1, height: 58, alignItems: 'center', gap: 5 },
  weekNum: {
    width: 32, height: 32, borderRadius: 16, borderWidth: 2, borderColor: C.track,
    backgroundColor: C.surface, alignItems: 'center', justifyContent: 'center',
  },
  weekNumRing:    { borderColor: C.inkStrong },
  weekNumSel:     { backgroundColor: C.inkStrong },
  weekNumText:    { fontSize: 12, fontWeight: '700', color: C.ink },
  weekNumTextSel: { color: C.onDark },

  statsRow:  { flexDirection: 'row', gap: ui.space.md },
  statCard:  { flex: 1, borderRadius: ui.radius.lg },
  statValue: { fontSize: 18, fontWeight: '700', color: C.ink },
  statLabel: { fontSize: 11, color: C.textMuted },

  spinner: { paddingVertical: ui.space.l6 },

  section:      { gap: ui.space.md },
  sectionLabel: { ...ui.type.capsLabel, color: C.textMuted, paddingTop: ui.space.md, paddingHorizontal: ui.space.xs },

  row: {
    flexDirection: 'row', alignItems: 'center', gap: ui.space.xl,
    paddingVertical: ui.space.xl, paddingHorizontal: ui.space.xxl,
    borderRadius: ui.radius.xl, borderWidth: 1,
  },
  rowDue:  { backgroundColor: C.due.bg, borderColor: C.due.border },
  rowPlan: { backgroundColor: C.surface, borderColor: C.plan.border, borderStyle: 'dashed' },
  rowDone: { backgroundColor: C.surface, borderColor: C.surface },
  rowText:      { flex: 1, minWidth: 0 },
  rowTitleLine: { flexDirection: 'row', alignItems: 'center', gap: ui.space.sm },
  rowDot:       { width: 8, height: 8, borderRadius: 4 },
  rowTitle:     { ...ui.type.itemTitle, color: C.ink, flexShrink: 1 },
  rowMeta:      { ...ui.type.caption, color: C.textMuted, marginTop: 3 },

  pill:            { paddingVertical: 4, paddingHorizontal: 9, borderRadius: ui.radius.pill },
  pillText:        { fontSize: 11, fontWeight: '700' },
  pillDark:        { paddingVertical: 4, paddingHorizontal: 9, borderRadius: ui.radius.pill, backgroundColor: C.inkStrong },
  pillDarkText:    { fontSize: 11, fontWeight: '700', color: C.onDark },
  pillOutline: {
    paddingVertical: 4, paddingHorizontal: 9, borderRadius: ui.radius.pill,
    borderWidth: 1, borderColor: C.borderStrong, backgroundColor: C.surface,
  },
  pillOutlineText: { fontSize: 11, fontWeight: '700', color: C.textMuted },
  removeBtn:       { width: 30, height: 30, alignItems: 'center', justifyContent: 'center', marginRight: -ui.space.sm },
  startBtn: {
    flexDirection: 'row', alignItems: 'center', gap: ui.space.xs,
    height: 32, paddingHorizontal: ui.space.xl, borderRadius: ui.radius.pill, backgroundColor: C.inkStrong,
  },
  startBtnText: { fontSize: 12, fontWeight: '600', color: C.onDark },

  emptyBox: {
    padding: ui.space.l3, borderRadius: ui.radius.xl,
    borderWidth: 1, borderStyle: 'dashed', borderColor: C.borderStrong,
  },
  emptyText: { ...ui.type.bodySm, color: C.textMuted, textAlign: 'center' },
});
