#!/usr/bin/env node
// BOAR Go Pack: a terminal face over the pack builder (scripts/build-wiki-pack.mjs). Wiki text packs only, for now.
//
//   node gopack/cli.mjs setup                    Node, npm install, adb (installed if missing), phone steps, inputs (make setup)
//   node gopack/cli.mjs start [--dry-run]        the wizard                                           (make start)
//   node gopack/cli.mjs build CONFIG [--dry-run] the same build from a JSON config, no questions      (make build CONFIG=…)
//
// --dry-run stops at the build screen (the plan, its estimates) without building. Guide: docs/GOPACK.md.
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { join, relative } from "node:path";
import { LANG_NAMES, defaultName, loadConfigFile, parseConfig, selectListPath } from "./lib/config.mjs";
import { estimateSize, estimateStages, loadTimings, runKey, totalRemaining } from "./lib/eta.mjs";
import { clock, formatSize } from "./lib/format.mjs";
import { countSelect, discoverInputs, findShards } from "./lib/inputs.mjs";
import { TOPICS, checkName } from "./lib/naming.mjs";
import { COMING_SOON, makeStages, renderBuild, renderHeader, renderStage } from "./lib/plan.mjs";
import { startBuild, tick } from "./lib/runner.mjs";
import { runSetup } from "./lib/setup.mjs";
import { Quit, createIO } from "./lib/tui.mjs";

const HOST = hostname();

function sizeText(c, inputs, runs) {
  if (!inputs || !(inputs.units > 0)) return null;
  return `~${formatSize(estimateSize(runs, c, inputs.units))}`;
}

/** The wizard's answers so far → the header box's fields. */
function headerOf(a, runs) {
  const p = { scope: a.scope, lang: a.lang, depth: a.depth, skipEmbed: false };
  if (a.scope && a.lang && a.depth) {
    const { config } = parseConfig({ scope: a.scope, lang: a.lang, depth: a.depth, ...(a.name ? { name: a.name } : {}) });
    if (config) {
      p.name = config.name;
      p.size = sizeText(config, discoverInputs(config), runs);
    }
  } else {
    p.name = `wiki-${a.scope ?? "…"}-${a.lang ?? "…"}-${a.depth ?? "…"}-r2`;
  }
  return p;
}

async function wizard(io, runs) {
  const a = {};
  const h = () => renderHeader(headerOf(a, runs), { color: io.color });
  const soon = (label) => ({ label, value: null, hint: "coming soon", disabled: true });

  const scope = await io.select(h(), "What to pack?  (content: Wikipedia text)", [
    { label: "vital5", value: "vital5", hint: "~50k key articles" },
    { label: "topic…", value: "topic", hint: "one subject" },
    { label: "all", value: "all", hint: "everything — big" },
    ...COMING_SOON.content.map(soon),
  ]);
  if (scope === "topic") {
    const paths = parseConfig({}).config.paths;
    const options = TOPICS.map((t) => {
      const langs = ["en", "pt"].filter((l) => existsSync(selectListPath({ scope: t, lang: l, paths })));
      return { label: t, value: t, hint: langs.length ? langs.join(" ") : "no list yet", disabled: !langs.length };
    });
    a.scope = await io.select(h(), "Which topic?", options);
  } else a.scope = scope;

  const paths = parseConfig({}).config.paths;
  const langOption = (lang, label) => {
    const shards = findShards(paths.finewiki, lang).shards.length;
    const list = a.scope === "all" ? null : selectListPath({ scope: a.scope, lang, paths });
    const listed = list && existsSync(list) ? countSelect(list) : null;
    const why = !shards ? "no shards" : list && listed === null ? "no list" : null;
    return { label, value: lang, hint: why ?? (listed ? `${listed.toLocaleString("en")} articles` : `${shards} shards`), disabled: Boolean(why) };
  };
  a.lang = await io.select(h(), "Language?", [langOption("en", `en  ${LANG_NAMES.en}`), langOption("pt", "pt  Português")]);
  a.depth = await io.select(h(), "Depth per article?", [
    { label: "5500c", value: "5500c", hint: "ships today" },
    { label: "12kc", value: "12kc", hint: "deeper" },
    { label: "full", value: "full", hint: "uncapped" },
  ]);
  const auto = defaultName({ corpus: "wiki", embed: "r2", ...a, skipEmbed: false });
  a.name = await io.text(h(), "Pack name  (docs/NAMING.md; edit or keep)", auto, (v) => checkName(v).errors[0] ?? null);
  if (a.name === auto) delete a.name;

  const { config, errors } = parseConfig({ scope: a.scope, lang: a.lang, depth: a.depth, ...(a.name ? { name: a.name } : {}) });
  if (!config) throw new Quit(errors.join("; "));
  const inputs = discoverInputs(config);
  const est = estimateStages(runs, { key: runKey(config), units: inputs.units, skipEmbed: config.skipEmbed, device: config.device });
  const plan = makeStages(config, est).map((s) => renderStage(s, { color: io.color })).join("\n");
  const total = totalRemaining(makeStages(config, est));
  const go = await io.select(`${h()}\n\n  ${io.k.dim}the plan · ${total == null ? "first run here: no estimate yet" : `~${clock(total)} from earlier runs here`}${io.k.r}\n${plan}`,
    `Build  ${config.name}  (${sizeText(config, inputs, runs) ?? "size unknown"})?`, [
      { label: "Build it ▶", value: true },
      { label: "Cancel", value: false },
    ]);
  return go ? config : null;
}

/** Shows the build screen and runs the build (or, with dryRun, only shows the plan). Returns the exit code. */
async function build(io, c, runs, { dryRun = false } = {}) {
  const inputs = discoverInputs(c);
  const header = { scope: c.scope, lang: c.lang, depth: c.depth, skipEmbed: c.skipEmbed, name: c.name, size: sizeText(c, inputs, runs) };
  const est = estimateStages(runs, { key: runKey(c), units: inputs.units, skipEmbed: c.skipEmbed, device: c.device });
  const stages = makeStages(c, est);
  const notes = [...inputs.notes, ...(c.limit ? [`--limit ${c.limit}: a test build of the first ${c.limit} articles`] : []), ...(c.device === "cpu" ? ["device cpu: the embedder sees no GPU"] : [])];
  const footer = () => notes.map((n) => `  ${io.k.gray}${n}${io.k.r}`);
  let t0 = Date.now();
  const view = () => {
    tick(stages, Date.now());
    return renderBuild(
      { header, name: c.name, size: header.size, stages, elapsed: (Date.now() - t0) / 1000, eta: totalRemaining(stages), host: HOST, basis: est.basis, footer: footer() },
      { color: io.color }
    );
  };
  if (inputs.missing.length) {
    io.frame(view());
    for (const m of inputs.missing) io.write(`  ${io.k.red}✗ ${m}${io.k.r}\n`);
    return 1;
  }
  if (dryRun) {
    io.frame(view());
    io.write(`\n  ${io.k.dim}dry run: nothing built (${inputs.shards.length} shard(s), ${inputs.units.toLocaleString("en")} articles expected)${io.k.r}\n`);
    return 0;
  }

  io.raw(false);
  t0 = Date.now();
  let lastStates = "";
  const plainLine = () => {
    const states = stages.map((s) => s.state).join(",");
    if (states === lastStates) return;
    lastStates = states;
    io.write(`  [${clock((Date.now() - t0) / 1000)}] ${stages.map((s) => `${s.name}: ${s.state}${s.state === "done" ? ` ${clock(s.elapsed)}` : ""}`).join(" · ")}\n`);
  };
  if (!io.tty) io.frame(view()); // the whole plan first, then a line per change
  const run = startBuild(c, inputs, stages, { onChange: () => (io.tty ? null : plainLine()) });
  if (!io.tty) io.write(`\n  log: ${relative(process.cwd(), run.logPath)}\n`);
  const timer = setInterval(() => {
    if (io.tty) io.frame(view());
    else if ((Date.now() - t0) % 30000 < 1000) io.write(`  [${clock((Date.now() - t0) / 1000)}] ${stages.find((s) => s.state === "running")?.detail ?? stages.find((s) => s.state === "running")?.name ?? "working"}; eta ${totalRemaining(tick(stages, Date.now())) == null ? "~" : `~${clock(totalRemaining(stages))}`}\n`);
  }, io.tty ? 250 : 1000);
  const onInt = () => run.cancel();
  process.on("SIGINT", onInt);
  const res = await run.done;
  clearInterval(timer);
  process.off("SIGINT", onInt);
  io.frame(view());
  const k = io.k;
  if (!res.ok) {
    io.write(`\n  ${k.red}✗ ${res.cancelled ? "cancelled" : `build failed (exit ${res.code})${res.error ? `: ${res.error}` : ""}`}${k.r}\n`);
    if (!res.cancelled) for (const l of res.tail ?? []) io.write(`    ${k.dim}${l}${k.r}\n`);
    io.write(`  log: ${relative(process.cwd(), res.logPath)}\n`);
    return res.cancelled ? 130 : 1;
  }
  const n = (x) => (x ?? 0).toLocaleString("en");
  const cnt = res.pack.counts;
  io.write(
    [
      "",
      `  ${k.green}✓${k.r} ${relative(process.cwd(), res.file)}  ${k.dim}· ${formatSize(res.sizeBytes)} · sha256 ${res.sha256?.slice(0, 4)}…${res.sha256?.slice(-3)}${k.r}`,
      `  ${k.green}✓${k.r} opens: ${n(cnt.articles)} articles, ${n(cnt.chunks)} chunks, ${n(cnt.fts)} indexed, ${n(cnt.lead_vecs)} vectors`,
      `  ${k.green}✓${k.r} ${relative(process.cwd(), join(c.paths.dist, "catalog.json"))} updated`,
      `  ${k.dim}built in ${clock(res.seconds)} · log ${relative(process.cwd(), res.logPath)}${k.r}`,
      `  ${k.dim}to the phone: copy it over USB (docs/GOPACK.md)${k.r}`,
      `  ${k.gray}coming soon: ${COMING_SOON.after.join(" · ")}${k.r}`,
      "",
    ].join("\n")
  );
  return 0;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const dryRun = rest.includes("--dry-run");
  const files = rest.filter((x) => !x.startsWith("--"));
  if (cmd === "setup") return await runSetup({ install: !rest.includes("--no-install") });
  const runs = loadTimings().runs;
  const io = createIO();
  try {
    if (cmd === "start") {
      const c = await wizard(io, runs);
      if (!c) {
        io.raw(false);
        io.write("  cancelled\n");
        return 0;
      }
      return await build(io, c, runs, { dryRun });
    }
    if (cmd === "build") {
      if (!files[0]) {
        console.error("usage: make build CONFIG=pack.json   (or node gopack/cli.mjs build pack.json [--dry-run])");
        return 2;
      }
      const { config, errors } = loadConfigFile(files[0]);
      if (!config) {
        for (const e of errors) console.error(`✗ ${files[0]}: ${e}`);
        return 2;
      }
      return await build(io, config, runs, { dryRun });
    }
    console.log("usage: node gopack/cli.mjs setup | start [--dry-run] | build CONFIG.json [--dry-run]");
    return cmd ? 2 : 0;
  } catch (e) {
    io.raw(false);
    if (e instanceof Quit) {
      io.write(e.message === "quit" ? "\n" : `  ✗ ${e.message}\n`);
      return e.message === "quit" ? 130 : 2;
    }
    throw e;
  } finally {
    io.raw(false);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    process.stdout.write("\x1b[?25h");
    console.error(e.stack ?? e.message);
    process.exit(1);
  }
);
