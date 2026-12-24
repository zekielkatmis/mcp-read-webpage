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

describe("PDF", () => {
  test("returns the text page by page, with the title of the document", async () => {
    const r = await read("/doc.pdf");
    assert.equal(r.isError, false);
    assert.match(r.text, /^# Test Manual\n\nURL: \S+\/doc\.pdf\nHTTP status: 200\n\nPDF document, 2 pages\./);
    assert.match(r.text, /## Page 1\n\nFirst page line\nBattery capacity 6400 mAh\n\n## Page 2\n\nSecond page line$/);
  });

  test("the second request has the cookies and the identity of the first", async () => {
    const r = await read("/pdf-login");
    assert.match(r.text, /^# private\.pdf\n/);
    assert.match(r.text, new RegExp(`URL: ${site.base}/private\\.pdf\nRequested URL: ${site.base}/pdf-login`));
    assert.match(r.text, /Private text$/);
    const requests = site.headers.filter((request) => request.path === "/private.pdf");
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map((request) => request.cookie), ["session=1", "session=1"]);
    assert.equal(requests[1].userAgent, requests[0].userAgent);
  });

  test("a PDF that is sent as a download is read", async () => {
    assert.match((await read("/attachment")).text, /Attached text$/);
  });

  test("find works in a PDF and names the page", async () => {
    const r = await read("/doc.pdf", { find: "BATTERY mah" });
    assert.match(r.text, /\[start_index=\d+\] under "Page 1"\nFirst page line\nBattery capacity 6400 mAh$/);
    assert.doesNotMatch(r.text, /Second page/);
  });

  test("a scan gives a warning in place of an empty result", async () => {
    const scan = await read("/scan.pdf");
    assert.match(scan.text, /Warning: this PDF has no text; it is probably a scan/);
    assert.match(scan.text, /PDF document, 2 pages\.$/);
    assert.match((await read("/mixed.pdf")).text, /Warning: 1 of 2 pages has no text/);
  });

  test("a PDF that cannot be read gives the reason", async () => {
    for (const [path, reason] of [
      ["/locked.pdf", /The PDF needs a password/],
      ["/broken.pdf", /The PDF could not be read/],
      ["/html.pdf", /it is not a PDF/],
      ["/big.pdf", /larger than 40 MB/],
    ]) {
      const r = await read(path);
      assert.equal(r.isError, true, path);
      assert.match(r.text, reason);
    }
  });
});
