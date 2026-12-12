// Pure text-editor state for the message composer (multi-line, cursor, word ops, history).
import stringWidth from "string-width";

export interface EditorState {
  text: string;
  cursor: number; // index into text (code units)
}

export const empty: EditorState = { text: "", cursor: 0 };

export function insert(s: EditorState, str: string): EditorState {
  const clean = str.replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
  return { text: s.text.slice(0, s.cursor) + clean + s.text.slice(s.cursor), cursor: s.cursor + clean.length };
}

export function backspace(s: EditorState): EditorState {
  if (s.cursor === 0) return s;
  const prev = prevCharIndex(s.text, s.cursor);
  return { text: s.text.slice(0, prev) + s.text.slice(s.cursor), cursor: prev };
}

export function deleteForward(s: EditorState): EditorState {
  if (s.cursor >= s.text.length) return s;
  const next = nextCharIndex(s.text, s.cursor);
  return { text: s.text.slice(0, s.cursor) + s.text.slice(next), cursor: s.cursor };
}

export function deleteWordBack(s: EditorState): EditorState {
  const start = wordLeft(s.text, s.cursor);
  return { text: s.text.slice(0, start) + s.text.slice(s.cursor), cursor: start };
}

export function killToStart(s: EditorState): EditorState {
  const ls = s.text.lastIndexOf("\n", s.cursor - 1) + 1;
  return { text: s.text.slice(0, ls) + s.text.slice(s.cursor), cursor: ls };
}

export function killToEnd(s: EditorState): EditorState {
  let le = s.text.indexOf("\n", s.cursor);
  if (le === -1) le = s.text.length;
  return { text: s.text.slice(0, s.cursor) + s.text.slice(le), cursor: s.cursor };
}

export const left = (s: EditorState): EditorState => ({ ...s, cursor: prevCharIndex(s.text, s.cursor) });
export const right = (s: EditorState): EditorState => ({ ...s, cursor: nextCharIndex(s.text, s.cursor) });
export const wordLeftS = (s: EditorState): EditorState => ({ ...s, cursor: wordLeft(s.text, s.cursor) });
export const wordRightS = (s: EditorState): EditorState => ({ ...s, cursor: wordRight(s.text, s.cursor) });
export const lineStart = (s: EditorState): EditorState => ({ ...s, cursor: s.text.lastIndexOf("\n", s.cursor - 1) + 1 });
export const lineEnd = (s: EditorState): EditorState => {
  const i = s.text.indexOf("\n", s.cursor);
  return { ...s, cursor: i === -1 ? s.text.length : i };
};

/** Move the cursor one logical line up/down. Returns null when already on the first/last line. */
export function vertical(s: EditorState, dir: -1 | 1): EditorState | null {
  const ls = s.text.lastIndexOf("\n", s.cursor - 1) + 1;
  const col = s.cursor - ls;
  if (dir === -1) {
    if (ls === 0) return null;
    const pls = s.text.lastIndexOf("\n", ls - 2) + 1;
    return { ...s, cursor: Math.min(pls + col, ls - 1) };
  }
  const le = s.text.indexOf("\n", s.cursor);
  if (le === -1) return null;
  let nle = s.text.indexOf("\n", le + 1);
  if (nle === -1) nle = s.text.length;
  return { ...s, cursor: Math.min(le + 1 + col, nle) };
}

function prevCharIndex(t: string, i: number) {
  if (i <= 0) return 0;
  const c = t.charCodeAt(i - 1);
  return c >= 0xdc00 && c <= 0xdfff && i >= 2 ? i - 2 : i - 1;
}
function nextCharIndex(t: string, i: number) {
  if (i >= t.length) return t.length;
  const c = t.charCodeAt(i);
  return c >= 0xd800 && c <= 0xdbff ? i + 2 : i + 1;
}
function wordLeft(t: string, i: number) {
  let j = i;
  while (j > 0 && /\s/.test(t[j - 1])) j--;
  while (j > 0 && !/\s/.test(t[j - 1])) j--;
  return j;
}
function wordRight(t: string, i: number) {
  let j = i;
  while (j < t.length && /\s/.test(t[j])) j++;
  while (j < t.length && !/\s/.test(t[j])) j++;
  return j;
}

/**
 * Lay the text out in `width` columns (soft-wrapping long lines) and locate the cursor.
 * Returns visual rows and the cursor's (row, col).
 */
export function layout(s: EditorState, width: number): { rows: string[]; row: number; col: number } {
  const rows: string[] = [];
  let row = 0;
  let col = 0;
  let idx = 0;
  const w = Math.max(4, width);
  for (const logical of s.text.split("\n")) {
    let cur = "";
    let curW = 0;
    let start = idx;
    const flush = () => {
      rows.push(cur);
      cur = "";
      curW = 0;
    };
    for (const ch of logical) {
      const cw = stringWidth(ch);
      if (curW + cw > w) flush();
      if (start === s.cursor) {
        row = rows.length;
        col = curW;
      }
      cur += ch;
      curW += cw;
      start += ch.length;
    }
    if (start === s.cursor) {
      if (curW >= w) {
        flush();
        row = rows.length;
        col = 0;
      } else {
        row = rows.length;
        col = curW;
      }
    }
    flush();
    idx = start + 1; // skip newline
  }
  return { rows, row, col };
}
