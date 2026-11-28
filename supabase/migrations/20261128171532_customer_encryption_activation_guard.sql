-- Supabase's safeupdate extension rejects UPDATE without an explicit predicate.
begin;
create or replace function public.booking_customer_encryption_activate() returns boolean
language plpgsql security definer set search_path='' as $$
begin
 lock table public.guest_profiles,public.booking_appointments,private.booking_monthly_series,private.notification_outbox,private.booking_idempotency in share row exclusive mode;
 if exists(select 1 from jsonb_each(public.booking_customer_encryption_status()->'remaining') x where (x.value::text)::bigint>0) then
  raise exception 'customer_plaintext_remaining';
 end if;
 update private.customer_encryption_settings set enforced=true where singleton=true;
 return true;
end $$;
revoke all on function public.booking_customer_encryption_activate() from public,anon,authenticated;
grant execute on function public.booking_customer_encryption_activate() to service_role;
notify pgrst,'reload schema';
commit;
