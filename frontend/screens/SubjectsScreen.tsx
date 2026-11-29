// frontend/screens/SubjectsScreen.tsx
// Screen 5 of the "AI Insights + Study" design: the Subject Assistant's
// course list. Courses are the user's categories; each card shows its open
// study tasks and next deadline (GET /planner/tasks). Course chats, materials
// and quizzes aren't in the backend yet, so the screen says so.
import React, { useCallback, useEffect, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, Platform, Alert,
  TextInput, ActivityIndicator, RefreshControl,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { NavProps } from '../App';
import Card from '../components/Card';
import BottomSheet from '../components/BottomSheet';
import { ui, courseColor } from '../constants/theme';
import { useResponsive } from '../utils/responsive';
import { apiFetch } from '../api/client';
import { listTasks, type StudyTask, type TaskKind } from '../api/planner';
import type { SessionCategory } from '../store/user';
import { shortDayMonth } from '../utils/dates';
import { hLight, hSuccess } from '../utils/haptics';

const MAX_COURSES = 3;   // the app's category limit
const KIND_LABEL: Record<TaskKind, string> = { EXAM: 'Exam', QUIZ: 'Quiz', ASSIGNMENT: 'Assignment', STUDY: 'Study' };

const hoursLabel = (mins: number) => {
  if (mins < 60) return `${mins} min`;
  const h = Math.round((mins / 60) * 10) / 10;
  return `${h} h`;
};

export default function SubjectsScreen({ nav }: { nav: NavProps }) {
  const { sidePadding } = useResponsive();
  const categories = nav.user.categories ?? [];
  const [tasks,      setTasks]      = useState<StudyTask[] | null>(null);
  const [tasksError, setTasksError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [addOpen,    setAddOpen]    = useState(false);
  const [newName,    setNewName]    = useState('');
  const [saving,     setSaving]     = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await listTasks(nav.token);
      setTasks(res.tasks);
      setTasksError(false);
    } catch (e: any) {
      if (e?.status === 401) { nav.signOut(); return; }
      setTasksError(true);
    } finally {
      setRefreshing(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nav.token]);

  useEffect(() => { load(); }, [load]);

  const openAdd = () => {
    hLight();
    if (categories.length >= MAX_COURSES) {
      Alert.alert('Course limit reached', `You can have up to ${MAX_COURSES} courses.`);
      return;
    }
    setNewName('');
    setAddOpen(true);
  };

  const addCourse = async () => {
    const name = newName.trim();
    if (!name || saving) return;
    setSaving(true);
    try {
      const cat = await apiFetch<SessionCategory>('/user/categories', nav.token, {
        method: 'POST',
        body: JSON.stringify({ name }),
      });
      nav.updateUser({ categories: [...categories, cat] });
      hSuccess();
      setAddOpen(false);
    } catch (e: any) {
      Alert.alert("Couldn't add the course", e?.message || 'Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const courseInfo = (categoryId: string) => {
    const mine = (tasks ?? []).filter(t => t.categoryId === categoryId);
    const next = mine[0] ?? null;   // the API sorts by deadline
    const left = mine.reduce((acc, t) => acc + (t.remainingMinutes ?? 0), 0);
    const counts = !tasks
      ? (tasksError ? 'Tasks unavailable' : ' ')
      : mine.length === 0
      ? 'No open tasks'
      : `${mine.length} open task${mine.length === 1 ? '' : 's'}${left > 0 ? ` · ${hoursLabel(left)} of study left` : ''}`;
    return { next, counts };
  };

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.headerBtn} onPress={() => nav.navigate('AIInsights')} accessibilityLabel="Back to insights">
          <Ionicons name="chevron-back" size={22} color={ui.color.ink} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Subject Assistant</Text>
        <TouchableOpacity style={styles.headerBtn} onPress={openAdd} accessibilityLabel="Add course">
          <Ionicons name="add" size={24} color={ui.color.ink} />
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={[styles.body, { paddingHorizontal: ui.space.l3 + sidePadding }]}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(); }} tintColor={ui.color.inkStrong} />}
      >
        <Text style={styles.subtitle}>
          {categories.length} of {MAX_COURSES} courses
        </Text>

        {categories.map(c => {
          const { next, counts } = courseInfo(c.id);
          return (
            <TouchableOpacity
              key={c.id}
              activeOpacity={0.85}
              onPress={() => { hLight(); nav.navigate('Course', { courseId: c.id }); }}
              accessibilityLabel={c.name}
            >
              <Card flat padding={ui.space.xxl} style={styles.courseCard}>
                <View style={[styles.letterTile, { backgroundColor: courseColor(c.id, categories) }]}>
                  <Text style={styles.letterText}>{c.name.charAt(0).toUpperCase()}</Text>
                </View>
                <View style={styles.courseText}>
                  <Text style={styles.courseName} numberOfLines={1}>{c.name}</Text>
                  <Text style={styles.courseCounts}>{counts}</Text>
                  {tasks && (
                    <View style={[styles.duePill, next ? styles.duePillOn : styles.duePillOff]}>
                      <Text style={[styles.duePillText, next ? styles.duePillTextOn : styles.duePillTextOff]}>
                        {next ? `${KIND_LABEL[next.kind]} · ${shortDayMonth(next.deadline)}` : 'No upcoming deadlines'}
                      </Text>
                    </View>
                  )}
                </View>
                <Ionicons name="chevron-forward" size={18} color={ui.color.ink} />
              </Card>
            </TouchableOpacity>
          );
        })}

        {!tasks && !tasksError && categories.length > 0 && (
          <ActivityIndicator color={ui.color.textMuted} style={styles.spinner} />
        )}

        {categories.length === 0 && (
          <View style={styles.infoBox}>
            <Text style={styles.infoText}>No courses yet. Add one to keep its deadlines and study plan together.</Text>
            <TouchableOpacity style={styles.outlineBtn} onPress={openAdd}>
              <Text style={styles.outlineBtnText}>Add course</Text>
            </TouchableOpacity>
          </View>
        )}

        <View style={styles.infoBox}>
          <Text style={styles.infoText}>
            Course chats, materials and quizzes are coming soon. For now, ask the assistant about your focus and your study plan.
          </Text>
        </View>
      </ScrollView>

      <BottomSheet visible={addOpen} onClose={() => setAddOpen(false)} title="Add course">
        <TextInput
          style={styles.input}
          value={newName}
          onChangeText={setNewName}
          placeholder="Course name (e.g., Math, Physics)"
          placeholderTextColor={ui.color.textMuted}
          maxLength={100}
          autoFocus
          returnKeyType="done"
          onSubmitEditing={addCourse}
          accessibilityLabel="Course name"
        />
        <TouchableOpacity
          style={[styles.primaryBtn, (!newName.trim() || saving) && styles.btnOff]}
          onPress={addCourse}
          disabled={!newName.trim() || saving}
          activeOpacity={0.85}
        >
          {saving ? <ActivityIndicator color={ui.color.onDark} /> : <Text style={styles.primaryBtnText}>Add course</Text>}
        </TouchableOpacity>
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

  body:     { paddingBottom: 32, gap: ui.space.lg },
  subtitle: { ...ui.type.bodySm, color: C.textMuted, paddingHorizontal: ui.space.xs, paddingBottom: ui.space.xs },

  courseCard:   { flexDirection: 'row', alignItems: 'center', gap: ui.space.xxl, borderRadius: ui.radius.xxl },
  letterTile:   { width: 48, height: 48, borderRadius: ui.radius.lg, alignItems: 'center', justifyContent: 'center' },
  letterText:   { fontSize: 18, fontWeight: '700', color: C.onDark },
  courseText:   { flex: 1, minWidth: 0 },
  courseName:   { fontSize: 16, fontWeight: '700', color: C.ink },
  courseCounts: { ...ui.type.caption, color: C.textMuted, marginTop: ui.space.xxs },
  duePill:      { alignSelf: 'flex-start', marginTop: ui.space.sm, paddingVertical: 3, paddingHorizontal: ui.space.md, borderRadius: ui.radius.pill },
  duePillOn:    { backgroundColor: C.due.bg },
  duePillOff:   { backgroundColor: C.surfaceAlt },
  duePillText:  { fontSize: 12, fontWeight: '600' },
  duePillTextOn:  { color: C.due.text },
  duePillTextOff: { color: C.textMuted },

  spinner: { paddingVertical: ui.space.l3 },

  infoBox: {
    marginTop: ui.space.md, padding: ui.space.l3, gap: ui.space.lg,
    borderRadius: ui.radius.xxl, borderWidth: 1, borderStyle: 'dashed', borderColor: C.borderStrong,
  },
  infoText:       { ...ui.type.bodySm, color: C.textMuted, lineHeight: 20 },
  outlineBtn: {
    alignSelf: 'flex-start', height: 40, paddingHorizontal: ui.space.l3, borderRadius: ui.radius.pill,
    borderWidth: 1, borderColor: C.ink, justifyContent: 'center',
  },
  outlineBtnText: { ...ui.type.buttonSm, color: C.ink },

  input: {
    height: 48, borderRadius: ui.radius.lg, borderWidth: 1, borderColor: C.border,
    paddingHorizontal: ui.space.l3, fontSize: 15, color: C.ink, backgroundColor: C.surfaceSunk,
  },
  primaryBtn: {
    height: 52, borderRadius: ui.radius.xl, backgroundColor: C.inkStrong,
    alignItems: 'center', justifyContent: 'center',
  },
  primaryBtnText: { ...ui.type.button, color: C.onDark },
  btnOff:         { opacity: 0.5 },
});
