-- Meaning-search vectors. Only ids + vectors live here; the text stays on the static site.
create extension if not exists vector with schema extensions;

create table if not exists public.passages (
  id        integer primary key,          -- document id used by the static site
  coll      text not null,                -- collection key (bg, sb, cc, lec-bg, letters, ...)
  embedding extensions.vector(384) not null
);

create index if not exists passages_embedding_hnsw
  on public.passages using hnsw (embedding extensions.vector_ip_ops);

-- No direct table access from the browser; reads go through match_passages only.
alter table public.passages enable row level security;

create or replace function public.match_passages(
  query_embedding extensions.vector(384),
  match_count     integer default 100,
  colls           text[]  default null
)
returns table (id integer, similarity real)
language sql stable
security definer
set search_path = public, extensions
as $$
  select p.id, (-(p.embedding <#> query_embedding))::real as similarity
  from public.passages p
  where colls is null or p.coll = any(colls)
  order by p.embedding <#> query_embedding     -- vectors are normalised: inner product = cosine
  limit least(match_count, 200);
$$;

revoke all on function public.match_passages from public;
grant execute on function public.match_passages to service_role;
