import { describe, expect, test } from 'bun:test';
import { displayPath, isWithin, tildePath } from '../src/paths.js';

describe('displayPath', () => {
  test('a path inside the project is shown relative to it', () => {
    expect(displayPath('/home/u/work/proj/config/.env', '/home/u/work/proj', '/home/u')).toBe('config/.env');
  });

  test('a path inside the home dir gets ~', () => {
    expect(displayPath('/home/u/.secrets/env', '/home/u/work/proj', '/home/u')).toBe('~/.secrets/env');
  });

  test('a sibling dir sharing the project prefix is not treated as inside it', () => {
    expect(displayPath('/home/u/work/proj-other/x', '/home/u/work/proj', '/home/u')).toBe('~/work/proj-other/x');
  });

  test('anything else stays absolute', () => {
    expect(displayPath('/etc/hosts', '/home/u/work/proj', '/home/u')).toBe('/etc/hosts');
    expect(tildePath('/home/u', '/home/u')).toBe('/home/u');
  });

  test('a folder whose name starts with two dots is inside', () => {
    expect(displayPath('/home/u/work/proj/..cache/x', '/home/u/work/proj', '/home/u')).toBe('..cache/x');
  });
});

test('isWithin', () => {
  expect(isWithin('/a', '/a')).toBe(true);
  expect(isWithin('/a/..b', '/a')).toBe(true);
  expect(isWithin('/ab', '/a')).toBe(false);
  expect(isWithin('/', '/a')).toBe(false);
});
