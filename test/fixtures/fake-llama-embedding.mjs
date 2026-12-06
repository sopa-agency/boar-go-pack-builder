#!/usr/bin/env node
// A stand-in for llama.cpp's llama-embedding (tests only): reads -f, applies llama.cpp's escape processing to the whole
// file unless --no-escape (as the real one does), splits on --embd-separator and prints --embd-output-format json with a
// deterministic 384-dim vector per text (fake-llama-server.mjs's fakeVector, so both paths agree).
import { readFileSync } from "node:fs";
import { processEscapes } from "../../scripts/lib/embedding.mjs";
import { fakeVector } from "./fake-llama-server.mjs";

const a = process.argv.slice(2);
const arg = (k) => a[a.indexOf(k) + 1];
let input = readFileSync(arg("-f"), "utf8");
if (!a.includes("--no-escape")) input = processEscapes(input);
const texts = input.split(arg("--embd-separator"));
process.stdout.write(JSON.stringify({ data: texts.map((t, index) => ({ index, embedding: fakeVector(t) })) }));
