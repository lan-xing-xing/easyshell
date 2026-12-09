/**
 * What a file is called when both copies are kept.
 *
 * `report.pdf` becomes `report (1).pdf` — the convention Finder and Explorer
 * both use, so a user who opened the same folder in another tool sees the same
 * numbering. The number goes before the last extension: `a.tar.gz` is a `gz`
 * file whose name happens to contain a dot, and renaming it to `a (1).tar.gz`
 * would be a lie about what it is.
 *
 * The rule is pure so the batch planner, the dialog's example name and the
 * tests all agree on one answer.
 */

/** A leading dot is not an extension: `.env` is a name, not an "env" file. */
function splitExtension(name: string): { base: string; ext: string } {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return { base: name, ext: '' };
  return { base: name.slice(0, dot), ext: name.slice(dot) };
}

function key(name: string, foldCase: boolean): string {
  return foldCase ? name.toLowerCase() : name;
}

/** `taken` is what the destination directory already holds, plus this batch. */
export function keepBothName(
  name: string,
  taken: ReadonlySet<string>,
  foldCase = false,
): string {
  if (!taken.has(key(name, foldCase))) return name;

  const { base, ext } = splitExtension(name);
  for (let index = 1; index <= 999; index += 1) {
    const candidate = `${base} (${index})${ext}`;
    if (!taken.has(key(candidate, foldCase))) return candidate;
  }
  throw new Error(`cannot find a free name for ${name}`);
}

/**
 * A name this app gave a copy that is still being written.
 *
 * Uploads land on `.name.easyshell-xxxx.part` and are renamed into place, which
 * is what makes a cancel harmless. The listing hides those: they are the sheet's
 * own bookkeeping, not files the user put there.
 */
const TRANSFER_TEMP = /^\..+\.easyshell-[a-z0-9]+\.part$/i;

export function isTransferTemp(name: string): boolean {
  return TRANSFER_TEMP.test(name);
}

/** The set `keepBothName` expects: names as the target compares them. */
export function nameSet(names: Iterable<string>, foldCase: boolean): Set<string> {
  const set = new Set<string>();
  for (const name of names) set.add(key(name, foldCase));
  return set;
}
