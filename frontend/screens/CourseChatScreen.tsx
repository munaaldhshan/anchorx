// frontend/screens/CourseChatScreen.tsx
// Screen 7 of the "AI Insights + Study" design: a chat inside one course.
// Messages go to the app's assistant (POST /api/ai/assistant), which answers
// focus and study-plan questions today; answers from course materials are
// "not available yet" on the backend, and chats aren't saved, which the
// screen says plainly.
import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, TextInput, Platform,
  KeyboardAvoidingView, ActivityIndicator,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { NavProps } from '../App';
import { ui, courseColor } from '../constants/theme';
import { askAssistant, type AssistantReply, type AssistantPart } from '../api/assistant';
import { hLight } from '../utils/haptics';

const MAX_LEN = 1000;

type Item =
  | { id: string; role: 'user'; text: string }
  | { id: string; role: 'ai'; reply: AssistantReply }
  | { id: string; role: 'notice'; text: string; retry?: string };

/** Source label for a part, in the design's pill colours (own data = blue, other = grey). */
const sourceOf = (p: AssistantPart) =>
  p.status === 'unavailable'
    ? { label: p.agent === 'study' ? 'Course materials' : p.agent === 'focus' ? 'Focus data' : 'Study plan', own: false }
    : p.agent === 'focus'
    ? { label: 'From your focus data', own: true }
    : { label: 'From your study plan', own: true };

const unavailableText = (p: Extract<AssistantPart, { status: 'unavailable' }>) =>
  p.reason === 'daily_limit'
    ? "You've reached today's AI limit. Please try again tomorrow."
    : p.reason === 'not_available_yet'
    ? (p.notice || "Answers from your course materials aren't available yet.")
    : (p.notice || "Couldn't answer this part right now.");

export default function CourseChatScreen({ nav }: { nav: NavProps }) {
  const categories = nav.user.categories ?? [];
  const courseId = nav.params.courseId;
  const course = categories.find(c => c.id === courseId) ?? null;
  const name = course?.name ?? 'this course';

  const [items,   setItems]   = useState<Item[]>([]);
  const [draft,   setDraft]   = useState('');
  const [sending, setSending] = useState(false);
  const scrollRef = useRef<ScrollView>(null);

  useEffect(() => {
    const t = setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 50);
    return () => clearTimeout(t);
  }, [items, sending]);

  // The first question names the chat, like a saved conversation would.
  const firstQuestion = items.find(i => i.role === 'user') as Extract<Item, { role: 'user' }> | undefined;
  const title = firstQuestion
    ? (firstQuestion.text.length > 40 ? `${firstQuestion.text.slice(0, 38).trimEnd()}…` : firstQuestion.text)
    : 'New chat';

  // Questions the assistant can answer today, about this course.
  const suggestions = [
    `What's due next for ${name}?`,
    `When is my next ${name} session?`,
    'How was my focus this week?',
  ];

  const send = async (raw: string) => {
    const text = raw.trim().slice(0, MAX_LEN);
    if (!text || sending) return;
    hLight();
    setDraft('');
    setSending(true);
    setItems(list => [...list.filter(i => i.role !== 'notice'), { id: `u${Date.now()}`, role: 'user', text }]);
    try {
      const reply = await askAssistant(text, nav.token);
      setItems(list => [...list, { id: `a${Date.now()}`, role: 'ai', reply }]);
    } catch (e: any) {
      if (e?.status === 401) { nav.signOut(); return; }
      setItems(list => [...list, {
        id: `n${Date.now()}`, role: 'notice', retry: text,
        text: e?.status === 429
          ? 'Slow down — try again in a minute.'
          : e?.status
          ? (e?.message || "The assistant couldn't answer right now.")
          : "Couldn't reach the assistant. Check your connection.",
      }]);
    } finally {
      setSending(false);
    }
  };

  const renderPart = (p: AssistantPart, i: number) => {
    const src = sourceOf(p);
    return (
      <View key={i} style={styles.part}>
        <View style={[styles.srcPill, src.own ? styles.srcOwn : styles.srcOther]}>
          <Text style={[styles.srcText, src.own ? styles.srcOwnText : styles.srcOtherText]}>{src.label}</Text>
        </View>
        {p.status === 'unavailable' ? (
          <Text style={styles.aiMuted}>{unavailableText(p)}</Text>
        ) : p.agent === 'focus' ? (
          <>
            {p.sections.map((s, k) => (
              <View key={k} style={styles.section}>
                <Text style={styles.sectionLabel}>{s.kind === 'measured_data' ? 'FROM YOUR DATA' : 'SUGGESTION'}</Text>
                <Text style={styles.aiText}>{s.text}</Text>
              </View>
            ))}
            {p.dataGaps.length > 0 && <Text style={styles.aiMuted}>Not in your data yet: {p.dataGaps.join(' · ')}</Text>}
          </>
        ) : (
          <Text style={styles.aiText}>{p.text}</Text>
        )}
      </View>
    );
  };

  const renderItem = (it: Item) => {
    if (it.role === 'user') {
      return <View key={it.id} style={styles.userBubble}><Text style={styles.userText}>{it.text}</Text></View>;
    }
    if (it.role === 'notice') {
      return (
        <View key={it.id} style={styles.noticeBubble}>
          <Text style={styles.noticeText}>{it.text}</Text>
          {it.retry && (
            <TouchableOpacity style={styles.retryBtn} onPress={() => send(it.retry!)}>
              <Ionicons name="refresh" size={13} color={ui.color.onDark} />
              <Text style={styles.retryText}>Try again</Text>
            </TouchableOpacity>
          )}
        </View>
      );
    }
    const r = it.reply;
    return (
      <View key={it.id} style={styles.aiGroup}>
        <View style={styles.aiBubble}>
          {r.notice && r.parts.length === 0
            ? <Text style={styles.aiText}>{r.notice}</Text>
            : r.parts.map(renderPart)}
          {r.parts.length === 0 && !r.notice && (
            <Text style={styles.aiMuted}>I couldn't find an answer to that. Try asking about your focus or your study plan.</Text>
          )}
        </View>
        {r.nudges.map((n, k) => (
          <View key={k} style={styles.nudge}>
            <Ionicons name="alert-circle-outline" size={16} color={ui.color.due.icon} />
            <Text style={styles.nudgeText}>{n.text}</Text>
          </View>
        ))}
      </View>
    );
  };

  const canSend = draft.trim().length > 0 && !sending;

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={styles.header}>
        <TouchableOpacity
          style={styles.headerBtn}
          onPress={() => nav.navigate('Course', { courseId: courseId ?? '' })}
          accessibilityLabel="Back to course"
        >
          <Ionicons name="chevron-back" size={22} color={ui.color.ink} />
        </TouchableOpacity>
        <View style={[styles.headerTile, { backgroundColor: courseColor(courseId, categories) }]}>
          <Text style={styles.headerTileText}>{name.charAt(0).toUpperCase()}</Text>
        </View>
        <View style={styles.headerText}>
          <Text style={styles.headerTitle} numberOfLines={1}>{title}</Text>
          <Text style={styles.headerSub} numberOfLines={1}>{name} · chats aren't saved yet</Text>
        </View>
      </View>

      <ScrollView
        ref={scrollRef}
        style={styles.thread}
        contentContainerStyle={styles.threadBody}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {items.length === 0 && (
          <View style={styles.intro}>
            <Text style={styles.introText}>
              Ask about your {name} deadlines, study plan and focus. Answers from your course materials are coming soon.
            </Text>
          </View>
        )}
        {items.map(renderItem)}
        {sending && (
          <View style={[styles.aiBubble, styles.typing]}>
            <ActivityIndicator size="small" color={ui.color.textMuted} />
          </View>
        )}
      </ScrollView>

      <ScrollView
        horizontal
        style={styles.chipsScroll}
        contentContainerStyle={styles.chips}
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {suggestions.map(q => (
          <TouchableOpacity key={q} style={styles.chip} onPress={() => send(q)} disabled={sending}>
            <Text style={styles.chipText}>{q}</Text>
          </TouchableOpacity>
        ))}
      </ScrollView>

      <View style={styles.inputRow}>
        <TextInput
          style={styles.input}
          value={draft}
          onChangeText={setDraft}
          placeholder={`Ask about ${name}…`}
          placeholderTextColor={ui.color.textMuted}
          maxLength={MAX_LEN}
          returnKeyType="send"
          onSubmitEditing={() => send(draft)}
          accessibilityLabel={`Ask about ${name}`}
        />
        <TouchableOpacity
          style={[styles.sendBtn, !canSend && styles.sendBtnOff]}
          onPress={() => send(draft)}
          disabled={!canSend}
          accessibilityLabel="Send"
        >
          <Ionicons name="paper-plane-outline" size={18} color={ui.color.onDark} />
        </TouchableOpacity>
      </View>
    </KeyboardAvoidingView>
  );
}

const C = ui.color;

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: C.surface },

  header: {
    flexDirection: 'row', alignItems: 'center', gap: ui.space.xs,
    paddingHorizontal: ui.space.xl,
    paddingTop: Platform.OS === 'ios' ? 50 : 30,
    height: (Platform.OS === 'ios' ? 50 : 30) + 64,
    borderBottomWidth: 1, borderBottomColor: C.track,
  },
  headerBtn:      { width: ui.hit, height: ui.hit, alignItems: 'center', justifyContent: 'center' },
  headerTile:     { width: 30, height: 30, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  headerTileText: { fontSize: 13, fontWeight: '700', color: C.onDark },
  headerText:     { flex: 1, minWidth: 0, paddingLeft: ui.space.sm },
  headerTitle:    { fontSize: 15, fontWeight: '700', color: C.ink },
  headerSub:      { ...ui.type.caption, color: C.textMuted },

  thread:     { flex: 1, backgroundColor: C.surfaceSunk },
  threadBody: { padding: ui.space.l3, gap: ui.space.lg },
  intro: {
    padding: ui.space.xxl, borderRadius: ui.radius.lg,
    borderWidth: 1, borderStyle: 'dashed', borderColor: C.borderStrong,
  },
  introText: { ...ui.type.bodySm, color: C.textMuted, lineHeight: 20 },

  userBubble: {
    alignSelf: 'flex-end', maxWidth: '80%', backgroundColor: C.inkStrong,
    paddingVertical: ui.space.lg, paddingHorizontal: ui.space.xxl,
    borderTopLeftRadius: ui.radius.xxl, borderTopRightRadius: ui.radius.xxl,
    borderBottomLeftRadius: ui.radius.xxl, borderBottomRightRadius: 4,
  },
  userText: { fontSize: 14, lineHeight: 20, color: C.onDark },

  aiGroup:  { gap: ui.space.md },
  aiBubble: {
    alignSelf: 'flex-start', maxWidth: '88%', backgroundColor: C.surface,
    borderWidth: 1, borderColor: C.track, gap: ui.space.xl,
    paddingVertical: ui.space.xl, paddingHorizontal: ui.space.xxl,
    borderTopLeftRadius: ui.radius.xxl, borderTopRightRadius: ui.radius.xxl,
    borderBottomRightRadius: ui.radius.xxl, borderBottomLeftRadius: 4,
  },
  typing:       { paddingHorizontal: ui.space.l4 },
  part:         { gap: ui.space.md },
  srcPill:      { alignSelf: 'flex-start', paddingVertical: 3, paddingHorizontal: ui.space.md, borderRadius: ui.radius.pill },
  srcOwn:       { backgroundColor: C.plan.bg },
  srcOther:     { backgroundColor: C.neutral.bg },
  srcText:      { fontSize: 11, fontWeight: '700' },
  srcOwnText:   { color: C.plan.text },
  srcOtherText: { color: C.neutral.text },
  section:      { gap: 3 },
  sectionLabel: { fontSize: 10, fontWeight: '600', letterSpacing: 0.8, color: C.textMuted },
  aiText:       { fontSize: 14, lineHeight: 21, color: C.ink },
  aiMuted:      { ...ui.type.bodySm, color: C.textMuted },

  nudge: {
    alignSelf: 'flex-start', maxWidth: '88%', flexDirection: 'row', alignItems: 'flex-start', gap: ui.space.md,
    backgroundColor: C.due.bg, borderWidth: 1, borderColor: C.due.border, borderRadius: ui.radius.lg,
    paddingVertical: ui.space.lg, paddingHorizontal: ui.space.xl,
  },
  nudgeText: { ...ui.type.bodySm, flex: 1, color: C.due.text },

  noticeBubble: {
    alignSelf: 'flex-start', maxWidth: '88%', gap: ui.space.lg,
    backgroundColor: C.due.bg, borderWidth: 1, borderColor: C.due.border,
    paddingVertical: ui.space.xl, paddingHorizontal: ui.space.xxl, borderRadius: ui.radius.xxl,
  },
  noticeText: { ...ui.type.bodySm, color: C.due.text },
  retryBtn: {
    alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: ui.space.sm,
    height: 32, paddingHorizontal: ui.space.xl, borderRadius: ui.radius.pill, backgroundColor: C.inkStrong,
  },
  retryText: { fontSize: 12, fontWeight: '600', color: C.onDark },

  chipsScroll: { flexGrow: 0 },
  chips:       { paddingTop: ui.space.lg, paddingHorizontal: ui.space.l3, gap: ui.space.md },
  chip: {
    height: 34, paddingHorizontal: ui.space.xxl, borderRadius: ui.radius.pill,
    borderWidth: 1, borderColor: C.border, backgroundColor: C.surface, justifyContent: 'center',
  },
  chipText: { fontSize: 13, fontWeight: '500', color: C.ink },

  inputRow: {
    flexDirection: 'row', gap: ui.space.md,
    paddingTop: ui.space.lg, paddingHorizontal: ui.space.l3, paddingBottom: Platform.OS === 'ios' ? 34 : ui.space.l6,
  },
  input: {
    flex: 1, minWidth: 0, height: 46, borderRadius: ui.radius.pill, borderWidth: 1, borderColor: C.border,
    paddingHorizontal: ui.space.l3, fontSize: 14, color: C.ink, backgroundColor: C.surfaceSunk,
  },
  sendBtn:    { width: 46, height: 46, borderRadius: 23, backgroundColor: C.inkStrong, alignItems: 'center', justifyContent: 'center' },
  sendBtnOff: { opacity: 0.5 },
});
