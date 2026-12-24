import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import puppeteer from "puppeteer";
import { descendants, isAlive, startServer, startSite, waitUntilDead } from "./helpers.mjs";

// These tests replace Chrome with a shell script.
const noShell = process.platform === "win32" && "needs a POSIX shell";

let site;

before(async () => {
  site = await startSite();
});
after(() => site.close());

// Each test starts its own server, so they can run together.
describe("process handling", { concurrency: true }, () => {
  test("returns what arrived when a page never finishes loading", async () => {
    const own = await startServer();
    try {
      const r = await own.read(`${site.base}/hang`);
      assert.equal(r.isError, false);
      assert.match(r.text, /HANG\\_TEXT/);
      assert.match(r.text, /Warning: the page did not finish loading/);
    } finally {
      await own.stop();
    }
  });

  test("a page that hangs stops at the time limit and the next read works", async () => {
    const own = await startServer({ READ_WEBPAGE_DEADLINE_MS: "6000" });
    try {
      // The limit starts after Chrome is open, so do not count a slow start.
      await own.read(`${site.base}/ok`);
      const stuck = await own.read(`${site.base}/loop`);
      assert.equal(stuck.isError, true);
      assert.ok(stuck.seconds < 12, `${stuck.seconds} s`);
      assert.match((await own.read(`${site.base}/ok`)).text, /OK\\_CONTENT/);
    } finally {
      await own.stop();
    }
  });

  test("a failed start explains itself, and the idle shutdown works after the next start", { skip: noShell }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "read-webpage-"));
    const wrapper = join(dir, "chrome");
    const real = process.env.PUPPETEER_EXECUTABLE_PATH ?? (await puppeteer.executablePath());
    const own = await startServer({ PUPPETEER_EXECUTABLE_PATH: wrapper, READ_WEBPAGE_IDLE_MS: "1500" });
    try {
      const failed = await own.read(`${site.base}/ok`);
      assert.equal(failed.isError, true);
      assert.match(failed.text, /Chrome did not start[\s\S]*PUPPETEER_EXECUTABLE_PATH sets this path/);

      writeFileSync(wrapper, `#!/bin/sh\nexec "${real}" "$@"\n`);
      chmodSync(wrapper, 0o755);
      assert.equal((await own.read(`${site.base}/ok`)).isError, false);
      const chrome = descendants(own.child.pid);
      assert.ok(chrome.length > 0);
      assert.deepEqual(await waitUntilDead(chrome, 8_000), []);
      assert.equal(isAlive(own.child.pid), true);
    } finally {
      await own.stop();
      rmSync(dir, { recursive: true });
    }
  });

  test("a blocked sandbox and missing libraries are named", { skip: noShell }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "read-webpage-"));
    const wrapper = join(dir, "chrome");
    const own = await startServer({ PUPPETEER_EXECUTABLE_PATH: wrapper });
    try {
      for (const [complaint, advice] of [
        ["[1:1:FATAL:zygote_host_impl_linux.cc] No usable sandbox! More text.", /No usable sandbox[\s\S]*google-chrome[\s\S]*READ_WEBPAGE_NO_SANDBOX=1/],
        ["chrome: error while loading shared libraries: libnss3.so: not found", /libnss3\.so[\s\S]*--install-deps/],
      ]) {
        writeFileSync(wrapper, `#!/bin/sh\necho "${complaint}" >&2\nexit 1\n`);
        chmodSync(wrapper, 0o755);
        const r = await own.read(`${site.base}/ok`);
        assert.equal(r.isError, true);
        assert.match(r.text, advice);
      }
    } finally {
      await own.stop();
      rmSync(dir, { recursive: true });
    }
  });

  test("a missing Chrome is reported when downloads are turned off", async () => {
    const cache = mkdtempSync(join(tmpdir(), "read-webpage-"));
    const own = await startServer({
      PUPPETEER_EXECUTABLE_PATH: undefined,
      PUPPETEER_CACHE_DIR: cache,
      PUPPETEER_SKIP_DOWNLOAD: "1",
    });
    try {
      const r = await own.read(`${site.base}/ok`);
      assert.equal(r.isError, true);
      assert.match(r.text, /Chrome did not start: Could not find Chrome/);
    } finally {
      await own.stop();
      rmSync(cache, { recursive: true });
    }
  });

  for (const [name, end] of [
    ["SIGKILL", (child) => child.kill("SIGKILL")],
    ["SIGHUP", (child) => child.kill("SIGHUP")],
    ["client disconnect", (child) => child.stdin.end()],
  ]) {
    test(`${name}: the server and Chrome do not stay behind`, async () => {
      const own = await startServer();
      try {
        await own.read(`${site.base}/ok`);
        const pids = [own.child.pid, ...descendants(own.child.pid)];
        assert.ok(pids.length > 1);
        end(own.child);
        const left = await waitUntilDead(pids, 8_000);
        left.forEach((pid) => process.kill(pid, "SIGKILL"));
        assert.deepEqual(left, []);
      } finally {
        await own.stop();
      }
    });
  }
});
