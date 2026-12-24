import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { parseCaptions, videoPageUrl } from "../dist/video.js";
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

const text = async (path) => (await mcp.read(site.base + path)).text;

describe("videos on a page", { concurrency: true }, () => {
  test("captions follow the page text, in the language of the page or English", async () => {
    const t = await text("/video");
    assert.match(t, /PAGE\\_TEXT[\s\S]*## Video captions: Demo \(en\)\n\n\[0:01\] First & second\n\n\[0:40\] After a pause$/);
    assert.doesNotMatch(t, /not spoken|no captions/);
  });

  test("videos without captions are reported", async () => {
    assert.match(await text("/video-none"), /Warning: 2 videos on this page have no captions/);
  });

  test("a silent background loop is not reported", async () => {
    assert.doesNotMatch(await text("/video-loop"), /Warning:.*video/);
  });

  test("a caption file that does not load is reported", async () => {
    assert.match(await text("/video-broken"), /Warning: the captions of 1 video on this page were not loaded/);
  });

  test("an embedded player becomes a link, other frames are left out", async () => {
    const t = await text("/video-embed");
    assert.ok(t.includes("[Embedded video: Robot test](https://www.youtube.com/embed/abcdefghijk)"));
    assert.doesNotMatch(t, /ads\.test/);
  });

  test("a bare count gets its label", async () => {
    const t = await text("/counts");
    assert.match(t, /18646 Likes\. Like/);
    assert.match(t, /\[Page 2\]\(http[^)]*\/p2\)/);
    assert.match(t, /Close(?! dialog)/);
  });
});

describe("YouTube watch page", { concurrency: true }, () => {
  test("returns facts, description and transcript without the rest", async () => {
    const t = await text("/watch?v=new");
    assert.match(t, /Channel: Test Channel\nLength: 1:02:03\nViews: 42/);
    assert.match(t, /DESCRIPTION_TEXT/);
    assert.match(t, /## Transcript \(en\)\n\n\[0:05\] First words same paragraph\n\n\[1:02:03\] Last words$/);
    assert.match(t, /Warning: the captions are automatic/);
    assert.match(t, /Warning: comments and recommended videos are left out/);
    assert.doesNotMatch(t, /RECOMMENDED/);
  });

  test("keeps the chapters, also those without speech", async () => {
    const t = await text("/watch?v=chapters");
    assert.match(t, /### Intro\n\n\[0:05\] Hello\n\n### Silent test\n\n### End\n\n\[0:20\] Bye$/);
    assert.doesNotMatch(t, /OTHER_PANEL/);
  });

  test("reads the older transcript layout", async () => {
    const t = await text("/watch?v=old");
    assert.match(t, /\[0:05\] Old layout words$/);
    assert.doesNotMatch(t, /captions are automatic/);
  });

  test("does not guess the language of a video with several", async () => {
    assert.match(await text("/watch?v=dubbed"), /## Transcript\n\n\[0:05\] Merhaba$/);
  });

  test("says that there are no captions or that the transcript did not open", async () => {
    assert.match(await text("/watch?v=none"), /Warning: this video has no captions/);
    assert.match(await text("/watch?v=silent"), /Warning: this video has captions, but YouTube did not show the transcript/);
  });

  test("gives the reason when the video does not play", async () => {
    assert.match(await text("/watch?v=gone"), /Warning: YouTube does not play this video here: Video unavailable/);
  });
});

test("YouTube addresses lead to the watch page, others do not change", () => {
  const watch = "https://www.youtube.com/watch?v=abcdefghijk";
  for (const url of [
    "https://youtu.be/abcdefghijk?t=5",
    "https://www.youtube.com/shorts/abcdefghijk",
    "https://www.youtube-nocookie.com/embed/abcdefghijk?rel=0",
    "https://m.youtube.com/watch?v=abcdefghijk&pp=x",
  ]) {
    assert.equal(videoPageUrl(url), watch);
  }
  for (const url of ["https://www.youtube.com/results?search_query=robot", "https://example.com/watch?v=abcdefghijk"]) {
    assert.equal(videoPageUrl(url), url);
  }
});

test("SRT captions are read", () => {
  assert.deepEqual(parseCaptions("1\r\n01:00:02,500 --> 01:00:04,000\r\n<i>Two</i>\r\nlines\r\n"), [
    { start: 3602.5, text: "Two lines" },
  ]);
});
