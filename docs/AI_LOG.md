# Where the AI was wrong (running log)

Notes kept while building with Claude, for the README's "AI setup" section.
Each entry: what it did, how it was caught, what changed.

1. **Test fixtures committed to git.** The integration tests write uploaded files to
   `apps/api/.uploads/`, and that folder was not gitignored, so test files were swept into
   a commit. Caught by checking `git ls-files` before the first push. Fixed by ignoring
   `.uploads` and amending the commit.

2. **Delete reported "partial success" it couldn't recover from.** The first version of
   the delete route committed the database delete, then deleted the stored file. If the
   file delete failed, the user saw an error, but the document was already gone from the
   list, so they couldn't retry, and the file stayed in storage. Caught in review of the
   route. Fixed by deleting files *inside* the DB transaction so a storage failure rolls
   everything back and the user can retry.

3. **Login lockout that never reset.** The first lockout query kept counting failures
   after a lock expired, so one wrong password after a lockout locked the account again.
   Caught re-reading the SQL. Fixed by resetting the counter when a lock is applied.

4. **A safety setting that would silently do nothing.** The first schema used an HNSW
   index and relied on pgvector 0.8's `hnsw.iterative_scan` so that filtering by user and
   current version wouldn't drop matches (HNSW picks its top-k *before* the filter runs).
   The local test database had pgvector 0.6, where that setting doesn't exist, which
   exposed how fragile the setup was: on an older extension, a user with few chunks among
   many users' chunks could silently get zero vector hits. Fixed by dropping the ANN index
   and doing an exact scan over the caller's own chunks (fast at this scale), with the
   trade-off written up in the README.

5. **Citations pointing at the wrong page.** The first chunker merged short pages into one
   chunk and every citation used the chunk's *first* page, so a fact from page 3 was cited
   as page 1. That directly breaks "I need to see where each answer came from." Unit tests
   passed because they only used single-page inputs. Caught by running the real parser on
   a generated 3-page PDF and reading the output. Fixed by storing the page of every line
   and resolving each verified quote to the page where it starts. A regression test was added.

6. **Table cells merging.** The column-gap threshold (1.5em) was tuned by guesswork; on a
   real PDF table it merged cells ("Hotel per night EUR 180"). Caught the same way, fixed
   with a 0.8em threshold, and the sample PDFs are now part of the repo for re-checking.

7. **Every delete was broken.** The CSRF guard required `Content-Type: application/json`
   on every mutating request, but `DELETE` requests carry no body, so deleting a document or
   a chat always failed with "Expected application/json". All the unit and integration
   tests passed because they called the database layer directly. Caught by the end-to-end
   browser test (`e2e/run.py`). Fixed by applying the JSON rule to POST/PUT/PATCH only:
   HTML forms cannot send DELETE, so it isn't a CSRF vector.

8. **First Vercel deploy failed.** I moved the API to Vercel's zero-config Express entrypoint
   (`src/index.ts` default-exporting the app) after reading the docs, but the entry only
   imported `createApp` from another file. Vercel's detector looks for a file that imports
   `express` *itself*, so the build failed with "No entrypoint found which imports express".
   Caught by the first real deployment's build log; fixed by importing express in the entry.

9. **Builds passed locally, failed on Vercel.** Every local check passed, including a clean
   isolated install, but Vercel's TypeScript step resolved the `openai` SDK's types from its
   own build tooling (`/vercel/build/node_modules/openai`) and failed with "Cannot use
   namespace 'OpenAI' as a type". Caught by reading the deployment's build log through the
   Vercel API. Fixed by dropping the SDK and calling the two endpoints we use with `fetch`
   (with retries/timeouts), plus tests for request shape and retry behaviour.

10. **Checked the wrong website.** After deploying, I verified `virallens-docchat.vercel.app`,
    got `{"ok":true}` from `/api/health`, and nearly reported success. That name belonged to
    someone else's project; ours had been given `virallens-docchat-hazel.vercel.app`. Caught
    because a second endpoint returned a JSON shape this codebase never produces. Lesson: read
    the assigned domain from the platform, never assume it from the project name.

11. **"Bad request" on a rate limit.** The first live test on Gemini's free tier answered the
    table question correctly, then the next question failed after 61 s of retries and the
    user saw "Bad request": the generic error handler turned the provider's 429 into a 4xx
    with a generic label. Unit tests had covered the retry logic, but not what the user sees
    when retries run out. Caught by testing the deployed app with 12 simultaneous uploads.
    Fixed by mapping provider errors to clear 503/502 messages, defaulting to Flash-Lite
    (3x the free per-minute limit) and falling back to a second model on a 429.

12. **A fix that introduced a new failure.** To handle free-tier rate limits I added "try the
    second model on a 429". That path made a single attempt per model and re-threw anything
    that wasn't a 429, so Gemini's common "model overloaded" **503** now failed immediately
    instead of being retried. You hit it while testing with your resume ("The AI service
    returned an error"). Caught by reading the production logs, which showed
    `gemini completions failed (503)`. Fixed by treating 429, 5xx, timeouts and network errors
    alike as retryable, with tests for the 503 fallback and the "both models overloaded" case.

13. **Correct answers rejected as "unverified".** You asked "what is Sajal doing?" about your
    resume and got "I couldn't find an answer I can back up with an exact quote". Running the
    real parser on the resume showed the text was extracted perfectly; the bug was in my quote
    matcher. A word hyphenated across a line break ("payment-⏎driven") and decorative symbols
    ("BuzzOnEarth ↗") made genuine verbatim quotes fail. Unit tests passed because the sample
    documents had neither. Fixed by normalising line-break hyphens and decorative symbols on
    both sides (numbers and words still must match exactly, with tests proving a changed number
    is still rejected), tightening the quoting instruction, and adding one repair round that
    tells the model which quotes failed. The repaired answer is verified the same way.

14. **"No verified answer" when every quote was verified.** After the hyphen fix, your
    resume question still failed. I guessed at the cause (source labels like "1" instead of
    "S1") and shipped a fix, which was wrong. The text-free diagnostics I added showed the real
    picture: after the repair round, **every** quote was verified. The bug was downstream: the
    source list was built only from markers found in the answer text, and Groq's model writes
    markers like `【1】` rather than `[S1]`, so verified evidence was silently discarded and the
    answer was labelled unverified. Lesson: measure before fixing; my first explanation was
    plausible and still wrong. Fixed by normalising model marker styles and never dropping
    verified evidence: unmarked verified quotes are still listed as sources.

15. **A 300-page table report lost its column headers.** I wrote the running-header filter to
    drop any line that repeats on more than half the pages (ignoring numbers), and every test
    passed. Timing a generated 300-page data book showed the cost: each page repeats its
    table's header row ("Month | Region | Shipments | …") and a section heading, so both were
    stripped as "running headers", and all 301 chunks were rows of unlabelled numbers. Exactly
    the "long PDFs full of tables" case from the brief. Fixed by only treating a repeated line
    as a header/footer when it sits in the top or bottom 7.5% of the page, isn't heading-sized,
    and isn't a table header followed by rows with the same number of cells. Now 450 of 450
    chunks carry the header row, the footer is still removed, and the samples parse exactly as
    before. Lesson: the unit test used a toy page; only a realistic long file exposed it.
