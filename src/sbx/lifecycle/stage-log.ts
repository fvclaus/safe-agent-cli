import { reportLine } from '../../reporting/events.js';

// The levels of `log` as functions, for the lifecycle's many short lines.

export function ok(message: string): void {
  reportLine('ok', message);
}

export function info(message: string): void {
  reportLine('info', message);
}

export function warn(message: string): void {
  reportLine('warning', message);
}

export function skip(message: string): void {
  reportLine('skip', message);
}
