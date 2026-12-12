import chalk from "chalk";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";

export const theme = {
  accent: chalk.hex("#c792ea"),
  accentBg: chalk.bgHex("#3b2a52").hex("#f0e6ff"),
  user: chalk.hex("#7fdbca").bold,
  char: chalk.hex("#f78c6c").bold,
  dim: chalk.hex("#6c7086"),
  faint: chalk.hex("#45475a"),
  action: chalk.italic.hex("#a6adc8"),
  dialogue: chalk.hex("#f5f5f5"),
  bold: chalk.bold,
  code: chalk.bgHex("#313244").hex("#f9e2af"),
  error: chalk.hex("#f38ba8"),
  ok: chalk.hex("#a6e3a1"),
  warn: chalk.hex("#f9e2af"),
  heading: chalk.bold.hex("#89b4fa"),
};

// ---------------------------------------------------------------------------------------------
// Message rendering.
//
// Styles are parsed over whole paragraphs first (so *an action that spans
// a line break* still works), then the styled characters are word-wrapped by us, and every output
// line is emitted with its own complete open/close codes. Ink renders each line separately, so a
// style must never rely on codes from a previous line.

interface Style {
  bold: boolean;
  action: boolean; // *italic* / _italic_
  code: boolean;
  dialogue: boolean;
  heading: boolean;
}
const PLAIN: Style = { bold: false, action: false, code: false, dialogue: false, heading: false };

interface Cell {
  ch: string;
  w: number;
  style: Style;
}

const sameStyle = (a: Style, b: Style) =>
  a.bold === b.bold && a.action === b.action && a.code === b.code && a.dialogue === b.dialogue && a.heading === b.heading;

function paint(text: string, st: Style): string {
  if (st.code) return theme.code(text);
  let c = chalk;
  if (st.heading) c = c.bold.hex("#89b4fa");
  else if (st.action) c = c.italic.hex("#a6adc8");
  else if (st.dialogue) c = c.hex("#f5f5f5");
  if (st.bold) c = c.bold;
  return c === chalk ? text : c(text);
}

const isWordChar = (ch: string | undefined) => !!ch && /[\p{L}\p{N}]/u.test(ch);

/**
 * Parse inline markup across `text` (may contain newlines) into styled cells.
 * A marker only opens a span if a matching closer exists later, so stray `*` or `"` stay literal.
 */
function parseInline(text: string, base: Style = PLAIN): Cell[] {
  const cells: Cell[] = [];
  const st: Style = { ...base };
  const push = (ch: string) => cells.push({ ch, w: ch === "\n" ? 0 : stringWidth(ch), style: { ...st } });
  const chars = [...text];
  const rest = (i: number) => chars.slice(i).join("");

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const next = chars[i + 1];

    if (st.code) {
      if (ch === "`") st.code = false;
      else push(ch);
      continue;
    }
    if (ch === "`" && rest(i + 1).includes("`")) {
      st.code = true;
      continue;
    }
    if (ch === "*" && next === "*") {
      if (st.bold) {
        st.bold = false;
        i++;
        continue;
      }
      if (rest(i + 2).includes("**")) {
        st.bold = true;
        i++;
        continue;
      }
    }
    if (ch === "*" && next !== "*") {
      if (st.action) {
        st.action = false;
        continue;
      }
      // opener must hug the text (*like this*), and a lone closer must follow
      if (next && !/\s/.test(next) && /(^|[^*])\*(?!\*)/.test(rest(i + 1))) {
        st.action = true;
        continue;
      }
    }
    if (ch === "_") {
      const prev = chars[i - 1];
      if (st.action && !isWordChar(next)) {
        st.action = false;
        continue;
      }
      if (!st.action && !isWordChar(prev) && next && !/\s/.test(next) && /_(?![\p{L}\p{N}])/u.test(rest(i + 1))) {
        st.action = true;
        continue;
      }
    }
    if (ch === "\u201c" && !st.dialogue && rest(i + 1).includes("\u201d")) {
      st.dialogue = true;
      push(ch);
      continue;
    }
    if (ch === "\u201d" && st.dialogue) {
      push(ch);
      st.dialogue = false;
      continue;
    }
    if (ch === '"') {
      if (st.dialogue) {
        push(ch);
        st.dialogue = false;
        continue;
      }
      if (rest(i + 1).includes('"')) {
        st.dialogue = true;
        push(ch);
        continue;
      }
    }
    push(ch);
  }
  return cells;
}

/** Greedy word-wrap of styled cells to `width` columns; long words are hard-broken. */
function wrapCells(cells: Cell[], width: number): Cell[][] {
  const w = Math.max(1, width);
  const lines: Cell[][] = [];
  let cur: Cell[] = [];
  let curW = 0;
  const flush = () => {
    while (cur.length && cur[cur.length - 1].ch === " ") curW -= cur.pop()!.w;
    lines.push(cur);
    cur = [];
    curW = 0;
  };
  // tokens: runs of spaces or runs of non-spaces
  let i = 0;
  while (i < cells.length) {
    const space = cells[i].ch === " ";
    let j = i;
    while (j < cells.length && (cells[j].ch === " ") === space) j++;
    const tok = cells.slice(i, j);
    const tw = tok.reduce((n, c) => n + c.w, 0);
    i = j;
    if (space) {
      if (cur.length === 0 && lines.length > 0) continue; // no leading spaces on wrapped lines
      if (curW + tw <= w) {
        cur.push(...tok);
        curW += tw;
      } else flush();
      continue;
    }
    if (curW + tw <= w) {
      cur.push(...tok);
      curW += tw;
    } else if (tw <= w) {
      flush();
      cur.push(...tok);
      curW = tw;
    } else {
      for (const c of tok) {
        if (curW + c.w > w) flush();
        cur.push(c);
        curW += c.w;
      }
    }
  }
  if (cur.length || lines.length === 0) flush();
  return lines;
}

/** Turn one row of cells into a self-contained ANSI string. */
function paintRow(row: Cell[]): string {
  let out = "";
  let i = 0;
  while (i < row.length) {
    let j = i + 1;
    while (j < row.length && sameStyle(row[j].style, row[i].style)) j++;
    out += paint(
      row
        .slice(i, j)
        .map((c) => c.ch)
        .join(""),
      row[i].style,
    );
    i = j;
  }
  return out;
}

/** Split cells at newline cells. */
function splitLines(cells: Cell[]): Cell[][] {
  const out: Cell[][] = [[]];
  for (const c of cells) {
    if (c.ch === "\n") out.push([]);
    else out[out.length - 1].push(c);
  }
  return out;
}

type Block =
  | { kind: "para"; lines: { prefix: string; cont: string; text: string }[] }
  | { kind: "heading"; text: string }
  | { kind: "code"; text: string }
  | { kind: "blank" };

function blocks(text: string): Block[] {
  const out: Block[] = [];
  let inFence = false;
  for (const raw of text.replace(/\r/g, "").split("\n")) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      out.push({ kind: "code", text: raw });
      continue;
    }
    if (raw.trim() === "") {
      out.push({ kind: "blank" });
      continue;
    }
    const h = /^#{1,6}\s+(.*)$/.exec(raw);
    if (h) {
      out.push({ kind: "heading", text: h[1] });
      continue;
    }
    let prefix = "";
    let cont = "";
    let line = raw.trimEnd();
    const bullet = /^(\s*)[-*•]\s+(.*)$/.exec(line);
    if (bullet) {
      prefix = bullet[1] + theme.accent("• ");
      cont = " ".repeat(bullet[1].length + 2);
      line = bullet[2];
    } else {
      const quote = /^>\s?(.*)$/.exec(line);
      if (quote) {
        prefix = cont = theme.faint("│ ");
        line = quote[1];
      }
    }
    const last = out[out.length - 1];
    const entry = { prefix, cont, text: line };
    if (last?.kind === "para") last.lines.push(entry);
    else out.push({ kind: "para", lines: [entry] });
  }
  return out;
}

/** Render a message body into wrapped, self-contained ANSI lines. */
export function renderBody(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const b of blocks(text)) {
    if (b.kind === "blank") {
      if (lines.length && lines[lines.length - 1] !== "") lines.push("");
    } else if (b.kind === "heading") {
      for (const row of wrapCells(parseInline(b.text, { ...PLAIN, heading: true }), width)) lines.push(paintRow(row));
    } else if (b.kind === "code") {
      const cells = [...(" " + b.text + " ")].map((ch) => ({ ch, w: stringWidth(ch), style: { ...PLAIN, code: true } }));
      for (const row of wrapCells(cells, width)) lines.push(paintRow(row));
    } else {
      // One paragraph: inline styles carry across its line breaks.
      const cells = parseInline(b.lines.map((l) => l.text).join("\n"));
      splitLines(cells).forEach((lineCells, idx) => {
        const { prefix, cont } = b.lines[idx] ?? { prefix: "", cont: "" };
        const pw = stringWidth(prefix);
        wrapCells(lineCells, Math.max(4, width - pw)).forEach((row, r) => lines.push((r === 0 ? prefix : cont) + paintRow(row)));
      });
    }
  }
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Wrap an already-styled single-style string (headers, metadata). */
export function hardWrap(s: string, width: number): string[] {
  return wrapAnsi(s, Math.max(1, width), { hard: true, trim: false }).split("\n");
}

export function truncate(s: string, width: number): string {
  if (stringWidth(s) <= width) return s;
  let out = "";
  for (const ch of s) {
    if (stringWidth(out + ch) > width - 1) break;
    out += ch;
  }
  return out + "…";
}

export function pad(s: string, width: number): string {
  const w = stringWidth(s);
  return w >= width ? s : s + " ".repeat(width - w);
}

export function timeLabel(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return hm;
  const days = Math.floor((now.getTime() - d.getTime()) / 86_400_000);
  if (days < 7) return d.toLocaleDateString([], { weekday: "short" }) + " " + hm;
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

export function compactNumber(n?: number): string {
  if (n === undefined) return "";
  return Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}
