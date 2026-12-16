# DocChat: chat with your documents

Sign up, upload contracts, policies, manuals or reports (PDF, Word, text, Markdown), and ask
questions in plain language. Every answer quotes the exact passage and page it came from. If the
answer isn't in your documents, the app says so instead of guessing.

**Live app:** https://docchat-hazel.vercel.app (the old address https://virallens-docchat-hazel.vercel.app forwards here) · **Stack:** Next.js + Tailwind · Express · Postgres/pgvector (Neon) · Vercel Blob · Groq + Gemini (or OpenAI)

> **The live demo runs entirely on free tiers** (see [Limits of the free demo](#limits-of-the-free-demo)).
> If you see *"The AI service is at its rate limit, try again in a minute"*, that is a free quota, not
> a bug: wait a minute and ask again. Files are capped at about 200 sections (~120–150 pages of
> dense tables) so one large upload can't use up the shared quota.

---

## What it does, mapped to what users told us

Each **chat is its own workspace**, like a project in ChatGPT or Claude: you upload files into a chat, and
answers in that chat come only from its files. Start a new chat for a different set of documents; chats
can be renamed, and deleting a chat deletes its files. Questions can be typed or **spoken** (🎤, using the
browser's own speech recognition in Chrome, Edge and Safari); spoken words land in the box to check before
asking. Light and dark mode follow the system setting until you pick one in the sidebar.

| User said | What the app does |
|---|---|
| "A wrong answer is worse than no answer, and I need to see where each answer came from." | The model must attach a **verbatim quote** to every source it cites. The server checks each quote against the stored text and **drops any citation it can't find**. If no citation survives, the user sees "No verified answer" and the raw passages, never a confident-sounding guess. Citations show document, version and the **exact page the quote is on**; the original file opens from the file list. |
| "My documents are private. Nobody else should ever see them, or anything taken from them." | Sign-in is **Google only**, so every account's email is verified by Google; nobody can register as someone else. Then two independent layers: every query filters by user, **and** Postgres Row Level Security is *forced* on every user table, scoped per transaction. A query that forgets its `WHERE` clause still returns nothing from another account (there's a test for exactly that). Files live in a **private** Blob store under a per-user prefix; upload tokens only allow that prefix. No document text is logged. |
| "I often upload a newer version. I can't have answers coming from the old one." | "Upload new version" on any document. The new version is ingested completely first, then promoted in one transaction that also **deletes the old version's searchable text**. There is no moment when both versions, or a half-processed one, can be searched. Old chat answers that cited a replaced version are visibly marked **Outdated**. People don't always use that button, so a normal upload is checked too: a file whose **name** matches an existing document ("travel-policy-v2.pdf" vs "travel policy v1") gets a prompt *before* uploading, "looks like a newer version of travel policy v1: Replace it, or keep both?", and a file whose **text** mostly matches one (under any name) gets the same choice on the document once it's processed. |
| "My files are long PDFs full of tables, not neat text." | The PDF parser rebuilds lines from text positions and turns column gaps into `|` cell separators, so table rows stay rows. Running headers and footers ("Confidential – Page 3 of 40") are stripped. The chunker never splits a table row and **repeats the header row** when a table continues into a new chunk. Retrieval is hybrid (vectors + keyword search), so exact figures, codes and clause numbers are found. **Scanned PDFs** (page images, like most lab reports) are read by Gemini's vision model page by page, tables as rows, with a warning on the document that its text came from OCR. A scan mixed into a normal PDF is flagged per page instead of silently ignored. |
| "Half my documents were written by other people. I don't always know what's in them." | Every upload gets a short **"What's in it"** overview and suggested questions. Document text is treated as untrusted data. If a document contains text that tries to instruct an AI ("ignore previous instructions…"), the app flags it, and the answering prompt never follows it. |
| "When I delete something, I expect it to be gone." | Deleting a chat deletes **its files** the same way. Deleting a document removes **all versions**, all chunks and embeddings, and the stored files. Chat answers that quoted the document are **redacted** by a database trigger. The file deletion runs *inside* the database transaction, so if storage fails, nothing is deleted and the user can retry, rather than being told "deleted" while a copy remains. |

## How it works

```
Browser ──▶ Next.js (apps/web) ──/api/* proxy──▶ Express (apps/api) ──▶ Postgres + pgvector (Neon)
   │                                                   │                 └ RLS forced, app.user_id per txn
   └──── direct upload (private, per-user token) ──▶ Vercel Blob ◀───────┘
                                                       ├──▶ Groq (answers, fast)  ──fallback──▶ Gemini
                                                       └──▶ Gemini or OpenAI (embeddings)
```

**Upload → searchable**
1. The browser uploads straight to private Blob storage with a short-lived token limited to
   `users/<your-id>/`, allowed file types, and 50 MB. This avoids the 4.5 MB serverless body limit.
2. `POST /api/documents` registers it, then **parse → chunk → embed → store → promote** in one request:
   - **Parse** (`parse.ts`): PDF via pdf.js with layout reconstruction (tables, headings by font size,
     header/footer removal, scanned-page detection); DOCX via mammoth → HTML → headings/paragraphs/table rows;
     TXT/Markdown including Markdown tables.
   - **Chunk** (`chunk.ts`): ~1,500-character chunks that respect headings and table rows, with a short prose
     overlap, recording the page of every line.
   - **Embed** (1536-dim; Gemini `gemini-embedding-001` with document/query task types, or OpenAI
     `text-embedding-3-small`) on the chunk plus its document title, section and page, so a
     chunk that just says "Q3 | 9.4%" still knows which report it came from.
   - **Promote**: atomically make this version current and delete the previous versions' chunks.
   - A short brief (summary, suggested questions, prompt-injection flag) is generated in parallel.

**Question → answer**
1. Follow-ups are rewritten into standalone queries ("what about the second one?" → a full query).
2. **Hybrid retrieval** over the current documents of the open chat: exact cosine similarity + Postgres full-text
   search, merged with Reciprocal Rank Fusion; top 10 chunks.
3. The model answers with **structured output**: `status` (answered / partial / not_found), the answer with
   `[S#]` markers, and a quote for each source.
4. **Verification** (`citations.ts`): each quote must appear in its cited chunk (normalising whitespace,
   quotes, dashes, table pipes). Unverified citations and their markers are removed; the page is resolved
   to where the quote actually starts.
5. Result states shown in the UI: answered · partial (says what's missing) · not found · **no verified
   answer** (shows passages instead of a guess) · outdated (cited version was replaced) · removed (cited
   document deleted).

## Run it

### Deployed (Vercel + Neon), about 10 minutes
Two Vercel projects from this one repo:

1. **API project** — import the repo, set **Root Directory = `apps/api`** (Vercel detects Express).
   - Storage tab → **Create → Neon** (Postgres). This sets `DATABASE_URL` / `DATABASE_URL_UNPOOLED`.
   - Storage tab → **Create → Blob** with access **Private**, and tick "Add a read-write token env var". This sets `BLOB_READ_WRITE_TOKEN`.
   - Optional, recommended: `GROQ_API_KEY` (free at console.groq.com) for fast answers.
   - Environment variable: **one** embedding/fallback key. `GEMINI_API_KEY` (free tier, from aistudio.google.com) or
     `OPENAI_API_KEY`. The provider is picked from whichever is set (`LLM_PROVIDER` forces one).
     Optional: `JWT_SECRET` (`openssl rand -base64 48`); if unset, the session key is derived from `DATABASE_URL`.
   - Google sign-in: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (Google Cloud console → Google Auth
     Platform → Clients → Web application, redirect URI `<APP_URL>/api/auth/google/callback`) and
     `APP_URL` (the web app's URL).
   - Optional model overrides: `GEMINI_CHAT_MODEL` (default `gemini-3.5-flash-lite`, with
     `GEMINI_FALLBACK_CHAT_MODEL` = `gemini-3.8-flash` tried on a rate limit), `GEMINI_EMBEDDING_MODEL`
     (`gemini-embedding-001`), `OPENAI_CHAT_MODEL` (`gpt-5.4-mini`), `OPENAI_EMBEDDING_MODEL` (`text-embedding-3-small`).
2. **Tables are created automatically** the first time the API touches the database (migrations are
   embedded in `apps/api/src/migrations.ts` and guarded by a Postgres advisory lock, so concurrent cold
   starts are safe). `npm run db:migrate` does the same thing by hand.
3. **Web project** — import the same repo again, **Root Directory = `apps/web`**, env var
   `API_URL=https://<your-api-project>.vercel.app`. Open the web URL.

### Locally
Needs Node 20+ and Postgres 15+ with pgvector (or a free Neon database).
```bash
npm install
cp apps/api/.env.example apps/api/.env   # DATABASE_URL, GEMINI_API_KEY, Google client (or DEV_LOGIN=1)
npm run db:migrate
npm run dev                              # API on :4000, web on http://localhost:3000
```
Without `BLOB_READ_WRITE_TOKEN`, uploads are stored on local disk. With `FAKE_LLM=1` (refused in
production) a deterministic stand-in replaces the model provider, so the whole flow can be exercised without a key.

### Tests
```bash
npm test                                                 # parser, chunker, citation verification
TEST_DATABASE_URL=postgres://... npm test                # + RLS isolation, versioning, deletion on real Postgres
python3 e2e/run.py                                       # browser (API with DEV_LOGIN=1): two users, upload, ask, replace, delete
python3 e2e/versions.py                                  # browser: a new version uploaded with the normal Upload button
python3 e2e/voice.py                                     # browser: voice input, with a stand-in speech engine
```
The database tests must use a role that is **not a superuser**, because superusers bypass RLS and would hide bugs.
Sample documents (a 3-page report with tables and running headers, two policy versions, a Word contract,
and a note containing a prompt injection) are in `samples/`.

## Decisions and trade-offs

- **Fast answers on free tiers, with failover across providers, no SDKs.** Answers go to **Groq**
  (`openai/gpt-oss-120b`, ~1–3 s) first; if Groq is rate limited, overloaded or rejects a request, the app
  moves to Gemini Flash-Lite, then Gemini Flash, before it ever waits and retries. Free quotas are per
  provider and per model, so moving down the list keeps answers flowing. Embeddings stay on Gemini (or
  OpenAI), since Groq has none. All of it is ~150 lines of `fetch` in `llm.ts`; the grounding prompt, the
  strict JSON schema and quote verification are identical whichever model answers, and verification
  doesn't trust the model.

- **Verify quotes instead of trusting the model.** Asking for citations isn't enough: models cite
  confidently and wrongly. Requiring an exact quote makes every citation mechanically checkable. The cost:
  a correct answer is occasionally downgraded to "no verified answer" when the model paraphrases its
  quote. That fails safe, which is what users asked for.
- **Show passages, not a guess, when verification fails.** The user still gets something useful, the
  most relevant text with page numbers, without the app asserting anything.
- **Row Level Security as the second lock.** App-level `WHERE user_id = …` is easy to forget in one
  query. Forced RLS with a per-transaction `app.user_id` makes the database refuse instead. It works with
  Neon's pooled (PgBouncer) connections because the setting is transaction-local.
- **Google sign-in only, implemented directly.** The first version had email + password sign-up, which
  let anyone register with an address they don't own. Now the API runs the OAuth authorization-code flow
  with **state** (CSRF), **nonce** (replay) and **PKCE**, and verifies Google's ID token itself
  (signature against Google's keys, issuer, audience, expiry, nonce, and `email_verified`). No auth
  library or vendor, no password storage, no email service. The pending OAuth values live in a
  10-minute signed cookie because serverless instances share no memory. Sessions are a signed JWT in an
  httpOnly, SameSite=Lax cookie, versioned so the switch invalidated every old password session. The web
  app proxies `/api`, so the cookie is first-party and the API needs no CORS. Mutating requests must be
  JSON, which blocks form-based CSRF. Old unverified password accounts were disabled, not merged into
  Google accounts, so a squatter can't pre-plant documents for a real user.
- **Exact vector search, no ANN index.** Searches are always limited to one user's current documents.
  An exact scan over a few thousand vectors takes milliseconds and never drops results. An HNSW index with
  a filter can silently return fewer matches. Switch to HNSW (pgvector ≥ 0.8 iterative scans) or per-user
  partitioning when a single user has hundreds of thousands of chunks.
- **Hybrid search.** Embeddings are weak on exact tokens (invoice numbers, "clause 14.2", "EUR 180").
  Full-text search catches those; RRF merges both without tuning weights.
- **Resumable ingestion instead of a queue.** A document is parsed and embedded inside the upload request,
  in batches of ~10k tokens that are saved as each finishes. When the free tier's per-minute limit hits,
  or a run nears Vercel's 300 s limit, indexing *pauses* (nothing is lost, nothing is searchable yet)
  and the app resumes it automatically, showing "Indexed n of N sections". Measured live on a generated
  **300-page, 700 KB data book (450 sections, with the file cap below turned off)**: parsing takes ~1 s; indexing ran at ~30 sections per
  minute on Gemini's free tier, so ~15 minutes in total; afterwards a fact planted on page 217 was found
  and cited in 1.7 s. A normal 10–30 page document is ready in seconds. Limits: 50 MB per file; 200 sections per
  file on the free demo (`MAX_SECTIONS_PER_FILE`; ~4,000 without the cap); scans 60 pages / 15 MB.
- **Versions as families.** One logical document, many versions, exactly one current (enforced by a
  partial unique index). Old versions keep their metadata for history but lose their searchable text.
- **Detect re-uploads, but let the user decide.** Uploading a new version with the plain Upload button is
  the most likely way to end up with answers from an old version, so it's caught two ways: matching names
  (version numbers, dates, "final", "copy" ignored) before upload, and matching wording (share of 5-word
  phrases, ≥ 50 %) after processing. The app asks instead of replacing automatically, because a wrong
  guess would silently stop a document you meant to keep from being searched. Until the user answers the
  after-processing question, both are searched, and every source the model sees carries its upload date
  so that if they disagree the answer says which is newer.
- **Files belong to a chat.** A user with a contracts chat and a policies chat should never get an answer
  mixing the two, and "which files is this answer using?" has one obvious answer: the ones listed beside
  it. The cost is that a file used in two chats has to be uploaded twice. A shared library that chats can
  attach from is the natural next step. Documents uploaded before this change were moved into one chat
  per user, "Earlier documents" (migration 004).
- **Redact, don't delete, chat history on document deletion.** The question stays so the conversation
  still makes sense; the answer text and quotes are removed.

## What I chose not to build (and why)

- **OCR for mixed PDFs, and a dedicated OCR engine.** Fully scanned PDFs (up to 60 pages / 15 MB) are
  read by the same Gemini model the app already uses, so there's no extra service. Scanned pages inside an
  otherwise digital PDF are only flagged, and with `OPENAI_API_KEY` instead of Gemini scans are rejected
  with a clear message. A dedicated OCR service (Document AI, Textract) would be more predictable on
  large or low-quality scans.
- **Background job queue.** Not needed at this scale (see synchronous ingestion). It's the first thing to
  add for 1,000-page files or bulk uploads.
- **Streaming answers.** Answers are verified *after* generation; streaming unverified text and then
  retracting citations would undermine trust. With more time: stream, then show verification badges.
- **Other sign-in methods** (email codes, Microsoft, Apple). Google covers verified sign-up for nearly
  everyone at zero cost; an emailed-code flow is the next addition for people without Google accounts.
- **Sharing and teams.** Privacy was the explicit requirement; sharing is a deliberate, separate feature.
- **Other formats** (XLSX, PPTX, HTML, images). The parser interface makes them additive.
- **Multi-column PDF layouts.** Two-column academic papers can interleave columns. Contracts, policies and
  reports, the stated use case, are mostly single-column.

## Limits of the free demo

Everything in the live demo is on a free plan (no card). Answers move down a chain of models when one is at
its limit, because free quotas are per model; a question only fails if all of them are busy at once.

| What | Free service and limit (as published, Dec 2026) | What it means here |
|---|---|---|
| Answers, 1st and 2nd choice | Groq `gpt-oss-120b`, then `gpt-oss-20b`: each 30 requests/min, 1,000/day, 8,000 tokens/min, 200,000 tokens/day | An answer is ~5k tokens, so each Groq model gives ~1 answer a minute and ~40 a day, ~1–1.5 s each. Groq is reported to be lowering free limits from 14 Dec 2026, which would move most answers to Gemini. |
| Answers, then | Gemini Flash-Lite (~500/day), then Gemini Flash (~20/day) | Takes over when Groq is busy: ~2–5 s per answer. |
| Document summaries, OCR of scans | Gemini first (summaries fall back to Groq) | Keeps Groq's budget for answers. |
| Embeddings (1 per question, 1 per section uploaded) | Gemini `gemini-embedding-001`: ~100 requests/min, 30k tokens/min, ~1,000/day, shared by all users; daily counts reset at midnight Pacific | Normal files use a handful. A file over **200 sections** is refused with "split it into smaller files" (setting `MAX_SECTIONS_PER_FILE`), so one upload can't starve everyone's questions. Long files index at ~30 sections/min and resume by themselves. |
| Database | Neon Free: 100 CU-hours/month, 1 GB | Far more than a review needs. |
| Hosting, files | Vercel Hobby: 1M function calls/month; Blob 1 GB | Far more than a review needs. |

A paid key on any of these removes the limits with no code change (`OPENAI_API_KEY`, a billed Gemini
project, or Groq's Developer plan) and `MAX_SECTIONS_PER_FILE=none` lifts the file cap. Free-tier
providers may use submitted text to improve their products, so **don't upload confidential documents to
the demo** (see Biggest risks, 3).

## Biggest risks

1. **Correct-looking but wrong answers that pass verification.** Quote checking proves the *evidence*
   exists, not that the *conclusion* follows (for example, the right table row with the wrong column, or a
   clause that's overridden later). Mitigations: quotes are shown next to every claim, "partial" and
   "not found" are first-class, and the prompt asks for conflicts to be surfaced. Next step: an evaluation
   set of real questions with expected answers, run on every prompt or model change.
2. **Parsing quality on real-world PDFs.** Layout heuristics (column gaps, font-size headings) will miss on
   some files: complex merged-cell tables, multi-column pages, rotated pages. A bad parse leads to bad
   answers with no visible error. Next step: a per-document "view extracted text" screen, and a layout
   model for tables.
3. **Document content goes to a third-party model provider, and the live demo uses a free tier.**
   Users were told nothing leaves their account, but their text is processed by Google (Gemini) or
   OpenAI. **The deployed demo runs on Gemini's free tier, where Google may use submitted content to
   improve its products.** That is acceptable for a demo with test documents and not acceptable for real
   users: production needs a paid tier with no-training terms (both providers offer one; switching is
   setting `OPENAI_API_KEY` or paying for Gemini, no code change), clear disclosure, or a self-hosted
   model for the most sensitive customers. Voice input uses the browser's speech service (Google's, in
   Chrome), so spoken questions leave the device too; the app says so while listening. Groq's free tier answers first; its published free daily
   limits are being reduced (reported 100 requests per model per day from 14 Dec 2026), after which more
   questions fall through to Gemini. The free tiers also have low per-minute limits. The app uses
   Flash-Lite (higher free limit), switches to a second model on a 429 (quotas are per model), then
   waits and retries, and shows "at its rate limit, try again in a minute" rather than a generic
   error. Bulk uploads of long documents will still be slow on the free tier.
4. **Prompt injection.** Delimiting, flagging and instructions reduce it, but no prompt fully prevents a
   crafted document from influencing an answer. Verification limits the damage (it can't invent a quote),
   but the model could still misrepresent real text.
5. **OCR mistakes.** Quote verification checks quotes against the *transcribed* text, not the image, so a
   misread digit in a scan (8 for 3, a dropped decimal point) would pass. Scanned documents carry a
   visible "text was read by AI (OCR), check important figures" warning for that reason.
6. **A re-upload that isn't recognised.** If a new version has a different name *and* was rewritten
   heavily (under half its 5-word phrases shared), it's treated as a separate document and both are
   searched; the answer then shows both sources with their upload dates. "Upload new version" is the
   reliable path, and it's on every document.
7. **Cost and abuse.** Anyone can sign up and upload 50 MB files that trigger embedding calls. Needs
   per-user quotas and rate limits before a public launch.
8. **Free-tier indexing speed.** ~30 sections a minute means a 300-page report takes ~15 minutes, and
   resuming relies on the page staying open (closing it leaves the document paused until it is opened
   again or Retry is pressed). A paid embedding tier makes the same document take about a minute; a
   background queue would remove the need to keep the page open.

## AI setup

- **`CLAUDE.md`** (repo root): the product rules from the user research written as constraints for the
  agent (privacy layers, version promotion, untrusted content, deletion), plus a "before you say it's done"
  checklist. It was rewritten midway when the database moved from Supabase to Neon.
- **Tools:** Claude (agentic, with shell access) for most code; tests and the browser E2E run by the agent itself.
- **Where the AI was wrong:** see [`docs/AI_LOG.md`](docs/AI_LOG.md) for the full list. The clearest case:
  the first version of the chunker cited **every quote with the first page of its chunk**, so a fact from
  page 3 was cited as page 1, which breaks "I need to see where each answer came from." All unit tests
  passed because they only used single-page inputs. It was caught by running the real parser on a
  generated 3-page PDF and reading the output, then fixed by tracking the page of every line and resolving
  each verified quote to its own page. A regression test was added. A second example: every **delete was
  broken** (a CSRF check rejected bodyless DELETE requests), and only the browser end-to-end test caught it.

## Repo layout

```
apps/api      Express API: auth, ingestion (parse/chunk/embed), retrieval, chat, citation checks
  src/migrations.ts  SQL schema, RLS policies, delete-redaction trigger (auto-applied)
  test/           unit + Postgres integration tests
apps/web      Next.js app: login, document library, chat with sources
e2e/          Playwright end-to-end script
samples/      test documents + generator
docs/AI_LOG.md   running log of AI mistakes and how they were caught
```
