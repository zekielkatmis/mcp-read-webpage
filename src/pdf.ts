import type { HTTPResponse, Page } from "puppeteer";

// A larger file is not read.
const MAX_BYTES = 40 * 1024 * 1024;

// The file leaves the page in parts of this size.
const PART_BYTES = 3 * 1024 * 1024;

const BLANK_PAGE = "<!doctype html><title></title>";
const BLANK_PAGE_TIMEOUT_MS = 10_000;

export interface PdfResult {
  title: string;
  markdown: string;
  warnings: string[];
}

interface Download {
  status: number;
  size: number;
  tooLarge: boolean;
}

/** Says if the response is a PDF, shown by Chrome or sent as a download. */
export function isPdf(response: HTTPResponse): boolean {
  const headers = response.headers();
  const type = headers["content-type"] ?? "";
  if (/application\/(x-)?pdf/i.test(type)) return true;
  const name = `${headers["content-disposition"] ?? ""} ${new URL(response.url()).pathname}`;
  return /octet-stream|force-download/i.test(type) && /\.pdf\b/i.test(name);
}

/** Runs in the page. Downloads the file and keeps it in the page. */
async function fetchInPage(url: string, maxBytes: number): Promise<Download> {
  const response = await fetch(url, { credentials: "include" });
  const result = { status: response.status, size: 0, tooLarge: false };
  if (!response.ok || !response.body) return result;
  if (Number(response.headers.get("content-length")) > maxBytes) {
    result.tooLarge = true;
    await response.body.cancel();
    return result;
  }
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    result.size += value.length;
    if (result.size > maxBytes) {
      result.tooLarge = true;
      await reader.cancel();
      return result;
    }
    chunks.push(value as BlobPart);
  }
  (window as unknown as { pdfFile: Blob }).pdfFile = new Blob(chunks);
  return result;
}

/** Runs in the page. Returns a part of the kept file as base64. */
function partInPage(start: number, end: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result);
      resolve(text.slice(text.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL((window as unknown as { pdfFile: Blob }).pdfFile.slice(start, end));
  });
}

/**
 * Downloads the PDF with Chrome. Chrome does not hand over the bytes of a page that it
 * shows as a PDF or saves as a download. So a blank page at the same address requests the
 * file again. That request has the identity, cookies and network settings of the first one.
 */
export async function downloadPdf(page: Page, response: HTTPResponse): Promise<Uint8Array> {
  const url = response.url();
  const userAgent = response.request().headers()["user-agent"];
  const tab = await page.browserContext().newPage();
  try {
    if (userAgent) await tab.setUserAgent(userAgent);
    await tab.setRequestInterception(true);
    tab.on("request", (request) => {
      const action = request.isNavigationRequest()
        ? request.respond({ status: 200, contentType: "text/html", body: BLANK_PAGE })
        : request.continue();
      // A request that is cut off when the page closes must not crash the process.
      void action.catch(() => {});
    });
    await tab.goto(url, { waitUntil: "domcontentloaded", timeout: BLANK_PAGE_TIMEOUT_MS });

    const download = await tab.evaluate(fetchInPage, url, MAX_BYTES).catch((err: unknown) => {
      throw new Error(`The PDF was not downloaded: ${err instanceof Error ? err.message : String(err)}`);
    });
    if (download.tooLarge) {
      throw new Error(`The PDF is larger than ${MAX_BYTES / 1024 / 1024} MB, so it was not read.`);
    }
    if (download.status < 200 || download.status >= 300) {
      throw new Error(`The PDF was not downloaded: HTTP ${download.status}.`);
    }

    const data = new Uint8Array(download.size);
    for (let start = 0; start < download.size; start += PART_BYTES) {
      const part = await tab.evaluate(partInPage, start, start + PART_BYTES);
      data.set(Buffer.from(part, "base64"), start);
    }
    return data;
  } finally {
    await tab.close().catch(() => {});
  }
}

/** Returns the text of a PDF as Markdown, with one heading for each page. */
export async function readPdf(data: Uint8Array, fallbackTitle: string): Promise<PdfResult> {
  const start = new TextDecoder("latin1").decode(data.subarray(0, 1024));
  if (!start.includes("%PDF-")) {
    throw new Error("The server calls this file a PDF, but it is not a PDF.");
  }

  // Load the PDF reader only when a PDF arrives. It is large.
  const { extractText, getDocumentProxy, getMeta } = await import("unpdf");
  // The PDF reader prints warnings to stdout, which carries the MCP protocol. Level 0 keeps it silent.
  const pdf = await getDocumentProxy(data, { verbosity: 0 }).catch((err: unknown) => {
    const error = err instanceof Error ? err : new Error(String(err));
    throw new Error(
      error.name === "PasswordException" ? "The PDF needs a password." : `The PDF could not be read: ${error.message}`
    );
  });
  try {
    const { totalPages, text } = await extractText(pdf);
    const meta = await getMeta(pdf).catch(() => null);
    const title = String((meta?.info as { Title?: unknown } | undefined)?.Title ?? "").trim();

    const pages = text.map((page) => page.replace(/[ \t]+$/gm, "").trim());
    const empty = pages.filter((page) => page === "").length;
    const warnings: string[] = [];
    if (empty === totalPages) {
      warnings.push("this PDF has no text; it is probably a scan. Pictures are not read.");
    } else if (empty > 0) {
      warnings.push(`${empty} of ${totalPages} pages ${empty === 1 ? "has" : "have"} no text; pictures are not read.`);
    }

    const body = pages.map((page, index) => page && `## Page ${index + 1}\n\n${page}`).filter(Boolean);
    return {
      title: title || fallbackTitle,
      markdown: [`PDF document, ${totalPages === 1 ? "1 page" : `${totalPages} pages`}.`, ...body].join("\n\n"),
      warnings,
    };
  } finally {
    await pdf.loadingTask.destroy().catch(() => {});
  }
}
