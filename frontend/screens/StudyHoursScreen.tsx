// frontend/screens/StudyHoursScreen.tsx
// Screen P5 of the "AI Insights + Study" design: "When can you study?" — the
// hours the planner may use each day, plus daily limits (GET/PUT
// /planner/settings). Times are minutes from midnight; weekday 0 = Sunday.
import React, { useEffect, useMemo, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, Platform, Alert, ActivityIndicator,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { NavProps } from '../App';
import Card from '../components/Card';
import BottomSheet from '../components/BottomSheet';
import { ui } from '../constants/theme';
import { useResponsive } from '../utils/responsive';
import { getPlannerSettings, savePlannerSettings, type PlannerSettings } from '../api/planner';
import { hLight, hSelection, hSuccess } from '../utils/haptics';

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TIME_STEP = 30;   // minutes, for a day's start / end

/** The planner's defaults (docs/planner-frontend.md §3.5): 16–22 on weekdays, 10–22 Friday and Saturday. */
const defaultRange = (weekday: number) =>
  weekday === 5 || weekday === 6 ? { start: 600, end: 1320 } : { start: 960, end: 1320 };

type Range = { start: number; end: number };
type Day = { on: boolean; range: Range };

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const fmtDuration = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60}m` : ''}` : `${m} min`);

/** Settings → one row per weekday (days without a window are off). */
function daysFrom(s: PlannerSettings): Day[] {
  const unsaved = s.windows.length === 0;
  return DAY_NAMES.map((_, wd) => {
    const mine = s.windows.filter(w => w.weekday === wd).sort((a, b) => a.start - b.start);
    if (unsaved) return { on: true, range: defaultRange(wd) };
    if (mine.length === 0) return { on: false, range: defaultRange(wd) };
    // One range per day in this screen: from the first start to the last end.
    return { on: true, range: { start: mine[0].start, end: mine[mine.length - 1].end } };
  });
}

const windowsFrom = (days: Day[]) =>
  days.flatMap((d, wd) => (d.on ? [{ weekday: wd, start: d.range.start, end: d.range.end }] : []));

export default function StudyHoursScreen({ nav }: { nav: NavProps }) {
  const { sidePadding } = useResponsive();
  const [saved,  setSaved]  = useState<PlannerSettings | null>(null);
  const [days,   setDays]   = useState<Day[]>([]);
  const [limits, setLimits] = useState({ maxDailyMinutes: 240, sessionLength: 50, breakBetween: 10, noStudyAfter: 1380 });
  const [error,  setError]  = useState(false);
  const [saving, setSaving] = useState(false);
  const [editDay, setEditDay] = useState<number | null>(null);

  const load = () => {
    setError(false);
    getPlannerSettings(nav.token)
      .then(s => {
        setSaved(s);
        setDays(daysFrom(s));
        setLimits({ maxDailyMinutes: s.maxDailyMinutes, sessionLength: s.sessionLength, breakBetween: s.breakBetween, noStudyAfter: s.noStudyAfter });
      })
      .catch((e: any) => { if (e?.status === 401) nav.signOut(); else setError(true); });
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, []);

  const setDay = (wd: number, patch: Partial<Day>) =>
    setDays(ds => ds.map((d, i) => (i === wd ? { ...d, ...patch } : d)));

  const limitRows = [
    {
      key: 'maxDailyMinutes' as const, label: 'Max per day', value: fmtDuration(limits.maxDailyMinutes),
      less: () => Math.max(30, limits.maxDailyMinutes - 30), more: () => Math.min(960, limits.maxDailyMinutes + 30),
    },
    {
      key: 'sessionLength' as const, label: 'Session length', value: `${limits.sessionLength} min`,
      less: () => Math.max(15, limits.sessionLength - 5), more: () => Math.min(180, limits.sessionLength + 5),
    },
    {
      key: 'breakBetween' as const, label: 'Break between', value: `${limits.breakBetween} min`,
      less: () => Math.max(0, limits.breakBetween - 5), more: () => Math.min(60, limits.breakBetween + 5),
    },
    {
      key: 'noStudyAfter' as const, label: 'No study after', value: hhmm(limits.noStudyAfter),
      less: () => Math.max(60, limits.noStudyAfter - 60), more: () => Math.min(1440, limits.noStudyAfter + 60),
    },
  ];

  // Only the fields that changed (an account that never saved sends its windows too).
  const patch = useMemo(() => {
    if (!saved) return {};
    const p: Partial<PlannerSettings> = {};
    const win = windowsFrom(days);
    if (saved.windows.length === 0 || JSON.stringify(win) !== JSON.stringify(windowsFrom(daysFrom(saved)))) p.windows = win;
    (Object.keys(limits) as (keyof typeof limits)[]).forEach(k => { if (limits[k] !== saved[k]) p[k] = limits[k]; });
    return p;
  }, [saved, days, limits]);

  const noDays = days.length > 0 && days.every(d => !d.on);

  const save = async () => {
    if (saving || noDays) return;
    if (Object.keys(patch).length === 0) { nav.navigate('Planner'); return; }
    hLight();
    setSaving(true);
    try {
      await savePlannerSettings(patch, nav.token);
      hSuccess();
      nav.navigate('Planner');
    } catch (e: any) {
      setSaving(false);
      if (e?.status === 401) { nav.signOut(); return; }
      Alert.alert("Couldn't save your study hours", e?.message || 'Please try again.');
    }
  };

  const edit = editDay !== null ? days[editDay] : null;
  const shiftEdit = (field: 'start' | 'end', dir: 1 | -1) => {
    if (editDay === null || !edit) return;
    hSelection();
    const r = { ...edit.range };
    r[field] = Math.min(1440, Math.max(0, r[field] + dir * TIME_STEP));
    if (r.end - r.start < TIME_STEP) return;   // keep at least 30 minutes
    setDay(editDay, { range: r });
  };

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.headerBtn} onPress={() => nav.navigate('Planner')} accessibilityLabel="Back">
          <Ionicons name="chevron-back" size={22} color={ui.color.ink} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>When can you study?</Text>
      </View>

      <ScrollView contentContainerStyle={[styles.body, { paddingHorizontal: ui.space.l3 + sidePadding }]} showsVerticalScrollIndicator={false}>
        <Text style={styles.lead}>The planner only places sessions inside these hours.</Text>

        {!saved && !error && <ActivityIndicator color={ui.color.textMuted} style={styles.spinner} />}
        {error && (
          <TouchableOpacity style={styles.emptyBox} onPress={load}>
            <Text style={styles.emptyText}>Couldn't load your study hours. Tap to try again.</Text>
          </TouchableOpacity>
        )}

        {saved && (
          <>
            <Card flat padding={0} style={styles.listCard}>
              {days.map((d, wd) => (
                <View key={wd} style={[styles.row, wd < 6 && styles.rowLine]}>
                  <TouchableOpacity
                    style={[styles.switchTrack, d.on ? styles.switchOn : styles.switchOff]}
                    onPress={() => { hSelection(); setDay(wd, { on: !d.on }); }}
                    accessibilityRole="switch"
                    accessibilityState={{ checked: d.on }}
                    accessibilityLabel={`Study on ${DAY_NAMES[wd]}`}
                  >
                    <View style={[styles.knob, { left: d.on ? 19 : 3 }]} />
                  </TouchableOpacity>
                  <Text style={[styles.dayName, !d.on && styles.muted]}>{DAY_NAMES[wd]}</Text>
                  <TouchableOpacity
                    style={styles.rangeBtn}
                    onPress={() => { if (d.on) { hLight(); setEditDay(wd); } }}
                    disabled={!d.on}
                    accessibilityLabel={`${DAY_NAMES[wd]} hours`}
                    accessibilityHint={d.on ? 'Tap to change' : undefined}
                  >
                    <Text style={[styles.rangeText, !d.on && styles.muted]}>
                      {d.on ? `${hhmm(d.range.start)} – ${hhmm(d.range.end)}` : 'Off'}
                    </Text>
                    {d.on && <Ionicons name="chevron-forward" size={14} color={ui.color.textMuted} />}
                  </TouchableOpacity>
                </View>
              ))}
            </Card>

            <Card flat padding={0} style={styles.listCard}>
              {limitRows.map((r, i) => (
                <View key={r.key} style={[styles.limitRow, i < limitRows.length - 1 && styles.rowLine]}>
                  <Text style={styles.limitLabel}>{r.label}</Text>
                  <View style={styles.stepper}>
                    <TouchableOpacity
                      style={styles.stepBtn}
                      onPress={() => { hSelection(); setLimits(l => ({ ...l, [r.key]: r.less() })); }}
                      accessibilityLabel={`Decrease ${r.label}`}
                    >
                      <Text style={styles.stepBtnText}>−</Text>
                    </TouchableOpacity>
                    <Text style={styles.stepValue}>{r.value}</Text>
                    <TouchableOpacity
                      style={styles.stepBtn}
                      onPress={() => { hSelection(); setLimits(l => ({ ...l, [r.key]: r.more() })); }}
                      accessibilityLabel={`Increase ${r.label}`}
                    >
                      <Text style={styles.stepBtnText}>+</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              ))}
            </Card>

            {noDays && <Text style={styles.warn}>Turn on at least one day so the planner has time to use.</Text>}
          </>
        )}
      </ScrollView>

      {saved && (
        <View style={[styles.footer, { paddingHorizontal: ui.space.l3 + sidePadding }]}>
          <TouchableOpacity
            style={[styles.saveBtn, (saving || noDays) && styles.btnOff]}
            onPress={save}
            disabled={saving || noDays}
            activeOpacity={0.85}
          >
            {saving ? <ActivityIndicator color={ui.color.onDark} /> : <Text style={styles.saveBtnText}>Save study hours</Text>}
          </TouchableOpacity>
        </View>
      )}

      <BottomSheet visible={edit !== null} onClose={() => setEditDay(null)} title={editDay !== null ? DAY_NAMES[editDay] : ''}>
        {edit && (
          <>
            {(['start', 'end'] as const).map(f => (
              <View key={f} style={styles.limitRow}>
                <Text style={styles.limitLabel}>{f === 'start' ? 'From' : 'Until'}</Text>
                <View style={styles.stepper}>
                  <TouchableOpacity style={styles.stepBtn} onPress={() => shiftEdit(f, -1)} accessibilityLabel={`Earlier ${f}`}>
                    <Text style={styles.stepBtnText}>−</Text>
                  </TouchableOpacity>
                  <Text style={styles.stepValue}>{hhmm(edit.range[f])}</Text>
                  <TouchableOpacity style={styles.stepBtn} onPress={() => shiftEdit(f, 1)} accessibilityLabel={`Later ${f}`}>
                    <Text style={styles.stepBtnText}>+</Text>
                  </TouchableOpacity>
                </View>
              </View>
            ))}
            <TouchableOpacity style={styles.saveBtn} onPress={() => setEditDay(null)}>
              <Text style={styles.saveBtnText}>Done</Text>
            </TouchableOpacity>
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
    flexDirection: 'row', alignItems: 'center', gap: ui.space.xs,
    paddingHorizontal: ui.space.xl,
    paddingTop: Platform.OS === 'ios' ? 50 : 30,
    height: (Platform.OS === 'ios' ? 50 : 30) + 64,
  },
  headerBtn:   { width: ui.hit, height: ui.hit, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { ...ui.type.title, color: C.ink },

  body:    { paddingBottom: ui.space.l3, gap: ui.space.lg },
  lead:    { ...ui.type.bodySm, color: C.textMuted, lineHeight: 20, paddingHorizontal: ui.space.xs },
  spinner: { paddingVertical: ui.space.l6 },

  listCard: { borderRadius: ui.radius.xxl, paddingVertical: ui.space.xs, paddingHorizontal: ui.space.xxl },
  row:      { flexDirection: 'row', alignItems: 'center', gap: ui.space.lg, height: 52 },
  rowLine:  { borderBottomWidth: 1, borderBottomColor: C.track },

  switchTrack: { width: 40, height: 24, borderRadius: 12 },
  switchOn:    { backgroundColor: C.inkStrong },
  switchOff:   { backgroundColor: C.borderStrong },
  knob:        { position: 'absolute', top: 3, width: 18, height: 18, borderRadius: 9, backgroundColor: C.surface },

  dayName:   { width: 92, fontSize: 14, fontWeight: '600', color: C.ink },
  muted:     { color: C.textMuted },
  rangeBtn:  { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: ui.space.xs, height: ui.hit },
  rangeText: { fontSize: 14, fontWeight: '600', color: C.ink },

  limitRow:    { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', height: 56 },
  limitLabel:  { fontSize: 14, fontWeight: '500', color: C.ink },
  stepper:     { flexDirection: 'row', alignItems: 'center', gap: ui.space.md },
  stepBtn: {
    width: 32, height: 32, borderRadius: ui.radius.sm, backgroundColor: C.ground,
    alignItems: 'center', justifyContent: 'center',
  },
  stepBtnText: { fontSize: 16, fontWeight: '700', color: C.ink },
  stepValue:   { minWidth: 64, textAlign: 'center', fontSize: 14, fontWeight: '700', color: C.ink },

  warn: { ...ui.type.bodySm, color: C.danger.text, paddingHorizontal: ui.space.xs },

  emptyBox: {
    padding: ui.space.l3, borderRadius: ui.radius.xl,
    borderWidth: 1, borderStyle: 'dashed', borderColor: C.borderStrong,
  },
  emptyText: { ...ui.type.bodySm, color: C.textMuted, textAlign: 'center' },

  footer:  { paddingTop: ui.space.md, paddingBottom: Platform.OS === 'ios' ? 28 : ui.space.l6 },
  saveBtn: { height: 52, borderRadius: ui.radius.xl, backgroundColor: C.inkStrong, alignItems: 'center', justifyContent: 'center' },
  saveBtnText: { ...ui.type.button, color: C.onDark },
  btnOff:  { opacity: 0.5 },
});
