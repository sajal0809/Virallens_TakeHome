// Schema migrations, embedded in code so the serverless bundle always contains them.
// Applied automatically on first database use (see db.ts) and by `npm run db:migrate`.
// Never edit an applied migration; append a new entry instead.
export interface Migration {
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    name: '001_init.sql',
    sql: String.raw`
-- DocChat schema (Postgres + pgvector; targets Neon).
--
-- Privacy model, two layers:
--  1. Application: every query in src/repo.ts is scoped by user_id.
--  2. Database: Row Level Security, FORCED so it also applies to the table owner
--     (the role the API connects as). Each request runs inside a transaction that sets
--     app.user_id; policies compare against it. If app code ever forgets a WHERE clause,
--     Postgres still returns only the caller's rows. With app.user_id unset, the
--     policies match nothing.

create extension if not exists vector;

create or replace function app_user_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.user_id', true), '')::uuid
$$;

-- ---------------------------------------------------------------------------
-- Users (own auth: scrypt password hashes, JWT sessions issued by the API)
-- ---------------------------------------------------------------------------
create table users (
  id               uuid primary key default gen_random_uuid(),
  email            text not null,
  password_hash    text not null,
  failed_logins    int not null default 0,
  locked_until     timestamptz,
  created_at       timestamptz not null default now()
);
create unique index users_email_key on users (lower(email));

-- ---------------------------------------------------------------------------
-- Documents. One row per uploaded *version*; versions of one logical document
-- share family_id, and at most one version per family is current.
-- ---------------------------------------------------------------------------
create table documents (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references users (id) on delete cascade,
  family_id           uuid not null default gen_random_uuid(),
  version             int  not null default 1,
  is_current          boolean not null default false,
  title               text not null check (char_length(title) between 1 and 300),
  file_name           text not null,
  mime_type           text not null,
  size_bytes          bigint not null,
  blob_pathname       text not null,
  status              text not null default 'processing'
                        check (status in ('processing', 'ready', 'failed')),
  error               text,
  page_count          int,
  chunk_count         int,
  summary             text,
  suggested_questions jsonb not null default '[]'::jsonb,
  warnings            jsonb not null default '[]'::jsonb,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (family_id, version)
);
create unique index documents_one_current_per_family on documents (family_id) where is_current;
create index documents_user_idx on documents (user_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Chunks: retrieval units with page provenance, embedding and full-text vector.
-- No ANN index on purpose: retrieval is always filtered to one user's current
-- documents, and an exact scan over a single user's chunks (thousands of rows)
-- is fast and, unlike HNSW + filter, never silently drops matches.
-- ---------------------------------------------------------------------------
create table chunks (
  id           uuid primary key default gen_random_uuid(),
  document_id  uuid not null references documents (id) on delete cascade,
  user_id      uuid not null references users (id) on delete cascade,
  chunk_index  int  not null,
  page_start   int,
  page_end     int,
  section      text,
  line_pages   int[] not null default '{}',
  content      text not null,
  embedding    vector(1536) not null,
  fts          tsvector generated always as (to_tsvector('english', content)) stored
);
create index chunks_document_idx on chunks (document_id);
create index chunks_user_idx on chunks (user_id);
create index chunks_fts_idx on chunks using gin (fts);

-- ---------------------------------------------------------------------------
-- Conversations and messages
-- ---------------------------------------------------------------------------
create table conversations (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users (id) on delete cascade,
  title       text not null default 'New chat',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index conversations_user_idx on conversations (user_id, updated_at desc);

create table messages (
  id                  uuid primary key default gen_random_uuid(),
  conversation_id     uuid not null references conversations (id) on delete cascade,
  user_id             uuid not null references users (id) on delete cascade,
  role                text not null check (role in ('user', 'assistant')),
  content             text not null,
  -- answered | not_found | unverified | redacted | error
  status              text not null default 'answered',
  citations           jsonb not null default '[]'::jsonb,
  cited_document_ids  uuid[] not null default '{}',
  created_at          timestamptz not null default now()
);
create index messages_conversation_idx on messages (conversation_id, created_at);
create index messages_cited_docs_idx on messages using gin (cited_document_ids);

-- ---------------------------------------------------------------------------
-- Row Level Security (forced, so it binds the owner role the API uses)
-- ---------------------------------------------------------------------------
alter table documents     enable row level security;
alter table documents     force  row level security;
alter table chunks        enable row level security;
alter table chunks        force  row level security;
alter table conversations enable row level security;
alter table conversations force  row level security;
alter table messages      enable row level security;
alter table messages      force  row level security;

create policy own_documents on documents
  using (user_id = app_user_id()) with check (user_id = app_user_id());
create policy own_chunks on chunks
  using (user_id = app_user_id()) with check (user_id = app_user_id());
create policy own_conversations on conversations
  using (user_id = app_user_id()) with check (user_id = app_user_id());
create policy own_messages on messages
  using (user_id = app_user_id()) with check (user_id = app_user_id());

-- ---------------------------------------------------------------------------
-- Deleting a document version redacts every chat answer that cited it:
-- "when I delete something, I expect it to be gone" includes quotes from it.
-- ---------------------------------------------------------------------------
create or replace function redact_messages_citing_document() returns trigger
language plpgsql as $$
begin
  update messages
     set content = 'This answer was removed because a document it cited was deleted.',
         status = 'redacted',
         citations = '[]'::jsonb,
         cited_document_ids = '{}'
   where old.id = any (cited_document_ids);
  return old;
end;
$$;

create trigger documents_redact_on_delete
  after delete on documents
  for each row execute function redact_messages_citing_document();
`,
  },
  {
    name: '002_google_sign_in.sql',
    sql: String.raw`
-- Sign-in is Google-only: Google verifies that the person owns the email address.
-- Accounts created by the old email+password sign-up never had their email verified,
-- so they cannot sign in any more and must not block a verified user with the same email.
alter table users add column google_sub text;
alter table users add column name text;
alter table users alter column password_hash drop not null;
create unique index users_google_sub_key on users (google_sub);
drop index users_email_key;
create unique index users_verified_email_key on users (lower(email)) where google_sub is not null;
`,
  },
  {
    name: '003_likely_versions.sql',
    sql: String.raw`
-- A document uploaded as new that looks like a newer version of one the user
-- already has (same name or mostly the same text). The user then chooses to
-- replace the old document or keep both; keep_separate records "keep both".
alter table documents add column likely_version_of uuid;
alter table documents add column keep_separate boolean not null default false;
`,
  },
  {
    name: '004_files_belong_to_chats.sql',
    sql: String.raw`
-- Each chat is its own workspace: files are uploaded into a chat and answers in
-- that chat come only from its files. Deleting a chat deletes its files.
alter table documents add column conversation_id uuid references conversations (id) on delete cascade;

-- Documents uploaded before this were shared by all of a user's chats: move each
-- user's into one new chat. Migrations run as the table owner, so lift FORCE RLS
-- for this one statement and put it straight back.
alter table conversations no force row level security;
alter table documents     no force row level security;
with created as (
  insert into conversations (user_id, title)
  select distinct user_id, 'Earlier documents' from documents where conversation_id is null
  returning id, user_id
)
update documents d set conversation_id = created.id
  from created where created.user_id = d.user_id and d.conversation_id is null;
alter table conversations force row level security;
alter table documents     force row level security;

alter table documents alter column conversation_id set not null;
create index documents_conversation_idx on documents (conversation_id, created_at desc);
`,
  },
  {
    name: '005_permanent_errors.sql',
    sql: String.raw`
-- Failures that retrying can't fix (an unreadable or password-protected file):
-- the app hides Retry for them. Earlier failures stay retryable.
alter table documents add column error_permanent boolean not null default false;
`,
  },
  {
    name: '006_resumable_indexing.sql',
    sql: String.raw`
-- Long documents are indexed in batches that are saved as they finish, so a
-- free-tier rate limit or the 5-minute function limit pauses indexing instead of
-- losing it. error_code 'paused' tells the app to continue automatically.
alter table documents add column error_code text;
create unique index chunks_document_index_key on chunks (document_id, chunk_index);
`,
  },
];
