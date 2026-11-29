// Screen 4 of the "AI Insights + Study" design: the Focus Coach, a tall chat
// sheet that answers questions about the user's own focus data
// (POST /api/ai/coach/conversations…). Answers come in labelled sections —
// measured data vs AI suggestion — which are shown as such.
import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, Modal, ScrollView, TextInput,
  KeyboardAvoidingView, Platform, ActivityIndicator,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ui } from '../constants/theme';
import {
  startCoachConversation, sendCoachMessage, rateCoachMessage,
  type CoachMessage, type CoachAssistantMessage,
} from '../api/coach';
import { hLight, hSelection } from '../utils/haptics';

const SUGGESTIONS = [
  'Why was my focus low this week?',
  'When should I study hard topics?',
  'How long should my sessions be?',
  'How do I keep my streak?',
];

const MAX_LEN = 1000;

/** A local notice shown in the thread (network error, rate limit, full chat). */
type Notice = { id: string; role: 'notice'; text: string; retry?: string };
type ThreadItem = CoachMessage | Notice;

type Props = {
  visible: boolean;
  onClose: () => void;
  token: string | null;
};

export default function FocusCoachSheet({ visible, onClose, token }: Props) {
  const [convoId, setConvoId] = useState<string | null>(null);
  const [thread,  setThread]  = useState<ThreadItem[]>([]);
  const [draft,   setDraft]   = useState('');
  const [sending, setSending] = useState(false);
  const scrollRef = useRef<ScrollView>(null);

  // Keep the newest message in view.
  useEffect(() => {
    const t = setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 50);
    return () => clearTimeout(t);
  }, [thread, sending]);

  const send = async (raw: string) => {
    const text = raw.trim().slice(0, MAX_LEN);
    if (!text || sending) return;
    hLight();
    setDraft('');
    setSending(true);
    const local: CoachMessage = { id: `u${Date.now()}`, role: 'user', content: text, createdAt: new Date().toISOString() };
    setThread(t => [...t.filter(x => x.role !== 'notice'), local]);
    try {
      let reply: CoachAssistantMessage;
      if (convoId) {
        reply = (await sendCoachMessage(convoId, text, token)).reply;
      } else {
        const res = await startCoachConversation(text, token);
        setConvoId(res.conversation.id);
        reply = res.reply;
      }
      setThread(t => [...t, reply]);
    } catch (e: any) {
      const full = e?.status === 409;
      const notice: Notice = {
        id: `n${Date.now()}`, role: 'notice',
        text: full
          ? (e?.message || 'This conversation is full. Start a new one.')
          : e?.status === 429
          ? 'Slow down — try again in a minute.'
          : e?.status
          ? (e?.message || "The coach couldn't answer right now.")
          : "Couldn't reach the coach. Check your connection.",
        retry: full ? undefined : text,
      };
      // A full conversation starts over on the next message.
      if (full) setConvoId(null);
      setThread(t => [...t, notice]);
    } finally {
      setSending(false);
    }
  };

  const rate = (m: CoachAssistantMessage, rating: 'up' | 'down') => {
    if (!convoId) return;
    hSelection();
    const next = m.feedback === rating ? null : rating;
    setThread(t => t.map(x => (x.id === m.id && x.role === 'assistant' ? { ...x, feedback: next } : x)));
    rateCoachMessage(convoId, m.id, next, token).catch(() => {
      setThread(t => t.map(x => (x.id === m.id && x.role === 'assistant' ? { ...x, feedback: m.feedback } : x)));
    });
  };

  const renderItem = (item: ThreadItem) => {
    if (item.role === 'user') {
      return <View key={item.id} style={styles.userBubble}><Text style={styles.userText}>{item.content}</Text></View>;
    }
    if (item.role === 'notice') {
      return (
        <View key={item.id} style={styles.noticeBubble}>
          <Text style={styles.noticeText}>{item.text}</Text>
          {item.retry && (
            <TouchableOpacity style={styles.retryBtn} onPress={() => send(item.retry!)}>
              <Ionicons name="refresh" size={13} color={ui.color.onDark} />
              <Text style={styles.retryText}>Try again</Text>
            </TouchableOpacity>
          )}
        </View>
      );
    }
    const m = item;
    return (
      <View key={m.id} style={styles.aiBubble}>
        {m.status === 'unavailable' ? (
          <Text style={styles.aiText}>{m.notice ?? "The coach couldn't answer right now. Please try again in a moment."}</Text>
        ) : (
          m.sections.map((s, i) => (
            <View key={i} style={styles.section}>
              <Text style={styles.sectionLabel}>{s.kind === 'measured_data' ? 'FROM YOUR DATA' : 'SUGGESTION'}</Text>
              <Text style={styles.aiText}>{s.text}</Text>
            </View>
          ))
        )}
        {m.dataGaps.length > 0 && (
          <Text style={styles.gapText}>Not in your data yet: {m.dataGaps.join(' · ')}</Text>
        )}
        {m.status === 'ok' && (
          <View style={styles.rateRow}>
            <TouchableOpacity style={styles.rateBtn} onPress={() => rate(m, 'up')} accessibilityLabel="Helpful" accessibilityState={{ selected: m.feedback === 'up' }}>
              <Ionicons name={m.feedback === 'up' ? 'thumbs-up' : 'thumbs-up-outline'} size={16} color={m.feedback === 'up' ? ui.color.ink : ui.color.textMuted} />
            </TouchableOpacity>
            <TouchableOpacity style={styles.rateBtn} onPress={() => rate(m, 'down')} accessibilityLabel="Not helpful" accessibilityState={{ selected: m.feedback === 'down' }}>
              <Ionicons name={m.feedback === 'down' ? 'thumbs-down' : 'thumbs-down-outline'} size={16} color={m.feedback === 'down' ? ui.color.ink : ui.color.textMuted} />
            </TouchableOpacity>
          </View>
        )}
      </View>
    );
  };

  const canSend = draft.trim().length > 0 && !sending;

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.scrim}>
        <KeyboardAvoidingView style={styles.sheet} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={styles.grabber} />
          <View style={styles.header}>
            <View style={styles.headerIcon}>
              <Ionicons name="sparkles" size={17} color={ui.color.accent} />
            </View>
            <View style={styles.headerText}>
              <Text style={styles.headerTitle}>Focus Coach</Text>
              <Text style={styles.headerSub}>Answers use your focus data only</Text>
            </View>
            <TouchableOpacity style={styles.closeBtn} onPress={onClose} accessibilityLabel="Close coach">
              <Ionicons name="close" size={18} color={ui.color.ink} />
            </TouchableOpacity>
          </View>

          <ScrollView
            ref={scrollRef}
            style={styles.thread}
            contentContainerStyle={styles.threadBody}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {thread.length === 0 && (
              <Text style={styles.intro}>
                Hi! Ask me anything about your focus sessions, distractions or your insights. Try one of these:
              </Text>
            )}
            {thread.map(renderItem)}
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
            {SUGGESTIONS.map(q => (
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
              placeholder="Ask about your focus…"
              placeholderTextColor={ui.color.textMuted}
              maxLength={MAX_LEN}
              returnKeyType="send"
              onSubmitEditing={() => send(draft)}
              accessibilityLabel="Ask about your focus"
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
      </View>
    </Modal>
  );
}

const C = ui.color;

const styles = StyleSheet.create({
  scrim: { flex: 1, backgroundColor: C.scrim, justifyContent: 'flex-end' },
  sheet: {
    flex: 1, marginTop: Platform.OS === 'ios' ? 96 : 64, backgroundColor: C.surface,
    borderTopLeftRadius: ui.radius.sheet, borderTopRightRadius: ui.radius.sheet,
  },
  grabber: { width: 40, height: 4, borderRadius: 2, backgroundColor: C.border, alignSelf: 'center', marginTop: ui.space.lg },

  header: {
    flexDirection: 'row', alignItems: 'center', gap: ui.space.xl,
    paddingTop: ui.space.lg, paddingHorizontal: ui.space.l5, paddingBottom: ui.space.xl,
    borderBottomWidth: 1, borderBottomColor: C.track,
  },
  headerIcon:  { width: 40, height: 40, borderRadius: ui.radius.md, backgroundColor: C.inkStrong, alignItems: 'center', justifyContent: 'center' },
  headerText:  { flex: 1 },
  headerTitle: { fontSize: 16, fontWeight: '700', color: C.ink },
  headerSub:   { ...ui.type.caption, color: C.textMuted },
  closeBtn: {
    width: 40, height: 40, borderRadius: 20, backgroundColor: C.ground,
    alignItems: 'center', justifyContent: 'center',
  },

  thread:     { flex: 1 },
  threadBody: { paddingVertical: ui.space.l3, paddingHorizontal: ui.space.l5, gap: ui.space.lg },
  intro:      { ...ui.type.body, color: C.textMuted },

  userBubble: {
    alignSelf: 'flex-end', maxWidth: '80%', backgroundColor: C.inkStrong,
    paddingVertical: ui.space.lg, paddingHorizontal: ui.space.xxl,
    borderTopLeftRadius: ui.radius.xxl, borderTopRightRadius: ui.radius.xxl,
    borderBottomLeftRadius: ui.radius.xxl, borderBottomRightRadius: 4,
  },
  userText: { fontSize: 14, lineHeight: 20, color: C.onDark },

  aiBubble: {
    alignSelf: 'flex-start', maxWidth: '86%', backgroundColor: C.ground,
    paddingVertical: ui.space.xl, paddingHorizontal: ui.space.xxl, gap: ui.space.lg,
    borderTopLeftRadius: ui.radius.xxl, borderTopRightRadius: ui.radius.xxl,
    borderBottomRightRadius: ui.radius.xxl, borderBottomLeftRadius: 4,
  },
  typing:       { paddingVertical: ui.space.xl, paddingHorizontal: ui.space.l4 },
  section:      { gap: 3 },
  sectionLabel: { fontSize: 10, fontWeight: '600', letterSpacing: 0.8, color: C.textMuted },
  aiText:       { fontSize: 14, lineHeight: 21, color: C.ink },
  gapText:      { ...ui.type.caption, color: C.textMuted, lineHeight: 17 },
  rateRow:      { flexDirection: 'row', justifyContent: 'flex-end', gap: ui.space.xs, marginTop: -ui.space.sm },
  rateBtn:      { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },

  noticeBubble: {
    alignSelf: 'flex-start', maxWidth: '86%', gap: ui.space.lg,
    backgroundColor: C.due.bg, borderWidth: 1, borderColor: C.due.border,
    paddingVertical: ui.space.xl, paddingHorizontal: ui.space.xxl, borderRadius: ui.radius.xxl,
  },
  noticeText: { ...ui.type.bodySm, color: C.due.text },
  retryBtn: {
    alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: ui.space.sm,
    height: 32, paddingHorizontal: ui.space.xl, borderRadius: ui.radius.pill, backgroundColor: C.inkStrong,
  },
  retryText: { ...ui.type.buttonSm, fontSize: 12, color: C.onDark },

  chipsScroll: { flexGrow: 0 },
  chips:       { paddingTop: ui.space.lg, paddingHorizontal: ui.space.l3, gap: ui.space.md },
  chip: {
    height: 36, paddingHorizontal: ui.space.xxl, borderRadius: ui.radius.pill,
    borderWidth: 1, borderColor: C.border, backgroundColor: C.surface, justifyContent: 'center',
  },
  chipText: { fontSize: 13, fontWeight: '500', color: C.ink },

  inputRow: {
    flexDirection: 'row', gap: ui.space.md,
    paddingTop: ui.space.lg, paddingHorizontal: ui.space.l3, paddingBottom: Platform.OS === 'ios' ? 34 : ui.space.l6,
  },
  input: {
    flex: 1, height: 46, borderRadius: ui.radius.pill, borderWidth: 1, borderColor: C.border,
    paddingHorizontal: ui.space.l3, fontSize: 14, color: C.ink, backgroundColor: C.surfaceSunk,
  },
  sendBtn:    { width: 46, height: 46, borderRadius: 23, backgroundColor: C.inkStrong, alignItems: 'center', justifyContent: 'center' },
  sendBtnOff: { opacity: 0.5 },
});
