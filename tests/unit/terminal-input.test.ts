import { describe, expect, it } from 'vitest';
import { TerminalInputActivity } from '../../src/main/session/terminal-input';

describe('terminal reports and user input', () => {
  it.each([
    '\x1b[I', '\x1b[O', '\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[0n',
    '\x1b[8;24;80t', '\x1b[4;600;800t', '\x1b[6;20;10t', '\x1b[?2004;1$y',
    '\x1b]10;rgb:ffff/ffff/ffff\x1b\\', '\x1b]11;rgb:0000/0000/0000\x07',
    '\x1bP1$r0m\x1b\\', '\x1bP1+r544e=787465726d\x1b\\',
  ])('excludes report %j from line editing', (report) => {
    const activity = new TerminalInputActivity();
    expect(activity.userInput(report)).toBe('');
    expect(activity.userInput(`ssh root@host\r${report}`)).toBe('ssh root@host\r');
    expect(activity.userInput(`${report}a${report}b`)).toBe('ab');
  });

  it('keeps actual keys, edits, pasted text and incomplete sequences as input', () => {
    const activity = new TerminalInputActivity();
    for (const text of ['a', '\r', '\x03', '\x7f', '\x1b[A', '\x1b[B', '\x1b[1;2R', '\x1b', '\x1b[', '\x1b[200~echo hi\x1b[201~']) {
      expect(activity.userInput(text)).toBe(text);
    }
  });

  it('excludes cursor replies only for recent requests, including split requests', () => {
    const activity = new TerminalInputActivity();
    activity.observeOutput('\x1b[', 1000);
    activity.observeOutput('6n\x1b[?6n', 1001);
    expect(activity.userInput('\x1b[1;2R\x1b[?24;80R', 1002)).toBe('');
    expect(activity.userInput('\x1b[1;2R', 1003)).toBe('\x1b[1;2R');
    activity.observeOutput('\x1b[6n', 1004);
    expect(activity.userInput('\x1b[1;2R', 6005)).toBe('\x1b[1;2R');
  });
});
