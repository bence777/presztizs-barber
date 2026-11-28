-- Read-only export for encrypted client-side backup and local migration rehearsal.
-- Contains customer data: consume programmatically; never print the result.
select jsonb_build_object(
 'project','fdvhdpguhqjmoojarurz','created_at',now(),
 'tables',(select jsonb_agg(jsonb_build_object('schema',n.nspname,'name',c.relname,'rls',c.relrowsecurity,
  'columns',(select jsonb_agg(jsonb_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),'notnull',a.attnotnull,'identity',a.attidentity,'generated',a.attgenerated,'default',pg_get_expr(d.adbin,d.adrelid)) order by a.attnum)
   from pg_attribute a left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped),
  'constraints',(select coalesce(jsonb_agg(jsonb_build_object('name',x.conname,'type',x.contype,'definition',pg_get_constraintdef(x.oid))), '[]'::jsonb) from pg_constraint x where x.conrelid=c.oid),
  'indexes',(select coalesce(jsonb_agg(pg_get_indexdef(i.indexrelid)),'[]'::jsonb) from pg_index i where i.indrelid=c.oid and not exists(select 1 from pg_constraint x where x.conindid=i.indexrelid)),
  'triggers',(select coalesce(jsonb_agg(pg_get_triggerdef(t.oid)),'[]'::jsonb) from pg_trigger t where t.tgrelid=c.oid and not t.tgisinternal),
  'grants',(select coalesce(jsonb_agg(jsonb_build_object('role',case when x.grantee=0 then 'PUBLIC' else r.rolname end,'privilege',x.privilege_type)),'[]'::jsonb) from aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) x left join pg_roles r on r.oid=x.grantee where x.grantee=0 or r.rolname in ('anon','authenticated','service_role'))
 ) order by n.nspname,c.relname) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','private') and c.relkind='r'),
 'functions',(select jsonb_agg(jsonb_build_object('definition',pg_get_functiondef(p.oid),'signature',n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
  'grants',(select coalesce(jsonb_agg(jsonb_build_object('role',case when x.grantee=0 then 'PUBLIC' else r.rolname end,'privilege',x.privilege_type)),'[]'::jsonb) from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x left join pg_roles r on r.oid=x.grantee where x.grantee=0 or r.rolname in ('anon','authenticated','service_role'))
 ) order by n.nspname,p.proname,p.oid) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','private') and p.prokind='f' and not exists(select 1 from pg_depend d where d.classid='pg_proc'::regclass and d.objid=p.oid and d.deptype='e')),
 'policies',(select jsonb_agg(to_jsonb(p)) from pg_policies p where p.schemaname in ('public','private')),
 'sequences',(select jsonb_agg(to_jsonb(s)||jsonb_build_object('start_value',s.start_value::text,'min_value',s.min_value::text,'max_value',s.max_value::text,'increment_by',s.increment_by::text,'last_value',s.last_value::text)) from pg_sequences s where s.schemaname in ('public','private')),
 'schema_grants',(select jsonb_agg(jsonb_build_object('schema',n.nspname,'role',case when x.grantee=0 then 'PUBLIC' else r.rolname end,'privilege',x.privilege_type)) from pg_namespace n cross join lateral aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) x left join pg_roles r on r.oid=x.grantee where n.nspname in ('public','private') and (x.grantee=0 or r.rolname in ('anon','authenticated','service_role'))),
 'auth_users',(select jsonb_agg(jsonb_build_object('id',id,'email',email,'email_confirmed_at',email_confirmed_at)) from auth.users),
 'data',jsonb_build_object(
  'public.booking_staff',(select coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) from public.booking_staff t),
  'public.booking_services',(select coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) from public.booking_services t),
  'public.booking_hours',(select coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) from public.booking_hours t),
  'public.booking_managers',(select coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) from public.booking_managers t),
  'public.booking_time_off',(select coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) from public.booking_time_off t),
  'public.booking_appointments',(select coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) from public.booking_appointments t),
  'public.guest_profiles',(select coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) from public.guest_profiles t),
  'public.trusted_devices',(select coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) from public.trusted_devices t),
  'private.booking_monthly_series',(select coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) from private.booking_monthly_series t),
  'private.booking_monthly_exceptions',(select coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) from private.booking_monthly_exceptions t),
  'private.rate_limits',(select coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) from private.rate_limits t)
 )) as snapshot;
