/**
 * Removes every match of [re] (a global regex), again and again until the text stops changing, so that removing one
 * match can't put together another ("<!-<!-- -->- x -->" leaves "<!-- x -->" after one pass). CodeQL:
 * js/incomplete-multi-character-sanitization. On text without such nesting the result is the same as one pass.
 *
 * Bounded: after [maxPasses] passes that still change the text (deliberately nested input), every remaining "<" goes,
 * so no tag or comment can survive and the work stays linear.
 */
export function stripAll(s, re, by = "", maxPasses = 100) {
  let prev;
  for (let i = 0; i < maxPasses; i++) {
    prev = s;
    s = s.replace(re, by);
    if (s === prev) return s;
  }
  return s.replace(re, by).replace(/</g, "");
}
