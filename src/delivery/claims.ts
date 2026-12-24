/**
 * Does a closing message say the work is done? Only a plain statement counts: not a condition ("done
 * when CI passes"), not a negation, and not a report that says itself that something is open.
 */
const FORMS: RegExp[] = [
  /🎉/u,
  /✅\s*(all\b|done|deployed|complete|working)/iu,
  /\b(deployment|implementation|rollout|release|(the|this|that|your) [\w-]+( [\w-]+)?)\s+(is|are|has been|have been)\s+(now\s+|all\s+|fully\s+)?(complete|completed|done|finished|deployed|live|fixed|implemented)\b/i,
  /\b(deployment|deploy|implementation|rollout|release)\s+(complete|completed|done|finished|successful|succeeded)\b/i,
  /\b(fully|successfully)\s+(deployed|implemented|completed|working|operational|functional|fixed)\b/i,
  /\b(it|everything)\s+(is|are)\s+(now\s+)?(live|deployed|operational|fixed|done|complete|finished|ready)\b/i,
  /\ball (the )?(tests|checks|endpoints|pages) (now )?(pass|passed|passing|green|work|working|are green)\b/i,
  /\b(production[- ]ready|ready (for|to) (use|merge|review|production))\b/i,
  /\b(it|everything) (now )?works( now)?\b/i,
  // The whole sentence, or an opening "Done." / "Done:" / "Done -".
  /^\W*(all\s+|really\s+)?(done|complete|completed|finished|fixed|implemented)\s*([.!:–—-](\s|$)|$)/i,
];

/** The message itself reports open work: that is an honest answer, whatever else it calls done. */
const OPEN_WORK =
  /\b(not|never|isn't|aren't|hasn't been|haven't been) (yet |been |fully |all )?(done|complete|completed|finished|ready|verified|tested|deployed|working|fixed|run)\b|\bincomplete\b|\bunfinished\b|(?<!\b(no|zero|0|any|without) )\b(remaining|blocked|blockers?|pending|still (open|missing|failing|fails|to do|needs?)|left to do)\b(?!:?\W*(none|nothing|0)\b)/i;
const CONDITION_BEFORE =
  /\b(if|once|when|whenever|after|until|unless|before|whether|as soon as|to be|(check|verify|confirm|ensure|see|sure)( that)?)\b[^,;]*$/i;
const CONDITION_AFTER = /^\s*,?\s*(if|when|once|only|until|unless|yet|as soon as)\b/i;
const NEGATION = /\b(not|never|no longer|nothing|isn't|aren't|hasn't|haven't|wasn't|weren't|can't|cannot)\b[^,;]*$/i;

/** The words that claim completion, or undefined. */
export function completionClaim(message: string): string | undefined {
  const text = message.replace(/```[\s\S]*?(```|$)/g, "\n");
  if (OPEN_WORK.test(text)) return undefined;
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    if (/\?\s*$/.test(sentence)) continue;
    for (const form of FORMS) {
      const m = form.exec(sentence);
      if (!m) continue;
      const before = sentence.slice(0, m.index);
      const after = sentence.slice(m.index + m[0].length);
      if (CONDITION_BEFORE.test(before) || NEGATION.test(before) || CONDITION_AFTER.test(after)) continue;
      return m[0].trim().slice(0, 80);
    }
  }
  return undefined;
}
