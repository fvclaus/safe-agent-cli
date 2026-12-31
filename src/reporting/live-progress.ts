import { createLogUpdate } from 'log-update';
import { stripVTControlCharacters } from 'node:util';
import type { LaunchEvent, Sink } from './events.js';
import { coloredLines, messageLines, plainEntry } from './plain.js';

// The live progress display: one row per stage of the plan, the running stage
// opened up into its steps, redrawn in place. It knows no stage or step by
// name — everything it shows comes from the events — so stages can be added,
// renamed or reordered without touching it. ProgressModel is the pure part
// (events in, lines out); liveProgressSink drives it on a terminal.

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const TAIL_LINES = 6;
const OUTPUT_MAX = 5000;
const REDRAW_MS = 100;
/** Lines of warnings shown while drawing; the frames left on screen show them all. */
const LIVE_WARNING_LINES = 8;
/** Rows wider than this keep their durations next to the names instead of at the far edge of a wide terminal. */
const MAX_ROW_WIDTH = 96;

type Status = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

interface Node {
  name: string;
  status: Status;
  startedAt: number;
  ms: number;
  children: Node[];
  warnings: number;
  /** The last lines of a running step's subprocess output. */
  tail: string[];
  /** All of it, shown when the step fails. */
  output: string[];
  /** The newest line that is no warning, shown when the node hands over the terminal. */
  lastLine: string;
}

/** live: redrawn; prompt / handover: the frame left on screen when the display stops for one; final: the frame left at the end. */
export type FrameMode = 'live' | 'prompt' | 'handover' | 'final';

export interface TerminalSize {
  columns: number;
  rows: number;
}

type Color = 'green' | 'yellow' | 'red' | 'cyan' | 'dim' | 'bold';
const SGR: Record<Color, string> = { green: '32', yellow: '33', red: '31', cyan: '36', dim: '2', bold: '1' };
const paint = (color: Color | undefined, text: string) => (color && text ? `\x1b[${SGR[color]}m${text}\x1b[0m` : text);

/** How a row folds when the display is taller than the terminal: finished steps first, then output tails, then pending stages; other rows never fold. */
type Fold = 'keep' | 'finished' | 'tail' | 'pending';

interface Piece {
  text: string;
  color?: Color | undefined;
}

interface Row {
  fold: Fold;
  depth: number;
  pieces: Piece[];
  /** Right-aligned: a duration. */
  meta: string;
  /** Never cut off: the terminal wraps it. */
  whole?: boolean;
}

function formatDuration(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const whole = Math.floor(s);
  return `${Math.floor(whole / 60)}m${String(whole % 60).padStart(2, '0')}s`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Cuts `pieces` to `width` terminal columns, ending in … when something was cut. */
function truncate(pieces: Piece[], width: number): { pieces: Piece[]; width: number } {
  const total = pieces.reduce((sum, p) => sum + Bun.stringWidth(p.text), 0);
  if (total <= width) return { pieces, width: total };
  const out: Piece[] = [];
  let used = 0;
  const room = Math.max(0, width - 1);
  for (const piece of pieces) {
    let text = '';
    for (const ch of piece.text) {
      const w = Bun.stringWidth(ch);
      if (used + w > room) break;
      text += ch;
      used += w;
    }
    out.push({ text, color: piece.color });
    if (text.length < piece.text.length) break;
  }
  out.push({ text: '…', color: out.at(-1)?.color });
  return { pieces: out, width: used + 1 };
}

function renderRow(row: Row, columns: number): string {
  if (row.whole) return row.pieces.map((p) => paint(p.color, p.text)).join('');
  const avail = Math.max(10, Math.min(MAX_ROW_WIDTH, columns - 1));
  const indent: Piece = { text: '  '.repeat(row.depth) };
  const metaWidth = row.meta ? Bun.stringWidth(row.meta) + 1 : 0;
  const left = truncate([indent, ...row.pieces], avail - metaWidth);
  const text = left.pieces.map((p) => paint(p.color, p.text)).join('');
  if (!row.meta) return text;
  return `${text}${' '.repeat(Math.max(1, avail - left.width - Bun.stringWidth(row.meta)))}${paint('dim', row.meta)}`;
}

function newNode(name: string, status: Status, now: number): Node {
  return { name, status, startedAt: now, ms: 0, children: [], warnings: 0, tail: [], output: [], lastLine: '' };
}

function warningsIn(node: Node): number {
  return node.children.reduce((sum, c) => sum + warningsIn(c), node.warnings);
}

export class ProgressModel {
  private stages: Node[] = [];
  /** Stages already finished when this view began: one drawn after a prompt or handover shows only what is left. */
  private hidden = new Set<Node>();
  private panel: { tag: string; lines: string[] }[] = [];
  private failed = false;
  logPath: string | undefined;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Starts a new view: what finished before it stays in the frames already on screen. */
  startView(): void {
    for (const s of this.stages) if (s.status !== 'pending' && s.status !== 'running') this.hidden.add(s);
    this.panel = [];
  }

  handle(event: LaunchEvent): void {
    const now = this.now();
    switch (event.type) {
      case 'plan':
        this.stages = event.stages.map((name) => newNode(name, 'pending', now));
        this.hidden.clear();
        this.panel = [];
        this.failed = false;
        return;
      case 'stage-start': {
        const planned = this.stages.find((s) => s.name === event.stage && s.status === 'pending');
        const node = planned ?? newNode(event.stage, 'pending', now);
        if (!planned) this.stages.push(node);
        node.status = 'running';
        node.startedAt = now;
        return;
      }
      case 'stage-end': {
        const node = this.stages.findLast((s) => s.name === event.stage && s.status === 'running');
        if (!node) return;
        node.status = event.outcome;
        node.ms = event.ms;
        return;
      }
      case 'step-start': {
        const parent = this.nodeAt(event.path.slice(0, -1), true);
        parent?.children.push(newNode(event.path.at(-1) as string, 'running', now));
        return;
      }
      case 'step-end': {
        const node = this.nodeAt(event.path, true);
        if (!node || node.name !== event.path.at(-1)) return;
        node.status = event.outcome;
        node.ms = event.ms;
        node.tail = [];
        return;
      }
      case 'line': {
        const node = this.nodeAt(event.path, false);
        const lines = messageLines(event.text).map(stripVTControlCharacters);
        if (!node || lines.length === 0) return;
        if (event.level === 'warning') {
          node.warnings++;
          this.panel.push({ tag: event.path.join('/'), lines });
        } else {
          node.lastLine = lines.at(-1) as string;
        }
        return;
      }
      case 'output': {
        const node = this.nodeAt(event.path, true);
        if (!node) return;
        const text = stripVTControlCharacters(event.text).replaceAll('\t', '  ');
        node.tail.push(text);
        if (node.tail.length > TAIL_LINES) node.tail.shift();
        node.output.push(text);
        if (node.output.length > OUTPUT_MAX) node.output.shift();
        return;
      }
      case 'resume':
        for (const node of this.nodesAlong(event.path, true)) node.startedAt += event.waitedMs;
        return;
      case 'fatal':
        this.failed = true;
        for (const s of this.stages) if (s.status === 'pending') s.status = 'skipped';
        return;
      case 'log-file':
        this.logPath = event.path;
        return;
      default:
        return;
    }
  }

  /** The nodes along `path`, the stage first (labels in the path are not nodes); `running` restricts the search to nodes still running. */
  private nodesAlong(path: readonly string[], running: boolean): Node[] {
    const nodes: Node[] = [];
    let siblings = this.stages;
    for (const [depth, name] of path.entries()) {
      const node = siblings.findLast((n) => n.name === name && (n.status === 'running' || !running));
      if (node) {
        nodes.push(node);
        siblings = node.children;
      } else if (depth === 0) return [];
    }
    return nodes;
  }

  /** The deepest node along `path`; with `running`, the right one for starting a child or receiving output. */
  private nodeAt(path: readonly string[], running: boolean): Node | undefined {
    return this.nodesAlong(path, running).at(-1);
  }

  /** Whether this view lists warnings, and with them the log file. */
  hasWarnings(): boolean {
    return this.panel.length > 0;
  }

  /** Whether a stage is running: a line outside every stage then belongs above the display, otherwise below it. */
  stageRunning(): boolean {
    return this.stages.some((s) => s.status === 'running');
  }

  /** The captured output of every stage and step that failed, for printing after the final frame. */
  failedOutputs(): { path: string; lines: string[] }[] {
    if (!this.failed) return [];
    const outputs: { path: string; lines: string[] }[] = [];
    const walk = (node: Node, path: string[]) => {
      const here = [...path, node.name];
      if (node.status === 'failed' && node.output.length > 0) outputs.push({ path: here.join('/'), lines: node.output });
      for (const c of node.children) walk(c, here);
    };
    for (const s of this.stages) walk(s, []);
    return outputs;
  }

  frame(mode: FrameMode, size: TerminalSize, tick = 0): string[] {
    const spin = mode === 'live' ? (SPINNER[tick % SPINNER.length] ?? '·') : '·';
    const rows: Row[] = [];
    // A frame left on screen for a prompt or a handover stops at the running stage: the stages after it come in the next view.
    const frozen = mode === 'prompt' || mode === 'handover';
    for (const stage of this.stages) {
      if (this.hidden.has(stage) || (frozen && stage.status === 'pending')) continue;
      rows.push(...this.stageRows(stage, mode, spin));
    }
    const panel = this.panelLines(mode, size.columns);
    const budget = Math.max(3, size.rows - 1 - panel.length);
    return [...fit(rows, budget).map((r) => renderRow(r, size.columns)), ...panel];
  }

  private stageRows(stage: Node, mode: FrameMode, spin: string): Row[] {
    const now = this.now();
    const row = (fold: Fold, pieces: Piece[], meta = ''): Row => ({ fold, depth: 0, pieces, meta });
    switch (stage.status) {
      case 'pending':
        return [
          row('pending', [
            { text: '· ', color: 'dim' },
            { text: stage.name, color: 'dim' },
          ]),
        ];
      case 'skipped':
        return [
          row('pending', [
            { text: '– ', color: 'dim' },
            { text: `${stage.name}  skipped`, color: 'dim' },
          ]),
        ];
      case 'failed': {
        const failed = stage.children.filter((c) => c.status === 'failed');
        const note = failed.length > 0 ? `  failed in ${failed.map((c) => c.name).join(', ')}` : '';
        return [
          row(
            'keep',
            [
              { text: '✗ ', color: 'red' },
              { text: stage.name + note, color: 'red' },
            ],
            formatDuration(stage.ms),
          ),
          ...failed.map((c) => ({
            ...row(
              'keep',
              [
                { text: '✗ ', color: 'red' },
                { text: c.name, color: 'red' },
              ],
              formatDuration(c.ms),
            ),
            depth: 1,
          })),
        ];
      }
      case 'done': {
        const warnings = warningsIn(stage);
        const parts: string[] = [];
        if (stage.children.length > 1) {
          const slowest = stage.children.reduce((a, b) => (b.ms > a.ms ? b : a));
          parts.push(`${plural(stage.children.length, 'step')} · slowest: ${slowest.name} ${formatDuration(slowest.ms)}`);
        }
        if (warnings > 0) parts.push(plural(warnings, 'warning'));
        return [
          row(
            'keep',
            [
              warnings > 0 ? { text: '! ', color: 'yellow' } : { text: '✓ ', color: 'green' },
              { text: stage.name },
              { text: parts.length > 0 ? `  ${parts.join(' · ')}` : '', color: 'dim' },
            ],
            formatDuration(stage.ms),
          ),
        ];
      }
      default: {
        const finished = stage.children.filter((c) => c.status !== 'running').length;
        const failed = stage.children.filter((c) => c.status === 'failed').length;
        let icon: Piece = { text: `${spin} `, color: 'cyan' };
        let note: Piece = { text: stage.children.length > 1 ? `  ${finished}/${stage.children.length} done` : '', color: 'dim' };
        if (failed > 0)
          note = { text: `  ${finished}/${stage.children.length} · ${failed} failed, letting the others finish`, color: 'red' };
        if (mode === 'prompt') {
          icon = { text: '? ', color: 'yellow' };
          note = { text: '  paused for the question below', color: 'yellow' };
        } else if (mode === 'handover') {
          icon = { text: '▶ ', color: 'cyan' };
          note = { text: stage.lastLine ? `  ${stage.lastLine}` : '', color: 'dim' };
        }
        return [
          {
            ...row('keep', [icon, { text: stage.name }, note], mode === 'handover' ? '' : formatDuration(now - stage.startedAt)),
            whole: mode === 'handover',
          },
          ...tailRows(stage, 0),
          ...stage.children.flatMap((c) => this.stepRows(c, 1, spin)),
        ];
      }
    }
  }

  private stepRows(node: Node, depth: number, spin: string): Row[] {
    const row = (fold: Fold, pieces: Piece[], meta: string): Row => ({ fold, depth, pieces, meta });
    const duration = formatDuration(node.ms);
    if (node.status === 'failed') {
      return [
        row(
          'keep',
          [
            { text: '✗ ', color: 'red' },
            { text: node.name, color: 'red' },
            { text: '  failed', color: 'red' },
          ],
          duration,
        ),
      ];
    }
    if (node.status !== 'running') {
      const warnings = warningsIn(node);
      if (warnings > 0) {
        return [
          row(
            'keep',
            [{ text: '! ', color: 'yellow' }, { text: node.name }, { text: `  ${plural(warnings, 'warning')} ↓`, color: 'yellow' }],
            duration,
          ),
        ];
      }
      return [
        row(
          'finished',
          [
            { text: '✓ ', color: 'green' },
            { text: node.name, color: 'dim' },
          ],
          duration,
        ),
      ];
    }
    return [
      row('keep', [{ text: `${spin} `, color: 'cyan' }, { text: node.name }], formatDuration(this.now() - node.startedAt)),
      ...tailRows(node, depth),
      ...node.children.flatMap((c) => this.stepRows(c, depth + 1, spin)),
    ];
  }

  /** The warnings, each led by where it came from. */
  private panelLines(mode: FrameMode, columns: number): string[] {
    if (this.panel.length === 0) return [];
    const tagWidth = Math.min(28, Math.max(...this.panel.map((w) => Bun.stringWidth(w.tag))));
    const width = mode === 'live' ? Math.max(10, columns - 1) : Number.POSITIVE_INFINITY;
    const line = (pieces: Piece[]) =>
      truncate(pieces, width)
        .pieces.map((p) => paint(p.color, p.text))
        .join('');
    const all = this.panel.flatMap((w) =>
      w.lines.map((text, i) =>
        line([
          { text: `   ${(i === 0 ? w.tag : '').padEnd(tagWidth)}  `, color: 'dim' },
          { text, color: 'yellow' },
        ]),
      ),
    );
    const shown = mode === 'live' && all.length > LIVE_WARNING_LINES ? all.slice(0, LIVE_WARNING_LINES - 1) : all;
    return [
      line([{ text: `!! ${plural(this.panel.length, 'warning')}`, color: 'yellow' }]),
      ...shown,
      ...(shown.length < all.length ? [line([{ text: `   … ${plural(all.length - shown.length, 'more line')}`, color: 'dim' }])] : []),
      ...(this.logPath ? [line([{ text: `   full log: ${this.logPath}`, color: 'dim' }])] : []),
    ];
  }
}

function tailRows(node: Node, depth: number): Row[] {
  return node.tail.map((text) => ({ fold: 'tail', depth: depth + 1, pieces: [{ text, color: 'dim' }], meta: '' }));
}

/** Folds rows until they fit `budget`: finished steps into one line, then output tails line by line, then pending stages into one line. */
export function fit(rows: Row[], budget: number): Row[] {
  let out = rows;
  const finished = out.filter((r) => r.fold === 'finished');
  if (out.length > budget && finished.length > 1) {
    const at = out.indexOf(finished[0] as Row);
    out = out.filter((r) => r.fold !== 'finished');
    out.splice(at, 0, {
      fold: 'keep',
      depth: (finished[0] as Row).depth,
      pieces: [
        { text: '✓ ', color: 'green' },
        { text: `${finished.length} more done`, color: 'dim' },
      ],
      meta: '',
    });
  }
  while (out.length > budget && out.some((r) => r.fold === 'tail')) {
    const tails = out.filter((r) => r.fold === 'tail');
    if (tails.length <= 1) break;
    out = out.filter((r) => r !== tails[0]);
  }
  const pending = out.filter((r) => r.fold === 'pending');
  if (out.length > budget && pending.length > 1) {
    const at = out.indexOf(pending[0] as Row);
    const names = pending.map((r) => r.pieces.at(-1)?.text ?? '').join(', ');
    out = out.filter((r) => r.fold !== 'pending');
    out.splice(at, 0, { fold: 'keep', depth: 0, pieces: [{ text: `· ${pending.length} more: ${names}`, color: 'dim' }], meta: '' });
  }
  return out;
}

/** The live progress display on a terminal. Lines outside every stage print above it once; while a prompt or another program has the terminal it stays still, and lines print plainly. */
export function liveProgressSink(stream: NodeJS.WriteStream = process.stderr): Sink {
  const model = new ProgressModel();
  const draw = createLogUpdate(stream);
  let live = false;
  let suspended = false;
  let closed = false;
  let tick = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  const size = (): TerminalSize => ({ columns: stream.columns || 80, rows: stream.rows || 24 });
  const render = () => draw(model.frame('live', size(), tick).join('\n'));
  const write = (lines: readonly string[]) => {
    if (lines.length > 0) stream.write(`${lines.join('\n')}\n`);
  };
  const start = () => {
    if (live || suspended || closed) return;
    live = true;
    model.startView();
    timer = setInterval(() => {
      tick++;
      render();
    }, REDRAW_MS);
    timer.unref();
    render();
  };
  /** Replaces the live frame by one that stays on screen, written past log-update, which would cut it to the terminal's height. */
  const stop = (mode: Exclude<FrameMode, 'live'>) => {
    if (!live) return;
    clearInterval(timer);
    live = false;
    draw.clear();
    draw.done();
    write(model.frame(mode, size()));
  };

  return {
    handle(event) {
      model.handle(event);
      switch (event.type) {
        case 'plan':
        case 'stage-start':
        case 'step-start':
          start();
          if (live) render();
          return;
        case 'line': {
          const entry = plainEntry(event);
          if (!entry) return;
          if (event.path.length === 0 && !model.stageRunning()) stop('final');
          if (!live) {
            write(coloredLines(entry));
          } else if (event.path.length === 0 || event.level === 'error') {
            draw.persist(coloredLines(entry).join('\n'));
            render();
          } else {
            render();
          }
          return;
        }
        case 'output':
          if (!live && !suspended) write([event.text]);
          return;
        case 'suspend':
          stop(event.reason);
          suspended = true;
          return;
        case 'resume':
          suspended = false;
          if (event.reason === 'prompt' && model.stageRunning()) start();
          return;
        case 'fatal':
          stop('final');
          for (const { path, lines } of model.failedOutputs()) write([paint('dim', `--- output of ${path} ---`), ...lines]);
          if (model.logPath && !model.hasWarnings()) write([paint('dim', `full log: ${model.logPath}`)]);
          return;
        default:
          return;
      }
    },
    close() {
      stop('final');
      closed = true;
    },
  };
}
