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

describe("address check", () => {
  for (const url of ["file:///etc/hosts", "view-source:file:///etc/hosts", "data:text/html,<p>x</p>", "javascript:1"]) {
    test(`${url} is rejected`, async () => {
      const r = await mcp.read(url);
      assert.equal(r.isError, true);
      assert.match(r.text, /Only http and https/);
      assert.doesNotMatch(r.text, /127\.0\.0\.1\s+localhost/);
    });
  }

  test("a redirect to file: leaks nothing", async () => {
    const r = await read("/redirfile");
    assert.equal(r.isError, true);
    assert.doesNotMatch(r.text, /localhost/);
  });

  test("a local address without a scheme opens over http", async () => {
    const r = await mcp.read(`${site.base.replace("http://", "")}/ok`);
    assert.equal(r.isError, false);
    assert.match(r.text, /OK\\_CONTENT/);
  });
});

describe("status and final address", () => {
  test("404 and 500 are returned as errors", async () => {
    const notFound = await read("/404");
    assert.equal(notFound.isError, true);
    assert.match(notFound.text, /HTTP status: 404/);
    assert.match(notFound.text, /Not found page/);
    const broken = await read("/500");
    assert.equal(broken.isError, true);
    assert.match(broken.text, /HTTP status: 500/);
  });

  test("a long error page is cut short", async () => {
    const r = await read("/404big");
    assert.ok(r.text.length < 10_000, `length ${r.text.length}`);
  });

  test("a redirect reports the final address", async () => {
    const r = await read("/redir");
    assert.match(r.text, new RegExp(`URL: ${site.base}/login`));
    assert.match(r.text, new RegExp(`Requested URL: ${site.base}/redir`));
    assert.match(r.text, /Warning: almost no text/);
  });

  test("download, image and empty responses give the reason", async () => {
    assert.match((await read("/zip")).text, /not a web page.*application\/zip/);
    assert.match((await read("/png")).text, /not a web page.*image\/png/);
    assert.match((await read("/204")).text, /not a web page.*HTTP 204/);
  });
});

describe("content", { concurrency: true }, () => {
  test("all articles are returned when there are several", async () => {
    const { text } = await read("/articles");
    for (const part of ["Body one", "Body two", "Body three"]) assert.match(text, new RegExp(part));
  });

  test("an empty main is skipped", async () => {
    assert.match((await read("/emptymain")).text, /SIBLING\\_TEXT/);
  });

  test("the whole page is returned when the heading is outside main", async () => {
    const { text } = await read("/product");
    assert.match(text, /PRODUCT\\_TITLE/);
    assert.match(text, /Price 499/);
  });

  test("a long side menu is left out and this is reported", async () => {
    const { text } = await read("/docs");
    assert.match(text, /DOC\\_TITLE/);
    assert.doesNotMatch(text, /SIDE\\_LINK/);
    assert.match(text, /Warning: only the <main> part is returned/);
  });

  test("hidden text is left out, collapsed sections and options are kept", async () => {
    const { text } = await read("/hidden");
    assert.match(text, /VISIBLE/);
    assert.match(text, /DETAILS\\_TEXT/);
    assert.match(text, /Size S \/ Size M/);
    assert.doesNotMatch(text, /_HIDDEN|DIALOG\\_CLOSED/);
  });

  test("text is returned when the whole body is hidden", async () => {
    const { text } = await read("/hiddenbody");
    assert.match(text, /REVEALED\\_LATER/);
    assert.match(text, /Warning: the page marks its text as hidden/);
  });

  test("shadow DOM is read", async () => {
    const { text } = await read("/shadow");
    assert.match(text, /SHADOW\\_TEXT/);
    assert.equal(text.match(/SLOTTED/g)?.length, 1);
    assert.ok(text.includes(`[L](${site.base}/rel/y)`));
  });

  test("links become absolute and image data is left out", async () => {
    const { text } = await read("/links");
    assert.ok(text.includes(`[Guide](${site.base}/docs/guide.html)`));
    assert.ok(text.includes(`[Abs](${site.base}/abs)`));
    assert.ok(text.includes(`[Paren](${site.base}/wiki/A_(b))`));
    assert.ok(text.includes(`[link](${site.base}/camp-42)`));
    assert.ok(text.includes(`[Brand Phone X | 4 | 449 TL](${site.base}/p/1)`), text.slice(-600));
    assert.doesNotMatch(text, /javascript:|#sec|base64/);
    assert.match(text, /Anchor/);
    assert.match(text, /\*\*Acme\*\* Official Seller Lamp/);
  });

  test("code blocks keep their lines and characters", async () => {
    const { text } = await read("/code");
    assert.ok(text.includes("```\ndef f(x):\n    return x*2\n# not a heading\n```"));
    assert.ok(text.includes("```\nbr1\nbr2\n```"));
    assert.ok(text.includes("```\ndiv1\ndiv2\n```"));
    assert.ok(text.includes("```js\na_b*c\n```"));
    assert.ok(text.includes("```\nclosed_1\nclosed_2\n```"), "code inside a closed details");
    assert.ok(text.includes("```\n1\tcell_a\n2\tcell_b\n```"), text.slice(-300));
  });

  test("a table becomes a Markdown table", async () => {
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

  test("JSON, XML and plain text are returned unchanged", async () => {
    assert.ok((await read("/json")).text.includes('```\n{"a_b":[1,2],"c*":"<b>x</b>"}\n```'));
    assert.ok((await read("/xml")).text.includes("```\n<rss><t_a>x</t_a></rss>\n```"));
    assert.ok((await read("/txt")).text.includes("````\ndef a_b():\n    ```x```\n````"));
  });
});
