-- Only the residential Edge Function receives service_role credentials.
-- Each row records a durable pending operation and its provider receipts.
create table public.residential_visits (
  reference text primary key,
  request_id uuid unique not null,
  token uuid unique not null,
  revision int not null,
  visit jsonb not null,
  slot tstzrange not null,
  state text not null check (state in ('invited','checkout','pending','confirmed','completed','cancelled','expired')),
  wake_at timestamptz,
  lease_id uuid,
  lease_until timestamptz,
  check (state not in ('pending','confirmed','completed') or
    (visit->>'acceptedAt' is not null and visit->>'paymentId' is not null
     and visit->>'payment' is not distinct from 'paid')),
  check (state not in ('confirmed','completed') or visit->>'approvedBy' is not null),
  exclude using gist (slot with &&) where (state not in ('cancelled','expired'))
);
create index residential_work on public.residential_visits (wake_at);
create index residential_date on public.residential_visits ((visit->>'date'));
create unique index residential_order on public.residential_visits ((visit->>'orderId'));
create unique index residential_payment on public.residential_visits ((visit->>'paymentId'));
create unique index residential_invoice on public.residential_visits ((visit->>'invoiceId'));
create unique index residential_promotion on public.residential_visits ((visit->>'household'))
  where visit->>'promo' = 'HOLIDAY10' and state not in ('cancelled','expired');

create table public.residential_files (
  reference text primary key references public.residential_visits on delete cascade,
  image text not null check (length(image) <= 4194400)
);
create table public.residential_limits (
  bucket text primary key,
  expires_at timestamptz not null,
  hits integer not null
);
alter table public.residential_visits enable row level security;
alter table public.residential_files enable row level security;
alter table public.residential_limits enable row level security;
revoke all on public.residential_visits, public.residential_files, public.residential_limits from public, anon, authenticated;
grant select, insert, update, delete on public.residential_visits, public.residential_files, public.residential_limits to service_role;

create function public.residential_limit(p_bucket text, p_limit int) returns boolean
language plpgsql set search_path = public, pg_temp as $$
declare n int;
begin
  delete from residential_limits where expires_at < now();
  insert into residential_limits values (p_bucket, now() + interval '10 minutes', 1)
    on conflict (bucket) do update set hits = residential_limits.hits + 1
    returning hits into n;
  return n <= p_limit;
end $$;

-- One worker per visit, with recovery after interrupted HTTP requests.
create function public.residential_claim(p_ref text, p_revision int, p_lease uuid) returns jsonb
language sql set search_path = public, pg_temp as $$
  update residential_visits set lease_id = p_lease, lease_until = now() + interval '3 minutes'
  where reference = p_ref and revision = p_revision and coalesce(lease_until, '-infinity') <= now()
  returning visit
$$;

-- p_expected = 0 creates a visit. Later writes require a matching revision and
-- worker lease. A stale worker can never overwrite a newer admin decision.
create function public.residential_save(p_visit jsonb, p_expected int, p_wake timestamptz,
    p_lease uuid default null, p_image text default null) returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  ref text := p_visit->>'reference';
  new_state text := p_visit->>'status';
  new_rev int := (p_visit->>'revision')::int;
  starts timestamptz := ((p_visit->>'date') || ' ' || (p_visit->>'time'))::timestamp at time zone 'America/New_York';
  occupied tstzrange := tstzrange(starts, starts + interval '150 minutes', '[)');
  old_row residential_visits;
begin
  if p_expected > 0 then
    select * into old_row from residential_visits where reference = ref for update;
    if not found or old_row.revision <> p_expected or old_row.lease_id is distinct from p_lease
       or p_lease is null or new_rev not in (p_expected, p_expected + 1) then
      raise exception 'STALE_VISIT';
    end if;
  end if;
  if (p_expected = 0 or starts <> lower(old_row.slot) or
     (new_state in ('checkout','pending','confirmed') and new_state <> old_row.state))
     and starts <= clock_timestamp() then
    raise exception 'PAST_VISIT';
  end if;
  if p_expected = 0 then
    insert into residential_visits(reference, request_id, token, revision, visit, slot, state, wake_at)
      values (ref, (p_visit->>'requestId')::uuid, (p_visit->>'token')::uuid, new_rev, p_visit, occupied, new_state, p_wake);
    if p_image is not null then insert into residential_files values (ref, p_image); end if;
  else
    update residential_visits set visit = p_visit, revision = new_rev, slot = occupied, state = new_state,
      wake_at = p_wake, lease_id = null, lease_until = null where reference = ref;
  end if;
end $$;

revoke execute on function public.residential_limit(text,int), public.residential_claim(text,int,uuid),
  public.residential_save(jsonb,int,timestamptz,uuid,text) from public, anon, authenticated;
grant execute on function public.residential_limit(text,int), public.residential_claim(text,int,uuid),
  public.residential_save(jsonb,int,timestamptz,uuid,text) to service_role;
