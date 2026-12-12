import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { EN, NAMESPACE, tr, formatDuration } from './i18n';

const ROOT = join(__dirname, '..');
const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
const dicts: Record<string, Record<string, string>> = Object.fromEntries(
  Object.entries(manifest.translations as Record<string, string>).map(([tag, path]) => [
    tag,
    JSON.parse(readFileSync(join(ROOT, path), 'utf8')),
  ]),
);

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('translations', () => {
  it('en-US.json is exactly the built-in English fallback', () => {
    expect(dicts['en-US']).toEqual(EN);
  });

  it('every dictionary has every key, with the same placeholders', () => {
    for (const [tag, dict] of Object.entries(dicts)) {
      expect(Object.keys(dict).sort(), tag).toEqual(Object.keys(EN).sort());
      for (const k of Object.keys(EN) as (keyof typeof EN)[]) {
        expect(placeholders(dict[k]), `${tag}.${k}`).toEqual(placeholders(EN[k]));
        expect(dict[k].trim(), `${tag}.${k} is empty`).not.toBe('');
      }
    }
  });

  it('every tr() key used in the source exists', () => {
    const used = new Set<string>();
    for (const f of readdirSync(__dirname)) {
      if (!/\.tsx?$/.test(f) || f.includes('.test.')) continue;
      for (const m of readFileSync(join(__dirname, f), 'utf8').matchAll(/\btr\(\s*'(\w+)'/g)) used.add(m[1]);
    }
    expect(used.size).toBeGreaterThan(10);
    for (const k of used) expect(EN, k).toHaveProperty(k);
  });
});

describe('tr()', () => {
  afterEach(() => {
    delete (globalThis as any).window;
  });

  it('falls back to English without a host', () => {
    expect(tr('poorMany', { n: 3 })).toBe('Poor air in 3 rooms');
  });

  it('uses the host dictionary, and English when the host misses', () => {
    const da = dicts['da-DK'];
    (globalThis as any).window = {
      __HS_SDK__: {
        translate: (key: string, vars?: Record<string, string | number>) => {
          const k = key.slice(NAMESPACE.length + 1);
          if (!key.startsWith(NAMESPACE + '.') || !(k in da) || k === 'yes') return key; // simulate a miss on 'yes'
          return da[k].replace(/\{(\w+)\}/g, (_, n) => String(vars?.[n] ?? `{${n}}`));
        },
      },
    };
    expect(tr('poorMany', { n: 2 })).toBe('Dårlig luft i 2 rum');
    expect(tr('yes')).toBe('Yes');
    expect(formatDuration(95 * 60000)).toBe('1 t 35 min');
  });
});
