import type { Page } from 'playwright-core';
import type { LiveClientMessage } from '../../shared/api';
import { clamp } from '../util/misc';

type InputMessage = Extract<LiveClientMessage, { type: 'mouse' | 'wheel' | 'key' | 'text' }>;

const MODIFIERS: [number, string][] = [
  [1, 'Alt'],
  [2, 'Control'],
  [4, 'Meta'],
  [8, 'Shift'],
];
const MAX_TEXT = 5_000;

function modifierKeys(mask: number | undefined): string[] {
  const m = Number.isFinite(mask) ? Number(mask) : 0;
  return MODIFIERS.filter(([bit]) => (m & bit) !== 0).map(([, name]) => name);
}

async function withModifiers(page: Page, mask: number | undefined, fn: () => Promise<void>): Promise<void> {
  const keys = modifierKeys(mask);
  for (const k of keys) await page.keyboard.down(k);
  try {
    await fn();
  } finally {
    for (const k of keys.reverse()) await page.keyboard.up(k).catch(() => undefined);
  }
}

/** One printable character (letters, digits, punctuation, space, emoji) rather than a named key. */
const isCharacter = (key: string) => [...key].length === 1;

/** Replay a live viewer's pointer / keyboard / text input on the page, in viewport CSS pixels. */
export async function applyViewerInput(page: Page, viewport: { width: number; height: number }, msg: InputMessage): Promise<void> {
  if (msg.type === 'text') {
    const text = String(msg.text ?? '').slice(0, MAX_TEXT);
    if (text) await page.keyboard.insertText(text);
    return;
  }
  if (msg.type === 'key') {
    const key = String(msg.key ?? '');
    if (!key || key === 'Unidentified' || key === 'Dead' || key === 'Process') return;
    const mods = modifierKeys(msg.modifiers).filter((m) => m !== key);
    if (msg.action === 'down') return page.keyboard.down(key);
    if (msg.action === 'up') return page.keyboard.up(key);
    const chorded = mods.some((m) => m !== 'Shift');
    if (isCharacter(key) && !chorded) return page.keyboard.type(key);
    return page.keyboard.press([...mods, key].join('+'));
  }
  const x = clamp(Number(msg.x) || 0, 0, viewport.width - 1);
  const y = clamp(Number(msg.y) || 0, 0, viewport.height - 1);
  if (msg.type === 'wheel') {
    await page.mouse.move(x, y);
    await page.mouse.wheel(clamp(Number(msg.deltaX) || 0, -5_000, 5_000), clamp(Number(msg.deltaY) || 0, -5_000, 5_000));
    return;
  }
  const button = msg.button ?? 'left';
  switch (msg.action) {
    case 'move':
      return page.mouse.move(x, y);
    case 'down':
      return withModifiers(page, msg.modifiers, async () => {
        await page.mouse.move(x, y);
        await page.mouse.down({ button });
      });
    case 'up':
      return withModifiers(page, msg.modifiers, async () => {
        await page.mouse.move(x, y);
        await page.mouse.up({ button });
      });
    case 'click':
      return withModifiers(page, msg.modifiers, () => page.mouse.click(x, y, { button }));
    case 'dblclick':
      return withModifiers(page, msg.modifiers, () => page.mouse.dblclick(x, y, { button }));
  }
}
