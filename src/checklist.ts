import type { Key } from 'ink';

// Key handling shared by the checklist prompts, kept apart from Ink so it can
// be tested directly. Everything starts unchecked, so an accidental Enter does
// nothing.

/** How a row can be checked: by Space and `a`, by Space alone, or not at all. */
export type ChecklistRow = 'normal' | 'space-only' | 'fixed';

export interface ChecklistState {
  cursor: number;
  rows: readonly ChecklistRow[];
  checked: boolean[];
}

/** `checked` per row on Enter (all false on Esc); `null` on Ctrl+C (abort the launch). */
export type ChecklistOutcome = boolean[] | null;

export type ChecklistStep =
  | { kind: 'update'; state: ChecklistState }
  | { kind: 'done'; outcome: ChecklistOutcome };

export function initialChecklistState(rows: readonly ChecklistRow[]): ChecklistState {
  return { cursor: 0, rows, checked: rows.map(() => false) };
}

/** `a` checks every normal row, or unchecks every row when all normal ones are checked. */
function toggleAll({ rows, checked }: ChecklistState): boolean[] {
  const allNormalChecked = rows.every((row, i) => row !== 'normal' || checked[i]);
  return allNormalChecked ? checked.map(() => false) : checked.map((c, i) => c || rows[i] === 'normal');
}

export function checklistKey(state: ChecklistState, input: string, key: Partial<Key>): ChecklistStep {
  const count = state.rows.length;
  if (key.ctrl && input === 'c') return { kind: 'done', outcome: null };
  if (key.return) return { kind: 'done', outcome: state.checked };
  if (key.escape) return { kind: 'done', outcome: state.checked.map(() => false) };
  if (key.upArrow || input === 'k') {
    return { kind: 'update', state: { ...state, cursor: (state.cursor - 1 + count) % count } };
  }
  if (key.downArrow || input === 'j') {
    return { kind: 'update', state: { ...state, cursor: (state.cursor + 1) % count } };
  }
  if (input === ' ' && state.rows[state.cursor] !== 'fixed') {
    const checked = state.checked.map((c, i) => (i === state.cursor ? !c : c));
    return { kind: 'update', state: { ...state, checked } };
  }
  if (input === 'a') return { kind: 'update', state: { ...state, checked: toggleAll(state) } };
  return { kind: 'update', state };
}
