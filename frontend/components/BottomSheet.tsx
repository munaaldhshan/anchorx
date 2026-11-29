// Bottom sheet from the "AI Insights + Study" design: dimmed backdrop, white
// sheet with 24-pt top corners, grabber, bold title and a round close button.
import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Modal, ScrollView } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ui } from '../constants/theme';

type Props = {
  visible: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  /** Scroll the content (tall sheets like Add to calendar). */
  scroll?: boolean;
};

export default function BottomSheet({ visible, onClose, title, children, scroll = false }: Props) {
  const body = (
    <>
      <View style={styles.grabber} />
      <View style={styles.titleRow}>
        <Text style={styles.title}>{title}</Text>
        <TouchableOpacity style={styles.closeBtn} onPress={onClose} accessibilityLabel="Close">
          <Ionicons name="close" size={18} color={ui.color.ink} />
        </TouchableOpacity>
      </View>
      {children}
    </>
  );

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.scrim}>
        <TouchableOpacity style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Close" activeOpacity={1} />
        <View style={styles.sheet}>
          {scroll ? (
            <ScrollView contentContainerStyle={styles.body} showsVerticalScrollIndicator={false} bounces={false}>
              {body}
            </ScrollView>
          ) : (
            <View style={styles.body}>{body}</View>
          )}
        </View>
      </View>
    </Modal>
  );
}

const C = ui.color;

const styles = StyleSheet.create({
  scrim: { flex: 1, backgroundColor: C.scrim, justifyContent: 'flex-end' },
  sheet: {
    maxHeight: '94%', backgroundColor: C.surface,
    borderTopLeftRadius: ui.radius.sheet, borderTopRightRadius: ui.radius.sheet,
  },
  body:     { paddingTop: ui.space.lg, paddingHorizontal: ui.space.l5, paddingBottom: 36, gap: ui.space.xl },
  grabber:  { width: 40, height: 4, borderRadius: 2, backgroundColor: C.border, alignSelf: 'center' },
  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title:    { ...ui.type.sheetTitle, color: C.ink },
  closeBtn: {
    width: 40, height: 40, borderRadius: 20, backgroundColor: C.ground,
    alignItems: 'center', justifyContent: 'center',
  },
});
