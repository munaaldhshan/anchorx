// frontend/screens/PlanInputScreen.tsx
// Screen P2 of the "AI Insights + Study" design: step 1 of 3 of "Plan my
// study". The user describes their exams, quizzes and assignments in their own
// words; POST /planner/parse turns that into draft tasks (nothing is saved),
// which go to the review screen (P3). "Add manually instead" skips the AI.
import React, { useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, TextInput, Platform, ActivityIndicator,
  KeyboardAvoidingView, ScrollView, Keyboard,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { NavProps } from '../App';
import { ui } from '../constants/theme';
import { parseStudyText, MAX_PARSE_TEXT, type ParseResult } from '../api/planner';
import { hLight } from '../utils/haptics';

const EXAMPLES = ['"exam Thursday"', '"chapter 4 is hard"', '"about 3 hours"'];

/** Params for PlanReview: the draft tasks, the AI's questions, and why it fell back. */
export function reviewParams(result: ParseResult | null): Record<string, string> {
  // reviewMode is always reset: P4's "Edit tasks" sets it, and params carry over.
  if (!result) {
    return { draftTasks: '[]', draftQuestions: '[]', draftNotice: '', draftSource: 'MANUAL', reviewMode: '' };
  }
  const notice = result.tasks.length > 0
    ? ''
    : result.unavailableReason === 'daily_limit'
    ? 'AI limit reached for today — add your tasks below.'
    : "Couldn't read that — add your tasks below.";
  return {
    draftTasks:     JSON.stringify(result.tasks),
    draftQuestions: JSON.stringify(result.questions ?? []),
    draftNotice:    notice,
    draftSource:    result.tasks.length > 0 ? 'AI' : 'MANUAL',
    reviewMode:     '',
  };
}

export default function PlanInputScreen({ nav }: { nav: NavProps }) {
  const [text,  setText]  = useState('');
  const [busy,  setBusy]  = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canContinue = text.trim().length > 0 && !busy;

  const onContinue = async () => {
    if (!canContinue) return;
    hLight();
    Keyboard.dismiss();
    setBusy(true);
    setError(null);
    try {
      const result = await parseStudyText(text.trim(), nav.token);
      nav.navigate('PlanReview', reviewParams(result));
    } catch (e: any) {
      if (e?.status === 401) { nav.signOut(); return; }
      // Keep what they typed; say what happened.
      setError(
        e?.status === 429 ? 'Slow down — try again in a minute.'
        : e?.status ? (e?.message || 'Something went wrong. Please try again.')
        : "Couldn't reach the server. Check your connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  const onManual = () => { hLight(); nav.navigate('PlanReview', reviewParams(null)); };

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.headerBtn} onPress={() => nav.navigate('Planner')} accessibilityLabel="Back">
          <Ionicons name="chevron-back" size={22} color={ui.color.ink} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Plan my study</Text>
      </View>

      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        <Text style={styles.step}>STEP 1 OF 3</Text>
        <Text style={styles.title}>What do you need to study?</Text>
        <Text style={styles.lead}>
          Write your exams, quizzes and assignments the way you'd say them. Anchor turns them into tasks for you to check.
        </Text>
        <TextInput
          style={styles.textArea}
          value={text}
          onChangeText={t => { setText(t); if (error) setError(null); }}
          multiline
          textAlignVertical="top"
          maxLength={MAX_PARSE_TEXT}
          placeholder="e.g. Physics exam Thursday, chapters 3–4, chapter 4 is hard."
          placeholderTextColor={ui.color.textMuted}
          editable={!busy}
          accessibilityLabel="Describe what you need to study"
        />
        <View style={styles.examples}>
          {EXAMPLES.map(e => (
            <View key={e} style={styles.example}><Text style={styles.exampleText}>{e}</Text></View>
          ))}
        </View>
        {error && (
          <View style={styles.errorBox}>
            <Ionicons name="alert-circle-outline" size={16} color={ui.color.danger.text} />
            <Text style={styles.errorText}>{error}</Text>
          </View>
        )}
      </ScrollView>

      <View style={styles.footer}>
        <TouchableOpacity
          style={[styles.primaryBtn, !canContinue && styles.btnOff]}
          onPress={onContinue}
          disabled={!canContinue}
          activeOpacity={0.85}
        >
          {busy ? (
            <>
              <ActivityIndicator color={ui.color.onDark} />
              <Text style={styles.primaryBtnText}>Reading your tasks…</Text>
            </>
          ) : (
            <>
              <Ionicons name="sparkles" size={15} color={ui.color.accent} />
              <Text style={styles.primaryBtnText}>Continue</Text>
            </>
          )}
        </TouchableOpacity>
        <TouchableOpacity style={styles.linkBtn} onPress={onManual} disabled={busy}>
          <Text style={styles.linkBtnText}>Add manually instead</Text>
        </TouchableOpacity>
      </View>
    </KeyboardAvoidingView>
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

  body:  { paddingHorizontal: ui.space.l5, paddingBottom: ui.space.l6, gap: ui.space.xxl },
  step:  { fontSize: 12, fontWeight: '600', color: C.textMuted },
  title: { fontSize: 22, fontWeight: '700', lineHeight: 28, color: C.ink },
  lead:  { ...ui.type.body, color: C.textMuted, lineHeight: 21 },
  textArea: {
    minHeight: 170, borderRadius: ui.radius.xl, borderWidth: 1, borderColor: C.border,
    backgroundColor: C.surface, padding: ui.space.xxl,
    fontSize: 15, lineHeight: 22, color: C.ink,
  },
  examples:    { flexDirection: 'row', flexWrap: 'wrap', gap: ui.space.md },
  example:     { paddingVertical: ui.space.sm, paddingHorizontal: ui.space.lg, borderRadius: ui.radius.pill, backgroundColor: C.surface },
  exampleText: { fontSize: 12, color: C.textMuted },
  errorBox: {
    flexDirection: 'row', alignItems: 'flex-start', gap: ui.space.md,
    padding: ui.space.xl, borderRadius: ui.radius.lg,
    backgroundColor: C.danger.bg, borderWidth: 1, borderColor: C.danger.border,
  },
  errorText: { ...ui.type.bodySm, flex: 1, color: C.danger.text },

  footer: {
    paddingHorizontal: ui.space.l5, paddingTop: ui.space.md,
    paddingBottom: Platform.OS === 'ios' ? 28 : ui.space.l6, gap: ui.space.lg,
  },
  primaryBtn: {
    height: 52, borderRadius: ui.radius.xl, backgroundColor: C.inkStrong,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: ui.space.md,
  },
  primaryBtnText: { ...ui.type.button, color: C.onDark },
  btnOff:         { opacity: 0.5 },
  linkBtn:        { height: ui.hit, alignItems: 'center', justifyContent: 'center' },
  linkBtnText:    { fontSize: 14, fontWeight: '600', color: C.ink, textDecorationLine: 'underline' },
});
