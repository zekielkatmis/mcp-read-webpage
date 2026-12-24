import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startServer, startSite } from "./helpers.mjs";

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

describe("bekleme ve yönlendirme", () => {
  test("geç gelen API içeriği beklenir", async () => {
    assert.match((await read("/late")).text, /LATE\\_CONTENT/);
  });
  test("zamanlayıcıyla gelen içerik beklenir", async () => {
    assert.match((await read("/timer")).text, /TIMER\\_CONTENT/);
  });
  test("sürekli istek atan sayfa okumayı uzatmaz", async () => {
    const r = await read("/poll");
    assert.match(r.text, /POLL\\_PAGE/);
    assert.ok(r.seconds < 8, `${r.seconds} sn`);
  });
  for (const path of ["/meta", "/jsnow", "/jsredir"]) {
    test(`${path} yönlendirmesi izlenir`, async () => {
      const { text } = await read(path);
      assert.match(text, /TARGET\\_CONTENT/);
      assert.match(text, new RegExp(`URL: ${site.base}/target`));
      assert.match(text, /HTTP durumu: 200/);
    });
  }
  test("alert ve confirm sayfayı kilitlemez", async () => {
    const early = await read("/alert");
    assert.match(early.text, /before[\s\S]*after/);
    assert.ok(early.seconds < 8, `${early.seconds} sn`);
    const late = await read("/latealert");
    assert.match(late.text, /LATE\\_ALERT\\_TEXT/);
    assert.ok(late.seconds < 8, `${late.seconds} sn`);
  });
});
