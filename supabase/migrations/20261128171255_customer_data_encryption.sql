-- Application-layer AEAD: PostgreSQL never receives the encryption keys.
-- Apply after the hardening + reminder migrations, before deploying the new app.
begin;
do $$ begin
 if to_regclass('private.notification_outbox') is null or to_regclass('private.booking_idempotency') is null
 or to_regprocedure('private.queue_appointment_reminder()') is null then
  raise exception 'Apply/reconcile the hardening and reminder migrations before customer encryption';
 end if;
end $$;

create function private.customer_email_lookup(value text) returns text
language sql immutable strict set search_path='' as $$
 select case when value like 'enc:v1:%' then split_part(value,':',4)
 else encode(sha256(convert_to(lower(trim(value)),'UTF8')),'hex') end
$$;
revoke all on function private.customer_email_lookup(text) from public,anon;
grant execute on function private.customer_email_lookup(text) to authenticated,service_role;
alter table public.booking_appointments add column guest_email_lookup text
 generated always as (private.customer_email_lookup(guest_email)) stored;
alter table private.booking_monthly_series add column guest_email_lookup text
 generated always as (private.customer_email_lookup(guest_email)) stored;
create index booking_customer_email_idx on public.booking_appointments(guest_email_lookup) where guest_email_lookup is not null;
create index monthly_customer_email_idx on private.booking_monthly_series(guest_email_lookup) where active;

-- Preserve the plaintext validation for the transition; accept bounded envelopes.
alter table public.guest_profiles drop constraint guest_profiles_full_name_check;
alter table public.guest_profiles drop constraint guest_profiles_phone_check;
alter table public.guest_profiles add constraint guest_profiles_full_name_check check(
 char_length(full_name) between 2 and 120 or (full_name like 'enc:v1:%' and char_length(full_name)<=4096));
alter table public.guest_profiles add constraint guest_profiles_phone_check check(
 char_length(phone) between 7 and 24 or (phone like 'enc:v1:%' and char_length(phone)<=4096));

-- Patch the two existing matching expressions without replacing their scheduling
-- and access checks. Fail on unexpected function drift instead of guessing.
do $$ declare src text; begin
 select pg_get_functiondef('private.materialize_monthly(date,date,text)'::regprocedure) into src;
 if position('a.guest_email=s.guest_email' in src)=0 then raise exception 'Unexpected monthly materializer definition';end if;
 execute replace(src,'a.guest_email=s.guest_email','a.guest_email_lookup=s.guest_email_lookup');
 select pg_get_functiondef('private.check_monthly_conflicts(public.booking_appointments)'::regprocedure) into src;
 if position('b.guest_email=booking_monthly_series.guest_email' in src)=0 then raise exception 'Unexpected monthly conflict definition';end if;
 execute replace(src,'b.guest_email=booking_monthly_series.guest_email','b.guest_email_lookup=booking_monthly_series.guest_email_lookup');
 select pg_get_functiondef('private.queue_appointment_reminder()'::regprocedure) into src;
 src:=replace(replace(src,'new.guest_email,new.service_id','new.guest_email_lookup,new.service_id'),'old.guest_email,old.service_id','old.guest_email_lookup,old.service_id');
 execute src;
end $$;

-- Capture lookup identities before redaction. A verified guest can also own
-- a formerly manual monthly rule whose user_id has not yet been populated.
create or replace function private.anonymize_deleted_guest() returns trigger
language plpgsql security definer set search_path='' as $$
declare previous_claims text:=current_setting('request.jwt.claims',true); email_keys text[];
begin
 perform set_config('request.jwt.claims','{}',true);
 select array_agg(distinct guest_email_lookup) into email_keys from public.booking_appointments where user_id=old.id and guest_email_lookup is not null;
 delete from public.trusted_devices where user_id=old.id;
 delete from private.booking_idempotency where user_id=old.id;
 update private.notification_outbox set payload='{}',status='failed',last_error='identity_deleted',lease_token=null,lease_until=null
 where payload->'booking'->>'user_id'=old.id::text
 or private.customer_email_lookup(payload->'booking'->>'guest_email')=any(email_keys)
 or (kind='admin_otp' and payload->>'email'=lower(old.email));
 update public.booking_appointments set user_id=null,guest_email=null,guest_phone=null,guest_name='Törölt vendég'
 where user_id=old.id or (user_id is null and guest_email_lookup=any(email_keys));
 update private.booking_monthly_series set guest_email=null,guest_phone='',guest_name='Törölt vendég',active=false
 where user_id=old.id or (user_id is null and guest_email_lookup=any(email_keys));
 perform set_config('request.jwt.claims',coalesce(previous_claims,''),true);
 return old;
end $$;

create table private.customer_encryption_settings (
 singleton boolean primary key default true check(singleton), enforced boolean not null default false
);
insert into private.customer_encryption_settings(singleton) values(true);
alter table private.customer_encryption_settings enable row level security;
revoke all on private.customer_encryption_settings from public,anon,authenticated,service_role;

-- Count remaining plaintext in supported fields, including copied JSON snapshots.
-- Constants used by the existing account-deletion routine contain no customer PII.
create function private.customer_plaintext_count(data jsonb) returns integer
language plpgsql immutable set search_path='' as $$
declare pair record; n integer:=0; value text;
begin
 if jsonb_typeof(data)='array' then
  for pair in select v from jsonb_array_elements(data) v loop n:=n+private.customer_plaintext_count(pair.v);end loop;
 elsif jsonb_typeof(data)='object' then
  for pair in select * from jsonb_each(data) loop
   if pair.key in ('guest_name','guest_email','guest_phone','full_name','phone') and jsonb_typeof(pair.value)<>'null' then
    value:=pair.value#>>'{}';
    if value not in ('','Törölt vendég') and value !~ '^enc:v1:[a-zA-Z0-9_-]{1,32}:(-|[a-f0-9]{64}):[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]+$' then n:=n+1;end if;
   else n:=n+private.customer_plaintext_count(pair.value);end if;
  end loop;
 end if;
 return n;
end $$;
revoke all on function private.customer_plaintext_count(jsonb) from public,anon,authenticated,service_role;

create function private.guard_customer_encryption() returns trigger
language plpgsql security definer set search_path='' as $$
declare required boolean;
begin
 -- A stale REPEATABLE READ snapshot must fail instead of bypassing activation.
 select enforced into required from private.customer_encryption_settings for share;
 if required and private.customer_plaintext_count(to_jsonb(new))>0 then
  raise exception using errcode='23514',message='customer_encryption_required';
 end if;
 return new;
end $$;
revoke all on function private.guard_customer_encryption() from public,anon,authenticated,service_role;
create trigger customer_encryption before insert or update on public.guest_profiles for each row execute function private.guard_customer_encryption();
create trigger customer_encryption before insert or update on public.booking_appointments for each row execute function private.guard_customer_encryption();
create trigger customer_encryption before insert or update on private.booking_monthly_series for each row execute function private.guard_customer_encryption();
create trigger customer_encryption before insert or update on private.notification_outbox for each row execute function private.guard_customer_encryption();
create trigger customer_encryption before insert or update on private.booking_idempotency for each row execute function private.guard_customer_encryption();

-- A CAS backfill must not send emails, alter revisions or create audit events.
-- This transaction-local flag is set only inside the service-only batch function.
do $$ declare sig text; src text; result text; begin
 foreach sig in array array['private.queue_booking_notification()','private.queue_appointment_reminder()',
 'private.audit_mutation()','private.bump_revision()','public.touch_guest_profile_updated_at()',
 'private.guard_guest_quota()','private.guard_booking_schedule()'] loop
  select pg_get_functiondef(to_regprocedure(sig)) into src;
  if src is null then raise exception 'Missing required trigger %',sig;end if;
  result:=case when sig in ('private.bump_revision()','public.touch_guest_profile_updated_at()',
   'private.guard_guest_quota()','private.guard_booking_schedule()') then 'new' else 'null' end;
  execute regexp_replace(src,'\mbegin\M',E'begin\n if current_setting(''demeters.customer_data_backfill'',true)=''on'' then return '||result||E';end if;\n','i');
 end loop;
end $$;

-- Whitelisted storage descriptors: no caller-supplied SQL identifiers or schemas.
create function private.customer_storage(name text) returns table(relation text,key_sql text,columns text[])
language sql immutable set search_path='' as $$
 select s.relation,s.key_sql,s.columns from (values
 ('profiles','public.guest_profiles','t.user_id::text',array['full_name','phone']),
 ('appointments','public.booking_appointments','t.id::text',array['guest_name','guest_email','guest_phone']),
 ('monthly','private.booking_monthly_series','t.id::text',array['guest_name','guest_email','guest_phone']),
 ('outbox','private.notification_outbox','t.id::text',array['payload']),
 ('idempotency','private.booking_idempotency','t.user_id::text||''/''||t.key::text',array['result'])
 ) s(name,relation,key_sql,columns) where s.name=$1
$$;
revoke all on function private.customer_storage(text) from public,anon,authenticated,service_role;

create function public.booking_customer_data_page(p_table text,p_after text default '',p_limit integer default 100) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s record; result jsonb;
begin
 select * into s from private.customer_storage(p_table);
 if s.relation is null or p_after is null or p_limit not between 1 and 100 then raise exception 'invalid_customer_migration';end if;
 execute format('select coalesce(jsonb_agg(jsonb_build_object(''id'',row_key,''data'',data) order by row_key),''[]''::jsonb) from
 (select %s as row_key,(select jsonb_object_agg(e.key,e.value) from jsonb_each(to_jsonb(t)) e where e.key=any($1)) data
 from %s t where (%s)>$2 order by (%s) limit $3) rows',s.key_sql,s.relation,s.key_sql,s.key_sql)
 into result using s.columns,p_after,p_limit;
 return result;
end $$;

create function public.booking_customer_data_batch(p_table text,p_rows jsonb) returns integer
language plpgsql security definer set search_path='' as $$
declare s record; r jsonb; assignments text; changed integer; total integer:=0; previous_flag text;
begin
 select * into s from private.customer_storage(p_table);
 if s.relation is null or jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows)>100 then raise exception 'invalid_customer_migration';end if;
 select string_agg(format('%I=(jsonb_populate_record(null::%s,$2)).%I',c,s.relation,c),',') into assignments from unnest(s.columns) c;
 previous_flag:=current_setting('demeters.customer_data_backfill',true);
 perform set_config('demeters.customer_data_backfill','on',true);
 for r in select * from jsonb_array_elements(p_rows) loop
  if jsonb_typeof(r->'after') is distinct from 'object' or jsonb_typeof(r->'before') is distinct from 'object'
   or (select array_agg(k order by k) from jsonb_object_keys(r->'after') k) is distinct from (select array_agg(c order by c) from unnest(s.columns) c)
   or private.customer_plaintext_count(r->'after')<>0 then raise exception 'invalid_customer_ciphertext';end if;
  execute format('update %s t set %s where (%s)=$1 and
   (select jsonb_object_agg(e.key,e.value) from jsonb_each(to_jsonb(t)) e where e.key=any($4))=$3',s.relation,assignments,s.key_sql)
   using r->>'id',r->'after',r->'before',s.columns;
  get diagnostics changed=row_count;
  if changed<>1 then raise exception using errcode='40001',message='customer_migration_conflict';end if;
  total:=total+changed;
 end loop;
 perform set_config('demeters.customer_data_backfill',coalesce(previous_flag,''),true);
 return total;
end $$;

create function public.booking_customer_encryption_status() returns jsonb
language plpgsql security definer set search_path='' as $$
declare s record; n bigint; remaining jsonb:='{}';
begin
 for s in select * from private.customer_storage('profiles') union all select * from private.customer_storage('appointments')
 union all select * from private.customer_storage('monthly') union all select * from private.customer_storage('outbox')
 union all select * from private.customer_storage('idempotency') loop
  execute format('select count(*) from %s t where private.customer_plaintext_count(
   (select jsonb_object_agg(e.key,e.value) from jsonb_each(to_jsonb(t)) e where e.key=any($1)))>0',s.relation) into n using s.columns;
  remaining:=remaining||jsonb_build_object(s.relation,n);
 end loop;
 return jsonb_build_object('enforced',(select enforced from private.customer_encryption_settings),'remaining',remaining);
end $$;

create function public.booking_customer_encryption_activate() returns boolean
language plpgsql security definer set search_path='' as $$
begin
 -- Lock out concurrent plaintext writers between validation and activation.
 lock table public.guest_profiles,public.booking_appointments,private.booking_monthly_series,private.notification_outbox,private.booking_idempotency in share row exclusive mode;
 if exists(select 1 from jsonb_each(public.booking_customer_encryption_status()->'remaining') x where (x.value::text)::bigint>0) then
  raise exception 'customer_plaintext_remaining';
 end if;
 update private.customer_encryption_settings set enforced=true;
 return true;
end $$;
revoke all on function public.booking_customer_data_page(text,text,integer),public.booking_customer_data_batch(text,jsonb),
 public.booking_customer_encryption_status(),public.booking_customer_encryption_activate() from public,anon,authenticated;
grant execute on function public.booking_customer_data_page(text,text,integer),public.booking_customer_data_batch(text,jsonb),
 public.booking_customer_encryption_status(),public.booking_customer_encryption_activate() to service_role;
notify pgrst,'reload schema';
commit;
