# reader-processor

A local replacement for Readwise Reader's send-to-Kindle flow. It reads your
Gmail `newsletter`-labeled emails, shows them in a localhost dashboard with
their article links extracted, and sends what you pick to your Kindle as clean
EPUBs — full newsletter bodies or the web articles behind digest links.

Everything runs on your machine. Your Gmail token never leaves it: you
authenticate with your **own** Google OAuth credential, and the dashboard only
answers requests from localhost. No server, no domain, no forwarding rules.

## Install

Requires [Node.js](https://nodejs.org) ≥ 20 and [pnpm](https://pnpm.io).

```sh
git clone https://github.com/JoanClaverol/reader-processor.git
cd reader-processor
pnpm install         # also builds the TypeScript
pnpm add --global ./ # puts `reader-process` on your PATH (linked to this checkout)
```

## One-time setup

1. **Config**: create `~/.reader-processor/config.toml` from
   [`config.toml.example`](config.toml.example) and set `kindle_email`.
   (A `config.toml` in the repo root also works if you prefer to keep
   everything in the checkout.)

2. **Amazon**: in [Manage Your Content and Devices → Preferences → Personal
   Document Settings](https://www.amazon.com/hz/mycd/myx#/home/settings/payment),
   add your Gmail address to the **Approved Personal Document E-mail List**,
   and note your `@kindle.com` address.

3. **Google OAuth credential** (lets the app read/send with your Gmail — it's
   yours alone, so no third party ever sees your mail):
   - Go to [Google Cloud Console](https://console.cloud.google.com/), create a
     project (e.g. `reader-processor`).
   - APIs & Services → Library → enable the **Gmail API**.
   - APIs & Services → OAuth consent screen → External, add yourself as a test
     user.
   - APIs & Services → Credentials → Create credentials → **OAuth client ID** →
     Application type **Desktop app**.
   - Download the JSON and save it as `~/.reader-processor/data/credentials.json`.

4. **Authenticate** (opens a browser once):

   ```sh
   reader-process auth
   ```

   In the macOS app, you can instead use the **Sign in with Google** button
   shown in the dashboard when authentication is missing or expired.

5. **Gmail label**: the app lists emails carrying the `newsletter` label
   (configurable as `source_label`). Set up a Gmail filter that applies it to
   your newsletter subscriptions.

## Run

```sh
reader-process
```

It picks the first free port from 8377 up, starts the server, and opens the
dashboard in your browser (set `NO_OPEN=1` to skip the auto-open).

Tick the newsletters/links you want, hit send.
Sent items are marked ✓, the source email gets a `kindle-sent` label in Gmail,
and `/log` shows the send history (stored in the `data/` SQLite db).

### Podcast (NotebookLM)

No time to read? Tick items and hit **🎧 Podcast** (or `P`). The app joins them
into one text-only PDF and prepares a prompt for a NotebookLM (Gemini Notebook)
Audio Overview in one of three styles:

- **Debate** — both sides argued out, so you end with an opinion of your own.
  Pick NotebookLM's *Debate* format.
- **Story** — one plain explanation of why things are happening. Pick *Deep Dive*.
- **Brief** — up to date in a few minutes. Pick *Deep Dive* and the *Shorter*
  length.

Every prompt asks for plain words, examples and images you can picture, and few
figures. With more than three pieces you also choose between **Key stories**
(only the few that matter most) and **Every story**.

- **iPhone**: once it says *Ready*, tap **Share to NotebookLM**. That copies the
  prompt and opens the share sheet; pick the Gemini Notebook app and a notebook.
  Then, in the app: Studio → ✏️ beside Audio Overview → paste → Generate.
- **Computer**: click **Open NotebookLM**. That saves the PDF to Downloads,
  copies the prompt and opens notebooklm.google.com in a new tab. There: Create
  new → drop the PDF in → Studio → ✏️ beside Audio Overview → paste → Generate.
  In the macOS app the tab opens in your default browser. **Download PDF** and
  **Copy prompt** do the two halves separately.
- If the app won't take the PDF, **Copy text** and add it as a *Copied text*
  source instead.

For a roundup newsletter (TLDR and the like), tick the whole newsletter and turn
on **Include the articles … links to** in the dialog: the full text of every
story it links is fetched and added after it, so the hosts have the articles and
not just the one-line blurbs. The switch is remembered per sender, sponsor links
and pages too short to be an article are left out, and with more than three
pieces you choose between **Key stories** (deep on the 4–5 that matter, a line
for the rest) and **Every story**.

Preparing and sharing are two taps because Safari only opens the share sheet
straight after a tap, and fetching articles takes longer than that. Nothing is
stored: the PDF is built on request and only the log remembers the export.

#### Notes in your Llibreta

With a `[llibreta]` block in `config.toml` (see
[`config.toml.example`](config.toml.example)) the dialog gains a switch, **Keep
these articles as notes in Llibreta**, on by default. Once the podcast leaves
the dashboard (shared, opened in NotebookLM, downloaded or copied as text),
every article in the PDF is saved as a note of its own: the full text, its
source and address, and the podcast it went into. Only what you put in a
podcast is saved, and a roundup whose articles are included is not saved
itself, since it is just their headlines. The Llibreta titles, tags and
indexes it like any other capture, so what you listened to can be searched and
asked about later.

- Saving happens behind the podcast, never in its way: the pieces wait in a
  queue and go one at a time. If the Llibreta can't be reached they are tried
  again (after a minute, then at longer intervals) for up to a week.
- An article is saved once. A later podcast that includes it again skips it,
  and so does sending it to the Kindle.
- The log shows 📓 for each note saved, and how many are still waiting and why.
- The queue holds an article's text only until the Llibreta has taken it.

The same goes for the Kindle. With the block in place, whatever a send
delivers is also saved as a note, through the same queue; the confirmation
says how many are on their way. An item that failed to send is not saved. To
turn it off, open **Log** and switch off **Keep what I send to Kindle as notes
in Llibreta**.

### macOS app

Build and install the native dashboard in `~/Applications`:

```sh
pnpm run build:macos
```

Open **Reader Processor** from Spotlight, the Dock, or Finder. It starts the
local server and shows the dashboard in a window of its own (WebKit, the engine
Safari uses), so there is one icon in the Dock and no browser to install.
Quitting the app or closing the window stops the server. Links that leave the
dashboard, NotebookLM included, open in your default browser, and downloads go
to `~/Downloads` (macOS asks once for access to that folder). The build records
the current checkout path in the app bundle, so rebuild the app after moving
the repository.

The UI is three columns: newsletters, the selected newsletter's items, and a
preview of the selected content. Click a newsletter to preview its body; click
a link to fetch and preview the article behind it. Tick checkboxes and send in
batch. Drag the column dividers to resize (double-click to collapse), and
watch send progress in the bar under the header.

## Paywalled articles

For a site you subscribe to, add a `[[site_login]]` block to `config.toml`
(see [`config.toml.example`](config.toml.example)). When an article on that
site comes back signed out, the app signs in with your account and fetches it
again, so the Kindle and the podcast get the whole piece instead of the teaser.
Copies cached before the block existed are refetched on their own.

- Works with the standard WordPress login form (`wp-login.php`), nothing else.
- The session is kept in memory only, and is sent to that site over https and
  to no other host, not even across a redirect.
- If signing in fails, the article fails with a message saying so rather than
  passing the teaser off as the article, and the app waits ten minutes before
  trying the login again. "Paste article" still works for that piece.
- The password sits in `config.toml` in plain text; the file is made
  owner-only. Use a password you use nowhere else.

## Where things live

State is kept in `~/.reader-processor/` by default (or the repo root if a
`config.toml` / `data/` already exists there; override with
`$READER_PROCESSOR_HOME`):

- `config.toml` — your settings (and any `[[site_login]]` passwords).
- `data/credentials.json` — your Google OAuth client (you created it).
- `data/token.json` — your Gmail token (owner-only file permissions).
- `data/reader-processor.db` — message/article cache and send log.

None of these are ever committed: `data/` and `config.toml` are gitignored.

## How it works

The app is TypeScript: a Node/Express backend (`server/`) and a vanilla TS
frontend (`frontend/`), built together by `pnpm run build` (which
`pnpm install` runs automatically).

- `server/index.ts` — Express JSON API + serves the static frontend. Binds
  `127.0.0.1` only and rejects non-local `Host`/`Origin` headers, so neither
  your LAN nor other websites can reach it.
- `server/gmail.ts` — Gmail API (@googleapis/gmail): list/read labeled emails, send
  EPUB attachments from your own account, manage the sent label.
- `server/extract.ts` — parses newsletter HTML: pulls candidate article links
  (unwrapping tracking redirects, flagging unsubscribe/social/sponsor junk),
  light-touch body cleanup (tracking pixels, scripts, hidden elements) that
  keeps the newsletter's own layout.
- `server/fetchArticle.ts` — fetches a linked article (http/https only) and
  extracts readable content (@mozilla/readability).
- `server/safeFetch.ts` — the outbound fetch every article and image goes
  through: refuses local/private addresses at each redirect hop and caps
  download size.
- `server/epub.ts` — EPUB builder (JSZip, book CSS, embedded images).
- `server/podcast.ts` — podcast export: HTML to plain text, a dependency-free
  text PDF, and the Audio Overview prompts.
- `server/llibreta.ts` — saves a podcast's articles as notes in the Llibreta:
  the request to its article-only entry and the sender that works through the
  queue.
- `server/store.ts` — SQLite (better-sqlite3): message cache + fetched-article
  cache + send log + the queue of notes on their way to the Llibreta.
- `frontend/main.ts` — the dashboard UI, compiled to `public/main.js`.
- `bin/reader-process.js` — the CLI launcher (`reader-process`,
  `reader-process auth`).

## Notes

- Message bodies are cached in SQLite, so only new newsletters hit the Gmail
  API on page load. Cached messages and articles older than 7 days are pruned
  at startup and daily after that; the send log is kept.
- If an article fails to extract (paywall, JS-only page), the result page shows
  the error and nothing is sent for that item.
- Junk-link filtering lives in `JUNK_TEXT` / `JUNK_HOSTS` in
  `server/extract.ts` — tune per your newsletters.
- Tests: `pnpm test` (builds, then runs `node --test test/`).
- To update: `git pull && pnpm install`.
- To uninstall the global command: `pnpm remove --global reader-processor`.
