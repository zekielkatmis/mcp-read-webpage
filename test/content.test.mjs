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

describe("adres denetimi", () => {
  for (const url of ["file:///etc/hosts", "view-source:file:///etc/hosts", "data:text/html,<p>x</p>", "javascript:1"]) {
    test(`${url} reddedilir`, async () => {
      const r = await mcp.read(url);
      assert.equal(r.isError, true);
      assert.match(r.text, /Yalnız http ve https/);
      assert.doesNotMatch(r.text, /127\.0\.0\.1\s+localhost/);
    });
  }

  test("file: adresine yönlendirme içerik sızdırmaz", async () => {
    const r = await read("/redirfile");
    assert.equal(r.isError, true);
    assert.doesNotMatch(r.text, /localhost/);
  });

  test("şemasız yerel adres http ile açılır", async () => {
    const r = await mcp.read(`${site.base.replace("http://", "")}/ok`);
    assert.equal(r.isError, false);
    assert.match(r.text, /OK\\_CONTENT/);
  });
});

describe("durum ve son adres", () => {
  test("404 ve 500 hata olarak döner", async () => {
    const notFound = await read("/404");
    assert.equal(notFound.isError, true);
    assert.match(notFound.text, /HTTP durumu: 404/);
    assert.match(notFound.text, /Not found page/);
    const broken = await read("/500");
    assert.equal(broken.isError, true);
    assert.match(broken.text, /HTTP durumu: 500/);
  });

  test("uzun hata sayfası kısa kesilir", async () => {
    const r = await read("/404big");
    assert.ok(r.text.length < 10_000, `uzunluk ${r.text.length}`);
  });

  test("yönlendirmede son adres yazılır", async () => {
    const r = await read("/redir");
    assert.match(r.text, new RegExp(`URL: ${site.base}/login`));
    assert.match(r.text, new RegExp(`İstenen adres: ${site.base}/redir`));
    assert.match(r.text, /Uyarı: neredeyse hiç metin yok/);
  });

  test("PDF, görsel ve boş yanıt nedeni söyler", async () => {
    assert.match((await read("/pdf")).text, /web sayfası değil.*application\/pdf/);
    assert.match((await read("/png")).text, /web sayfası değil.*image\/png/);
    assert.match((await read("/204")).text, /web sayfası değil.*HTTP 204/);
  });
});

describe("içerik", { concurrency: true }, () => {
  test("birden çok article varsa hepsi gelir", async () => {
    const { text } = await read("/articles");
    for (const part of ["Body one", "Body two", "Body three"]) assert.match(text, new RegExp(part));
  });

  test("boş main atlanır", async () => {
    assert.match((await read("/emptymain")).text, /SIBLING\\_TEXT/);
  });

  test("başlık main dışındaysa sayfanın tamamı gelir", async () => {
    const { text } = await read("/product");
    assert.match(text, /PRODUCT\\_TITLE/);
    assert.match(text, /Price 499/);
  });

  test("uzun kenar menüsü alınmaz ve bu yazılır", async () => {
    const { text } = await read("/docs");
    assert.match(text, /DOC\\_TITLE/);
    assert.doesNotMatch(text, /SIDE\\_LINK/);
    assert.match(text, /Uyarı: yalnız <main> bölümü alındı/);
  });

  test("gizli metin gelmez, açılır bölüm ve seçenekler gelir", async () => {
    const { text } = await read("/hidden");
    assert.match(text, /VISIBLE/);
    assert.match(text, /DETAILS\\_TEXT/);
    assert.match(text, /Size S \/ Size M/);
    assert.doesNotMatch(text, /_HIDDEN|DIALOG\\_CLOSED/);
  });

  test("gövdenin tamamı gizliyse metin yine gelir", async () => {
    const { text } = await read("/hiddenbody");
    assert.match(text, /REVEALED\\_LATER/);
    assert.match(text, /Uyarı: sayfa, metnini gizli olarak işaretlemiş/);
  });

  test("shadow DOM okunur", async () => {
    const { text } = await read("/shadow");
    assert.match(text, /SHADOW\\_TEXT/);
    assert.equal(text.match(/SLOTTED/g)?.length, 1);
    assert.ok(text.includes(`[L](${site.base}/rel/y)`));
  });

  test("bağlantılar tam adrese çevrilir, görsel verisi gelmez", async () => {
    const { text } = await read("/links");
    assert.ok(text.includes(`[Guide](${site.base}/docs/guide.html)`));
    assert.ok(text.includes(`[Abs](${site.base}/abs)`));
    assert.ok(text.includes(`[Paren](${site.base}/wiki/A_(b))`));
    assert.ok(text.includes(`[link](${site.base}/camp-42)`));
    assert.ok(text.includes(`[Brand Phone X | 4 | 449 TL](${site.base}/p/1)`), text.slice(-600));
    assert.doesNotMatch(text, /javascript:|#sec|base64/);
    assert.match(text, /Anchor/);
  });

  test("kod blokları satırlarını ve karakterlerini korur", async () => {
    const { text } = await read("/code");
    assert.ok(text.includes("```\ndef f(x):\n    return x*2\n# not a heading\n```"));
    assert.ok(text.includes("```\nbr1\nbr2\n```"));
    assert.ok(text.includes("```\ndiv1\ndiv2\n```"));
    assert.ok(text.includes("```js\na_b*c\n```"));
    assert.ok(text.includes("```\nclosed_1\nclosed_2\n```"), "kapalı details içindeki kod");
    assert.ok(text.includes("```\n1\tcell_a\n2\tcell_b\n```"), text.slice(-300));
  });

  test("tablo Markdown tablosu olur", async () => {
    const { text } = await read("/table");
    const expected = [
      "| Plan | Price | Seats |",
      "| --- | --- | --- |",
      "| Free | 0 | 1 |",
      "| Pro | 20 | 5 \\| 6 |",
      "| Pro | Custom |  |",
    ].join("\n");
    assert.ok(text.includes(expected), text.slice(-500));
    assert.match(text, /LAYOUT\\_A/);
    assert.ok(text.includes("| in1 | in2 |"));
  });

  test("JSON, XML ve düz metin değişmeden gelir", async () => {
    assert.ok((await read("/json")).text.includes('```\n{"a_b":[1,2],"c*":"<b>x</b>"}\n```'));
    assert.ok((await read("/xml")).text.includes("```\n<rss><t_a>x</t_a></rss>\n```"));
    assert.ok((await read("/txt")).text.includes("````\ndef a_b():\n    ```x```\n````"));
  });
});
