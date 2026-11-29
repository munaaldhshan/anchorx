// Dismissible Focus-Risk warning for the session setup screen. Purely
// presentational: what to show is decided by utils/focusRisk.riskNoticeView.
// It never disables or replaces the Start button.
import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors, spacing, radii, fontSize } from '../constants/theme';
import type { RiskAction, RiskNoticeView } from '../utils/focusRisk';

type Props = {
  view: Extract<RiskNoticeView, { visible: true }>;
  onDismiss: () => void;
  onAction: (action: RiskAction) => void;
};

export default function FocusRiskNotice({ view, onDismiss, onAction }: Props) {
  return (
    <View style={styles.card} accessibilityRole="alert">
      <View style={styles.header}>
        <Ionicons name="trending-down-outline" size={20} color={colors.white} />
        <Text style={styles.title}>{view.title}</Text>
        <TouchableOpacity onPress={onDismiss} hitSlop={10} accessibilityLabel="Dismiss focus risk warning">
          <Ionicons name="close" size={20} color={colors.mutedLight} />
        </TouchableOpacity>
      </View>

      <Text style={styles.measured}>{view.measured}</Text>
      {view.factors.length > 0 && (
        <Text style={styles.note}>Linked in your history to: {view.factors.join(' · ')}</Text>
      )}
      {view.confidenceNote && <Text style={styles.note}>{view.confidenceNote}</Text>}

      <View style={styles.actions}>
        {view.action && (
          <TouchableOpacity style={styles.primary} onPress={() => onAction(view.action!)} activeOpacity={0.8}>
            <Text style={styles.primaryText}>{view.action.label}</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity style={styles.secondary} onPress={onDismiss} activeOpacity={0.7}>
          <Text style={styles.secondaryText}>Keep my plan</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.darkCard,
    borderRadius: radii.lg,
    padding: spacing.lg,
    marginTop: spacing.lg,
    gap: spacing.sm,
  },
  header:   { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  title:    { flex: 1, fontSize: fontSize.md, fontWeight: '700', color: colors.white },
  measured: { fontSize: fontSize.sm, color: colors.white },
  note:     { fontSize: fontSize.sm, color: colors.mutedLight },
  actions:  { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.xs },
  primary:  {
    backgroundColor: colors.white, borderRadius: radii.full,
    paddingVertical: spacing.sm, paddingHorizontal: spacing.lg,
  },
  primaryText:   { fontSize: fontSize.sm, fontWeight: '700', color: colors.ink },
  secondary:     { paddingVertical: spacing.sm, paddingHorizontal: spacing.md },
  secondaryText: { fontSize: fontSize.sm, fontWeight: '600', color: colors.mutedLight },
});
