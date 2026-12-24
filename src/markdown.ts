import TurndownService from "turndown";

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
});

/** Puts text in a code block. The fence is longer than any backtick run in the text. */
export function fence(text: string, language = ""): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const mark = "`".repeat(longest + 1);
  return `${mark}${language}\n${text.replace(/\n$/, "")}\n${mark}`;
}

// Images are never loaded and their addresses waste space, so only the alt text stays.
// The spaces keep it apart from the words next to it.
turndown.addRule("image", {
  filter: "img",
  replacement: (_content, node) => {
    const alt = ((node as HTMLElement).getAttribute("alt") ?? "").replace(/\s+/g, " ").trim();
    return alt ? ` ${alt} ` : "";
  },
});

// Puts a link that wraps blocks, such as a product card, on one line.
turndown.addRule("link", {
  filter: (node) => node.nodeName === "A" && !!node.getAttribute("href"),
  replacement: (content, node) => {
    const el = node as HTMLElement;
    const lines = content
      .split("\n")
      .map((line) => line.replace(/^#{1,6}\s+/, "").replace(/ {2,}/g, " ").trim())
      .filter(Boolean);
    const label =
      [...new Set(lines)].join(" | ") ||
      el.getAttribute("aria-label")?.trim() ||
      el.getAttribute("title")?.trim() ||
      (el.querySelector("img") ? "link" : "");
    return label ? `[${label}](${el.getAttribute("href")})` : "";
  },
});

turndown.addRule("codeBlock", {
  filter: "pre",
  replacement: (_content, node) => {
    const el = node as HTMLElement;
    return `\n\n${fence(el.textContent ?? "", el.getAttribute("data-lang") ?? "")}\n\n`;
  },
});

function span(cell: Element, name: string, max: number): number {
  const value = parseInt(cell.getAttribute(name) ?? "1", 10);
  return Math.min(Math.max(value || 1, 1), max);
}

/** Expands a table into a grid. colspan fills with empty cells, rowspan repeats the value. */
function tableGrid(table: Element): string[][] {
  const rows = Array.from(table.querySelectorAll("tr"));
  const grid: string[][] = rows.map(() => []);
  rows.forEach((row, r) => {
    let c = 0;
    for (const cell of Array.from(row.children)) {
      if (cell.nodeName !== "TD" && cell.nodeName !== "TH") continue;
      while (grid[r][c] !== undefined) c += 1;
      const text = turndown
        .turndown(cell.innerHTML)
        .replace(/\s*\n\s*/g, " ")
        .replace(/\|/g, "\\|")
        .trim();
      const width = span(cell, "colspan", 50);
      const height = span(cell, "rowspan", rows.length - r);
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          grid[r + y][c + x] = x === 0 ? text : "";
        }
      }
      c += width;
    }
  });
  return grid.filter((row) => row.length > 0);
}

turndown.addRule("table", {
  filter: "table",
  replacement: (content, node) => {
    const el = node as HTMLElement;
    // Leave a table that is only used for layout as plain content.
    if (el.querySelector("table") || el.getAttribute("role") === "presentation") {
      return `\n\n${content}\n\n`;
    }
    const grid = tableGrid(el);
    const width = Math.max(0, ...grid.map((row) => row.length));
    if (width < 2) {
      return `\n\n${content}\n\n`;
    }
    const lines = grid.map(
      (row) => `| ${Array.from({ length: width }, (_, i) => row[i] ?? "").join(" | ")} |`
    );
    lines.splice(1, 0, `|${" --- |".repeat(width)}`);
    const caption = el.querySelector("caption")?.textContent?.replace(/\s+/g, " ").trim();
    return `\n\n${caption ? `${caption}\n\n` : ""}${lines.join("\n")}\n\n`;
  },
});

export function toMarkdown(html: string): string {
  return turndown
    .turndown(html)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
