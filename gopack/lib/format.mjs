// Small formatting helpers shared by the wizard, the build screen and the tests. No dependencies.

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

export const stripAnsi = (s) => String(s).replace(ANSI, "");

/** Visible width (ANSI codes don't count; every code point is one column, which holds for the glyphs we draw). */
export const visibleLength = (s) => [...stripAnsi(s)].length;

/** Pads `s` with spaces to `width` visible columns. */
export const padVisible = (s, width) => s + " ".repeat(Math.max(0, width - visibleLength(s)));

/** Megabytes, and gigabytes too past 1 GB: "284 MB", "18620 MB ~18.2 GB". Input in bytes. */
export function formatSize(bytes) {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "—";
  const mb = bytes / (1024 * 1024);
  if (mb < 1) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const whole = Math.round(mb);
  return mb >= 1024 ? `${whole} MB ~${(mb / 1024).toFixed(1)} GB` : `${whole} MB`;
}

/** Seconds as m:ss, or h:mm:ss past an hour. */
export function clock(sec) {
  if (sec == null || !Number.isFinite(sec)) return "~";
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** An estimate: "~1:05", or a bare "~" when there is none yet (a first run on this machine). */
export const approx = (sec) => (sec == null || !Number.isFinite(sec) ? "~" : `~${clock(sec)}`);

export function makeColors(on) {
  const k = (code) => (on ? code : "");
  return {
    r: k("\x1b[0m"), b: k("\x1b[1m"), dim: k("\x1b[2m"),
    ember: k("\x1b[38;5;208m"), gold: k("\x1b[38;5;214m"), moon: k("\x1b[38;5;75m"),
    green: k("\x1b[38;5;114m"), ink: k("\x1b[38;5;223m"), gray: k("\x1b[38;5;240m"), red: k("\x1b[38;5;203m"),
  };
}
