import { test } from "node:test";
import assert from "node:assert/strict";
import { articleText, capText, compileFact, matchFact, pathAt, splitSections } from "../scripts/lib/oracle-lib.mjs";

const body = "# Foo\n\nLead one.\n\nLead two.\n\n## History\n\nOld times.\n\n### Early\n\nVery old.\n\n## Empty\n\n## Geography\n\nHills.";

test("sections: one per heading, lead path '', nested paths, empty headings dropped, offsets exact", () => {
  const text = articleText("Foo", body, null);
  const secs = splitSections(text);
  assert.deepEqual(secs.map((s) => s.path), ["", "History", "History > Early", "Geography"]);
  for (const s of secs) assert.ok(!text.slice(s.start, s.end).startsWith("#"));
  assert.equal(text.slice(secs[2].start, secs[2].end), "Very old.");
  assert.equal(pathAt(text, secs[2].start), "History > Early");
});

test("a pack's capped text is a prefix of the oracle text", () => {
  const long = `# Foo\n\n${"Lead sentence. ".repeat(50)}\n\n## A\n\n${"Body text here. ".repeat(400)}`;
  const full = articleText("Foo", long, null);
  const capped = articleText("Foo", long, null, { cap: 1500 });
  assert.ok(capped.length < full.length);
  assert.ok(full.startsWith(capped));
  assert.equal(capText(full, 0), full);
});

test("facts: all regexes of one alternative, case-insensitive, Python named groups accepted", () => {
  const f = compileFact([["menci", "father"], ["(?P<x>zzz)"]]);
  assert.equal(matchFact(f, "Mencius said: no FATHER"), 0);
  assert.equal(matchFact(f, "Mencius only"), -1);
  assert.equal(matchFact(f, "ZZZ"), 1);
});

test("pack names follow params/naming.json", async () => {
  const { readFileSync } = await import("node:fs");
  const { packName, depthOf } = await import("../scripts/lib/oracle-lib.mjs");
  const naming = JSON.parse(readFileSync(new URL("../params/naming.json", import.meta.url), "utf8"));
  assert.equal(packName({ corpus: "wiki", scope: "all", lang: "pt", depth: depthOf(0), embed: "r2" }, naming), "wiki-all-pt-full-r2.sqlite");
  assert.equal(packName({ corpus: "wiki", scope: "vital5", lang: "en", depth: depthOf(5500), embed: "r2" }, naming), "wiki-vital5-en-5500c-r2.sqlite");
  assert.equal(depthOf(12000), "12kc");
  assert.throws(() => packName({ corpus: "wiki", scope: "all", lang: "xx", depth: "full", embed: "r2" }, naming));
});

test("fullInfobox keeps long values that the packs' infobox drops", async () => {
  const { fullInfobox } = await import("../scripts/lib/oracle-lib.mjs");
  const long = "x".repeat(250);
  const raw = JSON.stringify([{ data: { Area: "9,200,000 km2", Notes: long } }]);
  assert.ok(fullInfobox(raw).includes(long));
  assert.ok(fullInfobox(raw).startsWith("Key facts: Area: 9,200,000 km2"));
  assert.equal(fullInfobox("not json"), "");
});
