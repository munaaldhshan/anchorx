// frontend/screens/PlanPreviewScreen.tsx
// Screen P4 of the "AI Insights + Study" design: step 3 of 3 — the DRAFT
// plan (GET /planner/draft): why this plan, totals, what didn't fit, and the
// blocks by day. "Approve plan" makes it ACTIVE; "Edit tasks" reopens the
// saved tasks (P3 in saved mode). Also reached from the Planner's re-plan banner.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, Platform, Alert, ActivityIndicator,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { NavProps } from '../App';
import Card from '../components/Card';
import { ui, courseColor } from '../constants/theme';
import { useResponsive } from '../utils/responsive';
import { toDateStr } from '../store/sessions';
import { getDraft, approvePlan, type PlanBlock, type StudyPlan } from '../api/planner';
import { addDays, shortDay } from '../utils/dates';
import { hLight, hSuccess } from '../utils/haptics';

const STATUS_PILL: Partial<Record<PlanBlock['status'], { label: string; bg: string; fg: string }>> = {
  DONE:    { label: 'Done',    bg: ui.color.success.bg, fg: ui.color.success.text },
  MISSED:  { label: 'Missed',  bg: ui.color.danger.bg,  fg: ui.color.danger.text },
  SKIPPED: { label: 'Skipped', bg: ui.color.neutral.bg, fg: ui.color.neutral.text },
};

const fmtMinutes = (m: number) =>
  m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`;

export default function PlanPreviewScreen({ nav }: { nav: NavProps }) {
  const { sidePadding } = useResponsive();
  const categories = nav.user.categories ?? [];
  const today = toDateStr(new Date());

  const [plan,      setPlan]      = useState<StudyPlan | null>(null);
  const [loaded,    setLoaded]    = useState(false);
  const [error,     setError]     = useState(false);
  const [approving, setApproving] = useState(false);

  const load = useCallback(async () => {
    setError(false);
    try {
      setPlan((await getDraft(nav.token)).plan);
    } catch (e: any) {
      if (e?.status === 401) { nav.signOut(); return; }
      setError(true);
    } finally {
      setLoaded(true);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nav.token]);

  useEffect(() => { load(); }, [load]);

  // Upcoming blocks by day (a re-plan also carries earlier, kept blocks).
  const days = useMemo(() => {
    const byDay: Record<string, PlanBlock[]> = {};
    (plan?.blocks ?? []).filter(b => b.dateStr >= today)
      .forEach(b => { (byDay[b.dateStr] ??= []).push(b); });
    return Object.keys(byDay).sort().map(d => ({ day: d, blocks: byDay[d].sort((a, b) => a.startMinute - b.startMinute) }));
  }, [plan, today]);

  const planned   = (plan?.blocks ?? []).filter(b => b.status === 'PLANNED');
  const taskCount = new Set(planned.map(b => b.taskId)).size;
  const totals = [
    { value: String(planned.length), label: 'sessions' },
    { value: fmtMinutes(planned.reduce((a, b) => a + b.durationMinutes, 0)), label: 'of study' },
    { value: String(taskCount), label: taskCount === 1 ? 'task' : 'tasks' },
  ];

  const dayLabel = (d: string) => {
    const prefix = d === today ? 'TODAY · ' : d === addDays(today, 1) ? 'TOMORROW · ' : '';
    return prefix + shortDay(d).toUpperCase();
  };
  const courseName = (id: string) => categories.find(c => c.id === id)?.name ?? 'Study';

  const editTasks = () => { hLight(); nav.navigate('PlanReview', { reviewMode: 'saved' }); };

  const approve = async () => {
    if (!plan || approving) return;
    hLight();
    setApproving(true);
    try {
      await approvePlan(plan.id, nav.token);
      hSuccess();
      // The Planner shows "Plan saved" for a fresh timestamp only.
      nav.navigate('Planner', { planSaved: String(Date.now()) });
    } catch (e: any) {
      setApproving(false);
      if (e?.status === 401) { nav.signOut(); return; }
      if (e?.status === 404) {
        Alert.alert('This draft is gone', 'It was replaced or approved elsewhere. Make a new plan.', [
          { text: 'OK', onPress: () => nav.navigate('Planner') },
        ]);
        return;
      }
      Alert.alert("Couldn't approve the plan", e?.message || 'Please try again.');
    }
  };

  const renderBlock = (b: PlanBlock) => {
    const pill = STATUS_PILL[b.status];
    // New sessions are dashed; ones kept from before (done or moved) are solid.
    const kept = b.locked || b.status !== 'PLANNED';
    return (
      <Card key={b.id} flat padding={ui.space.xl} style={[styles.blockCard, kept ? styles.blockKept : styles.blockNew]}>
        <View style={styles.timeCol}>
          <Text style={styles.timeStart}>{b.startTime}</Text>
          <Text style={styles.timeEnd}>{b.endTime}</Text>
        </View>
        <View style={[styles.colorBar, { backgroundColor: courseColor(b.categoryId, categories) }]} />
        <View style={styles.blockText}>
          <Text style={styles.blockTitle} numberOfLines={1}>{b.taskTitle ?? 'Study'}</Text>
          <Text style={styles.blockMeta}>
            {courseName(b.categoryId)} · {b.kind === 'REVIEW' ? 'Review' : 'Study'}{b.locked && b.status === 'PLANNED' ? ' · kept' : ''}
          </Text>
        </View>
        {pill && (
          <View style={[styles.pill, { backgroundColor: pill.bg }]}>
            <Text style={[styles.pillText, { color: pill.fg }]}>{pill.label}</Text>
          </View>
        )}
      </Card>
    );
  };

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.headerBtn} onPress={plan ? editTasks : () => nav.navigate('Planner')} accessibilityLabel="Back">
          <Ionicons name="chevron-back" size={22} color={ui.color.ink} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Your new plan</Text>
      </View>

      <ScrollView
        contentContainerStyle={[styles.body, { paddingHorizontal: ui.space.l3 + sidePadding }]}
        showsVerticalScrollIndicator={false}
      >
        {!loaded && <ActivityIndicator color={ui.color.textMuted} style={styles.spinner} />}

        {error && (
          <TouchableOpacity style={styles.emptyBox} onPress={load}>
            <Text style={styles.emptyText}>Couldn't load your draft plan. Tap to try again.</Text>
          </TouchableOpacity>
        )}

        {loaded && !error && !plan && (
          <View style={styles.emptyBox}>
            <Text style={styles.emptyText}>There's no draft plan waiting. Start with "Plan my study" on the Study Planner.</Text>
          </View>
        )}

        {plan && (
          <>
            <Text style={styles.step}>STEP 3 OF 3 · DRAFT, NOT SAVED YET</Text>

            <Card flat dark padding={ui.space.l3} style={styles.hero}>
              <View style={styles.heroLabelRow}>
                <Ionicons name="sparkles" size={13} color={ui.color.accent} />
                <Text style={styles.heroLabel}>WHY THIS PLAN</Text>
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
                <Ionicons name="warning-outline" size={18} color={ui.color.due.icon} />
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
                <Text style={styles.emptyText}>No sessions fit yet. Add study hours, or edit your tasks' deadlines or study time.</Text>
              </View>
            )}
          </>
        )}
      </ScrollView>

      {plan && (
        <View style={[styles.footer, { paddingHorizontal: ui.space.l3 + sidePadding }]}>
          <TouchableOpacity style={styles.editBtn} onPress={editTasks} disabled={approving}>
            <Text style={styles.editBtnText}>Edit tasks</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.approveBtn, approving && styles.btnOff]}
            onPress={approve}
            disabled={approving}
            activeOpacity={0.85}
          >
            {approving ? (
              <ActivityIndicator color={ui.color.onDark} />
            ) : (
              <>
                <Ionicons name="checkmark" size={18} color={ui.color.onDark} />
                <Text style={styles.approveBtnText}>Approve plan</Text>
              </>
            )}
          </TouchableOpacity>
        </View>
      )}
    </View>
  );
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

  body:    { paddingBottom: ui.space.l3, gap: ui.space.lg },
  spinner: { paddingVertical: ui.space.l6 },
  step:    { fontSize: 12, fontWeight: '600', color: C.textMuted, paddingHorizontal: ui.space.xs },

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
    flexDirection: 'row', alignItems: 'flex-start', gap: ui.space.lg,
    paddingVertical: ui.space.xl, paddingHorizontal: ui.space.xxl,
    borderRadius: ui.radius.lg, backgroundColor: C.due.bg,
  },
  warningText: { ...ui.type.bodySm, flex: 1, color: C.due.text },

  dayGroup: { gap: ui.space.md },
  dayLabel: { ...ui.type.capsLabel, color: C.textMuted, paddingTop: ui.space.md, paddingHorizontal: ui.space.xs },

  blockCard: { flexDirection: 'row', alignItems: 'center', gap: ui.space.xl, borderWidth: 1 },
  blockNew:  { borderColor: C.plan.border, borderStyle: 'dashed' },
  blockKept: { borderColor: C.border },
  timeCol:   { width: 52, alignItems: 'center' },
  timeStart: { fontSize: 14, fontWeight: '700', color: C.ink },
  timeEnd:   { fontSize: 11, color: C.textMuted },
  colorBar:  { width: 4, alignSelf: 'stretch', borderRadius: 2 },
  blockText: { flex: 1, minWidth: 0 },
  blockTitle:{ ...ui.type.itemTitle, color: C.ink },
  blockMeta: { ...ui.type.caption, color: C.textMuted, marginTop: ui.space.xxs },
  pill:      { paddingVertical: 4, paddingHorizontal: 9, borderRadius: ui.radius.pill },
  pillText:  { fontSize: 11, fontWeight: '700' },

  emptyBox: {
    padding: ui.space.l3, borderRadius: ui.radius.xl,
    borderWidth: 1, borderStyle: 'dashed', borderColor: C.borderStrong,
  },
  emptyText: { ...ui.type.bodySm, color: C.textMuted, textAlign: 'center' },

  footer: {
    flexDirection: 'row', gap: ui.space.md,
    paddingTop: ui.space.md, paddingBottom: Platform.OS === 'ios' ? 28 : ui.space.l6,
  },
  editBtn: {
    flex: 1, height: 52, borderRadius: ui.radius.xl, borderWidth: 1, borderColor: C.ink,
    alignItems: 'center', justifyContent: 'center',
  },
  editBtnText: { ...ui.type.button, color: C.ink },
  approveBtn: {
    flex: 1.4, height: 52, borderRadius: ui.radius.xl, backgroundColor: C.inkStrong,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: ui.space.sm,
  },
  approveBtnText: { ...ui.type.button, color: C.onDark },
  btnOff:         { opacity: 0.6 },
});
