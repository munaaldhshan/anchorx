// ─── Colour palette ──────────────────────────────────────────────────────────
// Brand palette (Dust Grey retired):
//   Graphite #2F2F2F · Twilight Indigo #313852 · Pale Slate #C3CAD4
//   Porcelain #F6F7F1 (app background)   (+ white/black as neutrals)
// Contrast model: text on light surfaces is Indigo (primary) or Graphite
// (secondary) — both high-contrast; Pale Slate is reserved for borders,
// tracks, and subtle text on the dark Indigo cards.
export const colors = {
  // Surfaces
  bg:          '#f4f4f4',  // 
  darkBg:      '#2F2F2F',  // Graphite
  card:        '#FFFFFF',  // white (neutral)
  darkCard:    '#313852',  // Twilight Indigo
  darkCardAlt: '#2F2F2F',  // Graphite

  // Text
  ink:         '#313852',  // Twilight Indigo (primary)
  inkSoft:     '#2F2F2F',  // Graphite (secondary)
  muted:       '#2F2F2F',  // Graphite (visible secondary labels)
  mutedLight:  '#C3CAD4',  // Pale Slate (subtle text on dark cards)
  white:       '#FFFFFF',
  black:       '#000000',

  // Borders / dividers
  border:      '#C3CAD4',  // Pale Slate (visible soft border)
  darkBorder:  '#2F2F2F',  // Graphite (subtle track on dark cards)

  // Accent / status (constrained to the brand palette)
  lime:        '#313852',  // Twilight Indigo
  amber:       '#313852',  // Twilight Indigo
  danger:      '#2F2F2F',  // Graphite
  success:     '#313852',  // Twilight Indigo
  yellow:      '#C3CAD4',  // Pale Slate (fill on dark cards)
} as const;

// ─── Spacing scale ────────────────────────────────────────────────────────────
export const spacing = {
  xxs: 2,
  xs:  4,
  sm:  8,
  md:  12,
  lg:  16,
  xl:  20,
  xxl: 24,
  xxxl: 32,
} as const;

// ─── Border radii ─────────────────────────────────────────────────────────────
export const radii = {
  sm:   8,
  md:   12,
  lg:   16,
  xl:   20,
  xxl:  24,
  full: 9999,
} as const;

// ─── Font sizes ───────────────────────────────────────────────────────────────
export const fontSize = {
  xs:      11,
  sm:      13,
  md:      15,
  lg:      17,
  xl:      20,
  xxl:     24,
  xxxl:    30,
  display: 52,
} as const;

// ═══ UI tokens: "AI Insights + Study" design ══════════════════════════════════
// From the design handoff (AI Insights, Calendar, assistants, Study Planner).
// Screens rebuilt from that design use these; the older screens keep the
// tokens above until they're redesigned. Type is the system font (SF Pro /
// Roboto); the mockups use Inter, which is very close at these sizes.
export const ui = {
  color: {
    // Surfaces
    ground:       '#EEF0F4',   // screen background
    surface:      '#FFFFFF',   // cards, sheets
    surfaceSunk:  '#F7F8FA',   // inputs, inset panels
    surfaceAlt:   '#F3F4F7',   // quiet chip / neutral pill
    segment:      '#E1E4EA',   // segmented-control track
    track:        '#E3E6EB',   // progress-bar track
    scrim:        'rgba(20,22,30,0.45)',   // behind bottom sheets

    // Ink
    ink:          '#1C2030',   // primary text, outline buttons
    inkStrong:    '#232838',   // dark cards, primary buttons, FAB, avatar
    inkRaised:    '#353B4F',   // tiles on dark cards
    textMuted:    '#5B6170',   // secondary text, caps labels
    textSubtle:   '#9AA0AD',   // dashed "add" outlines
    textDisabled: '#A3A8B3',
    onDark:       '#FFFFFF',
    onDarkMuted:  '#C9CDD6',   // labels on dark cards

    // Lines
    border:       '#D5D8DE',   // hairlines, sheet grabber, chip outline
    borderStrong: '#C9CDD6',   // dashed empty states

    // Accent
    accent:       '#F5C451',   // sparkle, FAB badge

    // Status families: bg / border / text (+ mark for calendar markers)
    due:     { bg: '#FDF6E3', border: '#F1DFA8', outline: '#C9B67A', text: '#5A4310', icon: '#B37A00', mark: '#D99A06' },
    plan:    { bg: '#E6EEFC', border: '#9AB2E8', text: '#23489A', mark: '#3461C9' },
    success: { bg: '#E7F5EF', text: '#17694A' },
    neutral: { bg: '#F1F2F5', text: '#474D5C' },
    danger:  { bg: '#FDECEA', border: '#E8A49C', text: '#9F1C12', solid: '#B42318' },
  },

  /** Per-course colours, assigned by the course's position in the user's list. */
  course: ['#3461C9', '#C2410C', '#0F766E', '#6D4FC2'] as const,

  space: { xxs: 2, xs: 4, sm: 6, md: 8, lg: 10, xl: 12, xxl: 14, l3: 16, l4: 18, l5: 20, l6: 24, l7: 28 },

  radius: {
    xs:    8,    // small tiles
    sm:   10,    // letter tiles
    md:   12,
    lg:   14,    // list rows, inputs, buttons
    xl:   16,    // cards
    xxl:  18,    // hero card, chat bubbles
    sheet: 24,   // bottom-sheet top corners
    pill: 999,
  },

  /** Text styles (spread into StyleSheet entries). */
  type: {
    display:  { fontSize: 26, fontWeight: '700' as const, lineHeight: 28 },
    stat:     { fontSize: 20, fontWeight: '700' as const },
    sheetTitle: { fontSize: 18, fontWeight: '700' as const },
    title:    { fontSize: 17, fontWeight: '600' as const },   // screen header
    lead:     { fontSize: 15, fontWeight: '500' as const, lineHeight: 22 },   // hero paragraph
    button:   { fontSize: 15, fontWeight: '600' as const },
    body:     { fontSize: 14, fontWeight: '400' as const, lineHeight: 20 },
    itemTitle:{ fontSize: 14, fontWeight: '600' as const },
    bodySm:   { fontSize: 13, fontWeight: '400' as const, lineHeight: 18 },
    buttonSm: { fontSize: 13, fontWeight: '600' as const },
    caption:  { fontSize: 12, fontWeight: '400' as const },
    capsLabel:{ fontSize: 11, fontWeight: '600' as const, letterSpacing: 0.9 },   // "UP NEXT"
    badge:    { fontSize: 11, fontWeight: '700' as const, letterSpacing: 0.66 },  // "LOW RISK"
  },

  shadow: {
    fab:   { shadowColor: '#1C2030', shadowOffset: { width: 0, height: 8 },  shadowOpacity: 0.35, shadowRadius: 12, elevation: 10 },
    float: { shadowColor: '#1C2030', shadowOffset: { width: 0, height: 8 },  shadowOpacity: 0.25, shadowRadius: 12, elevation: 8 },
    sheet: { shadowColor: '#1C2030', shadowOffset: { width: 0, height: 10 }, shadowOpacity: 0.18, shadowRadius: 15, elevation: 12 },
  },

  /** Minimum touch target. */
  hit: 44,
} as const;

/** The design's colour for a course: by its index in the user's categories. */
export function courseColor(categoryId: string | null | undefined, categories: { id: string }[]): string {
  const i = categories.findIndex(c => c.id === categoryId);
  return i >= 0 ? ui.course[i % ui.course.length] : ui.color.textMuted;
}
