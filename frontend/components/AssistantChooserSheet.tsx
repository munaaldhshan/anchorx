// Screen 3 of the "AI Insights + Study" design: "How can I help?" — pick the
// Focus Coach (your focus data) or the Subject Assistant (your courses).
import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ui } from '../constants/theme';
import BottomSheet from './BottomSheet';
import { hLight } from '../utils/haptics';

export type AssistantKind = 'coach' | 'subjects';

type Props = {
  visible: boolean;
  onClose: () => void;
  onPick: (kind: AssistantKind) => void;
};

export default function AssistantChooserSheet({ visible, onClose, onPick }: Props) {
  const pick = (k: AssistantKind) => { hLight(); onPick(k); };

  return (
    <BottomSheet visible={visible} onClose={onClose} title="How can I help?">
      <TouchableOpacity style={[styles.option, styles.optionDark]} onPress={() => pick('coach')} activeOpacity={0.85}>
        <View style={[styles.icon, styles.iconDark]}>
          <Ionicons name="sparkles" size={21} color={ui.color.accent} />
        </View>
        <View style={styles.text}>
          <Text style={[styles.optionTitle, styles.onDark]}>Focus Coach</Text>
          <Text style={[styles.optionSub, styles.onDarkMuted]}>Ask about your focus, habits and these insights</Text>
        </View>
        <Ionicons name="chevron-forward" size={18} color={ui.color.onDark} />
      </TouchableOpacity>

      <TouchableOpacity style={[styles.option, styles.optionLight]} onPress={() => pick('subjects')} activeOpacity={0.85}>
        <View style={[styles.icon, styles.iconLight]}>
          <Ionicons name="book-outline" size={21} color={ui.color.plan.text} />
        </View>
        <View style={styles.text}>
          <Text style={styles.optionTitle}>Subject Assistant</Text>
          <Text style={styles.optionSub}>Chats and materials for each of your courses</Text>
        </View>
        <Ionicons name="chevron-forward" size={18} color={ui.color.ink} />
      </TouchableOpacity>
    </BottomSheet>
  );
}

const C = ui.color;

const styles = StyleSheet.create({
  option: {
    flexDirection: 'row', alignItems: 'center', gap: ui.space.xxl,
    padding: ui.space.l3, borderRadius: ui.radius.xxl,
  },
  optionDark:  { backgroundColor: C.inkStrong },
  optionLight: { backgroundColor: C.surface, borderWidth: 1, borderColor: C.track },
  icon:        { width: 48, height: 48, borderRadius: ui.radius.lg, alignItems: 'center', justifyContent: 'center' },
  iconDark:    { backgroundColor: C.inkRaised },
  iconLight:   { backgroundColor: C.plan.bg },
  text:        { flex: 1 },
  optionTitle: { fontSize: 16, fontWeight: '700', color: C.ink },
  optionSub:   { ...ui.type.bodySm, color: C.textMuted, marginTop: 3 },
  onDark:      { color: C.onDark },
  onDarkMuted: { color: C.onDarkMuted },
});
