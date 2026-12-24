import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { findMatches, renderMatches, searchWords } from "../dist/find.js";
import { startServer, startSite } from "./helpers.mjs";

const find = (content, query) => findMatches(content, searchWords(query)).matches;
const texts = (content, query) => find(content, query).map((match) => match.text);
const range = (count) => Array.from({ length: count }, (_, i) => i + 1);

describe("find: which words match", () => {
  test("case, accents and repeats do not matter", () => {
    assert.deepEqual(searchWords("  Battery  MAH battery "), ["battery", "mah"]);
    assert.deepEqual(texts("Giriş\n\nŞARJ İSTASYONU suyu ısıtır.\n\nSon", "sarj istasyonu isitir"), [
      "ŞARJ İSTASYONU suyu ısıtır.",
    ]);
  });

  test("a word matches at the start of a word, a number matches a complete number", () => {
    const content = ["Edge 3 Pro", "We improve 13 products", "Has 36 modes", "6400mAh cell", "X60 Max", "fiyatı 3,5 TL"].join("\n\n");
    assert.deepEqual(texts(content, "pro"), ["Edge 3 Pro", "We improve 13 products"]);
    assert.deepEqual(texts(content, "3"), ["Edge 3 Pro", "fiyatı 3,5 TL"]);
    assert.deepEqual(texts(content, "mah"), ["6400mAh cell"]);
    assert.deepEqual(texts(content, "60"), ["X60 Max"]);
    assert.deepEqual(texts(content, "fiyat tl"), ["fiyatı 3,5 TL"]);
    assert.deepEqual(texts("電池容量は6400です\n\n別の行", "容量"), ["電池容量は6400です"]);
  });

  test("a word that is only in a link address is not a match", () => {
    const content = "[Edge model](https://shop.example/pro-3)\n\n[Pro model](https://shop.example/edge)";
    assert.deepEqual(texts(content, "pro"), ["[Pro model](https://shop.example/edge)"]);
  });
});

describe("find: which parts come back", () => {
  test("the heading above is named, but its words do not count for the part", () => {
    const content = "# Robot\n\n## Battery\n\nCapacity is 6400 mAh.\n\n## Dock\n\nWater is 70 C.";
    const [match] = find(content, "capacity mah");
    assert.deepEqual([match.heading, match.text], ["Battery", "Capacity is 6400 mAh."]);
    assert.equal(content.slice(match.at).startsWith("Capacity"), true);
    // The heading of a search page repeats the query. It must not make every product a match.
    const shop = "# Results for edge 3 pro\n\nRobot S9 costs 100 TL\n\nRobot Q7 costs 90 TL";
    const found = findMatches(shop, searchWords("edge 3 pro tl"));
    assert.equal(found.covered, 3);
    assert.deepEqual(found.matches.map((match) => match.text), ["# Results for edge 3 pro\n\nRobot S9 costs 100 TL"]);
    assert.deepEqual(texts(`${shop}\n\nEdge 3 Pro costs 80 TL`, "edge 3 pro tl"), ["Edge 3 Pro costs 80 TL"]);
  });

  test("a heading that matches comes with the text below it", () => {
    const content = `# Robot\n\n## Specifications\n\n${"Weight 4 kg. ".repeat(80)}\n\n## Other\n\nText`;
    const [match, ...rest] = find(content, "specifications");
    assert.equal(rest.length, 0);
    assert.match(match.text, /^## Specifications\n\nWeight 4 kg\. .*…$/);
    assert.ok(match.text.length < 700, `${match.text.length} characters`);
  });

  test("if no part has all the words, the parts with the most words come back", () => {
    const content = "Edge 3 Pro vacuum\n\nEdge 3 Pro dock\n\nOther Pro model\n\nNothing here";
    const found = findMatches(content, searchWords("edge pro zebra"));
    assert.equal(found.covered, 2);
    assert.deepEqual(found.matches.map((match) => match.text), ["Edge 3 Pro vacuum", "Edge 3 Pro dock"]);
    assert.deepEqual(findMatches(content, ["zebra"]), { matches: [], covered: 0 });
  });

  test("a list item stays whole with its indented paragraphs", () => {
    const item = (name, price) => `*   [Delivery tomorrow](https://shop.example/${price})\n    \n    ## [${name}](https://shop.example/${price})\n    \n    Rating 4.1\n    \n    ${price} TL`;
    const content = ["# Results", item("Robot S9", 15), item("Robot Edge", 66), item("Robot Q7", 24)].join("\n\n");
    const [match, ...rest] = find(content, "edge tl");
    assert.equal(rest.length, 0);
    assert.equal(match.text, "*   [Delivery tomorrow](https://shop.example/66)\n    ## [Robot Edge](https://shop.example/66)\n    Rating 4.1\n    66 TL");
    assert.equal(content.slice(match.at).startsWith("*   [Delivery tomorrow](https://shop.example/66)"), true);
  });

  test("a large table gives only the rows, with the header", () => {
    const rows = range(100).map((n) => `| Model ${n}A | ${n}00 Pa suction, sold in black and white |`);
    const content = `## Models\n\n| Name | Suction |\n| --- | --- |\n${rows.join("\n")}`;
    const matches = find(content, "model 57a");
    assert.deepEqual(matches.map((match) => match.text), [rows[56]]);
    assert.equal(matches[0].tableHeader, "| Name | Suction |\n| --- | --- |");
    assert.equal(content.slice(matches[0].at).startsWith(rows[56]), true);
  });

  test("a long line of links gives only the links that match", () => {
    const links = range(80).map((n) => `[Product ${n}X costs ${n}9 TL](https://shop.example/p/${n})`);
    const matches = find(links.join(""), "product 42x");
    assert.deepEqual(matches.map((match) => match.text), [links[41]]);
    assert.equal(links.join("").slice(matches[0].at).startsWith(links[41]), true);
  });

  test("a long line without breaks gives the surroundings of the word", () => {
    const content = `${"lorem ipsum ".repeat(300)}NEEDLE ${"dolor sit ".repeat(300)}`;
    const [match, ...rest] = find(content, "needle");
    assert.equal(rest.length, 0);
    assert.ok(match.text.length < 700, `${match.text.length} characters`);
    assert.match(match.text, /^….*ipsum NEEDLE dolor.*…$/);
    assert.ok(content.indexOf("NEEDLE") - match.at <= 300);
  });

  test("a line of wrapped text comes with the lines around it", () => {
    const lines = range(60).map((n) => `this is line ${n}Z of a text that a PDF wrapped`);
    assert.deepEqual(texts(lines.join("\n"), "30z"), [lines.slice(27, 32).join("\n")]);
    // Lines 29 and 30 are next to each other, so their surroundings are one part.
    assert.deepEqual(texts(lines.join("\n"), "29z 30z"), [lines.slice(26, 32).join("\n")]);
    const items = range(60).map((n) => `*   item ${n}Z of a long list without empty lines`);
    assert.deepEqual(texts(items.join("\n"), "30z"), [items[29]]);
  });

  test("a code block with empty lines stays in one part", () => {
    assert.deepEqual(texts("Text\n\n```\nfirst\n\nsecond target\n```\n\nEnd", "first target"), [
      "```\nfirst\n\nsecond target\n```",
    ]);
    assert.deepEqual(texts("```a``` is short\n\nnext target", "target"), ["next target"]);
  });
});

describe("find: how the parts are written", () => {
  const content = range(40)
    .map((n) => `## Part ${n}\n\nrow ${n} has the word apple and ${"filler ".repeat(20)}`)
    .join("\n\n");
  const found = findMatches(content, ["apple"]);
  const render = (from, budget) => renderMatches(found, { words: ["apple"], from, budget, contentLength: content.length });

  test("the result stays in the limit and says how to get the rest", () => {
    const first = render(0, 1_000);
    assert.ok(first.length < 1_200, `${first.length} characters`);
    assert.match(first, /^40 parts have the word: apple\. Parts 1-4 follow\. To see more around a part, read from its start_index\./);
    assert.match(first, /\[start_index=\d+\] under "Part 1"\nrow 1 has/);
    const next = Number(/call again with the same find and start_index=(\d+)\.\]$/.exec(first)[1]);
    assert.match(render(next, 1_000), /^40 parts have the word: apple\. Parts 5-8 follow\./);
    const whole = render(0, 100_000);
    assert.match(whole, /^40 parts have the word: apple\. To see more/);
    assert.doesNotMatch(whole, /More parts follow/);
  });

  test("no match, no more matches and a part of the words are different answers", () => {
    const options = { words: ["pear", "plum"], from: 0, budget: 1_000, contentLength: 500 };
    assert.match(renderMatches({ matches: [], covered: 0 }, options), /^Not on this page: pear, plum\. The page has 500 characters\./);
    assert.match(render(content.length, 1_000), /^No more parts after position \d+\.$/);
    const some = findMatches("a pear tree\n\nan oak tree", ["pear", "plum"]);
    assert.match(renderMatches(some, options), /^No part has all the words: pear, plum\. 1 part has 1 of them\. To see/);
  });
});

describe("find: through the tool", () => {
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
  const opened = () => site.requests.filter((path) => path === "/long").length;

  test("one paragraph of 5,000 comes back and the page opens once", async () => {
    const r = await read("/long", { find: "number 4321" });
    assert.equal(r.isError, false);
    assert.match(r.text, /^# .*\n\nURL: \S+\nHTTP status: 200\n\n1 part has all the words: number, 4321\. To see/);
    assert.equal(r.text.match(/Paragraph number/g).length, 1);
    assert.ok(r.text.length < 500, `${r.text.length} characters`);

    const position = Number(/\[start_index=(\d+)\]/.exec(r.text)[1]);
    const around = await read("/long", { start_index: position, max_length: 1_000 });
    assert.match(around.text, /\n\nParagraph number 4321 text/);
    await read("/long", { find: "number 7" });
    assert.equal(opened(), 1);
  });

  test("all matches arrive in order, part by part", async () => {
    const numbers = [];
    let start = 0;
    for (let i = 0; i < 20 && start !== null; i += 1) {
      const { text } = await read("/long", { find: "paragraph", start_index: start, max_length: 40_000 });
      assert.ok(text.length < 41_000, `part has ${text.length} characters`);
      numbers.push(...[...text.matchAll(/Paragraph number (\d+) text/g)].map((m) => Number(m[1])));
      const next = /start_index=(\d+)\.\]$/.exec(text);
      start = next ? Number(next[1]) : null;
    }
    assert.equal(start, null);
    assert.deepEqual(numbers, Array.from({ length: 5_000 }, (_, i) => i));
  });

  test("no match is an answer, find without words is an error", async () => {
    const none = await read("/long", { find: "zebra" });
    assert.equal(none.isError, false);
    assert.match(none.text, /Not on this page: zebra\. The page has \d+ characters/);
    const empty = await read("/long", { find: "   " });
    assert.equal(empty.isError, true);
    assert.match(empty.text, /find has no words/);
  });

  test("an error page is shown as it is", async () => {
    const r = await read("/no-such-page", { find: "page" });
    assert.equal(r.isError, true);
    assert.match(r.text, /HTTP status: 404\n(Warning: .*\n)*Warning: this is an error page, so find was not used\.\n\nno such page$/);
  });
});
