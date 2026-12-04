// The screens as plain strings: the "your pack" box, the build plan with every stage visible from the start. Pure
// functions of their input, so tests can render them without a terminal.
import { approx, clock, makeColors, padVisible, visibleLength } from "./format.mjs";

export const BOX = 58; // inner width; the box is BOX + 4 columns, inside 80
const BAR = 14;

export const COMING_SOON = {
  content: ["docs (PDF/EPUB + OCR)", "audiobook (ASR)", "media+video"],
  after: ["write→usb", "HF export (own account, hf upload)"],
};

/** Stages of a wiki text build, all of them, in order. est: estimateStages() output. */
export function makeStages(c, est = {}) {
  return [
    { id: "text", name: "chunk + FTS", who: "CPU", state: "next", est: est.text ?? null, elapsed: 0, frac: null },
    {
      id: "embed", name: "embed r2", who: c.device === "cpu" ? "CPU" : "GPU",
      state: c.skipEmbed ? "skipped" : "next", est: c.skipEmbed ? 0 : est.embed ?? null, elapsed: 0, frac: null,
    },
    { id: "catalog", name: "write catalog", who: "CPU", state: "next", est: est.catalog ?? null, elapsed: 0, frac: null },
  ];
}

function boxLine(k, s = "") {
  const inner = visibleLength(s) > BOX ? [...s].slice(0, BOX).join("") : s;
  return `${k.gray}│${k.r} ${padVisible(inner, BOX)} ${k.gray}│${k.r}`;
}

/** The "your pack" box. p: { scope, lang, depth, name, size } (null fields show "—"). */
export function renderHeader(p, { color = false } = {}) {
  const k = makeColors(color);
  const v = (x) => (x ? `${k.ink}${x}${k.r}` : `${k.gray}—${k.r}`);
  return [
    `${k.gray}┌${"─".repeat(BOX + 2)}┐${k.r}`,
    boxLine(k, `${k.ember}${k.b}BOAR${k.r} ${k.gold}${k.b}Go Pack${k.r}  ${k.dim}· pack for off-grid${k.r}`),
    `${k.gray}├${"─".repeat(BOX + 2)}┤${k.r}`,
    boxLine(k, `${k.dim}your pack${k.r}  ${k.gray}wikipedia text${k.r}`),
    boxLine(k, `  scope   ${v(p.scope)}`),
    boxLine(k, `  lang    ${v(p.lang)}`),
    boxLine(k, `  depth   ${v(p.depth)}`),
    boxLine(k, `  embed   ${p.skipEmbed ? `${k.ink}none${k.r} ${k.dim}(text only)` : `${k.ink}r2${k.r} ${k.dim}(fixed)`}${k.r}`),
    boxLine(k, `  ${k.moon}${k.b}${p.name ?? "wiki-…"}${k.r}  ${k.dim}${p.size ?? "—"}${k.r}`),
    `${k.gray}├${"─".repeat(BOX + 2)}┤${k.r}`,
    boxLine(k, `${k.dim}coming soon${k.r}`),
    boxLine(k, `  ${k.gray}${COMING_SOON.content.join("   ")}${k.r}`),
    boxLine(k, `  ${k.gray}${COMING_SOON.after.join("   ")}${k.r}`),
    `${k.gray}└${"─".repeat(BOX + 2)}┘${k.r}`,
  ].join("\n");
}

/** One stage row: mark, name, device, bar, time and state. */
export function renderStage(s, { color = false } = {}) {
  const k = makeColors(color);
  const col = s.who === "CPU" ? k.green : k.ember;
  let mark;
  let fill;
  let time;
  switch (s.state) {
    case "done":
      mark = `${k.green}✓${k.r}`;
      fill = BAR;
      time = `${k.dim}${clock(s.elapsed)}  done${k.r}`;
      break;
    case "running": {
      const frac = s.frac ?? (s.est ? Math.min(0.95, s.elapsed / s.est) : 0);
      mark = `${k.ember}❯${k.r}`;
      fill = Math.round(Math.min(1, Math.max(0, frac)) * BAR);
      time = `${k.ink}${clock(s.elapsed)}${k.r}${k.dim} / ${approx(s.est)}  running${s.detail ? ` · ${s.detail}` : ""}${k.r}`;
      break;
    }
    case "skipped":
      mark = `${k.gray}–${k.r}`;
      fill = 0;
      time = `${k.dim}skipped (text only)${k.r}`;
      break;
    case "failed":
    case "cancelled":
      mark = `${k.red}✗${k.r}`;
      fill = 0;
      time = `${k.red}${s.state} after ${clock(s.elapsed)}${k.r}`;
      break;
    default:
      mark = `${k.gray}·${k.r}`;
      fill = 0;
      time = `${k.dim}${approx(s.est)}  next${k.r}`;
  }
  const track = `${col}${"█".repeat(fill)}${k.gray}${"░".repeat(BAR - fill)}${k.r}`;
  return `   ${mark} ${s.name.padEnd(14)} ${k.dim}${s.who}${k.r}  ${track}  ${time}`;
}

/**
 * The build screen: header box, title, every stage (running / next / done from the first frame), elapsed and ETA.
 * v: { header, name, size, stages, elapsed, eta, host, basis, footer: [lines] }
 */
export function renderBuild(v, { color = false } = {}) {
  const k = makeColors(color);
  const basis =
    v.basis === "same" ? `est. from the last run of this build on this machine (${v.host})`
      : v.basis === "scaled" ? `est. from earlier runs on this machine (${v.host}), scaled`
        : `first run on this machine (${v.host}): times kept for next`;
  const lines = [
    renderHeader(v.header, { color }),
    "",
    `  ${k.gold}Building ${k.moon}${v.name}${k.r}  ${k.dim}${v.size ?? ""}${k.r}`,
    "",
    ...v.stages.map((s) => renderStage(s, { color })),
    "",
    `  ${k.dim}elapsed ${clock(v.elapsed)} · eta ${approx(v.eta)}${k.r}`,
    `  ${k.dim}${basis}${k.r}`,
  ];
  if (v.footer?.length) lines.push("", ...v.footer);
  return lines.join("\n");
}
