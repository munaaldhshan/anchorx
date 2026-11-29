// frontend/screens/AIInsightsScreen.tsx
// Screen 1 of the "AI Insights + Study" design: personalized insights from
// /api/ai/insights plus an "Up next" card (next deadline + next planned study
// block) from /api/planner/calendar.
import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  StyleSheet,
  Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import Card from '../components/Card';
import PillBadge from '../components/PillBadge';
import AddToCalendarSheet from '../components/AddToCalendarSheet';
import AssistantChooserSheet, { type AssistantKind } from '../components/AssistantChooserSheet';
import FocusCoachSheet from '../components/FocusCoachSheet';
import { NavProps } from '../App';
import { apiFetch } from '../api/client';
import { getCalendar, type PlanBlock, type StudyTask } from '../api/planner';
import { toDateStr } from '../store/sessions';
import { ui, courseColor } from '../constants/theme';
import { useResponsive } from '../utils/responsive';

type Insight = {
  bestProductiveHour: number;
  optimalDuration: number;
  distractionRisk: {
    score: number;
    level: 'low' | 'medium' | 'high';
    factors: string[];
  };
  insightText: string;
  generatedAt: string;
  // 'fallback' = rule-based estimate (no AI provider reachable).
  source?: 'llm' | 'fallback';
};

type InsightResponse = {
  insight: Insight | null;
  cached?: boolean;
  stale?: boolean;
  needsMoreData?: boolean;
  sessionCount?: number;
  sessionsNeeded?: number;
};

type UpNext = { deadline: StudyTask | null; block: PlanBlock | null; today: string };

const formatHour = (h: number) => {
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:00 ${h < 12 ? 'AM' : 'PM'}`;
};

/** "16:30" → "4:30 PM" */
const formatClock = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h)) return hhmm;
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m || 0).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

const sentenceCase = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

// "Updated just now / 25m ago / 4h ago / Jun 9".
const timeAgo = (iso: string) => {
  const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
  if (mins < 1)   return 'just now';
  if (mins < 60)  return `${mins}m ago`;
  if (mins < 48 * 60) return `${Math.floor(mins / 60)}h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};

/** Whole days from `from` to `to` (both YYYY-MM-DD). */
const daysBetween = (from: string, to: string) =>
  Math.round((new Date(`${to}T12:00:00`).getTime() - new Date(`${from}T12:00:00`).getTime()) / 86_400_000);
const inDays = (n: number) => (n <= 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`);
const weekdayShort = (dateStr: string) =>
  new Date(`${dateStr}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short' });

export default function AIInsightsScreen({ nav }: { nav: NavProps }) {
  const { sidePadding } = useResponsive();
  const [insight, setInsight] = useState<Insight | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsMoreData, setNeedsMoreData] = useState(false);
  const [stale, setStale] = useState(false);
  const [sessionProgress, setSessionProgress] = useState<{ count: number; needed: number } | null>(null);
  const [upNext, setUpNext] = useState<UpNext | null>(null);
  const [upNextError, setUpNextError] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [chooserOpen, setChooserOpen] = useState(false);
  const [coachOpen, setCoachOpen] = useState(false);

  // iOS can't present a sheet while another is still closing, so the next one
  // opens once the chooser has gone.
  const pickAssistant = (kind: AssistantKind) => {
    setChooserOpen(false);
    if (kind === 'coach') setTimeout(() => setCoachOpen(true), 350);
    else nav.navigate('Subjects');
  };

  const name    = nav.user.name !== 'User' ? nav.user.name : (nav.params.name ?? 'User');
  const initial = name.charAt(0).toUpperCase();
  const categories = nav.user.categories ?? [];

  const fetchInsight = useCallback(async () => {
    if (!nav.token) return;
    setError(null);
    setNeedsMoreData(false);
    try {
      const res = await apiFetch<InsightResponse | null>('/ai/insights', nav.token);
      // A 204 (not enough data, no prior insight) comes back as an empty {} from
      // apiFetch, not null — so guard on the payload, not just the response.
      if (!res || !res.insight) {
        setNeedsMoreData(true);
        setSessionProgress(
          res?.sessionCount != null ? { count: res.sessionCount, needed: res.sessionsNeeded ?? 3 } : null,
        );
        setInsight(null);
      } else {
        setInsight(res.insight);
        setStale(Boolean(res.stale));
      }
    } catch (e: any) {
      if (e?.status === 401) {
        nav.signOut();
        return;
      }
      if (e?.status === 503) {
        setError('AI insights are not available right now.');
      } else if (e?.status === 502) {
        setError('The AI returned an unexpected response. Try regenerating.');
      } else {
        setError(e?.message || 'Failed to load insights');
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [nav]);

  // "Up next": the next deadline and the next planned block, two weeks ahead.
  const fetchUpNext = useCallback(async () => {
    if (!nav.token) return;
    const now = new Date();
    const end = new Date(now);
    end.setDate(end.getDate() + 14);
    try {
      const feed  = await getCalendar(toDateStr(now), toDateStr(end), nav.token);
      const today = feed.today;
      const deadline = feed.deadlines
        .filter(d => d.status === 'OPEN' && d.deadline >= today)
        .sort((a, b) => (a.deadline + (a.deadlineTime ?? '')).localeCompare(b.deadline + (b.deadlineTime ?? '')))[0] ?? null;
      const block = feed.blocks
        .filter(b => b.status === 'PLANNED' && b.dateStr >= today)
        .sort((a, b) => a.dateStr.localeCompare(b.dateStr) || a.startMinute - b.startMinute)[0] ?? null;
      setUpNext({ deadline, block, today });
      setUpNextError(false);
    } catch {
      setUpNextError(true);
    }
  }, [nav.token]);

  const regenerate = useCallback(async () => {
    if (!nav.token || generating) return;
    setGenerating(true);
    setError(null);
    try {
      const res = await apiFetch<InsightResponse>('/ai/insights/generate', nav.token, {
        method: 'POST',
      });
      setInsight(res.insight);
      setStale(false);
      setNeedsMoreData(false);
    } catch (e: any) {
      if (e?.status === 401) {
        nav.signOut();
        return;
      }
      if (e?.status === 400) {
        setNeedsMoreData(true);
        setSessionProgress(
          e?.sessionCount != null ? { count: e.sessionCount, needed: e.sessionsNeeded ?? 3 } : null,
        );
      } else if (e?.status === 503) {
        setError('AI insights are not available right now.');
      } else {
        setError(e?.message || 'Failed to regenerate');
      }
    } finally {
      setGenerating(false);
    }
  }, [nav, generating]);

  useEffect(() => {
    fetchInsight();
    fetchUpNext();
  }, [fetchInsight, fetchUpNext]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    fetchInsight();
    fetchUpNext();
  }, [fetchInsight, fetchUpNext]);

  // Start a planned block: Create Session prefilled (docs/planner-frontend.md §3.6).
  const startBlock = (b: PlanBlock) =>
    nav.navigate('CreateSession', {
      categoryId:  b.categoryId,
      customName:  b.taskTitle ?? 'Study',
      minutes:     String(b.durationMinutes),
      planBlockId: b.id,
    });

  const letterFor = (categoryId: string | null) =>
    (categories.find(c => c.id === categoryId)?.name ?? 'Study').charAt(0).toUpperCase();

  const header = (
    <View style={styles.header}>
      <TouchableOpacity style={styles.headerBtn} onPress={nav.openDrawer} accessibilityLabel="Open menu">
        <Ionicons name="chevron-back" size={22} color={ui.color.ink} />
      </TouchableOpacity>
      <Text style={styles.headerTitle}>AI Insights</Text>
      <TouchableOpacity style={styles.avatar} onPress={() => nav.navigate('Profile')} accessibilityLabel="Profile">
        <Text style={styles.avatarText}>{initial}</Text>
      </TouchableOpacity>
    </View>
  );

  if (loading) {
    return (
      <View style={styles.screen}>
        {header}
        <View style={styles.loadingFill}>
          <ActivityIndicator size="large" color={ui.color.inkStrong} />
          <Text style={styles.loadingText}>Analyzing your sessions…</Text>
        </View>
      </View>
    );
  }

  const riskLevel = insight?.distractionRisk.level.toLowerCase();
  const riskLabel = riskLevel === 'low' ? 'LOW RISK' : riskLevel === 'medium' ? 'MEDIUM RISK' : 'HIGH RISK';
  const riskScore = insight ? Math.min(100, Math.max(0, insight.distractionRisk.score)) : 0;

  // ── Up next card ─────────────────────────────────────────────────────────
  const upNextCard = (
    <Card flat padding={0} style={styles.upNextCard}>
      <View style={styles.upNextHead}>
        <Text style={styles.capsLabel}>UP NEXT</Text>
        <TouchableOpacity
          style={styles.addChip}
          onPress={() => setAddOpen(true)}
          activeOpacity={0.75}
          accessibilityLabel="Add quiz, exam or assignment"
        >
          <Ionicons name="add" size={15} color={ui.color.ink} />
          <Text style={styles.addChipText}>Add</Text>
        </TouchableOpacity>
      </View>

      {!upNext && !upNextError && <ActivityIndicator color={ui.color.textMuted} style={styles.upNextSpinner} />}

      {upNextError && <Text style={styles.upNextNote}>Couldn't load your calendar. Pull down to try again.</Text>}

      {upNext?.deadline && (() => {
        const d = upNext.deadline;
        const n = daysBetween(upNext.today, d.deadline);
        return (
          <View style={[styles.upRow, styles.upRowDue]}>
            <View style={[styles.letterTile, { backgroundColor: courseColor(d.categoryId, categories) }]}>
              <Text style={styles.letterText}>{letterFor(d.categoryId)}</Text>
            </View>
            <View style={styles.upRowText}>
              <Text style={styles.itemTitle} numberOfLines={1}>{d.title}</Text>
              <Text style={styles.itemMeta}>Due {weekdayShort(d.deadline)} · {inDays(n)}</Text>
            </View>
          </View>
        );
      })()}

      {upNext?.block && (() => {
        const b = upNext.block;
        const when = b.dateStr === upNext.today ? 'today' : weekdayShort(b.dateStr);
        return (
          <View style={[styles.upRow, styles.upRowPlan]}>
            <View style={[styles.letterTile, { backgroundColor: courseColor(b.categoryId, categories) }]}>
              <Text style={styles.letterText}>{letterFor(b.categoryId)}</Text>
            </View>
            <View style={styles.upRowText}>
              <Text style={styles.itemTitle} numberOfLines={1}>{b.taskTitle ?? 'Study'}</Text>
              <Text style={styles.itemMeta}>Planned by AI · {when} · {formatClock(b.startTime)}</Text>
            </View>
            <TouchableOpacity
              style={styles.playBtn}
              onPress={() => startBlock(b)}
              accessibilityLabel={`Start ${b.taskTitle ?? 'study block'}`}
            >
              <Ionicons name="play" size={13} color={ui.color.onDark} style={styles.playIcon} />
            </TouchableOpacity>
          </View>
        );
      })()}

      {upNext && !upNext.deadline && !upNext.block && (
        <Text style={styles.upNextNote}>Nothing coming up in the next two weeks.</Text>
      )}

      <TouchableOpacity style={styles.outlineBtn} onPress={() => nav.navigate('History')} activeOpacity={0.75}>
        <Text style={styles.outlineBtnText}>Open calendar</Text>
        <Ionicons name="chevron-forward" size={15} color={ui.color.ink} />
      </TouchableOpacity>
    </Card>
  );

  return (
    <View style={styles.screen}>
      {header}
      <ScrollView
        contentContainerStyle={[styles.container, { paddingHorizontal: ui.space.l3 + sidePadding }]}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={ui.color.inkStrong} />}
      >
        {/* ── Not enough data ─────────────────────────────────────────────── */}
        {needsMoreData && (
          <Card flat style={styles.centerCard} padding={ui.space.l6}>
            <View style={styles.emptyIcon}>
              <Ionicons name="sparkles-outline" size={24} color={ui.color.onDark} />
            </View>
            <Text style={styles.emptyTitle}>Not enough data yet</Text>
            <Text style={styles.emptyText}>
              {sessionProgress
                ? `You've completed ${sessionProgress.count} of ${sessionProgress.needed} sessions needed. Finish a few more and you'll get personalized insights about your productivity patterns.`
                : "Complete at least 3 focus sessions and you'll get personalized insights about your productivity patterns."}
            </Text>
            <TouchableOpacity style={styles.primaryBtn} onPress={() => nav.navigate('CreateSession')}>
              <Text style={styles.primaryBtnText}>Start a session</Text>
            </TouchableOpacity>
          </Card>
        )}

        {/* ── Error ──────────────────────────────────────────────────────── */}
        {error && !needsMoreData && (
          <Card flat style={styles.centerCard} padding={ui.space.l6}>
            <Ionicons name="cloud-offline-outline" size={30} color={ui.color.textMuted} />
            <Text style={styles.errorText}>{error}</Text>
            <TouchableOpacity style={[styles.outlineBtn, styles.outlineBtnCompact]} onPress={fetchInsight}>
              <Text style={styles.outlineBtnText}>Try again</Text>
            </TouchableOpacity>
          </Card>
        )}

        {/* ── Insight ────────────────────────────────────────────────────── */}
        {insight && !needsMoreData && (
          <>
            {stale && (
              <View style={styles.staleBanner}>
                <Ionicons name="time-outline" size={15} color={ui.color.due.icon} />
                <Text style={styles.staleText}>Based on older data — complete more sessions for a fresh analysis.</Text>
              </View>
            )}

            <Card flat dark style={styles.hero} padding={ui.space.l4}>
              <View style={styles.heroLabelRow}>
                <Ionicons name="sparkles" size={13} color={ui.color.accent} />
                <Text style={[styles.capsLabel, styles.heroLabel]}>YOUR AI INSIGHT</Text>
              </View>
              <Text style={styles.heroText}>{insight.insightText}</Text>
            </Card>

            <View style={styles.statsRow}>
              <Card flat style={styles.statCard} padding={0}>
                <Text style={styles.statValue}>{formatHour(insight.bestProductiveHour)}</Text>
                <Text style={styles.statLabel}>Peak hour</Text>
              </Card>
              <Card flat style={styles.statCard} padding={0}>
                <Text style={styles.statValue}>{insight.optimalDuration} min</Text>
                <Text style={styles.statLabel}>Best session length</Text>
              </Card>
            </View>

            <Card flat style={styles.riskCard} padding={0}>
              <Text style={styles.capsLabel}>DISTRACTION RISK</Text>
              <View style={styles.riskHeader}>
                <PillBadge label={riskLabel} bg={ui.color.inkStrong} color={ui.color.onDark} caps />
                <Text style={styles.riskScore}>
                  {insight.distractionRisk.score}
                  <Text style={styles.riskScoreMax}>/100</Text>
                </Text>
              </View>
              <View style={styles.riskTrack}>
                <View style={[styles.riskFill, { width: `${riskScore}%` }]} />
              </View>
              {insight.distractionRisk.factors.length > 0 && (
                <Text style={styles.riskFactors}>
                  {insight.distractionRisk.factors.map(sentenceCase).join(' · ')}
                </Text>
              )}
            </Card>
          </>
        )}

        {upNextCard}

        {insight && !needsMoreData && (
          <>
            <TouchableOpacity
              style={[styles.primaryBtn, styles.regenerateBtn, generating && styles.btnDisabled]}
              onPress={regenerate}
              disabled={generating}
              activeOpacity={0.85}
            >
              {generating ? (
                <ActivityIndicator color={ui.color.onDark} />
              ) : (
                <>
                  <Ionicons name="refresh" size={17} color={ui.color.onDark} />
                  <Text style={styles.primaryBtnText}>Regenerate insights</Text>
                </>
              )}
            </TouchableOpacity>
            <Text style={styles.timestamp}>
              {insight.source === 'fallback' ? 'Based on your data · ' : ''}Updated {timeAgo(insight.generatedAt)}
            </Text>
          </>
        )}
      </ScrollView>

      {/* Assistant chooser (Focus Coach / Subject Assistant). Sits above the
          session pill when a session is running. */}
      <TouchableOpacity
        style={[styles.fab, nav.hasLiveSession && styles.fabRaised]}
        onPress={() => setChooserOpen(true)}
        activeOpacity={0.85}
        accessibilityLabel="Open assistant"
      >
        <Ionicons name="chatbubble-outline" size={25} color={ui.color.onDark} />
        <View style={styles.fabBadge} />
      </TouchableOpacity>

      <AddToCalendarSheet
        visible={addOpen}
        onClose={() => setAddOpen(false)}
        onAdded={() => fetchUpNext()}
        token={nav.token}
        categories={categories}
        today={upNext?.today ?? toDateStr(new Date())}
      />

      <AssistantChooserSheet
        visible={chooserOpen}
        onClose={() => setChooserOpen(false)}
        onPick={pickAssistant}
      />

      {/* The conversation stays while this screen is open; reopening continues it. */}
      <FocusCoachSheet visible={coachOpen} onClose={() => setCoachOpen(false)} token={nav.token} />
    </View>
  );
}

const C = ui.color;

const styles = StyleSheet.create({
  screen:      { flex: 1, backgroundColor: C.ground },
  container:   { paddingTop: 0, paddingBottom: 120, gap: ui.space.xl },
  loadingFill: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  loadingText: { ...ui.type.bodySm, marginTop: ui.space.md, color: C.textMuted },

  // Header: back · centered title · avatar (64 tall, like the design)
  header: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: ui.space.xl,
    paddingTop: Platform.OS === 'ios' ? 50 : 30,
    height: (Platform.OS === 'ios' ? 50 : 30) + 64,
    backgroundColor: C.ground,
  },
  headerBtn:   { width: ui.hit, height: ui.hit, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { ...ui.type.title, color: C.ink },
  avatar: {
    width: 36, height: 36, borderRadius: 18, marginRight: ui.space.xs,
    backgroundColor: C.inkStrong, alignItems: 'center', justifyContent: 'center',
  },
  avatarText:  { ...ui.type.itemTitle, color: C.onDark },

  capsLabel:   { ...ui.type.capsLabel, color: C.textMuted },

  // Hero
  hero:         { borderRadius: ui.radius.xxl },
  heroLabelRow: { flexDirection: 'row', alignItems: 'center', gap: ui.space.sm },
  heroLabel:    { color: C.onDarkMuted },
  heroText:     { ...ui.type.lead, color: C.onDark, marginTop: ui.space.lg },

  // Stats
  statsRow:  { flexDirection: 'row', gap: ui.space.xl },
  statCard:  { flex: 1, paddingVertical: ui.space.xxl, paddingHorizontal: ui.space.l3 },
  statValue: { ...ui.type.stat, color: C.ink },
  statLabel: { ...ui.type.caption, color: C.textMuted, marginTop: ui.space.xxs },

  // Distraction risk
  riskCard:     { paddingVertical: ui.space.xxl, paddingHorizontal: ui.space.l3 },
  riskHeader:   { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: ui.space.lg },
  riskScore:    { ...ui.type.stat, color: C.ink },
  riskScoreMax: { ...ui.type.caption, fontWeight: '500', color: C.textMuted },
  riskTrack:    { height: 6, borderRadius: 3, backgroundColor: C.track, marginTop: ui.space.lg, overflow: 'hidden' },
  riskFill:     { height: 6, borderRadius: 3, backgroundColor: C.inkStrong },
  riskFactors:  { ...ui.type.bodySm, color: C.textMuted, marginTop: ui.space.lg },

  // Up next
  upNextCard:    { paddingTop: ui.space.xxl, paddingHorizontal: ui.space.l3, paddingBottom: ui.space.l3, gap: ui.space.md },
  upNextHead:    { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  addChip: {
    flexDirection: 'row', alignItems: 'center', gap: ui.space.xs,
    height: 32, paddingHorizontal: ui.space.xl, borderRadius: ui.radius.pill, backgroundColor: C.ground,
  },
  addChipText:   { ...ui.type.buttonSm, color: C.ink },
  upNextSpinner: { paddingVertical: ui.space.l3 },
  upNextNote:    { ...ui.type.bodySm, color: C.textMuted, paddingVertical: ui.space.md },
  upRow: {
    flexDirection: 'row', alignItems: 'center', gap: ui.space.xl,
    paddingVertical: ui.space.lg, paddingHorizontal: ui.space.xl,
    borderRadius: ui.radius.lg, borderWidth: 1,
  },
  upRowDue:   { backgroundColor: C.due.bg, borderColor: C.due.border },
  upRowPlan:  { backgroundColor: C.surface, borderColor: C.plan.border, borderStyle: 'dashed' },
  letterTile: { width: 36, height: 36, borderRadius: ui.radius.sm, alignItems: 'center', justifyContent: 'center' },
  letterText: { ...ui.type.itemTitle, fontWeight: '700', color: C.onDark },
  upRowText:  { flex: 1, minWidth: 0 },
  itemTitle:  { ...ui.type.itemTitle, color: C.ink },
  itemMeta:   { ...ui.type.caption, color: C.textMuted, marginTop: ui.space.xxs },
  playBtn: {
    width: 36, height: 36, borderRadius: 18, backgroundColor: C.inkStrong,
    alignItems: 'center', justifyContent: 'center',
  },
  playIcon:   { marginLeft: 2 },   // optically centre the triangle

  // Buttons
  outlineBtn: {
    height: ui.hit, borderRadius: ui.radius.lg, borderWidth: 1, borderColor: C.ink,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: ui.space.sm,
  },
  outlineBtnCompact: { alignSelf: 'stretch' },
  outlineBtnText:    { ...ui.type.buttonSm, color: C.ink },
  primaryBtn: {
    height: 52, borderRadius: ui.radius.xl, backgroundColor: C.inkStrong, alignSelf: 'stretch',
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: ui.space.md,
  },
  primaryBtnText: { ...ui.type.button, color: C.onDark },
  regenerateBtn:  { marginTop: 0 },
  btnDisabled:    { opacity: 0.6 },
  timestamp:      { ...ui.type.caption, color: C.textMuted, textAlign: 'center', marginTop: -ui.space.xs },

  // Empty / error / stale
  centerCard:  { alignItems: 'center' },
  emptyIcon: {
    width: 52, height: 52, borderRadius: 26, backgroundColor: C.inkStrong,
    alignItems: 'center', justifyContent: 'center', marginBottom: ui.space.l3,
  },
  emptyTitle:  { ...ui.type.sheetTitle, color: C.ink, marginBottom: ui.space.xs },
  emptyText:   { ...ui.type.bodySm, color: C.textMuted, textAlign: 'center', marginBottom: ui.space.l5 },
  errorText:   { ...ui.type.bodySm, color: C.ink, textAlign: 'center', marginVertical: ui.space.l3 },
  staleBanner: {
    flexDirection: 'row', alignItems: 'center', gap: ui.space.md,
    backgroundColor: C.due.bg, borderColor: C.due.border, borderWidth: 1, borderRadius: ui.radius.lg,
    paddingVertical: ui.space.lg, paddingHorizontal: ui.space.xl,
  },
  staleText:   { ...ui.type.caption, flex: 1, color: C.due.text, lineHeight: 17 },

  // Floating assistant button
  fab: {
    position: 'absolute', right: ui.space.l5, bottom: ui.space.l7,
    width: 60, height: 60, borderRadius: 30, backgroundColor: C.inkStrong,
    alignItems: 'center', justifyContent: 'center',
    ...ui.shadow.fab,
  },
  fabRaised: { bottom: ui.space.l7 + 76 },
  fabBadge: {
    position: 'absolute', top: 6, right: 6, width: 14, height: 14, borderRadius: 7,
    backgroundColor: C.accent, borderWidth: 2, borderColor: C.inkStrong,
  },
});
