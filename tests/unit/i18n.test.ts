import { describe, expect, it } from 'vitest';
import { en, resolveLocale, translate, zh } from '../../src/shared/i18n';

describe('catalog parity', () => {
  it('has exactly the same keys in zh and en', () => {
    const english = Object.keys(en).sort();
    const chinese = Object.keys(zh).sort();
    const missingInZh = english.filter((key) => !(key in zh));
    const missingInEn = chinese.filter((key) => !(key in en));
    expect({ missingInZh, missingInEn }).toEqual({ missingInZh: [], missingInEn: [] });
  });

  it('has no empty values and matching placeholders', () => {
    for (const [key, value] of Object.entries(en)) {
      expect(value.length, key).toBeGreaterThan(0);
      const zhValue = (zh as Record<string, string>)[key] ?? '';
      const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
      expect(placeholders(zhValue), key).toEqual(placeholders(value));
    }
  });

  /*
   * The catalog is a list of labels and one-line hints, not prose: a full stop at
   * the end reads as a cut-off sentence, and one in the middle reads as two
   * labels that were joined by accident. Clauses are separated by a semicolon.
   */
  it('never ends a line with a full stop', () => {
    const offenders: string[] = [];
    for (const [locale, catalog] of [['zh', zh], ['en', en]] as const) {
      for (const [key, value] of Object.entries(catalog)) {
        if (typeof value === 'string' && /[.\u3002]$/.test(value)) offenders.push(`${key} (${locale})`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('keeps clauses apart with a semicolon, not a full stop', () => {
    const offenders: string[] = [];
    for (const [locale, catalog] of [['zh', zh], ['en', en]] as const) {
      for (const [key, value] of Object.entries(catalog)) {
        if (typeof value !== 'string') continue;
        // "e.g." and "i.e." are abbreviations, not the end of a sentence.
        const body = value.slice(0, -1).replace(/\be\.g\.|\bi\.e\./g, '');
        if (body.includes('\u3002') || /\.\s/.test(body)) offenders.push(`${key} (${locale})`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('translate', () => {
  it('interpolates parameters', () => {
    expect(translate('en', 'notice.cliSessions', { count: 3 })).toBe('Opened 3 session(s) from the command line');
    expect(translate('zh', 'notice.cliSessions', { count: 3 })).toBe('已从命令行打开 3 个会话');
  });

  it('falls back to english and then to the key', () => {
    expect(translate('zh', 'does.not.exist')).toBe('does.not.exist');
  });
});

describe('resolveLocale', () => {
  it('respects an explicit choice and otherwise follows the system', () => {
    expect(resolveLocale('en', 'zh-CN')).toBe('en');
    expect(resolveLocale('zh', 'en-US')).toBe('zh');
    expect(resolveLocale('auto', 'zh-CN')).toBe('zh');
    expect(resolveLocale('auto', 'de-DE')).toBe('en');
  });
});