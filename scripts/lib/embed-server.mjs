// GPU embeddings for the pack builder: a CUDA llama-server started on its own port, fed the same texts the CPU
// reference path (lib/embedding.mjs llamaEmbedding: the app's llama.cpp llama-embedding) gets, so the vectors can be
// checked against it (scripts/embed-parity.mjs) before a full run. Never touches a server it didn't start.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const LLAMA_SEP = "\n<#boar-sep#>\n";

/** The text the reference path embeds for a chunk: embedText() then llamaEmbedding()'s cleanup, character for character. */
export function referenceText(title, body, maxChars = 1200) {
  const t = `${title}\n${body}`.slice(0, maxChars);
  return t.replaceAll(LLAMA_SEP, "\n").trim() || ".";
}

/**
 * Starts llama-server with --embedding on 127.0.0.1:port. The CUDA runtime libraries are expected beside the build
 * (cudart-…-x64 next to the binary's folder, as the eliza toolchain ships them) unless LD_LIBRARY_PATH already has them.
 * Returns { url, stop, device }.
 */
export async function startEmbedServer({ bin, model, port, parallel = 2, ctxPerSlot = 4096, batch = 4096, log = () => {} }) {
  if (!existsSync(bin)) throw new Error(`${bin} not found`);
  const url = `http://127.0.0.1:${port}`;
  // The port must be free: a server already there would answer and the vectors would be someone else's.
  let inUse = false;
  try {
    await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
    inUse = true;
  } catch {}
  if (inUse) throw new Error(`port ${port} is already in use; pick another with --embed-port`);
  const binDir = dirname(bin);
  const cudart = join(dirname(binDir), "cudart-llama-b12823-bin-ubuntu-cuda-12.8-x64");
  const env = { ...process.env, LD_LIBRARY_PATH: [binDir, existsSync(cudart) ? cudart : null, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") };
  const args = ["-m", model, "--embedding", "--host", "127.0.0.1", "--port", String(port), "-ngl", "99",
    "-np", String(parallel), "-c", String(ctxPerSlot * parallel), "-b", String(batch), "-ub", String(batch), "--no-webui"];
  log(`starting ${bin} ${args.join(" ")}`);
  const srv = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"], env });
  let stderr = "";
  srv.stderr.on("data", (d) => (stderr = (stderr + d).slice(-20000)));
  const stop = () => {
    if (srv.exitCode === null) srv.kill("SIGTERM");
  };
  process.on("exit", stop);
  for (let i = 0; ; i++) {
    if (srv.exitCode !== null) throw new Error(`llama-server exited ${srv.exitCode}: ${stderr.slice(-1500)}`);
    try {
      if ((await fetch(`${url}/health`)).ok) break;
    } catch {}
    if (i > 240) {
      stop();
      throw new Error(`llama-server didn't start: ${stderr.slice(-1500)}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  const device = (stderr.match(/offloaded \d+\/\d+ layers to GPU/) ?? [""])[0] + " " + (stderr.match(/CUDA0[^\n]*/) ?? [""])[0];
  if (!/CUDA0/.test(stderr)) {
    stop();
    throw new Error(`llama-server is not on the GPU (no CUDA0 in its log; CUDA runtime missing?): ${stderr.slice(-800)}`);
  }
  log(`llama-server ready on ${url} (pid ${srv.pid}): ${device.trim()}`);
  return { url, stop, device: device.trim(), pid: srv.pid };
}

/** L2-normalized vectors of `texts` (already reference-cleaned), in order. Retries a failed request a few times. */
export async function embedTexts(url, texts, { dims = 384, tries = 5 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(`${url}/v1/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: texts, encoding_format: "float" }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
      const j = await r.json();
      const data = j.data.sort((a, b) => a.index - b.index);
      if (data.length !== texts.length) throw new Error(`server returned ${data.length} of ${texts.length}`);
      return data.map((d) => {
        if (d.embedding.length !== dims) throw new Error(`expected ${dims} dims, got ${d.embedding.length}`);
        return d.embedding;
      });
    } catch (e) {
      if (attempt >= tries) throw e;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

/** Embeds `texts` in requests of `batch`, `concurrency` at a time; a Float32Array of texts.length × dims. */
export async function embedAll(url, texts, { batch = 32, concurrency = 4, dims = 384 } = {}) {
  const out = new Float32Array(texts.length * dims);
  const starts = [];
  for (let i = 0; i < texts.length; i += batch) starts.push(i);
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < starts.length) {
        const s = starts[next++];
        const vecs = await embedTexts(url, texts.slice(s, s + batch), { dims });
        vecs.forEach((v, j) => out.set(v, (s + j) * dims));
      }
    })
  );
  return out;
}
