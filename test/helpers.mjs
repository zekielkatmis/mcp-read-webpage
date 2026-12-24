import { execFile, spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// To test another build, set READANY_TEST_SERVER to its path.
const SERVER =
  process.env.READANY_TEST_SERVER ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts the MCP server over stdio and returns a small client. */
export async function startServer(env = {}) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const pending = new Map();
  let buffer = "";
  let nextId = 0;
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = (method, params) =>
    new Promise((resolve) => {
      nextId += 1;
      pending.set(nextId, resolve);
      send({ id: nextId, method, params });
    });

  await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  send({ method: "notifications/initialized" });

  return {
    child,
    request,
    async read(url, args = {}) {
      const started = Date.now();
      const reply = await request("tools/call", { name: "readany", arguments: { url, ...args } });
      return {
        text: reply.result?.content?.[0]?.text ?? JSON.stringify(reply.error),
        isError: !!reply.result?.isError || !!reply.error,
        seconds: (Date.now() - started) / 1000,
      };
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
    },
  };
}

/**
 * Returns the ids of all processes below the given process.
 * Does not block: tests that run at the same time measure durations in this process, and the
 * list of processes takes seconds on Windows.
 */
export async function descendants(rootPid) {
  const [command, args] =
    process.platform === "win32"
      ? ["powershell", ["-NoProfile", "-Command", 'Get-CimInstance Win32_Process | % { "$($_.ProcessId) $($_.ParentProcessId)" }']]
      : ["ps", ["-axo", "pid=,ppid="]];
  const { stdout } = await promisify(execFile)(command, args);
  const rows = stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const found = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const [pid, ppid] of rows) {
      if (ppid === parent) {
        found.push(pid);
        queue.push(pid);
      }
    }
  }
  return found;
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitUntilDead(pids, ms) {
  const giveUpAt = Date.now() + ms;
  while (pids.some(isAlive) && Date.now() < giveUpAt) await sleep(100);
  return pids.filter(isAlive);
}

const prose = (count) => `<p>${"lorem ipsum dolor sit amet ".repeat(count)}</p>`;

const track = (src, extra = "") => `<track kind="subtitles" srclang="en" src="${src}"${extra}>`;

/** Imitates a YouTube watch page. The transcript opens with a button and arrives late. */
const watchPage = ({ status = "OK", reason, tracks = [], rows = "" }) =>
  `<title>Robot review</title><h1>Robot review</h1><p>RECOMMENDED_NOISE</p>
  <script>window.ytInitialPlayerResponse=${JSON.stringify({
    playabilityStatus: { status, reason },
    videoDetails: status === "OK" ? { title: "Robot review", author: "Test Channel", lengthSeconds: "3723", viewCount: "42", shortDescription: "DESCRIPTION_TEXT" } : undefined,
    captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } },
  })}</script>
  <aside><timeline-chapter-view-model>OTHER_PANEL</timeline-chapter-view-model></aside>
  <ytd-video-description-transcript-section-renderer><button>x</button></ytd-video-description-transcript-section-renderer><div id="rows"></div>
  <script>document.querySelector("button").onclick=()=>setTimeout(()=>{rows.innerHTML=${JSON.stringify(rows)}},700)</script>`;
const chapter = (title, lines = "") =>
  `<section><timeline-chapter-view-model><h3>${title}</h3></timeline-chapter-view-model><div>${lines}</div></section>`;
const newRow = (time, text) =>
  `<transcript-segment-view-model><div>${time}</div><div>5 seconds</div><span role="text">${text}</span></transcript-segment-view-model>`;
const oldRow = (time, text) =>
  `<ytd-transcript-segment-renderer><div><div class="segment-timestamp">${time}</div><yt-formatted-string class="segment-text">${text}</yt-formatted-string></div></ytd-transcript-segment-renderer>`;

const PAGES = {
  "/video": `<p>PAGE_TEXT</p><video controls aria-label="Demo">${track("/de.vtt").replace('"en"', '"de"')}${track("/en.vtt")}</video>`,
  "/video-none": "<p>PAGE_TEXT</p><video controls></video><video controls></video>",
  "/video-loop": "<p>PAGE_TEXT</p><video autoplay muted loop></video>",
  "/video-broken": `<p>PAGE_TEXT</p><video controls>${track("/missing.vtt")}</video>`,
  "/video-embed":
    '<p>PAGE_TEXT</p><iframe title="Robot test" data-src="https://www.youtube.com/embed/abcdefghijk?rel=0"></iframe><iframe data-src="https://ads.test/x"></iframe>',
  "/counts":
    '<p>POST_TEXT</p><button aria-label="18646 Likes. Like">18K</button><a href="/p2" aria-label="Page 2">2</a><button aria-label="Close dialog 1">Close</button>',
  "/ok": "<title>OK</title><p>OK_CONTENT</p>",
  "/target": `<title>Target</title><p>TARGET_CONTENT</p>${prose(5)}`,
  "/login": "<title>Login</title><p>Please sign in</p>",

  "/articles":
    "<article><h2>Post one</h2><p>Body one</p></article>" +
    "<article><h2>Post two</h2><p>Body two</p></article>" +
    "<article><h2>Post three</h2><p>Body three</p></article>",
  "/emptymain": `<main id="app"></main><div>SIBLING_TEXT ${prose(5)}</div>`,
  "/product": `<h1>PRODUCT_TITLE</h1><div>Price 499</div><main>${prose(25)}</main>`,
  "/docs": `<aside>${'<a href="/x">SIDE_LINK</a> '.repeat(300)}</aside><main><h1>DOC_TITLE</h1>${prose(60)}</main>`,

  "/hidden":
    `<style>.h{display:none}</style><p>VISIBLE</p>${prose(5)}<p style="display:none">INLINE_HIDDEN</p>` +
    '<p class="h">CLASS_HIDDEN</p><p hidden>ATTR_HIDDEN</p><dialog>DIALOG_CLOSED</dialog>' +
    '<p style="visibility:hidden">VIS_HIDDEN</p><details><summary>S</summary>DETAILS_TEXT</details>' +
    "<select><option>Size S</option><option>Size M</option></select>",
  "/hiddenbody": `<style>body{display:none}</style><p>REVEALED_LATER</p>${prose(5)}`,
  "/shadow":
    `${prose(5)}<x-a><span>SLOTTED</span></x-a><script>customElements.define("x-a",class extends HTMLElement{` +
    'constructor(){super();this.attachShadow({mode:"open"}).innerHTML="<p>SHADOW_TEXT <a href=rel/y>L</a></p><slot></slot>"}})</script>',

  "/links":
    `<base href="/docs/">${prose(5)}<p><a href="guide.html">Guide</a> <a href="/abs">Abs</a> ` +
    '<a href="/wiki/A_(b)">Paren</a> <a href="#sec">Anchor</a> <a href="javascript:void(0)">Script</a></p>' +
    '<a href="/camp-42"><img src="/a.png" alt=""></a>' +
    `<a href="/p/1"><div><img src="data:image/png;base64,${"A".repeat(100_000)}" alt="Phone X"></div>` +
    "<h3>Brand Phone X</h3><div>4</div><div>449 TL</div></a>" +
    '<p><b>Acme</b><img src="/badge.png" alt="Official Seller">Lamp</p>',
  "/code":
    `${prose(5)}<pre>def f(x):\n    return x*2\n# not a heading</pre><pre>br1<br>br2</pre>` +
    '<pre><div>div1</div><div>div2</div></pre><pre><code class="language-js">a_b*c</code></pre>' +
    "<details><summary>More</summary><pre>closed_1\nclosed_2</pre></details>" +
    "<pre><table><tr><td>1</td><td>cell_a</td></tr><tr><td>2</td><td>cell_b</td></tr></table></pre>",
  "/table":
    `${prose(5)}<table><thead><tr><th>Plan</th><th>Price</th><th>Seats</th></tr></thead>` +
    '<tbody><tr><td>Free</td><td>0</td><td>1</td></tr><tr><td rowspan="2">Pro</td><td>20</td><td>5 | 6</td></tr>' +
    '<tr><td colspan="2">Custom</td></tr></tbody></table>' +
    "<table><tr><td>LAYOUT_A<table><tr><td>in1</td><td>in2</td></tr></table></td></tr></table>",

  "/late": '<p id="o">Loading...</p><script>fetch("/slowdata").then(r=>r.text()).then(t=>o.textContent=t)</script>',
  "/timer": '<p id="o">Loading...</p><script>setTimeout(()=>o.textContent="TIMER_CONTENT",1200)</script>',
  "/poll": '<p>POLL_PAGE</p><script>setInterval(()=>fetch("/ok"),200)</script>',
  "/meta": '<meta http-equiv="refresh" content="2;url=/target"><p>Redirecting...</p>',
  "/jsnow": '<script>location.href="/target"</script><p>wait</p>',
  "/jsredir": '<p>wait</p><script>setTimeout(()=>location.href="/target",1000)</script>',
  // These pages leave before the read takes the text, for an address that is slow.
  "/jsslow": '<p>wait</p><script>setTimeout(()=>location.href="/slowtarget",800)</script>',
  "/jsstream": '<p>wait</p><script>setTimeout(()=>location.href="/streamtarget",800)</script>',
  "/jsdead": '<p>DEAD_END_PAGE</p><script>setTimeout(()=>location.href="/never",800)</script>',
  // This page leaves at the moment when the read takes the text: the read asks for the title.
  "/jsleave":
    '<p>wait</p><script>Object.defineProperty(document,"title",{get(){setTimeout(()=>location.href="/target",0);return "Leaving"}})</script>',

  "/alert": "<p>before</p><script>alert(1)</script><p>after</p>",
  "/latealert": "<p>LATE_ALERT_TEXT</p><script>setTimeout(()=>confirm(1),300)</script>",
  "/loop": "<p>loop</p><script>setTimeout(()=>{for(;;){}},300)</script>",

  "/set": '<script>document.cookie="sid=SECRET;path=/";localStorage.k="LS"</script><p>set</p>',
  "/get": '<p id="o"></p><script>o.textContent="cookie="+document.cookie+" ls="+localStorage.getItem("k")</script>',
  "/popup": '<p>popup</p><script>window.open("/child")</script>',
  "/child": '<script>setInterval(()=>fetch("/childping"),200)</script>',

  "/long": Array.from({ length: 5_000 }, (_, i) => `<p>Paragraph number ${i} text</p>`).join(""),
  "/oneline": `<p>${"word ".repeat(30_000)}</p>`,
};

const WATCH_PAGES = {
  new: watchPage({
    tracks: [{ languageCode: "en", kind: "asr" }],
    rows: newRow("0:05", "First words") + newRow("0:20", "same paragraph") + newRow("1:02:03", "Last words"),
  }),
  chapters: watchPage({
    tracks: [{ languageCode: "en" }],
    rows: chapter("Intro", newRow("0:05", "Hello")) + chapter("Silent test") + chapter("End", newRow("0:20", "Bye")),
  }),
  old: watchPage({ tracks: [{ languageCode: "en" }], rows: oldRow("0:05", "Old layout words") }),
  dubbed: watchPage({
    tracks: [{ languageCode: "en", kind: "asr" }, { languageCode: "tr", kind: "asr" }],
    rows: newRow("0:05", "Merhaba"),
  }),
  none: watchPage({}),
  silent: watchPage({ tracks: [{ languageCode: "en" }] }),
  gone: watchPage({ status: "ERROR", reason: "Video unavailable" }),
};

const CAPTIONS = `WEBVTT

NOTE not spoken

1
00:00:01.000 --> 00:00:03.000 align:start
<v Anna>First &amp; second

00:03.500 --> 00:05.000
First &amp; second

00:40.000 --> 00:42.000
After a pause
`;

/** Serves the test pages on 127.0.0.1 and records the requests. */
/** Builds a small PDF. Each page is a list of text lines. A page without lines has no text. */
export function pdfFile(pages, { title = "", locked = false } = {}) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  pages.forEach((lines, i) => {
    const stream = lines.length ? `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map((line) => `(${line}) Tj T*`).join(" ")} ET` : "";
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
    );
  });
  let trailer = `/Size ${objects.length + 1} /Root 1 0 R`;
  if (title) trailer += ` /Info ${objects.push(`<< /Title (${title}) >>`)} 0 R`;
  if (locked) {
    // The password values are not valid for any password, so the file cannot be opened.
    const value = "<" + "5a".repeat(32) + ">";
    const id = "<" + "0123456789abcdef".repeat(2) + ">";
    trailer += ` /Encrypt ${objects.push(`<< /Filter /Standard /V 1 /R 2 /O ${value} /U ${value} /P -44 >>`)} 0 R /ID [${id} ${id}]`;
  }
  trailer = trailer.replace(/\/Size \d+/, `/Size ${objects.length + 1}`);

  let file = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const offset = file.length;
    file += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  file += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  file += `trailer\n<< ${trailer} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(file, "latin1");
}

const PDF = { "content-type": "application/pdf" };

export async function startSite() {
  const requests = [];
  const headers = [];
  const server = http.createServer((req, res) => {
    const path = req.url.split("?")[0];
    requests.push(path);
    headers.push({ path, userAgent: req.headers["user-agent"], cookie: req.headers.cookie ?? "" });
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
      res.end(body);
    };
    switch (path) {
      case "/404":
        return send(404, "<title>nf</title><p>Not found page</p>");
      case "/404big":
        return send(404, prose(3_000));
      case "/500":
        return send(500, "");
      case "/204":
        return send(204, "");
      case "/redir":
        return send(302, "", { location: "/login" });
      case "/redirfile":
        return send(302, "", { location: "file:///etc/hosts" });
      case "/watch":
        return send(200, WATCH_PAGES[new URL(req.url, "http://x").searchParams.get("v")]);
      case "/en.vtt":
        return send(200, CAPTIONS, { "content-type": "text/vtt" });
      case "/json":
        return send(200, '{"a_b":[1,2],"c*":"<b>x</b>"}', { "content-type": "application/json" });
      case "/xml":
        return send(200, "<rss><t_a>x</t_a></rss>", { "content-type": "application/xml" });
      case "/txt":
        return send(200, "def a_b():\n    ```x```", { "content-type": "text/plain" });
      case "/doc.pdf":
        return send(
          200,
          pdfFile([["First page line", "Battery capacity 6400 mAh"], ["Second page line"]], { title: "Test Manual" }),
          PDF
        );
      case "/pdf-login":
        res.writeHead(302, { location: "/private.pdf", "set-cookie": "session=1; Path=/; SameSite=Lax" });
        return res.end();
      case "/private.pdf":
        return /session=1/.test(req.headers.cookie ?? "")
          ? send(200, pdfFile([["Private text"]]), PDF)
          : send(403, "no cookie");
      case "/scan.pdf":
        return send(200, pdfFile([[], []]), PDF);
      case "/mixed.pdf":
        return send(200, pdfFile([["Text page"], []]), PDF);
      case "/locked.pdf":
        return send(200, pdfFile([["Secret"]], { locked: true }), PDF);
      case "/broken.pdf":
        return send(200, "%PDF-1.4", PDF);
      case "/html.pdf":
        return send(200, "<p>this is HTML</p>", PDF);
      case "/attachment":
        return send(200, pdfFile([["Attached text"]]), {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="manual.pdf"',
        });
      case "/big.pdf":
        res.writeHead(200, { ...PDF, "content-length": 60 * 1024 * 1024 });
        res.write("%PDF-1.4\n");
        return undefined;
      case "/zip":
        return send(200, "PK", { "content-type": "application/zip" });
      case "/check-words":
        return send(200, "<title>Prove your humanity</title><h1>Prove your humanity</h1><p>Complete the challenge below.</p>");
      case "/check-cloudflare":
        return send(403, "<title>Just a moment...</title><script>window._cf_chl_opt = {};</script><p>One moment.</p>");
      case "/check-captcha":
        return send(
          200,
          '<title>One more step</title><p>Please wait.</p><div class="g-recaptcha"></div><textarea name="g-recaptcha-response"></textarea>'
        );
      case "/too-many":
        return send(429, "<p>Slow down.</p>");
      // The pages below have the same signs as a human check, but they are content.
      case "/content-cloudflare":
        return send(200, `<title>Story</title><script>window._cf_chl_opt = {};</script>${prose(60)}`);
      case "/sign-up":
        return send(
          200,
          '<title>Sign up</title><form><input name="email"><div class="g-recaptcha"></div><textarea name="g-recaptcha-response"></textarea></form>'
        );
      case "/robot-article":
        return send(200, `<title>Are you a robot?</title><h1>Are you a robot?</h1>${prose(60)}`);
      case "/check-once":
        return requests.filter((seen) => seen === path).length === 1
          ? send(200, "<title>Robot or human?</title><p>Press and hold the button.</p>")
          : send(200, `<title>Shop</title><h1>Robot vacuum</h1>${prose(60)}`);
      case "/png":
        return send(200, "x", { "content-type": "image/png" });
      case "/slowdata":
        return setTimeout(() => send(200, "LATE_CONTENT"), 2_500);
      case "/slow":
        return setTimeout(() => send(200, "<p>SLOW_OK</p>"), 1_000);
      case "/slowtarget":
        return setTimeout(() => send(200, PAGES["/target"]), 1_500);
      case "/streamtarget":
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.write("<title>Target</title>");
        return setTimeout(() => res.end(`<p>TARGET_CONTENT</p>${prose(5)}`), 1_500);
      case "/never":
        return undefined;
      case "/hang":
        res.writeHead(200, { "content-type": "text/html" });
        res.write(`<p>HANG_TEXT</p>${prose(50)}`);
        return undefined;
      default:
        return send(PAGES[path] === undefined ? 404 : 200, PAGES[path] ?? "no such page");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    requests,
    headers,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
