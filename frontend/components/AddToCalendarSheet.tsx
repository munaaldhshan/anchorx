// "Add to calendar" bottom sheet from the "AI Insights + Study" design:
// pick a type (quiz / exam / assignment), a course and a date, then add it as
// a study task (POST /planner/tasks). Used by the Calendar and AI Insights.
import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Alert, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ui } from '../constants/theme';
import BottomSheet from './BottomSheet';
import { MonthGrid, type DayMarks } from './CalendarGrid';
import { createTasks, DEFAULT_TASK_MINUTES, type StudyTask, type TaskKind } from '../api/planner';
import { addDays, parseDay, monthLabel, shortDayMonth } from '../utils/dates';
import { hLight, hSelection, hSuccess } from '../utils/haptics';

const TYPES: { kind: TaskKind; label: string }[] = [
  { kind: 'QUIZ',       label: 'Quiz' },
  { kind: 'EXAM',       label: 'Exam' },
  { kind: 'ASSIGNMENT', label: 'Assignment' },
];

type Props = {
  visible: boolean;
  onClose: () => void;
  onAdded: (task: StudyTask) => void;
  token: string | null;
  categories: { id: string; name: string }[];
  today: string;                              // YYYY-MM-DD
  marks?: (dateStr: string) => DayMarks;      // due / planned markers on the grid
};

export default function AddToCalendarSheet({ visible, onClose, onAdded, token, categories, today, marks }: Props) {
  const [kind,     setKind]     = useState<TaskKind>('QUIZ');
  const [courseId, setCourseId] = useState<string | null>(categories[0]?.id ?? null);
  const [date,     setDate]     = useState(addDays(today, 1));
  const [view,     setView]     = useState(() => { const d = parseDay(addDays(today, 1)); return { y: d.getFullYear(), m: d.getMonth() }; });
  const [busy,     setBusy]     = useState(false);

  // Fresh form each time it opens.
  useEffect(() => {
    if (!visible) return;
    const tomorrow = addDays(today, 1);
    const d = parseDay(tomorrow);
    setKind('QUIZ');
    setCourseId(categories[0]?.id ?? null);
    setDate(tomorrow);
    setView({ y: d.getFullYear(), m: d.getMonth() });
    setBusy(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const course   = categories.find(c => c.id === courseId) ?? null;
  const typeName = TYPES.find(t => t.kind === kind)!.label;
  const title    = course ? `${course.name} ${typeName.toLowerCase()}` : typeName;

  // Months before the current one have nothing to pick.
  const t = parseDay(today);
  const atFirstMonth = view.y === t.getFullYear() && view.m === t.getMonth();
  const shiftMonth = (n: number) => {
    hSelection();
    setView(v => { const d = new Date(v.y, v.m + n, 1); return { y: d.getFullYear(), m: d.getMonth() }; });
  };

  const add = async () => {
    if (!course || busy) return;
    setBusy(true);
    try {
      const res = await createTasks([{
        title,
        categoryId:       course.id,
        kind,
        deadline:         date,
        difficulty:       2,
        estimatedMinutes: DEFAULT_TASK_MINUTES[kind],
        source:           'MANUAL',
      }], token);
      hSuccess();
      onAdded(res.tasks[0]);
      onClose();
    } catch (e: any) {
      Alert.alert("Couldn't add it", e?.message || 'Please try again.');
      setBusy(false);
    }
  };

  const chip = (on: boolean) => [styles.chip, on && styles.chipOn];
  const chipText = (on: boolean) => [styles.chipText, on && styles.chipTextOn];

  return (
    <BottomSheet visible={visible} onClose={onClose} title="Add to calendar" scroll>
            <View>
              <Text style={styles.fieldLabel}>TYPE</Text>
              <View style={styles.chipRow}>
                {TYPES.map(o => (
                  <TouchableOpacity key={o.kind} style={chip(o.kind === kind)} onPress={() => { hSelection(); setKind(o.kind); }}>
                    <Text style={chipText(o.kind === kind)}>{o.label}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>

            <View>
              <Text style={styles.fieldLabel}>COURSE</Text>
              {categories.length === 0 ? (
                <Text style={styles.hint}>Add a category on New Session first, then add its quizzes and exams here.</Text>
              ) : (
                <View style={styles.chipRow}>
                  {categories.map(c => (
                    <TouchableOpacity key={c.id} style={chip(c.id === courseId)} onPress={() => { hSelection(); setCourseId(c.id); }}>
                      <Text style={chipText(c.id === courseId)}>{c.name}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              )}
            </View>

            <View>
              <View style={styles.dateHead}>
                <Text style={styles.fieldLabel}>
                  DATE · <Text style={styles.fieldValue}>{shortDayMonth(date)}</Text>
                </Text>
                <View style={styles.monthNav}>
                  <TouchableOpacity
                    style={[styles.roundBtn, atFirstMonth && styles.roundBtnOff]}
                    onPress={() => shiftMonth(-1)}
                    disabled={atFirstMonth}
                    accessibilityLabel="Previous month"
                  >
                    <Ionicons name="chevron-back" size={15} color={ui.color.ink} />
                  </TouchableOpacity>
                  <Text style={styles.monthText}>{monthLabel(view.y, view.m)}</Text>
                  <TouchableOpacity style={styles.roundBtn} onPress={() => shiftMonth(1)} accessibilityLabel="Next month">
                    <Ionicons name="chevron-forward" size={15} color={ui.color.ink} />
                  </TouchableOpacity>
                </View>
              </View>
              <MonthGrid
                year={view.y}
                month={view.m}
                today={today}
                selected={date}
                minDate={today}
                marks={marks}
                onPick={d => { hSelection(); setDate(d); }}
                cellHeight={40}
              />
            </View>

            <Text style={styles.hint}>Update your study plan afterwards to fit study time in before it.</Text>

            <TouchableOpacity
              style={[styles.addBtn, (!course || busy) && styles.addBtnOff]}
              onPress={() => { hLight(); add(); }}
              disabled={!course || busy}
              activeOpacity={0.85}
            >
              {busy
                ? <ActivityIndicator color={ui.color.onDark} />
                : <Text style={styles.addBtnText} numberOfLines={1}>Add {title} · {shortDayMonth(date)}</Text>}
            </TouchableOpacity>
    </BottomSheet>
  );
}

const C = ui.color;

const styles = StyleSheet.create({
  fieldLabel: { fontSize: 12, fontWeight: '600', color: C.textMuted, marginBottom: ui.space.md },
  fieldValue: { color: C.ink },
  chipRow:    { flexDirection: 'row', flexWrap: 'wrap', gap: ui.space.md },
  chip: {
    height: 38, paddingHorizontal: ui.space.xxl, borderRadius: ui.radius.pill,
    borderWidth: 1, borderColor: C.border, backgroundColor: C.surface, justifyContent: 'center',
  },
  chipOn:     { backgroundColor: C.inkStrong, borderColor: C.inkStrong },
  chipText:   { ...ui.type.buttonSm, color: C.ink },
  chipTextOn: { color: C.onDark },

  dateHead:   { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  monthNav:   { flexDirection: 'row', alignItems: 'center', gap: ui.space.xxs, marginBottom: ui.space.sm },
  monthText:  { minWidth: 116, textAlign: 'center', ...ui.type.buttonSm, color: C.ink },
  roundBtn: {
    width: 32, height: 32, borderRadius: 16, backgroundColor: C.ground,
    alignItems: 'center', justifyContent: 'center',
  },
  roundBtnOff: { opacity: 0.4 },

  hint:       { ...ui.type.caption, color: C.textMuted },
  addBtn: {
    height: 52, borderRadius: ui.radius.xl, backgroundColor: C.inkStrong,
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: ui.space.l3,
  },
  addBtnOff:  { opacity: 0.5 },
  addBtnText: { ...ui.type.button, color: C.onDark },
});
