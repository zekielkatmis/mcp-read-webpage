import type { HTTPResponse, Page } from "puppeteer";
import { fence } from "./markdown.js";

const NAV_TIMEOUT_MS = 30_000;

// JS ile gelen içerik için en kısa bekleme. Ağ hâlâ meşgulse süre uzar.
const SETTLE_MS = 1_500;
const NETWORK_IDLE_CAP_MS = 5_000;

// Bundan geç çalışan meta refresh yönlendirmesi beklenmez.
const MAX_REFRESH_DELAY_S = 5;

// Bundan az metin çıkarsa sonuç şüpheli sayılır.
const THIN_TEXT = 50;

export interface PageResult {
  title: string;
  /** Sayfanın HTML'i. Metin yanıtlarında (JSON, XML, düz metin) boş kalır. */
  html: string;
  /** Metin yanıtının değiştirilmemiş hali, kod bloğu içinde. */
  text: string;
  status: number;
  finalUrl: string;
  warnings: string[];
}

interface Extracted {
  title: string;
  html: string;
  root: string;
  length: number;
  omitted: number;
  usedHidden: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Sayfanın içinde çalışır. Görünen içeriği ayrı bir belgeye kopyalar ve ana bölümü seçer.
 * Sayfanın kendi DOM'unu değiştirmez. Dışarıdan değişken kullanamaz.
 */
function extractFromDom(): Extracted {
  const SKIP = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "SVG", "NAV", "FOOTER", "IFRAME", "TEMPLATE", "LINK",
  ]);
  const MAX_OPTIONS = 30;
  const inert = document.implementation.createHTMLDocument("");
  const squash = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();

  /**
   * Kod bloğunun metnini satırlarıyla çıkarır. <br> ve satır başına <div> kullanan blokları tanır.
   * innerText kullanma: kapalı <details> içindeki blok için boş döner.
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
    if (SKIP.has(tag)) return null;
    if (!keepHidden && getComputedStyle(el).display === "none") return null;

    if (tag === "IMG") {
      const image = inert.createElement("img");
      const alt = squash(el.getAttribute("alt"));
      // Kart metni zaten aynı adı taşıyorsa alternatif metni yineleme.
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
  // Bağlantı metnini saymaz. Uzun menüler ana bölümü küçük göstermesin.
  const proseLength = (el: Element) =>
    Array.from(el.querySelectorAll("a")).reduce((sum, a) => sum - textLength(a), textLength(el));

  const title = squash(document.title);
  let body = document.body ? (copyOf(document.body, false) as HTMLElement | null) : null;
  let usedHidden = false;
  if (document.body && (!body || textLength(body) < 50)) {
    // Bazı sayfalar gövdeyi, engellediğimiz bir stil dosyası yüklenene kadar gizler.
    const full = copyOf(document.body, true) as HTMLElement | null;
    if (full && textLength(full) > (body ? textLength(body) : 0)) {
      body = full;
      usedHidden = true;
    }
  }
  if (!body) {
    return { title, html: "", root: "body", length: 0, omitted: 0, usedHidden: false };
  }

  const mains = body.querySelectorAll("main, [role=main]");
  const articles = body.querySelectorAll("article");
  const candidate =
    mains.length === 1 ? mains[0] : mains.length === 0 && articles.length === 1 ? articles[0] : null;
  const isMainContent =
    candidate !== null &&
    textLength(candidate) > 0 &&
    proseLength(candidate) >= proseLength(body) * 0.5 &&
    // Sayfa başlığı bölümün dışındaysa bölüm sayfanın tamamını anlatmaz.
    (candidate.querySelector("h1") !== null || body.querySelector("h1") === null);
  const root = isMainContent ? candidate : body;

  return {
    title,
    html: root.innerHTML,
    root: root === body ? "body" : root.tagName.toLowerCase(),
    length: textLength(root),
    omitted: textLength(body) - textLength(root),
    usedHidden,
  };
}

/** Sayfanın içinde çalışır. Başka adrese giden meta refresh varsa gecikmesini döndürür. */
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

/** Okuma sırasında sayfa başka adrese geçerse yeni sayfayı okur. */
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

/** URL'yi açar. Başlığı, içeriği, HTTP durumunu ve son adresi döndürür. */
export async function readPage(page: Page, url: string): Promise<PageResult> {
  const warnings: string[] = [];

  // Son ana sayfa yanıtını tutar. goto'nun yanıtı, JS yönlendirmesinden sonra eski kalır.
  const main: { response?: HTTPResponse } = {};
  page.on("response", (response) => {
    const isRedirect = response.status() >= 300 && response.status() < 400 && !!response.headers()["location"];
    if (!isRedirect && response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
      main.response = response;
    }
  });
  const contentType = () => main.response?.headers()["content-type"] ?? "";

  let timedOut = false;
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
  } catch (err) {
    if (!(err instanceof Error) || !main.response) throw err;
    if (/ERR_ABORTED/.test(err.message)) {
      throw new Error(
        "Adres bir web sayfası değil (indirme veya boş yanıt): " +
          `content-type ${contentType() || "yok"}, HTTP ${main.response.status()}.`
      );
    }
    if (err.name !== "TimeoutError") throw err;
    timedOut = true;
    warnings.push("sayfanın yüklenmesi bitmedi; içerik eksik olabilir.");
  }

  const type = contentType();
  if (main.response && type && !/html/i.test(type)) {
    if (!/^text\/|json|xml|javascript|yaml/i.test(type)) {
      throw new Error(`Adres bir web sayfası değil: content-type ${type}, HTTP ${main.response.status()}.`);
    }
    return {
      title: "",
      html: "",
      text: fence(await main.response.text()),
      status: main.response.status(),
      finalUrl: page.url(),
      warnings,
    };
  }

  if (!timedOut) {
    await settle(page);
    await followMetaRefresh(page);
  }

  const found = await extract(page);
  if (found.length < THIN_TEXT) {
    warnings.push(
      `neredeyse hiç metin yok (${found.length} karakter); sayfa boş, engellenmiş veya giriş istiyor olabilir.`
    );
  }
  if (found.usedHidden) {
    warnings.push("sayfa, metnini gizli olarak işaretlemiş; gizli metin de eklendi.");
  }
  if (found.omitted > 0) {
    warnings.push(`yalnız <${found.root}> bölümü alındı; dışındaki ${found.omitted} karakter eklenmedi.`);
  }

  return {
    title: found.title,
    html: found.html,
    text: "",
    status: main.response?.status() ?? 0,
    finalUrl: page.url(),
    warnings,
  };
}
