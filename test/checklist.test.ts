import { describe, expect, test } from 'bun:test';
import { checklistKey, initialChecklistState, type ChecklistRow, type ChecklistState } from '../src/checklist.js';

const normal = (count: number): ChecklistRow[] => Array.from({ length: count }, () => 'normal');

function press(state: ChecklistState, input: string, key: Parameters<typeof checklistKey>[2] = {}): ChecklistState {
  const step = checklistKey(state, input, key);
  if (step.kind !== 'update') throw new Error('expected the checklist to stay open');
  return step.state;
}

describe('checklistKey', () => {
  test('starts with nothing checked', () => {
    expect(initialChecklistState(normal(3))).toEqual({ cursor: 0, rows: normal(3), checked: [false, false, false] });
  });

  test('Enter right away approves nothing', () => {
    expect(checklistKey(initialChecklistState(normal(2)), '', { return: true })).toEqual({ kind: 'done', outcome: [false, false] });
  });

  test('arrows and j/k move the cursor and wrap', () => {
    let s = initialChecklistState(normal(3));
    s = press(s, '', { upArrow: true });
    expect(s.cursor).toBe(2);
    s = press(s, 'j');
    expect(s.cursor).toBe(0);
    s = press(s, '', { downArrow: true });
    s = press(s, 'k');
    expect(s.cursor).toBe(0);
  });

  test('Space toggles the current row', () => {
    let s = press(initialChecklistState(normal(2)), 'j');
    s = press(s, ' ');
    expect(s.checked).toEqual([false, true]);
    s = press(s, ' ');
    expect(s.checked).toEqual([false, false]);
  });

  test('a checks all, then unchecks all', () => {
    let s = press(press(initialChecklistState(normal(3)), ' '), 'a');
    expect(s.checked).toEqual([true, true, true]);
    s = press(s, 'a');
    expect(s.checked).toEqual([false, false, false]);
  });

  test('Enter confirms the checked rows', () => {
    const s = press(press(initialChecklistState(normal(2)), 'a'), ' ');
    expect(checklistKey(s, '', { return: true })).toEqual({ kind: 'done', outcome: [false, true] });
  });

  test('Esc declines all, even checked rows', () => {
    const s = press(initialChecklistState(normal(2)), 'a');
    expect(checklistKey(s, '', { escape: true })).toEqual({ kind: 'done', outcome: [false, false] });
  });

  test('Ctrl+C aborts', () => {
    expect(checklistKey(initialChecklistState(normal(1)), 'c', { ctrl: true })).toEqual({ kind: 'done', outcome: null });
  });

  test('a leaves out rows that only Space checks, and unchecks them with the rest', () => {
    let s = press(initialChecklistState(['normal', 'space-only', 'fixed']), 'a');
    expect(s.checked).toEqual([true, false, false]);
    s = press(press(s, 'j'), ' ');
    expect(s.checked).toEqual([true, true, false]);
    expect(press(s, 'a').checked).toEqual([false, false, false]);
  });

  test('a keeps a row checked with Space while it checks the others', () => {
    const s = press(press(initialChecklistState(['space-only', 'normal']), ' '), 'a');
    expect(s.checked).toEqual([true, true]);
  });

  test('a fixed row can be reached but not checked', () => {
    const s = press(press(initialChecklistState(['normal', 'fixed']), 'j'), ' ');
    expect(s).toMatchObject({ cursor: 1, checked: [false, false] });
  });
});
