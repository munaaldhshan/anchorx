// frontend/utils/dates.ts
// Small helpers for local calendar days as "YYYY-MM-DD" strings (no UTC shift).
import { toDateStr } from '../store/sessions';

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Noon on that day, so DST shifts never move it to another date. */
export const parseDay = (dateStr: string) => new Date(`${dateStr}T12:00:00`);

export function addDays(dateStr: string, n: number): string {
  const d = parseDay(dateStr);
  d.setDate(d.getDate() + n);
  return toDateStr(d);
}

/** Monday of the week containing dateStr. */
export function mondayOf(dateStr: string): string {
  const dow = parseDay(dateStr).getDay();
  return addDays(dateStr, -((dow + 6) % 7));
}

export const daysBetween = (from: string, to: string) =>
  Math.round((parseDay(to).getTime() - parseDay(from).getTime()) / 86_400_000);

export const firstOfMonth = (y: number, m: number) => toDateStr(new Date(y, m, 1, 12));
export const lastOfMonth  = (y: number, m: number) => toDateStr(new Date(y, m + 1, 0, 12));

/** "Mon 23" */
export const shortDay = (dateStr: string) => { const d = parseDay(dateStr); return `${DOW[d.getDay()]} ${d.getDate()}`; };
/** "Mon 23 Nov" */
export const shortDayMonth = (dateStr: string) => `${shortDay(dateStr)} ${MON[parseDay(dateStr).getMonth()]}`;
/** "Monday, 23 Nov" */
export const longDay = (dateStr: string) => {
  const d = parseDay(dateStr);
  return `${d.toLocaleDateString('en-US', { weekday: 'long' })}, ${d.getDate()} ${MON[d.getMonth()]}`;
};
/** "16 Nov" */
export const dayMonth = (dateStr: string) => { const d = parseDay(dateStr); return `${d.getDate()} ${MON[d.getMonth()]}`; };
export const monthLabel = (y: number, m: number) => `${MONTH_LONG[m]} ${y}`;

/** "16:30" → "4:30 PM" */
export function clock12(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h)) return hhmm;
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m || 0).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
