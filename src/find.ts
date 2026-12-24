// A part up to this size is returned whole. A larger one is cut down to the lines that match.
const WHOLE_PART = 1_200;

// Characters kept on each side of a match inside a long line without breaks.
const WINDOW = 300;
const MAX_WINDOWS = 5;

// A line shorter than this is wrapped text, so its neighbours are needed to understand it.
const SHORT_LINE = 200;
const CONTEXT_LINES = 2;

// Text shown below a heading that matches.
const SECTION_PREVIEW = 600;

const MAX_WORDS = 20;

export interface Match {
  /** Position in the content. A read from here shows the surroundings. */
  at: number;
  /** Nearest heading above the match. */
  heading: string;
  /** Header rows, if the match is a row of a large table. */
  tableHeader: string;
  text: string;
}

export interface Found {
  matches: Match[];
  /** Number of the words that each match has. Less than all the words if no part has them all. */
  covered: number;
}

interface Line {
  at: number;
  text: string;
  /** Index of the line in its part. */
  index: number;
  /** True if this is the complete line. */
  whole: boolean;
}

interface Part {
  lines: Line[];
  text: string;
  /** Nearest heading above. Empty for a heading. */
  heading: string;
  isHeading: boolean;
}

/** Makes text comparable: no case and no accents. The Turkish dotless i equals i. */
function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/ı/g, "i");
}

/** Removes link addresses. A word that is only in an address is not a match. */
function visible(text: string): string {
  return text.replace(/\]\([^)\s]*\)/g, "]");
}

export function searchWords(query: string): string[] {
  return [...new Set(fold(query).split(/\s+/).filter(Boolean))].slice(0, MAX_WORDS);
}

// These scripts put spaces between words. In other scripts a word can start anywhere.
const SPACED_SCRIPT = /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]/u;

/**
 * A word matches at the start of a word in the text, so "pro" finds "Pro" and "products" but
 * not "improve". A number matches a complete number, so "3" does not find "13" or "36".
 * A change between letters and digits starts a word, so "mah" finds "6400mAh".
 */
function wordPattern(word: string): string {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = /^\p{N}/u.test(word) ? "(?<!\\p{N})" : SPACED_SCRIPT.test(word) ? "(?<!\\p{L})" : "";
  const after = /\p{N}$/u.test(word) ? "(?!\\p{N})" : "";
  return before + escaped + after;
}

/** Returns where the words occur in the text, as positions in the unchanged text. */
function positions(text: string, patterns: string[]): number[] {
  let folded = "";
  const origin: number[] = [];
  let index = 0;
  for (const char of text) {
    const part = fold(char);
    folded += part;
    for (let i = 0; i < part.length; i += 1) origin.push(index);
    index += char.length;
  }
  const found: number[] = [];
  for (const pattern of patterns) {
    for (const match of folded.matchAll(new RegExp(pattern, "gu"))) {
      if (found.push(origin[match.index]) >= 200) break;
    }
  }
  return found.sort((a, b) => a - b);
}

/** Cuts a long text without breaks down to the surroundings of the words. */
function windows(line: Line, patterns: string[]): Line[] {
  const ranges: Array<[number, number]> = [];
  for (const position of positions(line.text, patterns)) {
    const start = Math.max(0, position - WINDOW);
    const end = Math.min(line.text.length, position + WINDOW);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1] && end - last[0] <= WHOLE_PART) last[1] = end;
    else if (!last || start > last[1]) ranges.push([start, end]);
  }
  return ranges.slice(0, MAX_WINDOWS).map(([start, end]) => ({
    at: line.at + start,
    text: `${start > 0 ? "…" : ""}${line.text.slice(start, end)}${end < line.text.length ? "…" : ""}`,
    index: line.index,
    whole: false,
  }));
}

/** Splits a line into pieces that can be returned alone. */
function piecesOf(line: Line, patterns: string[]): Line[] {
  if (line.text.length <= WHOLE_PART) return [line];
  // Product cards often share one line. Cut between a link and the next link.
  const pieces: Line[] = [];
  let offset = 0;
  for (const text of line.text.split(/(?<=\))(?=\[)/)) {
    pieces.push({ at: line.at + offset, text, index: line.index, whole: false });
    offset += text.length;
  }
  return pieces.flatMap((piece) => (piece.text.length <= WHOLE_PART ? [piece] : windows(piece, patterns)));
}

/**
 * Splits Markdown into parts at empty lines. A code block stays in one part.
 * So does a list item with its indented paragraphs, because a product card is often one.
 */
function partsOf(content: string): Part[] {
  const parts: Part[] = [];
  let heading = "";
  let fence = "";
  let lines: Line[] = [];
  let afterGap = false;

  const close = () => {
    if (lines.length === 0) return;
    const text = lines.map((line) => line.text).join("\n");
    const isHeading = lines.length === 1 && /^#{1,6}\s/.test(text);
    parts.push({ lines, text, heading: isHeading ? "" : heading, isHeading });
    if (isHeading) heading = text.replace(/^#+\s+/, "");
    lines = [];
  };

  let at = 0;
  for (const text of content.split("\n")) {
    if (fence) {
      lines.push({ at, text, index: lines.length, whole: true });
      if (text.trim() === fence) fence = "";
    } else if (text.trim() === "") {
      afterGap = true;
    } else {
      if (afterGap && !/^(\s{2,}|\t)/.test(text)) close();
      afterGap = false;
      lines.push({ at, text, index: lines.length, whole: true });
      fence = /^\s*(`{3,})[^`]*$/.exec(text)?.[1] ?? "";
    }
    at += text.length + 1;
  }
  close();
  return parts;
}

/** Finds the parts of a Markdown text that contain the words. */
export function findMatches(content: string, words: string[]): Found {
  const patterns = words.map(wordPattern);
  const tests = patterns.map((pattern) => new RegExp(pattern, "u"));
  /** One bit for each word that the text has. */
  const wordsIn = (text: string): number => {
    const folded = fold(visible(text));
    return tests.reduce((bits, test, index) => (test.test(folded) ? bits | (1 << index) : bits), 0);
  };
  const count = (bits: number): number => {
    let total = 0;
    for (let rest = bits; rest; rest &= rest - 1) total += 1;
    return total;
  };

  // If no part has all the words, the parts with the most words are returned.
  // A heading does not lend its words to the parts below it: the heading of a search page
  // repeats the query, and every product on the page would match.
  const parts = partsOf(content);
  const scores = parts.map((part) => count(wordsIn(part.text)));
  const covered = scores.reduce((max, score) => Math.max(max, score), 0);
  if (covered === 0) return { matches: [], covered: 0 };
  const selected = scores.map((score) => score === covered);

  const matches: Match[] = [];
  parts.forEach((part, partIndex) => {
    if (!selected[partIndex]) return;
    const { lines, text, heading } = part;
    const next = parts[partIndex + 1];
    if (part.isHeading && next && !next.isHeading && !selected[partIndex + 1]) {
      const preview = next.text.length > SECTION_PREVIEW ? `${next.text.slice(0, SECTION_PREVIEW)}…` : next.text;
      matches.push({ at: lines[0].at, heading, tableHeader: "", text: `${text}\n\n${preview}` });
      return;
    }
    if (text.length <= WHOLE_PART) {
      matches.push({ at: lines[0].at, heading, tableHeader: "", text });
      return;
    }

    const isTable = lines.length > 2 && /^\s*\|?\s*:?-{3,}/.test(lines[1].text);
    const tableHeader = isTable ? `${lines[0].text}\n${lines[1].text}` : "";
    const rows = (isTable ? lines.slice(2) : lines).map((line, index) => ({ ...line, index }));
    const pieces = rows.flatMap((row) => piecesOf(row, patterns));
    const pieceScores = pieces.map((piece) => count(wordsIn(piece.text)));
    const best = pieceScores.reduce((max, score) => Math.max(max, score), 0);
    if (best === 0) {
      matches.push({ at: lines[0].at, heading, tableHeader, text: `${text.slice(0, WHOLE_PART)}…` });
      return;
    }

    // Lines of wrapped text come with their neighbours, joined if they touch.
    let range: [number, number] | null = null;
    const closeRange = () => {
      if (!range) return;
      const kept = rows.slice(range[0], range[1] + 1);
      matches.push({ at: kept[0].at, heading, tableHeader, text: kept.map((row) => row.text).join("\n") });
      range = null;
    };
    pieces.forEach((piece, index) => {
      if (pieceScores[index] < best) return;
      const standsAlone = isTable || !piece.whole || piece.text.length >= SHORT_LINE || /^\s*([*+-]|\d+\.)\s/.test(piece.text);
      if (standsAlone) {
        closeRange();
        matches.push({ at: piece.at, heading, tableHeader, text: piece.text });
        return;
      }
      const start = Math.max(0, piece.index - CONTEXT_LINES);
      const end = Math.min(rows.length - 1, piece.index + CONTEXT_LINES);
      if (range && start <= range[1] + 1) {
        range[1] = end;
      } else {
        closeRange();
        range = [start, end];
      }
    });
    closeRange();
  });
  return { matches, covered };
}

/** Writes the matches as text, up to the given number of characters. */
export function renderMatches(
  found: Found,
  options: { words: string[]; from: number; budget: number; contentLength: number }
): string {
  const { words, from, budget, contentLength } = options;
  const list = words.join(", ");
  const all = found.matches;
  if (all.length === 0) {
    return (
      `Not on this page: ${list}. The page has ${contentLength} characters. ` +
      "Try other words, or read the page without find."
    );
  }
  const matches = all.filter((match) => match.at >= from);
  if (matches.length === 0) return `No more parts after position ${from}.`;

  const out: string[] = [];
  let used = 0;
  let shown = 0;
  let heading: string | null = null;
  let tableHeader = "";
  for (const match of matches) {
    const where = match.heading !== heading && match.heading ? ` under "${match.heading}"` : "";
    const header = match.tableHeader && match.tableHeader !== tableHeader ? `${match.tableHeader}\n` : "";
    const part = `[start_index=${match.at}]${where}\n${header}${match.text}`;
    if (shown > 0 && used + part.length > budget) break;
    out.push(part.length > budget ? `${part.slice(0, budget)}…` : part);
    used += part.length + 2;
    shown += 1;
    heading = match.heading;
    tableHeader = match.tableHeader;
  }

  const total = all.length === 1 ? "1 part has" : `${all.length} parts have`;
  const what =
    found.covered === words.length
      ? `${total} ${words.length === 1 ? "the word" : "all the words"}: ${list}.`
      : `No part has all the words: ${list}. ${total} ${found.covered} of them.`;
  const first = all.length - matches.length + 1;
  const range = shown < all.length ? ` Parts ${first}-${first + shown - 1} follow.` : "";
  const more =
    shown < matches.length
      ? `\n\n[More parts follow. To get them, call again with the same find and start_index=${matches[shown].at}.]`
      : "";
  return `${what}${range} To see more around a part, read from its start_index.\n\n${out.join("\n\n")}${more}`;
}
