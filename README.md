# readany-mcp

An MCP server with one tool: it opens a web page in headless Chrome and returns clean
Markdown. It also reads PDF files and video transcripts. It is made for AI agents.

Up to version 1.4.0 this project had the name `mcp-read-webpage`. See
[Changes from mcp-read-webpage](#changes-from-mcp-read-webpage).

- **It fits the context.** Long pages come in parts of 40,000 characters. The agent asks for
  the next part only if it needs it.
- **It finds one fact.** With `find`, only the parts of a long page that have your words come
  back.
- **It runs JavaScript.** Content that loads late, redirects and web components work.
- **It reads PDF files.** A PDF address returns the text, page by page.
- **It reads videos.** Captions come as text with time marks. A YouTube address returns the
  description and the transcript.
- **It reports what happened.** The result has the HTTP status and the final address. A 404
  page is an error, not content. So is a page that asks you to prove that you are human.
- **It runs on your machine.** It needs no API key and no account.

## Install

You need Node.js 22.12 or newer. The server is tested on macOS, Linux (Ubuntu) and Windows. On
Ubuntu, read [Linux](#linux) first.

### Claude Code

```bash
claude mcp add -s user readany -- npx -y readany-mcp
```

### Other clients

Add this to the MCP configuration of your client:

```json
{
  "mcpServers": {
    "readany": {
      "command": "npx",
      "args": ["-y", "readany-mcp"]
    }
  }
}
```

The server uses its own copy of Chrome. If npm did not download it during the install, the
first read downloads it. That read can take a minute. If your client stops waiting, call the
tool again.

### Linux

Ubuntu 23.10 and newer do not let a downloaded Chrome use its sandbox. The first read then
fails with `No usable sandbox`. Choose the fix for your system:

- **Desktop:** install [Google Chrome](https://www.google.com/chrome/) and tell the server to
  use it:

  ```bash
  claude mcp add -s user readany -e PUPPETEER_EXECUTABLE_PATH=/usr/bin/google-chrome -- npx -y readany-mcp
  ```

- **Container:** set `READANY_NO_SANDBOX=1`. This turns off a protection against harmful
  pages, so do not use it on a desktop.

## Tool

**readany**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `url` | string | Yes | Address of the page. Only http and https are allowed. |
| `start_index` | number | No | Character to start from. The default is 0. |
| `max_length` | number | No | Maximum characters in one part. The default is 40,000, or 10,000 with `find`. |
| `find` | string | No | Words to search for. Only the parts of the page that have them come back. |

Example result:

```text
# Example Domain

URL: https://example.com/
HTTP status: 200

This domain is for use in documentation examples without needing permission. ...
```

A long page ends with a line like this:

```text
[Part 0-38712 of 66820 characters. To read on, call again with start_index=38712.]
```

The next call reads from memory for 5 minutes and does not open the page again.

### Find

To get one fact from a long page, pass `find` with one or more words. This is the result for
`find: "edge 3 pro tl"` on a shop page of 19,000 characters:

```text
3 parts have all the words: edge, 3, pro, tl. To see more around a part, read from its start_index.

[start_index=350] under "roborock qrevo edge 3 pro"
[Roborock Edge 3 Pro Robot Vacuum - White | 4.0 | (34) | 68.000 TL | Add to cart](https://...)
```

- A part is a paragraph, a list item, a table row or a link. A table row comes with the header
  of its table.
- If no part has all the words, the parts with the most words come back. The result says so.
- Case and accents do not matter.
- A word matches at the start of a word: `pro` finds `Pro` and `products`, but not `improve`.
- A number matches a complete number: `3` does not find `13` or `36`.
- A word that is only in a link address does not count.
- A page that was read in the last 5 minutes is not opened again.

### What you get

- Tables and code blocks stay intact. Links become absolute.
- Images are not loaded. Only their alt text stays.
- Menus in `nav`, footers, scripts, iframes and hidden text are left out.
- If the page has one main part that holds most of the text, only that part is returned. The
  result says how much was left out.
- JSON, XML and plain text responses are returned unchanged.

### Videos

- **YouTube:** the result has the channel, date, length, description and transcript with its
  chapters. Watch, Shorts, `youtu.be` and embed addresses work. Comments and recommended videos are left out.
- **Other sites:** captions are read if the page has a `<video>` with a caption file.
- **Embedded players:** a YouTube or Vimeo player in a page becomes a link that the agent can
  open.
- **No captions:** the result says so. The tool does not listen to the sound or look at the
  picture.

Automatic captions often misspell product names. The result warns about them.

To research a topic, let the agent read
`https://www.youtube.com/results?search_query=your+words` first and then open the videos.

### Blocked pages

Some sites show a human check (CAPTCHA) in place of the page, often with HTTP status 200. The
result is then an error with a line like this:

```text
Blocked: the site showed a human check in place of the page (Cloudflare). The text below is not the content of the page.
```

- The tool finds the checks of Cloudflare, PerimeterX, DataDome, Imperva and Akamai, the words
  of checks that sites write themselves, pages that are only a CAPTCHA, and HTTP 429.
- A check page is short. A long page with the same scripts, or a form with a CAPTCHA, is
  content.
- The tool does not solve CAPTCHAs and does not use proxies. The agent must use another
  source.

### PDF files

- A PDF address returns the text with a heading for each page. `find` and `start_index` work
  as on a web page.
- Chrome downloads the file, so the request has the same cookies as the page.
- A scanned page has no text. The result says how many pages are empty. The tool does not
  read text in pictures.
- A table in a PDF comes as lines of text, not as a table.
- A PDF with a password and a PDF of more than 40 MB are not read. The error gives the reason.

### Limits

- Downloads other than PDF files are not read. The error gives the reason.
- Content inside an `iframe` is not read.
- Content that loads only when you scroll is missing.
- Text that an external stylesheet hides stays in the output, because stylesheets are not
  loaded.
- The tool cannot sign in to sites. Every read starts without cookies.

## Security

- The Chrome sandbox is on.
- `file:`, `view-source:` and `data:` addresses are rejected.
- Each read has its own browser context. Cookies do not carry over to the next read.
- Addresses on `localhost` and on your local network can be read. Do not run this server as a
  shared service.
- Web pages can contain instructions for the agent. The tool description tells the agent that
  the text does not come from the user, but this is not a full protection.

The server uses the stealth plugin of
[puppeteer-extra](https://github.com/berstend/puppeteer-extra). You are responsible for
following the terms of the sites that you read.

## Settings

Set these as environment variables.

| Variable | Description |
|----------|-------------|
| `PUPPETEER_EXECUTABLE_PATH` | Path of the Chrome to use. |
| `PUPPETEER_CACHE_DIR` | Folder for the downloaded Chrome. The default is `~/.cache/puppeteer`. |
| `PUPPETEER_SKIP_DOWNLOAD` | `1` turns the Chrome download off. |
| `READANY_IDLE_MS` | Chrome closes after this idle time. The default is 60000. |
| `READANY_DEADLINE_MS` | Time limit for one read. The default is 45000. |
| `READANY_NO_SANDBOX` | `1` turns the Chrome sandbox off. Use it only in a container that does not support the sandbox. |

At most 5 pages are open at the same time. Other reads wait in line. When the client
disconnects, the server and Chrome close.

## Changes from mcp-read-webpage

- The npm package is `readany-mcp`. Replace `mcp-read-webpage` in the configuration of your
  client.
- The tool has the name `readany`, not `read_webpage`. Update permission rules that name the
  tool.
- The settings start with `READANY_`, not `READ_WEBPAGE_`.

## Development

```bash
npm install
npm test
```

The tests serve their own pages on `127.0.0.1` and do not connect to other sites.

## License

[MIT](LICENSE)
