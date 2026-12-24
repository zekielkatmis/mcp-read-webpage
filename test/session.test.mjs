import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { sleep, startServer, startSite } from "./helpers.mjs";

let site;
let mcp;

before(async () => {
  site = await startSite();
  mcp = await startServer();
});
after(async () => {
  await mcp.stop();
  site.close();
});

const read = (path, args) => mcp.read(site.base + path, args);

describe("parçalı okuma", () => {
  async function readAll(path) {
    const parts = [];
    let start = 0;
    for (let i = 0; i < 20; i += 1) {
      const { text } = await read(path, { start_index: start });
      assert.ok(text.length < 41_000, `parça ${text.length} karakter`);
      const next = /\[Parça .* start_index=(\d+) verin\.\]$/.exec(text);
      parts.push(text.slice(text.indexOf("\n\n", text.indexOf("HTTP durumu")) + 2).replace(/\n\n\[Parça .*$/, ""));
      if (!next) return parts;
      start = Number(next[1]);
    }
    throw new Error("okuma bitmedi");
  }

  test("5.000 paragraf eksiksiz gelir ve sayfa bir kez açılır", async () => {
    const before = site.requests.filter((path) => path === "/long").length;
    const parts = await readAll("/long");
    const numbers = [...parts.join("\n").matchAll(/Paragraph number (\d+) text/g)].map((m) => Number(m[1]));
    assert.deepEqual(numbers, Array.from({ length: 5_000 }, (_, i) => i));
    assert.ok(parts.length > 1);
    assert.equal(site.requests.filter((path) => path === "/long").length - before, 1);
  });

  test("tek satırlık uzun metin takılmaz", async () => {
    const parts = await readAll("/oneline");
    assert.equal(parts.join("").match(/word/g).length, 30_000);
  });

  test("içerik dışındaki start_index açık mesaj verir", async () => {
    const r = await read("/ok", { start_index: 9_999 });
    assert.equal(r.isError, true);
    assert.match(r.text, /start_index sayfanın dışında/);
  });
});

describe("yalıtım", () => {
  test("çerez ve localStorage sonraki okumaya geçmez", async () => {
    await read("/set");
    assert.match((await read("/get")).text, /cookie= ls=null/);
  });

  test("popup okuma bitince kapanır", async () => {
    await read("/popup");
    await sleep(500);
    const count = site.requests.filter((path) => path === "/childping").length;
    await sleep(1_500);
    assert.equal(site.requests.filter((path) => path === "/childping").length, count);
  });

  test("20 paralel okumanın hepsi tamamlanır", async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => read("/slow")));
    assert.equal(results.filter((r) => /SLOW\\_OK/.test(r.text)).length, 20);
  });
});

describe("araç tanımı", () => {
  test("salt okunur olarak işaretlidir", async () => {
    const { result } = await mcp.request("tools/list", {});
    assert.equal(result.tools[0].annotations?.readOnlyHint, true);
    assert.deepEqual(result.tools[0].inputSchema.required, ["url"]);
  });
});
