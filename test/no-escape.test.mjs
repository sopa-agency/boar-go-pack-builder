// llama-embedding processes escapes by default, so a LaTeX "\theta" in a passage was embedded as a tab plus "heta"
// (measured: cosine 1.0 with the tab text, 0.925 with the real text). Every CPU embedding call passes --no-escape.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

for (const file of ["scripts/lib/embedding.mjs", "scripts/layer2-estimate.mjs"]) {
  test(`${file}: llama-embedding gets --no-escape`, () => {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    const calls = src.split("\n").filter((l) => l.includes('"--embd-separator"'));
    assert.ok(calls.length > 0, "the llama-embedding argument list is there");
    for (const l of calls) assert.ok(l.includes('"--no-escape"'), l.trim());
  });
}
