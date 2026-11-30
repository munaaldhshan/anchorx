// frontend/screens/PlannerScreen.tsx
// Screen P1 of the "AI Insights + Study" design: the Study Planner. Shows the
// ACTIVE plan (GET /planner/plan): its explanation and totals, the re-plan
// banner, warnings, and the blocks by day with Start / Skip / Move.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, Platform, Alert,
  ActivityIndicator, RefreshControl,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { NavProps } from '../App';
import Card from '../components/Card';
import BottomSheet from '../components/BottomSheet';
import { ui, courseColor } from '../constants/theme';
import { useResponsive } from '../utils/responsive';
import { toDateStr } from '../store/sessions';
import { getActivePlan, skipBlock, moveBlock, replan, type PlanBlock, type StudyPlan } from '../api/planner';
import { addDays, shortDay } from '../utils/dates';
import { hLight, hSelection, hSuccess } from '../utils/haptics';

const MOVE_DAYS  = 5;                                         // today + the next 4 days
const MOVE_TIMES = ['16:00', '17:00', '18:00', '19:00', '20:00'];

const STATUS_PILL: Partial<Record<PlanBlock['status'], { label: string; bg: string; fg: string }>> = {
  DONE:    { label: 'Done',    bg: ui.color.success.bg, fg: ui.color.success.text },
  MISSED:  { label: 'Missed',  bg: ui.color.danger.bg,  fg: ui.color.danger.text },
  SKIPPED: { label: 'Skipped', bg: ui.color.neutral.bg, fg: ui.color.neutral.text },
};

/** "1 h 30 min" */
const fmtMinutes = (m: number) =>
  m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`;

const toMinute = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + (m || 0); };

export default function PlannerScreen({ nav }: { nav: NavProps }) {
  const { sidePadding } = useResponsive();
  const categories = nav.user.categories ?? [];

  const [plan,       setPlan]       = useState<StudyPlan | null>(null);
  const [loaded,     setLoaded]     = useState(false);
  const [error,      setError]      = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [bannerOff,  setBannerOff]  = useState(false);
  const [menuFor,    setMenuFor]    = useState<PlanBlock | null>(null);
  const [moveDay,    setMoveDay]    = useState<string | null>(null);
  const [moveTime,   setMoveTime]   = useState<string | null>(null);
  const [busy,       setBusy]       = useState(false);
  const [replanning, setReplanning] = useState(false);
  // "Plan saved" after approving in P4: only for a fresh timestamp, since params carry over.
  const [showToast,  setShowToast]  = useState(() => {
    const t = Number(nav.params.planSaved);
    return Number.isFinite(t) && Date.now() - t < 15_000;
  });
  useEffect(() => {
    if (!showToast) return;
    const id = setTimeout(() => setShowToast(false), 4000);
    return () => clearTimeout(id);
  }, [showToast]);

  const today = toDateStr(new Date());

  const load = useCallback(async () => {
    try {
      const res = await getActivePlan(nav.token);
      setPlan(res.plan);
      setError(false);
    } catch (e: any) {
      if (e?.status === 401) { nav.signOut(); return; }
      setError(true);
    } finally {
      setLoaded(true);
      setRefreshing(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nav.token]);

  useEffect(() => { load(); }, [load]);

  // ── Derived ──
  const days = useMemo(() => {
    const byDay: Record<string, PlanBlock[]> = {};
    (plan?.blocks ?? []).forEach(b => { (byDay[b.dateStr] ??= []).push(b); });
    return Object.keys(byDay).sort().map(d => ({
      day: d,
      blocks: byDay[d].sort((a, b) => a.startMinute - b.startMinute),
    }));
  }, [plan]);

  const blocks  = plan?.blocks ?? [];
  const left    = blocks.filter(b => b.status === 'PLANNED' || b.status === 'IN_PROGRESS');
  const done    = blocks.filter(b => b.status === 'DONE');
  const missed  = blocks.filter(b => b.status === 'MISSED');
  const totals = [
    { value: String(left.length), label: 'sessions left' },
    { value: fmtMinutes(left.reduce((a, b) => a + b.durationMinutes, 0)), label: 'still to study' },
    { value: String(done.length), label: 'done' },
  ];

  const dayLabel = (d: string) => {
    const prefix = d === today ? 'TODAY · ' : d === addDays(today, 1) ? 'TOMORROW · ' : d === addDays(today, -1) ? 'YESTERDAY · ' : '';
    return prefix + shortDay(d).toUpperCase();
  };
  const courseName = (id: string) => categories.find(c => c.id === id)?.name ?? 'Study';

  // ── Actions ──
  const startBlock = (b: PlanBlock) => {
    hLight();
    nav.navigate('CreateSession', {
      categoryId:  b.categoryId,
      customName:  b.taskTitle ?? 'Study',
      minutes:     String(b.durationMinutes),
      planBlockId: b.id,
    });
  };

  // Banner → a re-plan draft (done and moved blocks stay) → preview (P4).
  const seeUpdatedPlan = async () => {
    if (replanning) return;
    hLight();
    setReplanning(true);
    try {
      await replan(nav.token);
      nav.navigate('PlanPreview');
    } catch (e: any) {
      if (e?.status === 401) { nav.signOut(); return; }
      Alert.alert("Couldn't update your plan", e?.status === 429 ? 'Slow down — try again in a minute.' : (e?.message || 'Please try again.'));
    } finally {
      setReplanning(false);
    }
  };

  const openMenu = (b: PlanBlock) => { hLight(); setMoveDay(null); setMoveTime(null); setMenuFor(b); };

  const editFailed = (e: any) => {
    if (e?.status === 401) { nav.signOut(); return; }
    Alert.alert("Couldn't change that session", e?.message || 'Please try again.');
  };

  const doSkip = async () => {
    if (!menuFor || busy) return;
    setBusy(true);
    try {
      setPlan((await skipBlock(menuFor.id, nav.token)).plan);
      hSuccess();
      setMenuFor(null);
    } catch (e) { editFailed(e); }
    finally { setBusy(false); }
  };

  const doMove = async () => {
    if (!menuFor || !moveDay || !moveTime || busy) return;
    setBusy(true);
    try {
      setPlan((await moveBlock(menuFor.id, moveDay, toMinute(moveTime), nav.token)).plan);
      hSuccess();
      setMenuFor(null);
    } catch (e) { editFailed(e); }   // 400 explains: in the past, after the deadline, overlaps
    finally { setBusy(false); }
  };

  // ── Rows ──
  const renderBlock = (b: PlanBlock) => {
    const pill = STATUS_PILL[b.status];
    const canStart = b.status === 'PLANNED' && b.dateStr >= today;
    const canEdit  = b.status === 'PLANNED' || b.status === 'MISSED';
    const live     = b.status === 'IN_PROGRESS';
    const meta = `${courseName(b.categoryId)} · ${b.kind === 'REVIEW' ? 'Review' : 'Study'}${b.locked && b.status === 'PLANNED' ? ' · moved' : ''}`;
    return (
      <Card key={b.id} flat padding={ui.space.xl} style={[styles.blockCard, b.status === 'SKIPPED' && styles.skipped]}>
        <View style={styles.timeCol}>
          <Text style={styles.timeStart}>{b.startTime}</Text>
          <Text style={styles.timeEnd}>{b.endTime}</Text>
        </View>
        <View style={[styles.colorBar, { backgroundColor: courseColor(b.categoryId, categories) }]} />
        <View style={styles.blockText}>
          <Text style={styles.blockTitle} numberOfLines={1}>{b.taskTitle ?? 'Study'}</Text>
          <Text style={styles.blockMeta}>{meta}</Text>
        </View>
        {canStart && (
          <TouchableOpacity style={styles.startBtn} onPress={() => startBlock(b)} accessibilityLabel={`Start ${b.taskTitle ?? 'study block'}`}>
            <Ionicons name="play" size={10} color={ui.color.onDark} />
            <Text style={styles.startBtnText}>Start</Text>
          </TouchableOpacity>
        )}
        {live && (nav.hasLiveSession ? (
          <TouchableOpacity style={styles.liveBtn} onPress={() => nav.navigate('ActiveSession')}>
            <Text style={styles.liveBtnText}>Open</Text>
          </TouchableOpacity>
        ) : (
          <View style={[styles.pill, { backgroundColor: ui.color.plan.bg }]}>
            <Text style={[styles.pillText, { color: ui.color.plan.text }]}>In progress</Text>
          </View>
        ))}
        {pill && (
          <View style={[styles.pill, { backgroundColor: pill.bg }]}>
            <Text style={[styles.pillText, { color: pill.fg }]}>{pill.label}</Text>
          </View>
        )}
        {canEdit && (
          <TouchableOpacity style={styles.moreBtn} onPress={() => openMenu(b)} accessibilityLabel={`More options for ${b.taskTitle ?? 'this session'}`}>
            <Ionicons name="ellipsis-vertical" size={16} color={ui.color.textMuted} />
          </TouchableOpacity>
        )}
      </Card>
    );
  };

  const moveDays = Array.from({ length: MOVE_DAYS }, (_, i) => addDays(today, i));
  const chip = (on: boolean) => [styles.chip, on && styles.chipOn];
  const chipText = (on: boolean) => [styles.chipText, on && styles.chipTextOn];

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.headerBtn} onPress={nav.openDrawer} accessibilityLabel="Open menu">
          <Ionicons name="chevron-back" size={22} color={ui.color.ink} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Study Planner</Text>
        <TouchableOpacity style={styles.headerBtn} onPress={() => { hLight(); nav.navigate('StudyHours'); }} accessibilityLabel="Study hours">
          <Ionicons name="time-outline" size={22} color={ui.color.ink} />
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={[styles.body, { paddingHorizontal: ui.space.l3 + sidePadding }]}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(); }} tintColor={ui.color.inkStrong} />}
      >
        {!loaded && <ActivityIndicator color={ui.color.textMuted} style={styles.spinner} />}

        {error && (
          <TouchableOpacity style={styles.emptyBox} onPress={load}>
            <Text style={styles.emptyText}>Couldn't load your plan. Tap to try again.</Text>
          </TouchableOpacity>
        )}

        {loaded && !error && !plan && (
          <Card flat padding={ui.space.l6} style={styles.emptyCard}>
            <View style={styles.emptyIcon}>
              <Ionicons name="calendar-outline" size={24} color={ui.color.onDark} />
            </View>
            <Text style={styles.emptyTitle}>No study plan yet</Text>
            <Text style={styles.emptyBody}>
              Tell Anchor what's coming up — exams, quizzes, assignments — and it plans focus sessions around your best hours.
            </Text>
          </Card>
        )}

        {plan && (
          <>
            {showToast && (
              <View style={styles.toast}>
                <Text style={styles.toastText}>Plan saved. Your new sessions are below.</Text>
              </View>
            )}

            {plan.replanSuggested && !bannerOff && (
              <View style={styles.banner}>
                <Text style={styles.bannerTitle}>
                  {missed.length > 0
                    ? `You missed ${missed.length} session${missed.length === 1 ? '' : 's'}.`
                    : 'Your plan is out of date.'}
                </Text>
                <Text style={styles.bannerText}>Want an updated plan? Done and moved sessions stay where they are.</Text>
                <View style={styles.bannerActions}>
                  <TouchableOpacity style={styles.bannerPrimary} onPress={seeUpdatedPlan} disabled={replanning}>
                    {replanning
                      ? <ActivityIndicator size="small" color={ui.color.onDark} />
                      : <Text style={styles.bannerPrimaryText}>See updated plan</Text>}
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.bannerSecondary} onPress={() => { hSelection(); setBannerOff(true); }}>
                    <Text style={styles.bannerSecondaryText}>Not now</Text>
                  </TouchableOpacity>
                </View>
              </View>
            )}

            <Card flat dark padding={ui.space.l3} style={styles.hero}>
              <View style={styles.heroLabelRow}>
                <Ionicons name="sparkles" size={13} color={ui.color.accent} />
                <Text style={styles.heroLabel}>YOUR PLAN</Text>
                {plan.explanationSource === 'fallback' && <Text style={styles.heroSource}>· Based on your data</Text>}
              </View>
              {!!plan.explanation && <Text style={styles.heroText}>{plan.explanation}</Text>}
              <View style={styles.totalsRow}>
                {totals.map(t => (
                  <View key={t.label} style={styles.totalTile}>
                    <Text style={styles.totalValue}>{t.value}</Text>
                    <Text style={styles.totalLabel}>{t.label}</Text>
                  </View>
                ))}
              </View>
            </Card>

            {plan.warnings.map((w, i) => (
              <View key={i} style={styles.warning}>
                <Ionicons name="alert-circle-outline" size={16} color={ui.color.due.icon} />
                <Text style={styles.warningText}>{w.message}</Text>
              </View>
            ))}

            {days.map(d => (
              <View key={d.day} style={styles.dayGroup}>
                <Text style={styles.dayLabel}>{dayLabel(d.day)}</Text>
                {d.blocks.map(renderBlock)}
              </View>
            ))}

            {days.length === 0 && (
              <View style={styles.emptyBox}>
                <Text style={styles.emptyText}>This plan has no sessions left.</Text>
              </View>
            )}
          </>
        )}
      </ScrollView>

      <View style={[styles.bottomBar, nav.hasLiveSession && styles.bottomBarRaised]} pointerEvents="box-none">
        <TouchableOpacity style={styles.planBtn} activeOpacity={0.85} onPress={() => { hLight(); nav.navigate('PlanInput'); }}>
          <Ionicons name="add" size={18} color={ui.color.onDark} />
          <Text style={styles.planBtnText}>Plan my study</Text>
        </TouchableOpacity>
      </View>

      {/* Skip / move a block */}
      <BottomSheet visible={!!menuFor} onClose={() => setMenuFor(null)} title={menuFor?.taskTitle ?? 'Study session'}>
        {menuFor && (
          <>
            <Text style={styles.menuMeta}>
              {shortDay(menuFor.dateStr)} · {menuFor.startTime}–{menuFor.endTime} · {courseName(menuFor.categoryId)}
            </Text>
            <Text style={styles.fieldLabel}>MOVE TO</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
              {moveDays.map(d => (
                <TouchableOpacity key={d} style={chip(moveDay === d)} onPress={() => { hSelection(); setMoveDay(d); }}>
                  <Text style={chipText(moveDay === d)}>{d === today ? 'Today' : shortDay(d)}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
            <View style={[styles.chipRow, styles.chipWrap]}>
              {MOVE_TIMES.map(t => (
                <TouchableOpacity key={t} style={chip(moveTime === t)} onPress={() => { hSelection(); setMoveTime(t); }}>
                  <Text style={chipText(moveTime === t)}>{t}</Text>
                </TouchableOpacity>
              ))}
            </View>
            <Text style={styles.menuHint}>A moved session stays put when the plan is updated.</Text>
            <View style={styles.menuActions}>
              <TouchableOpacity style={styles.menuSecondary} onPress={doSkip} disabled={busy}>
                <Text style={styles.menuSecondaryText}>Skip this one</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.menuPrimary, (!moveDay || !moveTime || busy) && styles.btnOff]}
                onPress={doMove}
                disabled={!moveDay || !moveTime || busy}
              >
                {busy ? <ActivityIndicator color={ui.color.onDark} /> : <Text style={styles.menuPrimaryText}>Move</Text>}
              </TouchableOpacity>
            </View>
          </>
        )}
      </BottomSheet>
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

  body:    { paddingBottom: 120, gap: ui.space.lg },
  spinner: { paddingVertical: ui.space.l6 },

  toast:     { paddingVertical: ui.space.xl, paddingHorizontal: ui.space.xxl, borderRadius: ui.radius.lg, backgroundColor: C.success.bg },
  toastText: { fontSize: 13, fontWeight: '600', color: C.success.text },

  banner:          { padding: ui.space.xxl, borderRadius: ui.radius.xl, backgroundColor: C.due.bg, gap: ui.space.lg },
  bannerTitle:     { ...ui.type.itemTitle, color: C.due.text },
  bannerText:      { ...ui.type.bodySm, color: C.due.text },
  bannerActions:   { flexDirection: 'row', gap: ui.space.md },
  bannerPrimary:   { height: 36, paddingHorizontal: ui.space.xxl, borderRadius: ui.radius.pill, backgroundColor: C.inkStrong, justifyContent: 'center' },
  bannerPrimaryText: { ...ui.type.buttonSm, color: C.onDark },
  bannerSecondary: {
    height: 36, paddingHorizontal: ui.space.xxl, borderRadius: ui.radius.pill,
    borderWidth: 1, borderColor: C.due.outline, justifyContent: 'center',
  },
  bannerSecondaryText: { ...ui.type.buttonSm, color: C.due.text },

  hero:         { borderRadius: ui.radius.xxl },
  heroLabelRow: { flexDirection: 'row', alignItems: 'center', gap: ui.space.sm },
  heroLabel:    { ...ui.type.capsLabel, color: C.onDarkMuted },
  heroSource:   { fontSize: 11, color: C.onDarkMuted },
  heroText:     { fontSize: 14, lineHeight: 21, fontWeight: '500', color: C.onDark, marginTop: ui.space.md },
  totalsRow:    { flexDirection: 'row', gap: ui.space.md, marginTop: ui.space.xl },
  totalTile:    { flex: 1, backgroundColor: C.inkRaised, borderRadius: ui.radius.md, paddingVertical: ui.space.md, paddingHorizontal: ui.space.lg },
  totalValue:   { fontSize: 15, fontWeight: '700', color: C.onDark },
  totalLabel:   { fontSize: 11, color: C.onDarkMuted },

  warning: {
    flexDirection: 'row', alignItems: 'flex-start', gap: ui.space.md,
    padding: ui.space.xl, borderRadius: ui.radius.lg,
    backgroundColor: C.due.bg, borderWidth: 1, borderColor: C.due.border,
  },
  warningText: { ...ui.type.bodySm, flex: 1, color: C.due.text },

  dayGroup: { gap: ui.space.md },
  dayLabel: { ...ui.type.capsLabel, color: C.textMuted, paddingTop: ui.space.md, paddingHorizontal: ui.space.xs },

  blockCard: { flexDirection: 'row', alignItems: 'center', gap: ui.space.xl },
  skipped:   { opacity: 0.55 },
  timeCol:   { width: 52, alignItems: 'center' },
  timeStart: { fontSize: 14, fontWeight: '700', color: C.ink },
  timeEnd:   { fontSize: 11, color: C.textMuted },
  colorBar:  { width: 4, alignSelf: 'stretch', borderRadius: 2 },
  blockText: { flex: 1, minWidth: 0 },
  blockTitle:{ ...ui.type.itemTitle, color: C.ink },
  blockMeta: { ...ui.type.caption, color: C.textMuted, marginTop: ui.space.xxs },
  startBtn: {
    flexDirection: 'row', alignItems: 'center', gap: ui.space.xs,
    height: 32, paddingHorizontal: ui.space.xl, borderRadius: ui.radius.pill, backgroundColor: C.inkStrong,
  },
  startBtnText: { fontSize: 12, fontWeight: '600', color: C.onDark },
  liveBtn: {
    height: 32, paddingHorizontal: ui.space.xl, borderRadius: ui.radius.pill,
    borderWidth: 1, borderColor: C.plan.mark, backgroundColor: C.plan.bg, justifyContent: 'center',
  },
  liveBtnText: { fontSize: 12, fontWeight: '600', color: C.plan.text },
  pill:        { paddingVertical: 4, paddingHorizontal: 9, borderRadius: ui.radius.pill },
  pillText:    { fontSize: 11, fontWeight: '700' },
  moreBtn:     { width: 30, height: 32, alignItems: 'center', justifyContent: 'center', marginRight: -ui.space.sm },

  emptyCard:  { alignItems: 'center' },
  emptyIcon: {
    width: 52, height: 52, borderRadius: 26, backgroundColor: C.inkStrong,
    alignItems: 'center', justifyContent: 'center', marginBottom: ui.space.l3,
  },
  emptyTitle: { ...ui.type.sheetTitle, color: C.ink, marginBottom: ui.space.xs },
  emptyBody:  { ...ui.type.bodySm, color: C.textMuted, textAlign: 'center', lineHeight: 20 },
  emptyBox: {
    padding: ui.space.l3, borderRadius: ui.radius.xl,
    borderWidth: 1, borderStyle: 'dashed', borderColor: C.borderStrong,
  },
  emptyText: { ...ui.type.bodySm, color: C.textMuted, textAlign: 'center' },

  bottomBar:       { position: 'absolute', left: ui.space.l3, right: ui.space.l3, bottom: ui.space.l6 },
  bottomBarRaised: { bottom: ui.space.l6 + 76 },   // above the session pill
  planBtn: {
    height: 52, borderRadius: ui.radius.xl, backgroundColor: C.inkStrong,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: ui.space.md,
    ...ui.shadow.float,
  },
  planBtnText: { ...ui.type.button, color: C.onDark },

  menuMeta:   { ...ui.type.caption, color: C.textMuted, marginTop: -ui.space.md },
  fieldLabel: { fontSize: 12, fontWeight: '600', color: C.textMuted },
  chipRow:    { flexDirection: 'row', gap: ui.space.md },
  chipWrap:   { flexWrap: 'wrap' },
  chip: {
    height: 36, paddingHorizontal: ui.space.xl, borderRadius: ui.radius.pill,
    borderWidth: 1, borderColor: C.border, backgroundColor: C.surface, justifyContent: 'center',
  },
  chipOn:     { backgroundColor: C.inkStrong, borderColor: C.inkStrong },
  chipText:   { ...ui.type.buttonSm, color: C.ink },
  chipTextOn: { color: C.onDark },
  menuHint:   { ...ui.type.caption, color: C.textMuted },
  menuActions:   { flexDirection: 'row', gap: ui.space.md },
  menuSecondary: {
    flex: 1, height: 48, borderRadius: ui.radius.lg, borderWidth: 1, borderColor: C.border,
    alignItems: 'center', justifyContent: 'center',
  },
  menuSecondaryText: { fontSize: 14, fontWeight: '600', color: C.ink },
  menuPrimary:  { flex: 1, height: 48, borderRadius: ui.radius.lg, backgroundColor: C.inkStrong, alignItems: 'center', justifyContent: 'center' },
  menuPrimaryText: { fontSize: 14, fontWeight: '600', color: C.onDark },
  btnOff:       { opacity: 0.5 },
});
