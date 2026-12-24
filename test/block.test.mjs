import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { blockReason } from "../dist/block.js";
import { startServer, startSite } from "./helpers.mjs";

const none = { vendors: [], captcha: false, fields: 0 };
const reason = (facts) => blockReason({ status: 200, title: "", text: "", textLength: 200, protection: none, ...facts });

// The facts are from reads of the named sites on 2026-12-24.
describe("block: pages that are a human check", () => {
  test("a check of a protection product names the product", () => {
    const cloudflare = { vendors: ["Cloudflare"], captcha: true, fields: 0 };
    assert.match(reason({ status: 403, title: "Just a moment...", textLength: 256, protection: cloudflare }), /human check.*\(Cloudflare\)\.$/);
    const perimeterX = { vendors: ["PerimeterX"], captcha: false, fields: 0 };
    assert.match(reason({ title: "Robot or human?", textLength: 208, protection: perimeterX }), /\(PerimeterX\)/);
    const dataDome = { vendors: ["DataDome"], captcha: false, fields: 0 };
    assert.match(reason({ status: 403, title: "g2.com", textLength: 0, protection: dataDome }), /\(DataDome\)/);
  });

  test("a check that a site wrote itself is found by its words", () => {
    assert.match(reason({ title: "Reddit - Prove your humanity", textLength: 238 }), /human check in place of the page\.$/);
    const duckDuckGo = "Unfortunately, bots use DuckDuckGo too.\n\nPlease complete the following challenge to confirm this search was made by a human.";
    assert.match(reason({ status: 202, title: "DuckDuckGo", text: duckDuckGo, textLength: 277 }), /human check/);
    assert.match(reason({ text: "Lütfen robot olmadığınızı doğrulayın." }), /human check/);
    assert.match(reason({ text: "Access Denied\n\nReference #18.2d351ab8.1557333295.a4e16ab" }), /\(Akamai\)/);
  });

  test("a page that is only a CAPTCHA is a check", () => {
    assert.match(reason({ title: "One more step", protection: { vendors: [], captcha: true, fields: 0 } }), /\(CAPTCHA\)/);
  });

  test("HTTP 429 is a refusal at any length", () => {
    assert.match(reason({ status: 429, textLength: 5_000 }), /too many requests/);
  });
});

describe("block: pages that are content", () => {
  test("a long page with the scripts of a protection product", () => {
    const medium = { vendors: ["Cloudflare"], captcha: true, fields: 2 };
    assert.equal(reason({ title: "Stories about Robotics", textLength: 25_287, protection: medium }), null);
  });

  test("a short form with a CAPTCHA", () => {
    assert.equal(reason({ title: "ReCAPTCHA demo", textLength: 90, protection: { vendors: [], captcha: true, fields: 3 } }), null);
    assert.equal(reason({ title: "Sign in to GitHub", textLength: 180, protection: { vendors: [], captcha: false, fields: 2 } }), null);
  });

  test("a short page, an empty page and an article about robots", () => {
    assert.equal(reason({ title: "Example Domain", text: "This domain is for use in documentation examples.", textLength: 126 }), null);
    assert.equal(reason({ title: "Newest 'puppeteer' Questions", textLength: 0 }), null);
    assert.equal(reason({ title: "Are you a robot?", text: "Are you a robot? An essay.", textLength: 4_000 }), null);
    assert.equal(reason({ status: 404, title: "Page not found", textLength: 60 }), null);
  });

  test("a PDF, a video and a text response are not checked", () => {
    assert.equal(reason({ text: "Prove you are human", textLength: -1 }), null);
  });
});

describe("block: through the tool", () => {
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

  test("a human check with HTTP 200 is an error that gives the reason", async () => {
    const r = await read("/check-words");
    assert.equal(r.isError, true);
    assert.match(
      r.text,
      /^# Prove your humanity\n\nURL: \S+\nHTTP status: 200\nBlocked: the site showed a human check in place of the page\. The text below is not the content of the page\.\n/
    );
    assert.match(r.text, /Complete the challenge below\.$/);
  });

  test("the reason names the product, the CAPTCHA or the refusal", async () => {
    const [cloudflare, captcha, tooMany] = await Promise.all(["/check-cloudflare", "/check-captcha", "/too-many"].map((path) => read(path)));
    assert.match(cloudflare.text, /HTTP status: 403\nBlocked: .*\(Cloudflare\)\./);
    assert.match(captcha.text, /HTTP status: 200\nBlocked: .*\(CAPTCHA\)\./);
    assert.match(tooMany.text, /HTTP status: 429\nBlocked: the site got too many requests/);
  });

  test("content with the same signs is not blocked", async () => {
    const paths = ["/content-cloudflare", "/sign-up", "/robot-article", "/login"];
    const results = await Promise.all(paths.map((path) => read(path)));
    results.forEach((r, index) => {
      assert.equal(r.isError, false, paths[index]);
      assert.doesNotMatch(r.text, /Blocked:/, paths[index]);
    });
  });

  test("find does not search a check page, and opens the page again after one", async () => {
    const first = await read("/check-once", { find: "robot" });
    assert.equal(first.isError, true);
    assert.match(first.text, /Blocked: .*\n(Warning: .*\n)*Warning: this is an error page, so find was not used\.\n\nPress and hold the button\.$/);

    const second = await read("/check-once", { find: "robot" });
    assert.equal(second.isError, false);
    assert.match(second.text, /1 part has the word: robot\./);
    assert.equal(site.requests.filter((path) => path === "/check-once").length, 2);
  });
});
