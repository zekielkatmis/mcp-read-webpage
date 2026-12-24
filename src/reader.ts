import type { HTTPRequest, HTTPResponse, Page } from "puppeteer";
import { NO_PROTECTION, type Protection } from "./block.js";
import { fence } from "./markdown.js";
import { downloadPdf, isPdf, readPdf } from "./pdf.js";
import { readVideos, videoPageUrl, type VideoResult } from "./video.js";

const NAV_TIMEOUT_MS = 30_000;

// Shortest wait for content that JavaScript adds. The wait is longer while the network is busy.
const SETTLE_MS = 1_500;
const NETWORK_IDLE_CAP_MS = 5_000;

// Longest wait for a document that the page goes to, or that still loads.
const ARRIVAL_WAIT_MS = 10_000;
// A document whose DOM became ready less than this long ago did not have its time to settle.
const FRESH_MS = 1_000;
// The read starts again at most this many times if the tab shows another document afterwards.
const MAX_REREADS = 2;

// A meta refresh with a longer delay than this is not followed.
const MAX_REFRESH_DELAY_S = 5;

// Less text than this makes the result suspicious.
const THIN_TEXT = 50;

export interface PageResult {
  title: string;
  /** HTML of the page. Empty for text responses (JSON, XML, plain text). */
  html: string;
  /** Unchanged text response, inside a code block, or the text of a video page or a PDF. */
  text: string;
  /** Captions of the videos on the page, as Markdown. */
  captions: string;
  status: number;
  finalUrl: string;
  warnings: string[];
  /** Characters of visible text in the page. -1 if the result is not a web page. */
  textLength: number;
  protection: Protection;
}

interface DocumentState {
  /** Start time of the document. No other document in the tab has the same. */
  id: number;
  phase: "loading" | "fresh" | "settled";
}

interface Extracted {
  /** The document that the content comes from. See DocumentState. */
  documentId: number;
  title: string;
  html: string;
  root: string;
  length: number;
  omitted: number;
  usedHidden: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Returns null if the promise fails or does not finish in the given time. */
const within = <T>(promise: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([promise.catch(() => null), sleep(ms).then(() => null)]);

/** Runs inside the page. Says which document the tab shows and if it had its time to settle. */
function documentState(freshMs: number): DocumentState {
  const [timing] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  const ready = timing?.domContentLoadedEventEnd ?? 0;
  const phase =
    document.readyState === "loading"
      ? "loading"
      : // Without the time of the event, take the document as settled.
        ready > 0 && performance.now() - ready < freshMs
        ? "fresh"
        : "settled";
  return { id: performance.timeOrigin, phase };
}

/**
 * Runs inside the page. Copies the visible content to a separate document and picks the main part.
 * Does not change the DOM of the page. Cannot use variables from outside.
 */
function extractFromDom(): Extracted {
  const SKIP = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "SVG", "NAV", "FOOTER", "IFRAME", "TEMPLATE", "LINK",
  ]);
  const MAX_OPTIONS = 30;
  const inert = document.implementation.createHTMLDocument("");
  const squash = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();

  /**
   * Gets the text of a code block with its lines, also when it uses <br> or one <div> per line.
   * Do not use innerText: it is empty for a block inside a closed <details>.
   */
  const codeText = (node: Node, keepHidden: boolean): string => {
    let out = "";
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.nodeValue ?? "";
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = (child as Element).tagName.toUpperCase();
      const display = getComputedStyle(child as Element).display;
      if (SKIP.has(tag) || (!keepHidden && display === "none")) continue;
      if (tag === "BR") {
        out += "\n";
        continue;
      }
      const startsLine = /^(block|flex|grid|list-item|table|table-row)$/.test(display);
      if (startsLine && out && !out.endsWith("\n")) out += "\n";
      if (display === "table-cell" && out && !out.endsWith("\n")) out += "\t";
      out += codeText(child, keepHidden);
      if (startsLine && !out.endsWith("\n")) out += "\n";
    }
    return out;
  };

  const copyOf = (node: Node, keepHidden: boolean): Node | null => {
    if (node.nodeType === Node.TEXT_NODE) {
      const parent = node.parentElement;
      const invisible = !keepHidden && parent && getComputedStyle(parent).visibility === "hidden";
      return invisible ? null : inert.importNode(node);
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;

    const el = node as HTMLElement;
    const tag = el.tagName.toUpperCase();
    if (tag === "IFRAME") {
      // The player itself is not read, but its address leads to the video.
      const source = el.getAttribute("src") || el.getAttribute("data-src") || "";
      const player = /^(?:https?:)?\/\/((?:www\.)?youtube(?:-nocookie)?\.com\/embed\/[\w-]{11}|player\.vimeo\.com\/video\/\d+)/.exec(source);
      if (!player) return null;
      const link = inert.createElement("a");
      link.setAttribute("href", `https://${player[1]}`);
      link.textContent = `Embedded video: ${squash(el.getAttribute("title")) || "untitled"}`;
      const line = inert.createElement("p");
      line.appendChild(link);
      return line;
    }
    if (SKIP.has(tag)) return null;
    if (!keepHidden && getComputedStyle(el).display === "none") return null;

    if (tag === "IMG") {
      const image = inert.createElement("img");
      const alt = squash(el.getAttribute("alt"));
      // Do not repeat the alt text if the card already contains the same name.
      const cardText = squash(el.closest("a")?.textContent);
      if (alt && !cardText.includes(alt)) image.setAttribute("alt", alt);
      return image;
    }
    if (tag === "PRE") {
      const pre = inert.createElement("pre");
      pre.textContent = codeText(el, keepHidden);
      const classes = [el, el.querySelector("code"), el.parentElement]
        .map((source) => source?.getAttribute("class") ?? "")
        .join(" ");
      const language = /(?:language|lang|highlight-source)-([\w+#-]+)/.exec(classes)?.[1];
      if (language) pre.setAttribute("data-lang", language);
      return pre;
    }
    if (tag === "SELECT") {
      const options = Array.from((el as HTMLSelectElement).options, (o) => squash(o.text)).filter(Boolean);
      if (options.length === 0 || options.length > MAX_OPTIONS) return null;
      return inert.createTextNode(` ${options.join(" / ")} `);
    }

    const copy = inert.importNode(el, false);
    if (tag === "A") {
      const href = el.getAttribute("href")?.trim() ?? "";
      if (!href || href.startsWith("#") || /^javascript:/i.test(href)) {
        copy.removeAttribute("href");
      } else {
        copy.setAttribute("href", (el as HTMLAnchorElement).href);
      }
    }

    // A bare count such as "18K" means nothing without its label, such as "18646 Likes".
    const label = squash(el.getAttribute("aria-label"));
    if (
      /\d/.test(label) &&
      /\p{L}{3}/u.test(label) &&
      label.length <= 100 &&
      /^\d[\d.,\s]*\p{L}{0,3}$/u.test(squash(el.textContent))
    ) {
      copy.textContent = ` ${label} `;
      return copy;
    }

    let children: Iterable<Node> = el.childNodes;
    if (el.shadowRoot) {
      children = el.shadowRoot.childNodes;
    } else if (tag === "SLOT" && (el as HTMLSlotElement).assignedNodes().length > 0) {
      children = (el as HTMLSlotElement).assignedNodes();
    }
    for (const child of children) {
      const childCopy = copyOf(child, keepHidden);
      if (childCopy) copy.appendChild(childCopy);
    }
    return copy;
  };

  const textLength = (el: Element) => squash(el.textContent).length;
  // Does not count link text, so that long menus do not make the main part look small.
  const proseLength = (el: Element) =>
    Array.from(el.querySelectorAll("a")).reduce((sum, a) => sum - textLength(a), textLength(el));

  const title = squash(document.title);
  let body = document.body ? (copyOf(document.body, false) as HTMLElement | null) : null;
  let usedHidden = false;
  if (document.body && (!body || textLength(body) < 50)) {
    // Some pages hide the body until a stylesheet loads, and we block stylesheets.
    const full = copyOf(document.body, true) as HTMLElement | null;
    if (full && textLength(full) > (body ? textLength(body) : 0)) {
      body = full;
      usedHidden = true;
    }
  }
  const documentId = performance.timeOrigin;
  if (!body) {
    return { documentId, title, html: "", root: "body", length: 0, omitted: 0, usedHidden: false };
  }

  const mains = body.querySelectorAll("main, [role=main]");
  const articles = body.querySelectorAll("article");
  const candidate =
    mains.length === 1 ? mains[0] : mains.length === 0 && articles.length === 1 ? articles[0] : null;
  const isMainContent =
    candidate !== null &&
    textLength(candidate) > 0 &&
    proseLength(candidate) >= proseLength(body) * 0.5 &&
    // If the page heading is outside the part, the part does not cover the page.
    (candidate.querySelector("h1") !== null || body.querySelector("h1") === null);
  const root = isMainContent ? candidate : body;

  return {
    documentId,
    title,
    html: root.innerHTML,
    root: root === body ? "body" : root.tagName.toLowerCase(),
    length: textLength(root),
    omitted: textLength(body) - textLength(root),
    usedHidden,
  };
}

/** Runs inside the page. Looks for signs of bot protection. Cannot use variables from outside. */
function protectionInDom(): Protection {
  const has = (selector: string) => document.querySelector(selector) !== null;
  const vendors: string[] = [];
  if ("_cf_chl_opt" in window) vendors.push("Cloudflare");
  if (has("#px-captcha")) vendors.push("PerimeterX");
  if (has('[src*="captcha-delivery.com"]')) vendors.push("DataDome");
  if (has('iframe[src*="_Incapsula_Resource"]')) vendors.push("Imperva");

  const captcha = has(
    '.g-recaptcha, iframe[src*="recaptcha"], .h-captcha, iframe[src*="hcaptcha.com"], .cf-turnstile, ' +
      'iframe[src*="challenges.cloudflare.com"], iframe[src*="arkoselabs"], form[action*="captcha" i]'
  );
  const noField = new Set(["hidden", "submit", "button", "image", "reset", "checkbox", "radio"]);
  const fields = [...document.querySelectorAll("input, select, textarea")].filter((field) => {
    if (noField.has((field.getAttribute("type") ?? "").toLowerCase())) return false;
    return !/captcha|turnstile/i.test(`${field.id} ${field.getAttribute("name")} ${field.getAttribute("class")}`);
  }).length;
  return { vendors, captcha, fields };
}

/** Runs inside the page. Returns the delay of a meta refresh that goes to another address. */
function findMetaRefresh(): number | null {
  const meta = document.querySelector<HTMLMetaElement>('meta[http-equiv="refresh" i]');
  const match = /^\s*(\d+(?:\.\d+)?)\s*[;,]\s*(?:url\s*=\s*)?["']?(.+?)["']?\s*$/i.exec(meta?.content ?? "");
  if (!match) return null;
  try {
    return new URL(match[2], document.baseURI).href === location.href ? null : Number(match[1]);
  } catch {
    return null;
  }
}

async function settle(page: Page): Promise<void> {
  await Promise.all([
    sleep(SETTLE_MS),
    page.waitForNetworkIdle({ idleTime: 500, timeout: NETWORK_IDLE_CAP_MS }).catch(() => {}),
  ]);
}

async function followMetaRefresh(page: Page): Promise<void> {
  const before = page.url();
  const delay = await page.evaluate(findMetaRefresh).catch(() => null);
  if (delay === null || delay > MAX_REFRESH_DELAY_S) return;
  const giveUpAt = Date.now() + delay * 1000 + 2_000;
  while (page.url() === before && Date.now() < giveUpAt) {
    await sleep(100);
  }
  if (page.url() !== before) await settle(page);
}

/** If the page navigates away during the read, reads the new page. */
async function extract(page: Page): Promise<Extracted> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await page.evaluate(extractFromDom);
    } catch (err) {
      const navigated = err instanceof Error && /context was destroyed/i.test(err.message);
      if (!navigated || attempt >= 2) throw err;
      await sleep(SETTLE_MS);
    }
  }
}

/** Opens the URL. Returns the title, content, HTTP status and final address. */
export async function readPage(page: Page, url: string): Promise<PageResult> {
  const warnings: string[] = [];

  // Keeps the last main page response. The response from goto is outdated after a JS redirect.
  const main: { response?: HTTPResponse } = {};
  page.on("response", (response) => {
    const isRedirect = response.status() >= 300 && response.status() < 400 && !!response.headers()["location"];
    if (!isRedirect && response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
      main.response = response;
    }
  });
  const contentType = () => main.response?.headers()["content-type"] ?? "";

  // A navigation of the main frame that has started and has not replaced the document yet.
  let leaving: HTTPRequest | null = null;
  const ended = (request: HTTPRequest) => {
    if (request === leaving) leaving = null;
  };
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) leaving = request;
  });
  page.on("requestfailed", ended);
  page.on("requestfinished", ended);
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) leaving = null;
  });

  /**
   * JavaScript can send the page to another address at any time. Chrome keeps the old document
   * until the new address answers, and runs no script of ours in that time.
   * Waits for the new document and gives it its time to settle. If the address does not answer,
   * stops the navigation, so that the old document can be read.
   */
  const arrive = async (): Promise<void> => {
    const giveUpAt = Date.now() + ARRIVAL_WAIT_MS;
    let state: DocumentState | null = null;
    while (Date.now() < giveUpAt) {
      state = leaving ? null : await within(page.evaluate(documentState, FRESH_MS), giveUpAt - Date.now());
      if (state && state.phase !== "loading") break;
      await sleep(50);
    }
    if (state?.phase === "fresh") await settle(page);
    if (state) return;

    const target = leaving?.url();
    leaving = null;
    const client = await page.createCDPSession();
    await client.send("Page.stopLoading").catch(() => {});
    await client.detach().catch(() => {});
    if (target) {
      warnings.push(
        `the page went on to ${target.slice(0, 200)}, which did not answer; this is the page before it.`
      );
    }
  };

  let timedOut = false;
  let aborted = false;
  try {
    await page.goto(videoPageUrl(url), { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
  } catch (err) {
    if (!(err instanceof Error) || !main.response) throw err;
    // Chrome stops the navigation when the response is a download.
    if (/ERR_ABORTED/.test(err.message)) {
      aborted = true;
    } else if (err.name === "TimeoutError") {
      timedOut = true;
      warnings.push("the page did not finish loading; content may be missing.");
    } else {
      throw err;
    }
  }

  // Chrome shows a PDF in a viewer or saves it. The text is in neither.
  if (main.response && isPdf(main.response)) {
    const response = main.response;
    const name = decodeURIComponent(new URL(response.url()).pathname.split("/").pop() ?? "");
    const pdf = await readPdf(await downloadPdf(page, response), name);
    return {
      title: pdf.title,
      html: "",
      text: pdf.markdown,
      captions: "",
      status: response.status(),
      finalUrl: response.url(),
      warnings: [...warnings, ...pdf.warnings],
      textLength: -1,
      protection: NO_PROTECTION,
    };
  }
  if (aborted && main.response) {
    throw new Error(
      "This is not a web page (download or empty response): " +
        `content-type ${contentType() || "none"}, HTTP ${main.response.status()}.`
    );
  }

  const type = contentType();
  if (main.response && type && !/html/i.test(type)) {
    if (!/^text\/|json|xml|javascript|yaml/i.test(type)) {
      throw new Error(`This is not a web page: content-type ${type}, HTTP ${main.response.status()}.`);
    }
    return {
      title: "",
      html: "",
      text: fence(await main.response.text()),
      captions: "",
      status: main.response.status(),
      finalUrl: page.url(),
      warnings,
      textLength: -1,
      protection: NO_PROTECTION,
    };
  }

  if (!timedOut) await settle(page);

  let found: Extracted;
  let videos: VideoResult;
  let protection: Protection;
  for (let reread = 0; ; reread += 1) {
    // A page that did not finish loading has no settled document to wait for.
    if (!timedOut || reread > 0) await arrive();
    if (!timedOut && reread === 0) await followMetaRefresh(page);

    found = await extract(page);
    videos = await readVideos(page).catch(() => ({
      markdown: "",
      replacesPage: false,
      warnings: ["the videos on this page could not be checked for captions."],
    }));
    protection = videos.replacesPage
      ? NO_PROTECTION
      : await page.evaluate(protectionInDom).catch(() => NO_PROTECTION);

    // If the page left during the read, the parts above come from two documents. Read the new one.
    const now = leaving ? null : await within(page.evaluate(documentState, FRESH_MS), ARRIVAL_WAIT_MS);
    if (now?.id === found.documentId || reread >= MAX_REREADS) break;
  }

  const status = main.response?.status() ?? 0;
  if (videos.replacesPage) {
    return {
      title: found.title,
      html: "",
      text: videos.markdown,
      captions: "",
      status,
      finalUrl: page.url(),
      warnings: [...warnings, ...videos.warnings],
      textLength: -1,
      protection: NO_PROTECTION,
    };
  }
  warnings.push(...videos.warnings);

  if (found.length < THIN_TEXT) {
    warnings.push(
      `almost no text (${found.length} characters); the page may be empty, blocked or behind a login.`
    );
  }
  if (found.usedHidden) {
    warnings.push("the page marks its text as hidden; the hidden text is included.");
  }
  if (found.omitted > 0) {
    warnings.push(`only the <${found.root}> part is returned; ${found.omitted} characters outside it are left out.`);
  }

  return {
    title: found.title,
    html: found.html,
    text: "",
    captions: videos.markdown,
    status,
    finalUrl: page.url(),
    warnings,
    textLength: found.length + found.omitted,
    protection,
  };
}
