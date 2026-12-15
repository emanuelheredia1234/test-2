import { describe, expect, it } from 'vitest';
import type { Memory } from '../../../../shared/types';
import { countByKind, importanceText, isYoutubeUrl, originOf, parseTags, sourceLink } from './logic';

describe('originOf', () => {
  it('names who wrote a memory', () => {
    expect(originOf({ createdBy: 'seed' })).toBe('Built in');
    expect(originOf({ createdBy: 'owner' })).toBe('Taught by you');
    expect(originOf({ createdBy: 'agent' })).toBe('Learned by the agent');
  });
});

describe('importanceText', () => {
  it('calls 5 a core principle', () => {
    expect(importanceText(5)).toBe('Core principle');
    expect(importanceText(3)).toBe('Importance 3 of 5');
  });
});

describe('sourceLink', () => {
  it('links web addresses only', () => {
    expect(sourceLink('https://www.example.com/post')).toEqual({ href: 'https://www.example.com/post', label: 'example.com' });
    expect(sourceLink('own experience')).toBeNull();
    expect(sourceLink('javascript:alert(1)')).toBeNull();
    expect(sourceLink(null)).toBeNull();
  });
});

describe('isYoutubeUrl', () => {
  it('recognises YouTube hosts', () => {
    expect(isYoutubeUrl('https://www.youtube.com/watch?v=abc')).toBe(true);
    expect(isYoutubeUrl('https://youtu.be/abc')).toBe(true);
    expect(isYoutubeUrl('https://m.youtube.com/watch?v=abc')).toBe(true);
    expect(isYoutubeUrl('https://notyoutube.com/watch')).toBe(false);
  });
});

describe('parseTags', () => {
  it('trims, de-duplicates case-insensitively and caps the list', () => {
    expect(parseTags('growth, reddit , Growth,,')).toEqual(['growth', 'reddit']);
    expect(parseTags(Array.from({ length: 20 }, (_, i) => `t${i}`).join(','))).toHaveLength(12);
    expect(parseTags('x'.repeat(50))[0]).toHaveLength(40);
  });
});

describe('countByKind', () => {
  it('counts each kind and the total', () => {
    const m = (kind: Memory['kind']) => ({ kind }) as Memory;
    expect(countByKind([m('fact'), m('fact'), m('lesson')])).toEqual({ all: 3, playbook: 0, lesson: 1, skill: 0, fact: 2, research: 0, note: 0 });
  });
});
