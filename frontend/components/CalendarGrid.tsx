// Calendar pieces from the "AI Insights + Study" design: the day markers
// (done ● · due ◆ · planned ○) and a Monday-first month grid.
import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { ui } from '../constants/theme';
import { firstOfMonth, lastOfMonth, addDays, parseDay, longDay } from '../utils/dates';

export type DayMarks = { done?: boolean; due?: boolean; plan?: boolean };

/** The three little markers under a day number. `size` 6 (week strip) or 5 (month). */
export function DayMarkers({ marks, size = 6 }: { marks: DayMarks; size?: number }) {
  return (
    <View style={[styles.markers, { height: size + 1, gap: size === 6 ? 3 : 2 }]}>
      {marks.done && <View style={[styles.dot, { width: size, height: size, borderRadius: size / 2 }]} />}
      {marks.due  && <View style={[styles.diamond, { width: size, height: size }]} />}
      {marks.plan && (
        <View style={[styles.ring, { width: size, height: size, borderRadius: size / 2, borderWidth: size === 6 ? 1.5 : 1.2 }]} />
      )}
    </View>
  );
}

/** Legend row: ● Done  ◆ Due  ○ Planned */
export function MarkerLegend() {
  return (
    <View style={styles.legend}>
      <View style={styles.legendItem}><DayMarkers marks={{ done: true }} /><Text style={styles.legendText}>Done</Text></View>
      <View style={styles.legendItem}><DayMarkers marks={{ due: true }} /><Text style={styles.legendText}>Due</Text></View>
      <View style={styles.legendItem}><DayMarkers marks={{ plan: true }} /><Text style={styles.legendText}>Planned</Text></View>
    </View>
  );
}

const WEEK_LETTERS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

type MonthGridProps = {
  year: number;
  month: number;                 // 0–11
  today: string;                 // YYYY-MM-DD
  selected?: string | null;      // filled circle
  minDate?: string;              // days before this are disabled
  marks?: (dateStr: string) => DayMarks;
  onPick: (dateStr: string) => void;
  cellHeight?: number;           // 46 (Calendar) or 40 (add sheet)
};

export function MonthGrid({ year, month, today, selected, minDate, marks, onPick, cellHeight = 46 }: MonthGridProps) {
  const first = firstOfMonth(year, month);
  const last  = lastOfMonth(year, month);
  const lead  = (parseDay(first).getDay() + 6) % 7;   // Monday-first
  const days: (string | null)[] = Array(lead).fill(null);
  for (let d = first; d <= last; d = addDays(d, 1)) days.push(d);
  while (days.length % 7) days.push(null);

  const rows: (string | null)[][] = [];
  for (let i = 0; i < days.length; i += 7) rows.push(days.slice(i, i + 7));

  return (
    <View>
      <View style={styles.weekHead}>
        {WEEK_LETTERS.map((l, i) => <Text key={i} style={styles.weekHeadText}>{l}</Text>)}
      </View>
      {rows.map((row, r) => (
        <View key={r} style={styles.gridRow}>
          {row.map((d, c) => {
            if (!d) return <View key={c} style={[styles.cell, { height: cellHeight }]} />;
            const disabled = !!minDate && d < minDate;
            const sel = d === selected;
            const isToday = d === today;
            return (
              <TouchableOpacity
                key={c}
                style={[styles.cell, { height: cellHeight }]}
                onPress={() => onPick(d)}
                disabled={disabled}
                accessibilityLabel={longDay(d)}
                accessibilityState={{ selected: sel, disabled }}
              >
                <View
                  style={[
                    styles.num,
                    sel && styles.numSel,
                    !sel && isToday && styles.numToday,
                  ]}
                >
                  <Text style={[styles.numText, sel && styles.numTextSel, disabled && styles.numTextDisabled]}>
                    {parseDay(d).getDate()}
                  </Text>
                </View>
                <DayMarkers marks={disabled || !marks ? {} : marks(d)} size={5} />
              </TouchableOpacity>
            );
          })}
        </View>
      ))}
    </View>
  );
}

const C = ui.color;

const styles = StyleSheet.create({
  markers: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
  dot:     { backgroundColor: C.inkStrong },
  diamond: { backgroundColor: C.due.mark, transform: [{ rotate: '45deg' }] },
  ring:    { borderColor: C.plan.mark },

  legend:     { flexDirection: 'row', justifyContent: 'center', gap: ui.space.xxl, marginTop: ui.space.md },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  legendText: { fontSize: 11, color: C.textMuted },

  weekHead:     { flexDirection: 'row', paddingTop: ui.space.md, paddingBottom: ui.space.xs },
  weekHeadText: { flex: 1, textAlign: 'center', fontSize: 11, fontWeight: '600', color: C.textMuted },
  gridRow:      { flexDirection: 'row', gap: 2 },
  cell:         { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 3 },
  num: {
    width: 30, height: 30, borderRadius: 15, borderWidth: 1.5, borderColor: 'transparent',
    alignItems: 'center', justifyContent: 'center',
  },
  numSel:          { backgroundColor: C.inkStrong },
  numToday:        { borderColor: C.inkStrong },
  numText:         { fontSize: 13, fontWeight: '600', color: C.ink },
  numTextSel:      { color: C.onDark },
  numTextDisabled: { color: C.textDisabled },
});
