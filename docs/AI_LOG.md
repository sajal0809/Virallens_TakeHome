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
