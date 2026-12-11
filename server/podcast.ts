// Podcast export: the selection as one text-only PDF plus the prompts that
// steer a NotebookLM (Gemini Notebook) Audio Overview. A PDF because it is the
// only document type the phone app takes from the share sheet — it lists just
// PDF, website, YouTube, audio and copied text, so the EPUB this app already
// builds is no use there.
import { deflateSync } from "zlib";
import { parseHtml, wordCountOfText } from "./html";

export interface PodcastSection {
  title: string;
  html: string;
  /** Who published it: the newsletter's sender, or the article's domain. */
  source: string;
  sourceUrl?: string;
  /** Title of the roundup newsletter this article was pulled in from. */
  via?: string;
}

export interface Digest {
  title: string;
  filename: string;
  text: string;
  pdf: Buffer;
  words: number;
}

interface Block {
  text: string;
  heading?: boolean;
}

const BLOCK_TAGS =
  "p,div,section,article,header,footer,aside,h1,h2,h3,h4,h5,h6,li,ul,ol,blockquote,pre,table,tr,hr,figcaption,dt,dd";

/**
 * Readable plain text, one paragraph per line. textContent alone runs block
 * elements together ("…end of one.Start of the next"), which a model reading
 * the PDF can't tell apart from a single sentence.
 */
export function htmlToText(html: string): string {
  const doc = parseHtml(html);
  doc.querySelectorAll("script,style,noscript,template,svg,img,picture,video,audio,iframe")
    .forEach((el) => el.remove());
  doc.querySelectorAll("li").forEach((li) => li.prepend(doc.createTextNode("- ")));
  doc.querySelectorAll("br").forEach((br) => br.replaceWith(doc.createTextNode("\n")));
  doc.querySelectorAll("td,th").forEach((cell) => cell.after(doc.createTextNode(" ")));
  doc.querySelectorAll(BLOCK_TAGS).forEach((el) => {
    el.before(doc.createTextNode("\n"));
    el.after(doc.createTextNode("\n"));
  });
  const lines = (doc.body?.textContent ?? "")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  // A list item wrapping its own <p> leaves the bullet alone on a line.
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === "-" && i + 1 < lines.length) out.push(`- ${lines[++i]}`);
    else if (lines[i] !== "-") out.push(lines[i]);
  }
  return out.join("\n");
}

// One logical line per block, never a "\n" inside one: PDF text extractors
// disagree on short lines that follow each other directly — macOS's joins them
// with nothing between ("Source: news.examplehttps://…") — while a blank line
// between blocks survives all of them.
function digestBlocks(title: string, sections: PodcastSection[]): Block[] {
  const blocks: Block[] = [{ text: title, heading: true }];
  if (sections.length > 1) {
    blocks.push({ text: `${sections.length} separate pieces:` });
    sections.forEach((s, i) => blocks.push({ text: `${i + 1}. ${s.title} (${s.source})` }));
  }
  const roundups = new Set(sections.map((s) => s.via));
  sections.forEach((s, i) => {
    blocks.push({ text: `${i + 1}. ${s.title}`, heading: true });
    blocks.push({
      text: `Source: ${s.source}${s.sourceUrl ? ` (${s.sourceUrl})` : ""}` +
        (s.via ? ` — linked from "${s.via}"` : ""),
    });
    if (roundups.has(s.title)) {
      blocks.push({
        text: "This is a roundup newsletter. The full text of the articles it links " +
          "follows as separate pieces.",
      });
    }
    for (const text of htmlToText(s.html).split("\n")) {
      if (text) blocks.push({ text });
    }
  });
  return blocks;
}

/**
 * What a digest is called: the newsletters it draws on, then the day. Two
 * exports on one day used to share the name "News digest" whatever was in
 * them, so a geopolitics one and a tech one could not be told apart in
 * Downloads or in a notebook's list of sources.
 */
export function digestName(from: string[], day: string): { title: string; filename: string } {
  const names = [...new Set(
    from.map((n) => n.replace(/\s+/g, " ").trim().slice(0, 40).trim()).filter(Boolean),
  )];
  const who =
    names.length === 0 ? "News digest"
    : names.length <= 2 ? names.join(" + ")
    : `${names[0]}, ${names[1]} + ${names.length - 2} more`;
  // Letters of any script stay; what a file system or a share sheet may choke
  // on ("elDiario.es | Adelanto", an emoji, a slash) becomes a space.
  const safe = who
    .replace(/[^\p{L}\p{N} .,+&'()_-]/gu, " ")
    .replace(/\s+/g, " ").replace(/^[. ]+/, "").trim();
  return { title: `${who} — ${day}`, filename: `${safe || "News digest"} ${day}.pdf` };
}

/** `from` names the newsletters the pieces came out of, in the order picked. */
export function buildDigest(
  sections: PodcastSection[],
  from: string[] = [],
  date = new Date(),
): Digest {
  const day = date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const { title, filename } = digestName(from, day);
  const blocks = digestBlocks(title, sections);
  const text = blocks.map((b) => b.text).join("\n\n");
  return {
    title,
    filename,
    text,
    pdf: renderPdf(title, blocks),
    words: wordCountOfText(text),
  };
}

// ---------- prompts ----------

/** What the listener wants out of it: an opinion, an explanation, or the news fast. */
export type PodcastStyle = "debate" | "story" | "brief";
/** With many pieces: only the few that matter, or every one in turn. */
export type PodcastFocus = "key" | "all";

/**
 * Each prompt says who is listening and what they want to come away with, and
 * gives the reason behind what it asks for; none describes the PDF, which the
 * hosts can read for themselves. They are written as plain sentences because
 * the hosts pick up the register of the prompt.
 *
 * Kept under 500 characters each: the customisation box has had a limit that
 * Google doesn't document, and a prompt cut off mid-sentence steers worse than
 * a short one.
 */
export function podcastPrompts(count: number): Record<PodcastStyle, Record<PodcastFocus, string>> {
  const one = count === 1;
  // Up to three pieces there is nothing to choose between: both read the same.
  const many = count > 3;
  const why = "because I lose the thread when data piles up";

  const debate = (focus: PodcastFocus) => {
    const lead = one ? "First explain"
      : !many ? "For each story, first explain"
      : focus === "key" ? "Pick the few stories that matter most and, for each, first explain"
      : "Go through every story and, for each, first explain";
    return "I have little time and want to finish with a clear opinion of my own. " +
      `${lead} in plain words what happened and why, with an everyday example or image so I ` +
      "can picture it. Then disagree for real: one of you makes the strongest case that it " +
      "matters, the other the strongest case for doubt. Use a figure only when it changes " +
      `the picture, ${why}. End with what would make each of you change your mind.`;
  };

  const story = (focus: PodcastFocus) => {
    const which = many && focus === "key" ? "few stories that matter most" : "stories";
    const tell = one
      ? "Tell it as one explanation in plain words: causes first, then consequences."
      : `Find the thread that connects the ${which} and tell it as one explanation in plain ` +
        `words: causes first, then consequences${many && focus === "all" ? ", leaving no story out" : ""}.`;
    return "I want to stay up to date but rarely have time to read, so help me understand why " +
      `${one ? "this is" : "these things are"} happening, not just what happened. ${tell} ` +
      "Give each idea a concrete example or an image I can picture, and choose one telling " +
      `figure over many, ${why}. End with the picture I should keep and one question still open.`;
  };

  const brief = (focus: PodcastFocus) => {
    const lead = one ? "Say"
      : !many ? "For each story, say"
      : focus === "key" ? "Pick the few stories that matter most and, for each, say"
      : "Go through every story, the most important first, and for each say";
    return `I have a few minutes and want to be up to date. ${lead} in one plain sentence what ` +
      "happened, then why it matters, with a quick comparison or example when it helps me " +
      `picture it. Keep to ${one ? "the one or two figures that matter" : "one figure per story at most"}, ` +
      `${why}. Use short sentences and a quick pace so I can follow at first listen. Finish ` +
      "with the one idea worth keeping from today.";
  };

  return {
    debate: { key: debate("key"), all: debate("all") },
    story: { key: story("key"), all: story("all") },
    brief: { key: brief("key"), all: brief("all") },
  };
}

// ---------- PDF ----------
// Hand-written rather than a dependency: the page is plain text for a model to
// read, and a fixed-width standard font makes wrapping a character count. That
// keeps the server's install (1 vCPU, a tight disk) exactly as it was.

/** Windows-1252's 0x80–0x9F block, the part of WinAnsi that isn't Latin-1. */
const CP1252: Record<string, number> = {
  "€": 0x80, "‚": 0x82, "ƒ": 0x83, "„": 0x84, "…": 0x85, "†": 0x86, "‡": 0x87, "ˆ": 0x88,
  "‰": 0x89, "Š": 0x8a, "‹": 0x8b, "Œ": 0x8c, "Ž": 0x8e, "‘": 0x91, "’": 0x92, "“": 0x93,
  "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97, "˜": 0x98, "™": 0x99, "š": 0x9a, "›": 0x9b,
  "œ": 0x9c, "ž": 0x9e, "Ÿ": 0x9f,
};

const SUBSTITUTES: Record<string, string> = {
  "→": "->", "←": "<-", "⇒": "=>", "≥": ">=", "≤": "<=", "≠": "!=", "≈": "~", "−": "-",
  "‐": "-", "‑": "-", "‒": "-", "―": "-", "′": "'", "″": '"',
};

function winAnsiByte(ch: string): number | null {
  const code = ch.codePointAt(0)!;
  if (code >= 0x20 && code <= 0x7e) return code;
  if (code >= 0xa0 && code <= 0xff) return code;
  return CP1252[ch] ?? null;
}

/**
 * Bytes a standard PDF font can show. Anything outside WinAnsi is folded to
 * its closest form (ő → o, → → ->) or dropped (emoji): the reader is a model
 * building an English podcast, so a missing ornament costs nothing, while an
 * unencodable byte would corrupt the line it sits on.
 */
export function toWinAnsi(text: string): Buffer {
  const bytes: number[] = [];
  for (const ch of text.replace(/[\u00a0\u2000-\u200a\u202f\u3000]/g, " ")) {
    const direct = winAnsiByte(ch);
    if (direct !== null) {
      bytes.push(direct);
      continue;
    }
    const folded = SUBSTITUTES[ch] ?? ch.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
    for (const f of folded) {
      const b = f === ch ? null : winAnsiByte(f);
      if (b !== null) bytes.push(b);
    }
  }
  return Buffer.from(bytes);
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (let word of para.split(" ")) {
      // A URL longer than the line would otherwise run off the page.
      while (word.length > width) {
        if (line) {
          lines.push(line);
          line = "";
        }
        lines.push(word.slice(0, width));
        word = word.slice(width);
      }
      if (!line) line = word;
      else if (line.length + 1 + word.length <= width) line += ` ${word}`;
      else {
        lines.push(line);
        line = word;
      }
    }
    lines.push(line);
  }
  return lines;
}

const PAGE_W = 612;
const PAGE_H = 792;
const MARGIN = 54;
const LEADING = 14;
const BODY_SIZE = 10;
const HEAD_SIZE = 12;
// Courier advances 0.6 em per glyph.
const colsAt = (size: number) => Math.floor((PAGE_W - 2 * MARGIN) / (size * 0.6));
const LINES_PER_PAGE = Math.floor((PAGE_H - 2 * MARGIN) / LEADING);

interface Line {
  bytes: Buffer;
  bold: boolean;
}

function layout(blocks: Block[]): Line[][] {
  const lines: Line[] = [];
  blocks.forEach((block, i) => {
    const bold = !!block.heading;
    // Folding first: wrapping counts characters, and → becomes two of them.
    const text = toWinAnsi(block.text.replace(/\r/g, "")).toString("latin1");
    const wrapped = wrap(text, colsAt(bold ? HEAD_SIZE : BODY_SIZE));
    if (i > 0) lines.push({ bytes: Buffer.alloc(0), bold: false });
    if (bold && i > 0) lines.push({ bytes: Buffer.alloc(0), bold: false });
    for (const w of wrapped) lines.push({ bytes: Buffer.from(w, "latin1"), bold });
  });
  const pages: Line[][] = [];
  for (let i = 0; i < lines.length; i += LINES_PER_PAGE) {
    pages.push(lines.slice(i, i + LINES_PER_PAGE));
  }
  return pages.length ? pages : [[]];
}

/** A PDF literal string: only the delimiters and the escape itself need care. */
function pdfString(bytes: Buffer): Buffer {
  const out: number[] = [0x28];
  for (const b of bytes) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) out.push(0x5c);
    out.push(b);
  }
  out.push(0x29);
  return Buffer.from(out);
}

function pageStream(lines: Line[]): Buffer {
  const parts: Buffer[] = [
    Buffer.from(`BT\n${LEADING} TL\n${MARGIN} ${PAGE_H - MARGIN - BODY_SIZE} Td\n`),
  ];
  let bold: boolean | null = null;
  for (const line of lines) {
    if (line.bytes.length && line.bold !== bold) {
      bold = line.bold;
      parts.push(Buffer.from(bold ? `/F2 ${HEAD_SIZE} Tf\n` : `/F1 ${BODY_SIZE} Tf\n`));
    }
    if (line.bytes.length) parts.push(pdfString(line.bytes), Buffer.from(" Tj"));
    parts.push(Buffer.from(" T*\n"));
  }
  parts.push(Buffer.from("ET\n"));
  return Buffer.concat(parts);
}

/** The document title, as the UTF-16 hex string PDF uses for non-ASCII text. */
function utf16Hex(s: string): string {
  let hex = "FEFF";
  for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, "0");
  return `<${hex.toUpperCase()}>`;
}

export function renderPdf(title: string, blocks: Block[]): Buffer {
  const pages = layout(blocks);
  // 1 catalog, 2 page tree, 3–4 fonts, 5 info, then a page + its content each.
  const FIRST_PAGE = 6;
  const objects: Buffer[] = [];
  const obj = (body: string) => objects.push(Buffer.from(body));
  const kids = pages.map((_, i) => `${FIRST_PAGE + 2 * i} 0 R`).join(" ");
  obj("<< /Type /Catalog /Pages 2 0 R >>");
  obj(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  obj("<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>");
  obj("<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>");
  obj(`<< /Title ${utf16Hex(title)} /Producer (reader-processor) >>`);
  pages.forEach((lines, i) => {
    obj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${FIRST_PAGE + 2 * i + 1} 0 R >>`,
    );
    const data = deflateSync(pageStream(lines));
    objects.push(Buffer.concat([
      Buffer.from(`<< /Length ${data.length} /Filter /FlateDecode >>\nstream\n`),
      data,
      Buffer.from("\nendstream"),
    ]));
  });

  // The second line's high bytes mark the file as binary for transfer tools.
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  let offset = chunks[0].length;
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from("\nendobj\n")]);
    offsets.push(offset);
    offset += chunk.length;
    chunks.push(chunk);
  });
  const xref =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R >>\n` +
    `startxref\n${offset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref));
  return Buffer.concat(chunks);
}
