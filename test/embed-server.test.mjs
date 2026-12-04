import { test } from "node:test";
import assert from "node:assert/strict";
import { referenceText } from "../scripts/lib/embed-server.mjs";

// The GPU path must send the CPU reference path's exact text (lib/embedding.mjs embedText + llamaEmbedding cleanup).
test("referenceText: title, newline, chunk, cut at 1200 chars", () => {
  const body = "x".repeat(2000);
  const t = referenceText("Título", body);
  assert.equal(t.length, 1200);
  assert.ok(t.startsWith("Título\nxxx"));
});

test("referenceText: the llama-embedding separator is replaced, the text trimmed, empty becomes '.'", () => {
  assert.equal(referenceText("A", "b\n<#boar-sep#>\nc  "), "A\nb\nc");
  assert.equal(referenceText("", "   "), ".");
});
