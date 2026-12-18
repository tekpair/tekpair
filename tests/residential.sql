-- Run as a database owner after the residential migration on a test database.
begin;
set local plpgsql.check_asserts = on;
set local time zone 'UTC';

do $$
declare
  client_role text;
  table_name text;
  routine text;
begin
  foreach client_role in array array['anon', 'authenticated'] loop
    foreach table_name in array array['residential_visits', 'residential_files', 'residential_limits'] loop
      assert not has_table_privilege(client_role, 'public.' || table_name, 'select,insert,update,delete'),
        client_role || ' can access ' || table_name;
    end loop;
    foreach routine in array array[
      'residential_save(jsonb,int,timestamptz,uuid,text)',
      'residential_claim(text,int,uuid)',
      'residential_limit(text,int)'
    ] loop
      assert not has_function_privilege(client_role, 'public.' || routine, 'execute'),
        client_role || ' can call ' || routine;
    end loop;
  end loop;
end $$;

-- Each failed write runs inside a subtransaction so the outer test can continue.
create function pg_temp.reject_visit(data jsonb, expected text, revision int default 0, lease uuid default null)
returns void language plpgsql as $$
begin
  perform public.residential_save(data, revision, null, lease);
  raise exception 'Unexpected success, expected %', expected;
exception when others then
  if sqlstate <> expected and sqlerrm <> expected then raise; end if;
end $$;

set local role service_role;
do $$
declare
  first_visit jsonb := jsonb_build_object(
    'reference', 'TEST-ONE', 'requestId', gen_random_uuid(), 'token', gen_random_uuid(),
    'revision', 1, 'status', 'checkout', 'date', '2150-01-10', 'time', '10:00',
    'household', 'test-home', 'promo', 'HOLIDAY10'
  );
  second_visit jsonb := first_visit || jsonb_build_object(
    'reference', 'TEST-TWO', 'requestId', gen_random_uuid(), 'token', gen_random_uuid(),
    'status', 'invited', 'time', '12:30'
  );
  lease uuid := gen_random_uuid();
  other_lease uuid := gen_random_uuid();
  changed jsonb;
  confirmed jsonb;
  old_date date := (now() at time zone 'America/New_York')::date - 1;
begin
  perform pg_temp.reject_visit(first_visit || jsonb_build_object('date', old_date), 'PAST_VISIT');
  perform public.residential_save(first_visit, 0, now(), null, 'test-photo');
  assert (select slot from public.residential_visits where reference = 'TEST-ONE')
    = tstzrange('2150-01-10 15:00Z', '2150-01-10 17:30Z', '[)'), 'Expected 150 minutes Eastern';
  assert (select image from public.residential_files where reference = 'TEST-ONE') = 'test-photo';

  -- The second concurrent promotion claim fails even at a conflict-free time.
  perform pg_temp.reject_visit(second_visit, '23505');
  second_visit := second_visit - 'promo';
  perform pg_temp.reject_visit(second_visit || '{"time":"12:29"}', '23P01');
  perform pg_temp.reject_visit(second_visit || '{"time":"07:31"}', '23P01');
  perform public.residential_save(second_visit, 0, null);

  assert public.residential_claim('TEST-ONE', 1, lease) = first_visit;
  assert public.residential_claim('TEST-ONE', 1, other_lease) is null;
  update public.residential_visits set lease_until = now() - interval '1 minute' where reference = 'TEST-ONE';
  assert public.residential_claim('TEST-ONE', 1, other_lease) = first_visit;
  perform pg_temp.reject_visit(first_visit, 'STALE_VISIT', 1, lease);
  perform pg_temp.reject_visit(first_visit || '{"revision":3}', 'STALE_VISIT', 1, other_lease);

  confirmed := first_visit || '{"revision":2,"status":"confirmed","payment":"paid",
    "approvedBy":"staff","acceptedAt":"2149-12-24T10:00:00Z","paymentId":"square-test"}';
  perform pg_temp.reject_visit(confirmed - 'approvedBy', '23514', 1, other_lease);
  perform pg_temp.reject_visit(confirmed - 'acceptedAt', '23514', 1, other_lease);
  perform pg_temp.reject_visit(confirmed - 'paymentId', '23514', 1, other_lease);
  perform pg_temp.reject_visit(confirmed || '{"payment":"failed"}', '23514', 1, other_lease);
  perform public.residential_save(confirmed, 1, null, other_lease);
  assert public.residential_claim('TEST-ONE', 1, lease) is null;
  assert public.residential_claim('TEST-ONE', 2, lease) = confirmed;

  -- A staff reschedule cannot move the booking into the buffer or into the past.
  changed := confirmed || '{"revision":3,"time":"15:00"}';
  perform pg_temp.reject_visit(changed || '{"time":"14:59"}', '23P01', 2, lease);
  perform pg_temp.reject_visit(changed || jsonb_build_object('date', old_date), 'PAST_VISIT', 2, lease);
  assert (select visit from public.residential_visits where reference = 'TEST-ONE') = confirmed;
  perform public.residential_save(changed, 2, null, lease);
  assert public.residential_claim('TEST-ONE', 3, lease) = changed;
  perform public.residential_save(changed || '{"status":"cancelled","revision":4}', 3, null, lease);

  -- A replacement booking may reuse both the canceled slot and household offer.
  perform public.residential_save(first_visit || jsonb_build_object(
    'reference', 'TEST-THREE', 'requestId', gen_random_uuid(), 'token', gen_random_uuid(), 'time', '15:00'
  ), 0, null);
end $$;
rollback;
