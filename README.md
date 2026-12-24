# mcp-read-webpage

An MCP server with one tool: it opens a web page in headless Chrome and returns clean
Markdown. It is made for AI agents.

- **It fits the context.** Long pages come in parts of 40,000 characters. The agent asks for
  the next part only if it needs it.
- **It runs JavaScript.** Content that loads late, redirects and web components work.
- **It reads videos.** Captions come as text with time marks. A YouTube address returns the
  description and the transcript.
- **It reports what happened.** The result has the HTTP status and the final address. A 404
  page is an error, not content.
- **It runs on your machine.** It needs no API key and no account.

## Install

You need Node.js 22.12 or newer. The server is tested on macOS, Linux (Ubuntu) and Windows. On
Ubuntu, read [Linux](#linux) first.

### Claude Code

```bash
claude mcp add -s user read-webpage -- npx -y mcp-read-webpage
```

### Other clients

Add this to the MCP configuration of your client:

```json
{
  "mcpServers": {
    "read-webpage": {
      "command": "npx",
      "args": ["-y", "mcp-read-webpage"]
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
  claude mcp add -s user read-webpage -e PUPPETEER_EXECUTABLE_PATH=/usr/bin/google-chrome -- npx -y mcp-read-webpage
  ```

- **Container:** set `READ_WEBPAGE_NO_SANDBOX=1`. This turns off a protection against harmful
  pages, so do not use it on a desktop.

## Tool

**read_webpage**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `url` | string | Yes | Address of the page. Only http and https are allowed. |
| `start_index` | number | No | Character to start from. The default is 0. |
| `max_length` | number | No | Maximum characters in one part. The default is 40,000. |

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

### Limits

- PDF files and downloads are not read. The error gives the reason.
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
| `READ_WEBPAGE_IDLE_MS` | Chrome closes after this idle time. The default is 60000. |
| `READ_WEBPAGE_DEADLINE_MS` | Time limit for one read. The default is 45000. |
| `READ_WEBPAGE_NO_SANDBOX` | `1` turns the Chrome sandbox off. Use it only in a container that does not support the sandbox. |

At most 5 pages are open at the same time. Other reads wait in line. When the client
disconnects, the server and Chrome close.

## Development

```bash
npm install
npm test
```

The tests serve their own pages on `127.0.0.1` and do not connect to other sites.

## License

[MIT](LICENSE)
