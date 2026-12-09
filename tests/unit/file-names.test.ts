import { describe, expect, it } from 'vitest';
import { isTransferTemp, keepBothName, nameSet } from '../../src/shared/file-names';

describe('keepBothName', () => {
  it('leaves a name that is still free alone', () => {
    expect(keepBothName('report.pdf', new Set())).toBe('report.pdf');
  });

  it('numbers before the last extension', () => {
    expect(keepBothName('report.pdf', new Set(['report.pdf']))).toBe('report (1).pdf');
    // `a.tar.gz` is a gz file whose name contains a dot, not a tar file.
    expect(keepBothName('a.tar.gz', new Set(['a.tar.gz']))).toBe('a.tar (1).gz');
  });

  it('treats a leading dot as part of the name', () => {
    expect(keepBothName('.env', new Set(['.env']))).toBe('.env (1)');
  });

  it('appends a number to a name with no extension', () => {
    expect(keepBothName('README', new Set(['README']))).toBe('README (1)');
  });

  it('walks past the numbers already taken', () => {
    expect(keepBothName('a.txt', new Set(['a.txt', 'a (1).txt', 'a (2).txt']))).toBe('a (3).txt');
  });

  it('folds case only when the target compares that way', () => {
    expect(keepBothName('A.TXT', new Set(['a.txt']), true)).toBe('A (1).TXT');
    expect(keepBothName('A.TXT', new Set(['a.txt']), false)).toBe('A.TXT');
  });

  it('gives up instead of claiming a name it cannot prove is free', () => {
    const taken = new Set(['x']);
    for (let index = 1; index <= 999; index += 1) taken.add(`x (${index})`);
    expect(() => keepBothName('x', taken)).toThrow();
  });
});

describe('isTransferTemp', () => {
  it('recognises the temporary name an upload writes', () => {
    expect(isTransferTemp('.report.pdf.easyshell-ab12cd.part')).toBe(true);
    expect(isTransferTemp('.a.easyshell-1.part')).toBe(true);
  });

  it('leaves real files alone', () => {
    expect(isTransferTemp('report.pdf')).toBe(false);
    expect(isTransferTemp('.env')).toBe(false);
    expect(isTransferTemp('report (1).pdf')).toBe(false);
    expect(isTransferTemp('.report.pdf.part')).toBe(false);
  });
});

describe('nameSet', () => {
  it('builds the comparison set the target would use', () => {
    expect([...nameSet(['A.txt', 'b.txt'], true)]).toEqual(['a.txt', 'b.txt']);
    expect([...nameSet(['A.txt'], false)]).toEqual(['A.txt']);
  });
});
