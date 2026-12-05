// The app's embedding model on the computer (bge-small-en-v1.5 through
// node-llama-cpp), shared by the knowledge-pack builders.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const EMBEDDING_MODEL = {
  // BOAR_EMBEDDING_GGUF: a shared copy (e.g. /Users/<you>/boar/shared-models/embedding.gguf) instead of one per checkout.
  path: process.env.BOAR_EMBEDDING_GGUF ?? "assets/models/embedding.gguf",
  url: "https://huggingface.co/CompendiumLabs/bge-small-en-v1.5-gguf/resolve/main/bge-small-en-v1.5-q8_0.gguf",
  sha256: "ec38e8da142596baa913124ae50550de284b6916bf59577ef2f0cb9660c2f514",
};

const log = (msg) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);

/**
 * bge-small reads at most 512 tokens. A chunk is ~1,000 characters, but tables
 * and non-Latin scripts can take more tokens than that: cut to 1,200
 * characters, then halve until it fits.
 */
async function embedFitting(ctx, text) {
  for (let len = Math.min(text.length, 1200); ; len = Math.floor(len / 2)) {
    try {
      return (await ctx.getEmbeddingFor(text.slice(0, len))).vector;
    } catch (e) {
      if (!/longer than the usable context/.test(String(e?.message)) || len < 100) throw e;
    }
  }
}

/**
 * Another search model for a pack (e.g. granite-embedding-107m-multilingual): `model` is its GGUF, used as given, and
 * its SHA-256 goes into the pack's meta, so the app opens the pack only when it runs that same model. `llamaBin` is
 * llama.cpp's llama-embedding built from the app's own llama.cpp submodule: node-llama-cpp's bundled llama.cpp doesn't
 * reproduce some models (granite: cosine 0.90 to the reference, the app's llama.cpp 0.9999). Call before embedding.
 */
export async function useEmbeddingModel({ model, llamaBin, dims = 384 }) {
  if (!existsSync(model)) throw new Error(`${model} not found`);
  EMBEDDING_MODEL.path = model;
  EMBEDDING_MODEL.sha256 = await sha256File(model);
  EMBEDDING_MODEL.custom = true;
  EMBEDDING_MODEL.llamaBin = llamaBin;
  EMBEDDING_MODEL.dims = dims;
  log(`embedding model ${model} (sha256 ${EMBEDDING_MODEL.sha256})${llamaBin ? ` through ${llamaBin}` : ""}`);
}

export async function ensureEmbeddingModel() {
  if (EMBEDDING_MODEL.custom) return;
  if (!existsSync(EMBEDDING_MODEL.path)) {
    log(`downloading the embedding model to ${EMBEDDING_MODEL.path}`);
    mkdirSync(dirname(EMBEDDING_MODEL.path), { recursive: true });
    const res = await fetch(EMBEDDING_MODEL.url);
    if (!res.ok) throw new Error(`embedding model download failed: HTTP ${res.status}`);
    writeFileSync(EMBEDDING_MODEL.path, Buffer.from(await res.arrayBuffer()));
  }
  const sha = await sha256File(EMBEDDING_MODEL.path);
  if (sha !== EMBEDDING_MODEL.sha256) {
    throw new Error(`${EMBEDDING_MODEL.path} doesn't match the app's embedding model (sha256 ${sha}); packs must use the same model`);
  }
}

export function sha256File(path) {
  return new Promise((ok, fail) => {
    const h = createHash("sha256");
    createReadStream(path).on("data", (d) => h.update(d)).on("end", () => ok(h.digest("hex"))).on("error", fail);
  });
}

const LLAMA_SEP = "\n<#boar-sep#>\n";

const HEX = /^[0-9a-fA-F]$/;
const C_SPACE = /^[ \t\n\v\f\r]$/;

/**
 * llama.cpp's string_process_escapes (common/common.cpp), what llama-embedding did to its input file before --no-escape:
 * \n \r \t \' \" \\ become the character, \xHH the byte (strtol on the two characters, so " a", "+a" and "-a" count too),
 * any other backslash stays. \xHH gives the char code here, not a raw byte: enough to tell whether a text was changed.
 */
export function processEscapes(s) {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "\\" || i + 1 >= s.length) {
      out += s[i];
      continue;
    }
    const c = s[++i];
    const simple = { n: "\n", r: "\r", t: "\t", "'": "'", '"': '"', "\\": "\\" }[c];
    if (simple !== undefined) out += simple;
    else if (c === "x" && i + 2 < s.length && (HEX.test(s[i + 1]) || C_SPACE.test(s[i + 1]) || s[i + 1] === "+" || s[i + 1] === "-") && HEX.test(s[i + 2])) {
      out += String.fromCharCode(Number.parseInt(s.slice(i + 1, i + 3).trim(), 16) & 0xff);
      i += 2;
    } else out += `\\${c}`;
  }
  return out;
}

/** True when llama-embedding without --no-escape embedded something other than `text`. */
export const changedByEscapes = (text) => text.includes("\\") && processEscapes(text) !== text;

/** Vectors of `texts` from llama-embedding (L2-normalized, the model's own pooling), in order. */
function llamaEmbedding(bin, model, texts, threads) {
  const file = join(tmpdir(), `boar-embed-${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
  // The separator must not occur in a text, and a text must not be empty.
  writeFileSync(file, texts.map((t) => t.replaceAll(LLAMA_SEP, "\n").trim() || ".").join(LLAMA_SEP));
  const args = ["-m", model, "-f", file, "--no-escape", "--embd-separator", LLAMA_SEP, "--embd-normalize", "2", "--embd-output-format", "json",
    "-c", "512", "-b", "2048", "-ub", "2048", "-t", String(threads)];
  return new Promise((ok, fail) => execFile(bin, args, { maxBuffer: 1 << 30 }, (err, stdout, stderr) => {
    rmSync(file, { force: true });
    if (err) return fail(new Error(`llama-embedding failed (${err.code ?? err.signal}): ${stderr.split("\n").slice(-4).join(" | ")}`));
    const data = JSON.parse(stdout).data.sort((a, b) => a.index - b.index);
    if (data.length !== texts.length) return fail(new Error(`llama-embedding returned ${data.length} of ${texts.length}`));
    ok(data.map((d) => d.embedding));
  }));
}

/** As llamaEmbedding; when a batch fails (a text over the context), each text alone, halved until it fits. */
async function llamaEmbeddingSafe(bin, model, texts, threads) {
  try {
    return await llamaEmbedding(bin, model, texts, threads);
  } catch (e) {
    log(`batch of ${texts.length} failed (${e.message.slice(0, 120)}); embedding one by one`);
    const out = [];
    for (const t of texts) {
      for (let len = t.length; ; len = Math.floor(len / 2)) {
        try {
          out.push((await llamaEmbedding(bin, model, [t.slice(0, len)], threads))[0]);
          break;
        } catch (err) {
          if (len < 100) throw err;
        }
      }
    }
    return out;
  }
}

/** Text of one chunk as the model sees it: cut to `maxChars` (the model reads at most 512 tokens). */
function embedText(c, maxChars = 1200) {
  return `${c.title}\n${c.body}`.slice(0, maxChars);
}

export async function embedChunks(chunks, cacheFile, threads) {
  // Cache: raw float32 vectors appended in chunk order.
  const dims = EMBEDDING_MODEL.dims ?? 384;
  const have = existsSync(cacheFile) ? Math.floor(statSync(cacheFile).size / (dims * 4)) : 0;
  // A run killed mid-write can leave part of a vector at the end: cut it, so appended vectors stay aligned.
  if (existsSync(cacheFile) && statSync(cacheFile).size !== have * dims * 4) truncateSync(cacheFile, have * dims * 4);
  log(`embeddings: ${have} cached, ${chunks.length - have} to compute`);
  if (have < chunks.length && EMBEDDING_MODEL.llamaBin) {
    // threads/3 llama-embedding processes of 3 threads each, 128 texts per process call.
    const procs = Math.max(1, Math.floor(threads / 3));
    const start = Date.now();
    const step = procs * 128;
    for (let i = have; i < chunks.length; i += step) {
      const group = chunks.slice(i, i + step).map((c) => embedText(c));
      const parts = [];
      for (let k = 0; k < group.length; k += 128) parts.push(group.slice(k, k + 128));
      const vectors = (await Promise.all(parts.map((p) => llamaEmbeddingSafe(EMBEDDING_MODEL.llamaBin, EMBEDDING_MODEL.path, p, 3)))).flat();
      const buf = Buffer.alloc(vectors.length * dims * 4);
      vectors.forEach((v, j) => {
        if (v.length !== dims) throw new Error(`expected ${dims} dims, got ${v.length}`);
        v.forEach((x, k) => buf.writeFloatLE(x, (j * dims + k) * 4));
      });
      appendFileSync(cacheFile, buf);
      const doneNow = i + vectors.length;
      if (Math.floor(doneNow / 5000) > Math.floor(i / 5000) || doneNow === chunks.length) {
        const rate = (doneNow - have) / ((Date.now() - start) / 1000);
        log(`embeddings: ${doneNow}/${chunks.length} (${rate.toFixed(0)}/s, ~${Math.round((chunks.length - doneNow) / rate / 60)} min left)`);
      }
    }
  } else if (have < chunks.length) {
    const { getLlama } = await import("node-llama-cpp");
    // BOAR_EMBED_GPU=metal: 1.9x faster on an M4, cosine >= 0.9998 against CPU vectors (measured 2026-09-26, 200 leads).
    const llama = await getLlama({ gpu: process.env.BOAR_EMBED_GPU || false });
    const model = await llama.loadModel({ modelPath: EMBEDDING_MODEL.path });
    const contexts = await Promise.all(
      Array.from({ length: threads }, () => model.createEmbeddingContext({ contextSize: 512, threads: 2 }))
    );
    const start = Date.now();
    for (let i = have; i < chunks.length; i += threads * 16) {
      const group = chunks.slice(i, i + threads * 16);
      const vectors = new Array(group.length);
      await Promise.all(
        contexts.map(async (ctx, w) => {
          for (let j = w; j < group.length; j += threads) {
            vectors[j] = await embedFitting(ctx, `${group[j].title}\n${group[j].body}`);
          }
        })
      );
      const buf = Buffer.alloc(group.length * dims * 4);
      vectors.forEach((v, j) => {
        if (v.length !== dims) throw new Error(`expected ${dims} dims, got ${v.length}`);
        Float32Array.from(v).forEach((x, k) => buf.writeFloatLE(x, (j * dims + k) * 4));
      });
      appendFileSync(cacheFile, buf);
      const doneNow = i + group.length;
      if (Math.floor(doneNow / 2000) > Math.floor(i / 2000)) {
        const rate = (doneNow - have) / ((Date.now() - start) / 1000);
        log(`embeddings: ${doneNow}/${chunks.length} (${rate.toFixed(0)}/s, ~${Math.round((chunks.length - doneNow) / rate / 60)} min left)`);
      }
    }
    await Promise.all(contexts.map((c) => c.dispose()));
    await model.dispose();
  }
  const raw = readFileSync(cacheFile);
  return new Float32Array(raw.buffer, raw.byteOffset, chunks.length * dims);
}

