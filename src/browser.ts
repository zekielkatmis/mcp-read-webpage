import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { addExtra } from "puppeteer-extra";
import vanillaPuppeteer from "puppeteer";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import type { Browser, BrowserContext, Page } from "puppeteer";

const puppeteer = addExtra(vanillaPuppeteer as never);
puppeteer.use(StealthPlugin());

// ---- Settings ----
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Resource types to block. Pages load faster and use less memory.
const BLOCKED_RESOURCES = new Set(["image", "font", "media", "stylesheet"]);

function envMs(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// Chrome closes after this idle time. No process stays in the background.
const IDLE_SHUTDOWN_MS = envMs("READ_WEBPAGE_IDLE_MS", 60_000);

// Time limit for one read. A page that hangs cannot hold the call forever.
const DEADLINE_MS = envMs("READ_WEBPAGE_DEADLINE_MS", 45_000);

// Maximum number of pages open at the same time. Other reads wait in line.
const MAX_PAGES = 5;

const LAUNCH_ARGS = [
  "--disable-gpu",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
];

// The Chrome sandbox is on by default. Turn it off only in a container that does not support it.
if (process.env.READ_WEBPAGE_NO_SANDBOX === "1") {
  LAUNCH_ARGS.push("--no-sandbox");
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Downloads the Chrome build that the installed Puppeteer expects.
 * Package managers often block install scripts, so the download at install time may not happen.
 */
async function downloadChrome(): Promise<void> {
  const cli = fileURLToPath(import.meta.resolve("puppeteer/internal/node/cli.js"));
  console.error("read-webpage: Chrome is missing, downloading it once");
  // stdout carries the MCP protocol, so the child must not write to it.
  const child = spawn(process.execPath, [cli, "browsers", "install", "chrome"], { stdio: "ignore" });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  if (code !== 0) {
    throw new Error(
      `Chrome is not installed and the download failed. To see the reason, run: ` +
        `"${process.execPath}" "${cli}" browsers install chrome\n` +
        "To use another Chrome, set PUPPETEER_EXECUTABLE_PATH to its path."
    );
  }
}

/** Starts Chrome once more to read its own error text. The pipe connection hides that text. */
async function chromeComplaint(path: string): Promise<string> {
  const profile = await mkdtemp(join(tmpdir(), "read-webpage-"));
  const args = [...LAUNCH_ARGS, "--headless", "--dump-dom", `--user-data-dir=${profile}`, "about:blank"];
  try {
    const stderr = await promisify(execFile)(path, args, { timeout: 10_000 }).then(
      (done) => done.stderr,
      (err: { stderr?: string }) => err.stderr ?? ""
    );
    const known = /No usable sandbox|Running as root without --no-sandbox[^\n]*|error while loading shared libraries[^\n]*/;
    return known.exec(stderr)?.[0] ?? "";
  } finally {
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

/** Explains a failed start so that an agent or its user can fix it. */
async function launchError(err: unknown): Promise<Error> {
  const path = await vanillaPuppeteer.executablePath().catch(() => "");
  const complaint = path && /closed|failed to launch/i.test(errorText(err)) ? await chromeComplaint(path) : "";
  const reason = complaint || errorText(err);
  const advice = /sandbox/i.test(reason)
    ? "This system does not let this Chrome use its sandbox. " +
      "On a desktop, install Google Chrome and set PUPPETEER_EXECUTABLE_PATH to it, for example /usr/bin/google-chrome. " +
      "In a container, set READ_WEBPAGE_NO_SANDBOX=1."
    : /shared libraries/i.test(reason)
      ? "System libraries are missing. On Debian or Ubuntu, run: sudo npx puppeteer browsers install chrome --install-deps"
      : process.env.PUPPETEER_EXECUTABLE_PATH
        ? "PUPPETEER_EXECUTABLE_PATH sets this path. Correct it or remove the variable."
        : "If this Chrome is damaged, delete its folder and call the tool again. The server then downloads it again.";
  return new Error(`Chrome did not start: ${reason}\nChrome path: ${path || "unknown"}\n${advice}`);
}

/**
 * Manages one Chrome instance. It starts on the first read and is reused.
 * It closes when idle. After a crash, the next read starts it again.
 */
export class BrowserManager {
  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  private active = 0;
  private waiters: Array<() => void> = [];
  private idleTimer: NodeJS.Timeout | null = null;

  /** Returns the running browser or starts it. Parallel calls share one start. */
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
    const start = async () =>
      (await puppeteer.launch({
        headless: true,
        // If the server is killed, the pipe closes and Chrome exits on its own.
        pipe: true,
        protocolTimeout: DEADLINE_MS,
        args: LAUNCH_ARGS,
      })) as Browser;

    let browser: Browser;
    try {
      browser = await start();
    } catch (err) {
      const missing = /Could not find Chrome/i.test(errorText(err));
      if (!missing || process.env.PUPPETEER_SKIP_DOWNLOAD) throw await launchError(err);
      await downloadChrome();
      browser = await start().catch(async (retryErr) => {
        throw await launchError(retryErr);
      });
    }

    // Forget the browser if it disconnects unexpectedly.
    browser.on("disconnected", () => {
      if (this.browser === browser) {
        this.browser = null;
      }
    });

    this.browser = browser;
    return browser;
  }

  /** Returns at once if a slot is free. Otherwise waits until a read ends. */
  private async acquireSlot(): Promise<void> {
    if (this.active < MAX_PAGES) {
      this.active += 1;
      this.clearIdleTimer();
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  /** Gives the slot to the next read in line. If there is none, starts the idle timer. */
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

  /** Starts the idle timer when no read is active. */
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
   * Provides an isolated page for one read. Each read has its own browser context.
   * Cookies and localStorage do not carry over, and popups close with the context.
   */
  async withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    await this.acquireSlot();

    let opening: Promise<BrowserContext> | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const browser = await this.getBrowser();
      // The limit covers everything after the start of Chrome.
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`The page was not read within ${DEADLINE_MS / 1000} seconds, so reading stopped.`)),
          DEADLINE_MS
        );
      });
      opening = browser.createBrowserContext();
      return await Promise.race([opening.then((context) => this.preparePage(context)).then(fn), deadline]);
    } finally {
      clearTimeout(timer);
      // Do not make the caller wait for a page that is slow to close. Its slot is free after that.
      void Promise.resolve(opening)
        .then((context) => context?.close())
        .catch(() => {})
        .finally(() => this.releaseSlot());
    }
  }

  private async preparePage(context: BrowserContext): Promise<Page> {
    const page = await context.newPage();

    // An open alert or confirm dialog blocks the page.
    page.on("dialog", (dialog) => void dialog.dismiss().catch(() => {}));

    await page.setUserAgent(USER_AGENT);
    await page.setViewport({ width: 1366, height: 768 });
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const action = BLOCKED_RESOURCES.has(req.resourceType()) ? req.abort() : req.continue();
      // A request that is cut off when the page closes must not crash the process.
      void action.catch(() => {});
    });
    return page;
  }

  /** Closes the browser. Used by the idle timer and at shutdown. */
  async close(): Promise<void> {
    this.clearIdleTimer();
    const browser = this.browser;
    this.browser = null;
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
