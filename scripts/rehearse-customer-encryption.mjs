// Restore the approved encrypted backup into an owner-only disposable local DB.
// No network calls or emails. Customer values are never printed on failure.
import {createRequire} from 'node:module';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {readCustomerBackup} from './customer-db-backup.mjs';
import {transformCustomerData,encryptCustomerField,decryptCustomerField} from '../lib/server/customerData.js';
const require=createRequire(import.meta.url),EmbeddedPostgres=require('embedded-postgres').default;
const snapshot=await readCustomerBackup(process.argv[2]);
const tmp=await mkdtemp(path.join(os.tmpdir(),'demeters-encryption-rehearsal-'));
const pg=new EmbeddedPostgres({databaseDir:path.join(tmp,'data'),user:'postgres',password:'isolated-rehearsal-only',port:55441,persistent:false,postgresFlags:['-k',tmp,'-c','listen_addresses=127.0.0.1'],onLog:()=>{},onError:()=>{}});
const quote=value=>'"'+value.replaceAll('"','""')+'"';
const relation=t=>quote(t.schema)+'.'+quote(t.name);
const role=r=>r==='PUBLIC'?'PUBLIC':quote(r);
const migrations=['20261128171240_security_hardening_core.sql','20261128171244_security_hardening_auth.sql','20261128171248_security_hardening_outbox.sql','20261128171251_booking_reminders_and_cancellation.sql','20261128171255_customer_data_encryption.sql','20261128171532_customer_encryption_activation_guard.sql'];
let client,phase='initialise';
try{
 await pg.initialise();await pg.start();client=pg.getPgClient();await client.connect();
 phase='schema:prerequisites';
 await client.query(`create role anon nologin;create role authenticated nologin;create role service_role nologin bypassrls;
 create schema auth;create schema private;create schema extensions;create extension btree_gist with schema extensions;
 grant usage on schema auth to authenticated,service_role;
 create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
 create table auth.sessions(id uuid primary key,user_id uuid references auth.users(id));
 create table auth.mfa_factors(id uuid primary key,user_id uuid references auth.users(id),status text);
 create function auth.uid() returns uuid language sql stable as $$select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid$$;
 create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb,'{}'::jsonb)$$;
 set check_function_bodies=off;set search_path=public,extensions,pg_catalog;`);
 for(const sequence of snapshot.sequences||[])await client.query(`create sequence ${quote(sequence.schemaname)}.${quote(sequence.sequencename)} as ${sequence.data_type} increment ${sequence.increment_by} minvalue ${sequence.min_value} maxvalue ${sequence.max_value} start ${sequence.start_value} cache ${sequence.cache_size} ${sequence.cycle?'cycle':'no cycle'}`);
 for(const table of snapshot.tables){
  phase='schema:table:'+table.name;
  const columns=table.columns.map(c=>`${quote(c.name)} ${c.type}${c.generated?` generated always as (${c.default}) stored`:c.identity?` generated ${c.identity==='a'?'always':'by default'} as identity`:c.default?` default ${c.default}`:''}${c.notnull?' not null':''}`);
  await client.query(`create table ${relation(table)}(${columns.join(',')})`);
 }
 phase='schema:functions';for(const fn of snapshot.functions)await client.query(fn.definition);
 phase='restore:auth-identities';
 await client.query('insert into auth.users select * from jsonb_populate_recordset(null::auth.users,$1)',[JSON.stringify(snapshot.auth_users||[])]);
 for(const table of snapshot.tables){
  phase='restore:data:'+table.name;
  const rows=snapshot.data[table.schema+'.'+table.name];
  if(!Array.isArray(rows))throw new Error('snapshot_table_data_missing');
  if(rows.length){
   const columns=table.columns.filter(c=>!c.generated).map(c=>quote(c.name)).join(',');
   await client.query(`insert into ${relation(table)}(${columns}) overriding system value select ${columns} from jsonb_populate_recordset(null::${relation(table)},$1)`,[JSON.stringify(rows)]);
  }
 }
 phase='schema:constraints';
 for(const type of ['p','u','c','x','f'])for(const table of snapshot.tables)for(const constraint of table.constraints.filter(c=>c.type===type))await client.query(`alter table ${relation(table)} add constraint ${quote(constraint.name)} ${constraint.definition}`);
 phase='schema:indexes';for(const table of snapshot.tables)for(const index of table.indexes)await client.query(index);
 phase='schema:policies';
 for(const policy of snapshot.policies||[])await client.query(`create policy ${quote(policy.policyname)} on ${quote(policy.schemaname)}.${quote(policy.tablename)} as ${policy.permissive} for ${policy.cmd} to ${policy.roles.map(role).join(',')}${policy.qual?' using('+policy.qual+')':''}${policy.with_check?' with check('+policy.with_check+')':''}`);
 for(const grant of snapshot.schema_grants||[])await client.query(`grant ${grant.privilege} on schema ${quote(grant.schema)} to ${role(grant.role)}`);
 for(const fn of snapshot.functions){
  await client.query(`revoke all on function ${fn.signature} from public,anon,authenticated,service_role`);
  for(const grant of fn.grants)await client.query(`grant ${grant.privilege} on function ${fn.signature} to ${role(grant.role)}`);
 }
 for(const table of snapshot.tables){
  for(const grant of table.grants)await client.query(`grant ${grant.privilege} on table ${relation(table)} to ${role(grant.role)}`);
  if(table.rls)await client.query(`alter table ${relation(table)} enable row level security`);
  for(const trigger of table.triggers)await client.query(trigger);
 }
 for(const sequence of snapshot.sequences||[])if(sequence.last_value!==null)await client.query('select setval($1,$2,true)',[sequence.schemaname+'.'+sequence.sequencename,sequence.last_value]);
 console.log(JSON.stringify({restoreVerified:true,tables:snapshot.tables.length,appointments:snapshot.data['public.booking_appointments'].length}));
 for(const migration of migrations){
  phase='migration:'+migration;
  await client.query(await readFile(new URL('../supabase/migrations/'+migration,import.meta.url),'utf8'));
  console.log(JSON.stringify({migration,applied:true}));
 }
 const meta=async()=>(await client.query("select to_jsonb(a)-array['guest_name','guest_email','guest_phone','guest_email_lookup'] row from public.booking_appointments a order by id")).rows;
 const before=await meta();
 phase='rehearsal:backfill';
 for(const table of ['profiles','monthly','appointments','outbox','idempotency']){
  let cursor='',changed=0;
  for(;;){
   const page=(await client.query('select public.booking_customer_data_page($1,$2,100) rows',[table,cursor])).rows[0].rows;
   if(!page.length)break;
   const updates=[];
   for(const row of page){
    const options={profile:table==='profiles'},after=transformCustomerData(row.data,encryptCustomerField,options);
    if(!isDeepStrictEqual(transformCustomerData(after,decryptCustomerField,options),transformCustomerData(row.data,decryptCustomerField,options)))throw new Error('rehearsal_roundtrip_failed');
    if(!isDeepStrictEqual(row.data,after))updates.push({id:row.id,before:row.data,after});
   }
   if(updates.length)changed+=(await client.query('select public.booking_customer_data_batch($1,$2) n',[table,JSON.stringify(updates)])).rows[0].n;
   cursor=page.at(-1).id;
  }
  console.log(JSON.stringify({table,encrypted:changed}));
 }
 if(!isDeepStrictEqual(before,await meta()))throw new Error('appointment_metadata_changed');
 phase='rehearsal:activate';await client.query('select public.booking_customer_encryption_activate()');
 console.log(JSON.stringify({verified:true,status:(await client.query('select public.booking_customer_encryption_status() status')).rows[0].status}));
}catch(error){
 console.error(JSON.stringify({failed:true,phase,code:error.code||'rehearsal_failed',constraint:error.constraint,table:error.table,column:error.column,...(/^(schema:|migration:)/.test(phase)?{message:error.message}:{})}));
 process.exitCode=1;
}finally{
 if(client)await client.end();await pg.stop().catch(()=>{});await rm(tmp,{recursive:true,force:true});
}
