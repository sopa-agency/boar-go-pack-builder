#!/usr/bin/env node
// A stand-in for a CUDA llama-server --embedding (tests only): says CUDA0 on stderr like the real one and answers
// /health and /v1/embeddings with a deterministic 384-dim vector per text (from its SHA-256).
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export const fakeVector = (t) => {
  const v = [];
  for (let i = 0; v.length < 384; i++) for (const b of createHash("sha256").update(`${i}:${t}`).digest()) v.push(b / 127.5 - 1);
  const n = Math.hypot(...v);
  return v.slice(0, 384).map((x) => x / n);
};
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
createServer((req, res) => {
  if (req.url === "/health") return res.end("{}");
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const { input } = JSON.parse(body);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: fakeVector(t) })) }));
  });
}).listen(port, "127.0.0.1", () => process.stderr.write("load_tensors: offloaded 13/13 layers to GPU\nCUDA0 model buffer size = 1 MiB\n"));
}
