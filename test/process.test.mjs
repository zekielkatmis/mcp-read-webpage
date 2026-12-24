import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import puppeteer from "puppeteer";
import { descendants, isAlive, startServer, startSite, waitUntilDead } from "./helpers.mjs";

let site;

before(async () => {
  site = await startSite();
});
after(() => site.close());

// Her test kendi sunucusunu açar, bu yüzden birlikte çalışabilir.
describe("süreç yönetimi", { concurrency: true }, () => {
  test("yüklenmesi bitmeyen sayfanın gelen kısmı döner", async () => {
    const own = await startServer();
    try {
      const r = await own.read(`${site.base}/hang`);
      assert.equal(r.isError, false);
      assert.match(r.text, /HANG\\_TEXT/);
      assert.match(r.text, /Uyarı: sayfanın yüklenmesi bitmedi/);
    } finally {
      await own.stop();
    }
  });

  test("takılan sayfa süre sınırında durur ve sonraki okuma çalışır", async () => {
    const own = await startServer({ READ_WEBPAGE_DEADLINE_MS: "6000" });
    try {
      const stuck = await own.read(`${site.base}/loop`);
      assert.equal(stuck.isError, true);
      assert.ok(stuck.seconds < 12, `${stuck.seconds} sn`);
      assert.match((await own.read(`${site.base}/ok`)).text, /OK\\_CONTENT/);
    } finally {
      await own.stop();
    }
  });

  test("Chrome açılamazsa mesaj yol gösterir, sonraki açılıştan sonra boşta kapanma çalışır", async () => {
    const dir = mkdtempSync(join(tmpdir(), "read-webpage-"));
    const wrapper = join(dir, "chrome");
    const real = process.env.PUPPETEER_EXECUTABLE_PATH ?? puppeteer.executablePath();
    const own = await startServer({ PUPPETEER_EXECUTABLE_PATH: wrapper, READ_WEBPAGE_IDLE_MS: "1500" });
    try {
      const failed = await own.read(`${site.base}/ok`);
      assert.equal(failed.isError, true);
      assert.match(failed.text, /Chrome açılamadı[\s\S]*puppeteer browsers install chrome/);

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

  for (const [name, end] of [
    ["SIGKILL", (child) => child.kill("SIGKILL")],
    ["SIGHUP", (child) => child.kill("SIGHUP")],
    ["istemci kapanınca", (child) => child.stdin.end()],
  ]) {
    test(`${name}: sunucu ve Chrome geride kalmaz`, async () => {
      const own = await startServer();
      await own.read(`${site.base}/ok`);
      const pids = [own.child.pid, ...descendants(own.child.pid)];
      assert.ok(pids.length > 1);
      end(own.child);
      const left = await waitUntilDead(pids, 8_000);
      left.forEach((pid) => process.kill(pid, "SIGKILL"));
      assert.deepEqual(left, []);
    });
  }
});
