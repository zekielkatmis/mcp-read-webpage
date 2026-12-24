import { addExtra } from "puppeteer-extra";
import vanillaPuppeteer from "puppeteer";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import type { Browser, BrowserContext, Page } from "puppeteer";

const puppeteer = addExtra(vanillaPuppeteer as never);
puppeteer.use(StealthPlugin());

// ---- Ayarlar ----
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Engellenecek kaynak türleri. Sayfa hızını artırır, kaynak tüketimini azaltır.
const BLOCKED_RESOURCES = new Set(["image", "font", "media", "stylesheet"]);

function envMs(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// Tarayıcı bu süre boşta kalırsa kapatılır. Arka planda süreç bırakmaz.
const IDLE_SHUTDOWN_MS = envMs("READ_WEBPAGE_IDLE_MS", 60_000);

// Bir okumanın toplam süre sınırı. Takılan sayfa çağrıyı sonsuza kadar tutamaz.
const DEADLINE_MS = envMs("READ_WEBPAGE_DEADLINE_MS", 45_000);

// Aynı anda açılan en fazla sayfa sayısı. Fazlası sırada bekler.
const MAX_PAGES = 5;

const LAUNCH_ARGS = [
  "--disable-gpu",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
];

// Sandbox varsayılan olarak açıktır. Yalnız sandbox desteklemeyen konteynerde kapatın.
if (process.env.READ_WEBPAGE_NO_SANDBOX === "1") {
  LAUNCH_ARGS.push("--no-sandbox");
}

/**
 * Tek bir Chrome örneğini yönetir. Örnek bir kez açılır ve yeniden kullanılır.
 * Boşta kalınca kapanır. Kopma olunca sonraki istekte yeniden açılır.
 */
export class BrowserManager {
  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  private active = 0;
  private waiters: Array<() => void> = [];
  private idleTimer: NodeJS.Timeout | null = null;

  /** Çalışan tarayıcıyı döndürür. Yoksa açar. Eşzamanlı çağrıları tek açılışta birleştirir. */
  private async getBrowser(): Promise<Browser> {
    if (this.browser && this.browser.connected) {
      return this.browser;
    }
    if (this.launching) {
      return this.launching;
    }

    this.launching = this.launch();
    try {
      return await this.launching;
    } finally {
      this.launching = null;
    }
  }

  private async launch(): Promise<Browser> {
    let browser: Browser;
    try {
      browser = (await puppeteer.launch({
        headless: true,
        // Sunucu SIGKILL alsa bile boru kapanır ve Chrome kendini kapatır.
        pipe: true,
        protocolTimeout: DEADLINE_MS,
        args: LAUNCH_ARGS,
      })) as Browser;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Chrome açılamadı: ${reason}\n` +
          "Chrome kurulu değilse `npx puppeteer browsers install chrome` çalıştırın. " +
          "Başka bir Chrome kullanmak için PUPPETEER_EXECUTABLE_PATH değişkenine yolunu yazın."
      );
    }

    // Beklenmedik kopmada tekil referansı sıfırla.
    browser.on("disconnected", () => {
      if (this.browser === browser) {
        this.browser = null;
      }
    });

    this.browser = browser;
    return browser;
  }

  /** Boş yer varsa hemen döner. Yoksa bir okuma bitene kadar bekler. */
  private async acquireSlot(): Promise<void> {
    if (this.active < MAX_PAGES) {
      this.active += 1;
      this.clearIdleTimer();
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  /** Yeri sıradaki isteğe devreder. Sırada istek yoksa boşta kapatma sayacını başlatır. */
  private releaseSlot(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
      return;
    }
    this.active -= 1;
    this.armIdleTimer();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /** Aktif istek kalmayınca boşta kapatma sayacını başlatır. */
  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.active > 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      void this.close();
    }, IDLE_SHUTDOWN_MS);
    this.idleTimer.unref?.();
  }

  /**
   * İstek süresince yalıtılmış bir sayfa sağlar. Her istek kendi bağlamını kullanır.
   * Çerezler ve localStorage istekler arasında taşınmaz, açılan popup'lar da kapanır.
   */
  async withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    await this.acquireSlot();

    let context: BrowserContext | null = null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const browser = await this.getBrowser();
      context = await browser.createBrowserContext();
      const page = await context.newPage();

      // Açık kalan alert/confirm penceresi sayfayı kilitler.
      page.on("dialog", (dialog) => void dialog.dismiss().catch(() => {}));

      await page.setUserAgent(USER_AGENT);
      await page.setViewport({ width: 1366, height: 768 });
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        const action = BLOCKED_RESOURCES.has(req.resourceType()) ? req.abort() : req.continue();
        // Sayfa kapanırken yarım kalan istek süreci düşürmesin.
        void action.catch(() => {});
      });

      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Sayfa ${DEADLINE_MS / 1000} saniyede okunamadı, okuma durduruldu.`)),
          DEADLINE_MS
        );
      });
      return await Promise.race([fn(page), deadline]);
    } finally {
      clearTimeout(timer);
      await context?.close().catch(() => {});
      this.releaseSlot();
    }
  }

  /** Tarayıcıyı kapatır. Boşta kapatma ve süreç sonlanmasında kullanılır. */
  async close(): Promise<void> {
    this.clearIdleTimer();
    const browser = this.browser;
    this.browser = null;
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
