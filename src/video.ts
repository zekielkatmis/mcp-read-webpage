import type { Page } from "puppeteer";

// One time mark per this many seconds. More marks only cost context.
const PARAGRAPH_S = 30;

// Captions are read from this many videos on one page.
const MAX_VIDEOS = 5;

const TRANSCRIPT_WAIT_MS = 6_000;
const POLL_MS = 300;

interface Cue {
  start: number;
  text: string;
  /** True for the title of a chapter, which has no time of its own. */
  chapter?: boolean;
}

interface TranscriptState {
  opened: boolean;
  rows: Array<{ time: string; text: string; chapter: boolean }>;
}

export interface VideoResult {
  /** Markdown with the captions. Empty if there are none. */
  markdown: string;
  /** True if the page is about one video and the Markdown replaces its content. */
  replacesPage: boolean;
  warnings: string[];
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Turns the other YouTube addresses of a video into its watch page, which has the transcript. */
export function videoPageUrl(url: string): string {
  const { hostname, pathname, searchParams } = new URL(url);
  const host = hostname.replace(/^(www|m)\./, "");
  const id =
    host === "youtu.be"
      ? /^\/([\w-]{11})\/?$/.exec(pathname)?.[1]
      : host === "youtube.com" || host === "youtube-nocookie.com"
        ? (/^\/(?:shorts|embed|live)\/([\w-]{11})\/?$/.exec(pathname)?.[1] ??
          (pathname === "/watch" ? searchParams.get("v") : null))
        : null;
  return id ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}` : url;
}

function clock(seconds: number): string {
  const s = Math.floor(seconds);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(s % 60)}` : `${minutes}:${pad(s % 60)}`;
}

function seconds(text: string): number {
  return text.split(":").reduce((sum, part) => sum * 60 + Number(part.replace(",", ".")), 0);
}

/** Joins short captions into paragraphs that start with a time mark. */
function paragraphs(cues: Cue[]): string {
  const out: string[] = [];
  let startedAt: number | null = null;
  let last = "";
  for (const cue of cues) {
    if (!cue.text || cue.text === last) continue;
    last = cue.text;
    if (cue.chapter) {
      out.push(`### ${cue.text}`);
      startedAt = null;
    } else if (startedAt !== null && cue.start - startedAt < PARAGRAPH_S) {
      out[out.length - 1] += ` ${cue.text}`;
    } else {
      out.push(`[${clock(cue.start)}] ${cue.text}`);
      startedAt = cue.start;
    }
  }
  return out.join("\n\n");
}

/** Reads WebVTT and SRT files. */
export function parseCaptions(file: string): Cue[] {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", nbsp: " ", lrm: "", rlm: "" };
  const cues: Cue[] = [];
  for (const block of file.replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const at = lines.findIndex((line) => line.includes("-->"));
    const start = /^\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->/.exec(lines[at] ?? "")?.[1];
    if (!start) continue;
    const text = lines
      .slice(at + 1)
      .join(" ")
      .replace(/<[^>]*>/g, "")
      .replace(/&(amp|lt|gt|nbsp|lrm|rlm);/g, (_all, name: string) => entities[name])
      .replace(/\s+/g, " ")
      .trim();
    cues.push({ start: seconds(start), text });
  }
  return cues;
}

/** Runs inside a YouTube watch page. Returns null on every other page. */
function youtubeDetails() {
  if (location.pathname !== "/watch") return null;
  const data = (window as unknown as { ytInitialPlayerResponse?: any }).ytInitialPlayerResponse;
  if (!data?.videoDetails && !data?.playabilityStatus) return null;
  const details = data.videoDetails ?? {};
  const captions = data.captions?.playerCaptionsTracklistRenderer;
  const tracks: Array<{ languageCode?: string; kind?: string }> = captions?.captionTracks ?? [];
  const languages = new Set(tracks.map((track) => track.languageCode ?? ""));
  return {
    title: String(details.title ?? ""),
    channel: String(details.author ?? ""),
    published: String(data.microformat?.playerMicroformatRenderer?.publishDate ?? "").slice(0, 10),
    length: Number(details.lengthSeconds ?? 0),
    views: String(details.viewCount ?? ""),
    description: String(details.shortDescription ?? "").trim(),
    problem:
      data.playabilityStatus?.status && data.playabilityStatus.status !== "OK"
        ? String(data.playabilityStatus.reason ?? data.playabilityStatus.status)
        : "",
    hasCaptions: tracks.length > 0,
    automatic: tracks.length > 0 && tracks.every((track) => track.kind === "asr"),
    // With dubbed audio, YouTube does not say which language the transcript has.
    language: languages.size === 1 ? [...languages][0] : "",
  };
}

/** Runs inside a YouTube watch page. Opens the transcript once and returns the rows that are there. */
function youtubeTranscript(open: boolean): TranscriptState {
  const button = open
    ? document.querySelector<HTMLElement>("ytd-video-description-transcript-section-renderer button")
    : null;
  button?.click();
  const squash = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();
  // YouTube uses two layouts for the transcript.
  const LINE = "transcript-segment-view-model, ytd-transcript-segment-renderer";
  const CHAPTER = "timeline-chapter-view-model, ytd-transcript-section-header-renderer";
  const lines = document.querySelectorAll(LINE);
  // Other panels list the chapters too, so look only around the lines.
  let list: Element | null = lines[0] ?? null;
  while (list && list.querySelectorAll(LINE).length < lines.length) list = list.parentElement;
  const rows = Array.from(list?.querySelectorAll(`${LINE}, ${CHAPTER}`) ?? [], (row) =>
    row.matches(CHAPTER)
      ? { time: "", text: squash(row.textContent), chapter: true }
      : {
          time: /\d+(?::\d{2})+/.exec(squash(row.textContent))?.[0] ?? "",
          text: squash((row.querySelector("span[role=text], .segment-text") ?? row.lastElementChild)?.textContent),
          chapter: false,
        }
  );
  return { opened: button !== null, rows };
}

async function readYoutube(page: Page): Promise<VideoResult | null> {
  const video = await page.evaluate(youtubeDetails);
  if (!video) return null;
  const warnings: string[] = [];
  if (video.problem) warnings.push(`YouTube does not play this video here: ${video.problem}`);
  if (!video.title) return { markdown: "", replacesPage: false, warnings };

  let cues: Cue[] = [];
  if (video.hasCaptions) {
    let opened = false;
    const giveUpAt = Date.now() + TRANSCRIPT_WAIT_MS;
    while (Date.now() < giveUpAt) {
      const state: TranscriptState = await page.evaluate(youtubeTranscript, !opened);
      opened ||= state.opened;
      // Rows can still arrive, so wait until the number stays the same.
      if (state.rows.length > 0 && state.rows.length === cues.length) break;
      cues = state.rows.map((row) => ({ start: seconds(row.time || "0"), text: row.text, chapter: row.chapter }));
      await sleep(POLL_MS);
    }
  }

  const transcript = paragraphs(cues);
  if (!transcript) {
    warnings.push(
      video.hasCaptions
        ? "this video has captions, but YouTube did not show the transcript; what is said in the video is not in this result."
        : "this video has no captions; what is said in the video is not in this result."
    );
  } else if (video.automatic) {
    warnings.push("the captions are automatic; names and numbers can be wrong.");
  }
  warnings.push("comments and recommended videos are left out.");

  const facts = [
    video.channel && `Channel: ${video.channel}`,
    video.published && `Published: ${video.published}`,
    video.length > 0 && `Length: ${clock(video.length)}`,
    video.views && `Views: ${video.views}`,
  ].filter(Boolean);
  const markdown = [
    facts.join("\n"),
    video.description && `## Description\n\n${video.description}`,
    transcript && `## Transcript${video.language ? ` (${video.language})` : ""}\n\n${transcript}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  return { markdown, replacesPage: true, warnings };
}

/** Runs inside the page. Loads the caption files of its videos with the rights of the page. */
async function captionFiles(limit: number) {
  // A silent loop without controls is decoration.
  const videos = Array.from(document.querySelectorAll("video")).filter(
    (video) => !(video.loop && !video.controls && (video.muted || video.autoplay))
  );
  const pageLanguage = document.documentElement.lang.slice(0, 2).toLowerCase();
  const found: Array<{ label: string; language: string; file: string }> = [];
  let without = 0;
  let failed = 0;
  for (const video of videos) {
    const tracks = Array.from(video.querySelectorAll("track")).filter(
      (track) => (track.kind === "subtitles" || track.kind === "captions") && track.src
    );
    const inLanguage = (language: string) =>
      tracks.find((track) => language && track.srclang.toLowerCase().startsWith(language));
    const track = tracks.find((item) => item.default) ?? inLanguage(pageLanguage) ?? inLanguage("en") ?? tracks[0];
    if (!track) {
      without += 1;
      continue;
    }
    if (found.length >= limit) {
      failed += 1;
      continue;
    }
    try {
      const response = await fetch(track.src, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(String(response.status));
      const label = video.getAttribute("aria-label") || video.title || "";
      found.push({ label: label.replace(/\s+/g, " ").trim(), language: track.srclang, file: await response.text() });
    } catch {
      failed += 1;
    }
  }
  return { found, without, failed };
}

/** Reads what is said in the videos of the page, if there are captions. */
export async function readVideos(page: Page): Promise<VideoResult> {
  const youtube = await readYoutube(page);
  if (youtube) return youtube;
  // The other YouTube pages only have previews.
  if (/(^|\.)youtube\.com$/.test(new URL(page.url()).hostname)) {
    return { markdown: "", replacesPage: false, warnings: [] };
  }

  const { found, without, failed } = await page.evaluate(captionFiles, MAX_VIDEOS);
  const count = (n: number) => (n === 1 ? "1 video" : `${n} videos`);
  const warnings: string[] = [];
  if (without > 0) {
    const verb = without === 1 ? "has" : "have";
    warnings.push(`${count(without)} on this page ${verb} no captions; what is said or shown there is not in this result.`);
  }
  if (failed > 0) warnings.push(`the captions of ${count(failed)} on this page were not loaded.`);

  const markdown = found
    .map(({ label, language, file }) => {
      const text = paragraphs(parseCaptions(file));
      return text && `## Video captions${label ? `: ${label}` : ""}${language ? ` (${language})` : ""}\n\n${text}`;
    })
    .filter(Boolean)
    .join("\n\n");
  return { markdown, replacesPage: false, warnings };
}
