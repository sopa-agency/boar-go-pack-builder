// Zero-dependency terminal prompts. In a TTY: arrow keys + Enter, Ctrl-C quits, the screen redraws in place.
// Not a TTY (piped, scripted, CI): prompts print as numbered lists and each answer is one line from stdin
// (a number, a value or a label; an empty line takes the default). End of input takes the defaults.
import readline from "node:readline";
import { makeColors } from "./format.mjs";

export class Quit extends Error {}

export function createIO({ input = process.stdin, output = process.stdout, env = process.env } = {}) {
  const tty = Boolean(input.isTTY && output.isTTY) && env.GOPACK_PLAIN !== "1";
  const color = tty && !env.NO_COLOR;
  const k = makeColors(color);
  const write = (s) => output.write(s);
  let lines = null;

  function lineQueue() {
    if (lines) return lines;
    const queue = [];
    const waiters = [];
    let ended = false;
    const rl = readline.createInterface({ input, terminal: false });
    rl.on("line", (l) => (waiters.length ? waiters.shift()(l) : queue.push(l)));
    rl.on("close", () => {
      ended = true;
      while (waiters.length) waiters.shift()(null);
    });
    lines = { next: () => (queue.length ? Promise.resolve(queue.shift()) : ended ? Promise.resolve(null) : new Promise((r) => waiters.push(r))) };
    return lines;
  }

  // One listener for the whole session, queued: keys that arrive together (a paste, a fast typist, a script) are
  // all kept, not only the first of the chunk.
  const keys = [];
  const keyWaiters = [];
  let listening = false;
  function keypress() {
    if (!listening) {
      input.on("keypress", (str, key) => {
        const k = { str, key: key || {} };
        if (keyWaiters.length) keyWaiters.shift()(k);
        else keys.push(k);
      });
      listening = true;
    }
    return keys.length ? Promise.resolve(keys.shift()) : new Promise((r) => keyWaiters.push(r));
  }

  let rawOn = false;
  function raw(on) {
    if (!tty || rawOn === on) return;
    if (on) {
      readline.emitKeypressEvents(input);
      input.setRawMode(true);
      input.resume();
      write("\x1b[?25l");
    } else {
      input.setRawMode(false);
      input.pause();
      write("\x1b[?25h");
    }
    rawOn = on;
  }

  /** Clears and draws a full frame (TTY), or just prints it once (plain). */
  function frame(text) {
    if (tty) write(`\x1b[H\x1b[2J${text}\n`);
    else write(`${text}\n`);
  }

  /** options: [{ label, value, hint, disabled }]. Disabled rows are shown greyed and can't be chosen. */
  async function select(header, title, options, { initial = 0 } = {}) {
    const enabled = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
    let cur = enabled.includes(initial) ? initial : enabled[0];
    const body = () => {
      const out = [header, "", `  ${k.gold}${title}${k.r}`];
      options.forEach((o, i) => {
        const on = tty && i === cur;
        const dot = on ? `${k.ember}❯${k.r}` : " ";
        const num = tty ? "" : o.disabled ? "   " : `${String(enabled.indexOf(i) + 1).padStart(2)}.`;
        const lab = o.disabled ? `${k.gray}${o.label}${k.r}` : on ? `${k.b}${k.ink}${o.label}${k.r}` : `${k.dim}${o.label}${k.r}`;
        const hint = o.hint ? `  ${k.gray}${o.hint}${k.r}` : "";
        out.push(`  ${dot}${num} ${lab}${hint}`);
      });
      out.push("", tty ? `  ${k.dim}↑↓ move · ⏎ choose · ^C quit${k.r}` : `  answer: number, value or label; empty = ${options[cur].label}`);
      return out.join("\n");
    };
    if (!tty) {
      frame(body());
      const ans = await lineQueue().next();
      const a = (ans ?? "").trim();
      if (!a) return options[cur].value;
      const byNum = /^\d+$/.test(a) ? options[enabled[Number(a) - 1]] : null;
      const hit = byNum ?? options.find((o) => !o.disabled && (String(o.value) === a || o.label === a || o.label.split(/\s+/)[0] === a));
      if (!hit) throw new Quit(`"${a}" is not one of the choices for "${title}"`);
      write(`  → ${hit.label}\n`);
      return hit.value;
    }
    raw(true);
    for (;;) {
      frame(body());
      const { key } = await keypress();
      if (key.ctrl && key.name === "c") throw new Quit("quit");
      const at = enabled.indexOf(cur);
      if (key.name === "up" || key.name === "k") cur = enabled[(at - 1 + enabled.length) % enabled.length];
      else if (key.name === "down" || key.name === "j") cur = enabled[(at + 1) % enabled.length];
      else if (key.name === "return" || key.name === "enter") return options[cur].value;
      else if (key.name === "escape" || key.name === "q") throw new Quit("quit");
    }
  }

  /** A one-line text field, prefilled with `initial`. check(value) → error text or null. */
  async function text(header, title, initial, check = () => null) {
    let value = initial;
    let error = null;
    const body = () =>
      [header, "", `  ${k.gold}${title}${k.r}`, `  ${k.ember}❯${k.r} ${k.moon}${value}${tty ? `${k.ink}▏${k.r}` : ""}${k.r}`,
        error ? `  ${k.red}${error}${k.r}` : "", tty ? `  ${k.dim}type to edit · ⌫ delete · ⏎ ok · ^C quit${k.r}` : `  answer: a new value; empty = keep`].join("\n");
    if (!tty) {
      frame(body());
      const ans = ((await lineQueue().next()) ?? "").trim();
      if (ans) value = ans;
      error = check(value);
      if (error) throw new Quit(`${title}: ${error}`);
      write(`  → ${value}\n`);
      return value;
    }
    raw(true);
    for (;;) {
      frame(body());
      const { str, key } = await keypress();
      if (key.ctrl && key.name === "c") throw new Quit("quit");
      if (key.name === "return" || key.name === "enter") {
        error = check(value);
        if (!error) return value;
      } else if (key.name === "backspace") value = value.slice(0, -1);
      else if (key.ctrl && key.name === "u") value = "";
      else if (str && !key.ctrl && !key.meta && /^[\x20-\x7e]$/.test(str)) value += str, (error = null);
    }
  }

  return { tty, color, k, write, frame, select, text, raw, lineQueue };
}
