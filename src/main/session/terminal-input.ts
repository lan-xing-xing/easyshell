/**
 * xterm sends terminal reports through onData alongside keystrokes. They must
 * reach the PTY, but they do not edit the user's line or interrupt a probe.
 */
const REPORT = /\x1b\[(?:[IO]|[?>]?[\d;]*c|\??[\d;]*n|[468];\d+;\d+t|\??\d+;\d+\$y|\??\d+;\d+R)|\x1b\](?:\d+;[^\x07\x1b]*|[lL][^\x07\x1b]*)(?:\x07|\x1b\\)|\x1bP[01][+$]r[^\x1b]*(?:\x1b\\)/g;
const CURSOR_REPORT = /^\x1b\[(\??)\d+;\d+R$/;
const CURSOR_QUERY = /\x1b\[(\??)6n/g;
const REPLY_WINDOW_MS = 5000;

export class TerminalInputActivity {
  private outputTail = '';
  private cursorReplies = new Map<string, { count: number; expires: number }>();

  observeOutput(chunk: string, now = Date.now()): void {
    const text = this.outputTail + chunk;
    for (const match of text.matchAll(CURSOR_QUERY)) {
      if (match.index! + match[0].length <= this.outputTail.length) continue;
      const key = match[1]!;
      const previous = this.cursorReplies.get(key);
      this.cursorReplies.set(key, {
        count: Math.min(16, (previous && previous.expires > now ? previous.count : 0) + 1),
        expires: now + REPLY_WINDOW_MS,
      });
    }
    this.outputTail = text.slice(-16);
  }

  /** Inspect complete onData events; return only bytes that represent input. */
  userInput(data: string, now = Date.now()): string {
    return data.replace(REPORT, (report) => {
      const cursor = CURSOR_REPORT.exec(report);
      if (!cursor) return '';
      // Modified F3 keys share CPR's byte shape (e.g. CSI 1;2R). Only a reply
      // to a recent cursor query can be excluded from user activity.
      const pending = this.cursorReplies.get(cursor[1]!);
      if (!pending || pending.expires <= now || pending.count === 0) return report;
      pending.count -= 1;
      return '';
    });
  }
}
