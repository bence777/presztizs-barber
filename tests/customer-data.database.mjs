import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import './fixtures/customer-data.mjs';
import {encryptCustomerField,decryptCustomerField,transformCustomerData,customerEmailLookup,encryptCustomerRequest} from '../lib/server/customerData.js';

export async function customerDataDatabase({client,check,owner,barber,identity}){
 await client.query('reset role');
 await client.query("select set_config('request.jwt.claims','{}',false)");
 const guest='c0000000-0000-4000-8000-000000000001',onlineGuest='c0000000-0000-4000-8000-000000000002';
 await client.query("insert into auth.users values($1,'encrypted.monthly@example.invalid',now()),($2,'secure.online@example.invalid',now())",[guest,onlineGuest]);
 await client.query("insert into public.guest_profiles(user_id,full_name,phone) values($1,'Encrypted Profile','+36301234567')",[guest]);
 const snapshot=async()=>({
  bookings:(await client.query("select to_jsonb(a)-array['guest_name','guest_phone','guest_email','guest_email_lookup'] data from public.booking_appointments a order by id")).rows,
  outbox:(await client.query('select id,status,available_at,attempts from private.notification_outbox order by id')).rows,
  audit:(await client.query('select count(*)::int n from private.security_audit_log')).rows[0].n,
  profiles:(await client.query('select user_id,updated_at from public.guest_profiles order by user_id')).rows,
 });
 let before;
 await check('customer encryption migration adds lookup indexes without changing bookings or granting browser access',async()=>{
  before=await snapshot();
  await client.query(await readFile(new URL('../supabase/migrations/20261128171255_customer_data_encryption.sql',import.meta.url),'utf8'));
  await client.query(await readFile(new URL('../supabase/migrations/20261128171532_customer_encryption_activation_guard.sql',import.meta.url),'utf8'));
  assert.deepEqual(await snapshot(),before);
  for(const signature of ['booking_customer_data_page(text,text,integer)','booking_customer_data_batch(text,jsonb)','booking_customer_encryption_status()','booking_customer_encryption_activate()']){
   for(const role of ['anon','authenticated'])assert.equal((await client.query('select has_function_privilege($1,$2,\'EXECUTE\') allowed',[role,'public.'+signature])).rows[0].allowed,false);
   assert.equal((await client.query('select has_function_privilege(\'service_role\',$1,\'EXECUTE\') allowed',['public.'+signature])).rows[0].allowed,true);
  }
  await assert.rejects(()=>client.query('select public.booking_customer_encryption_activate()'),/customer_plaintext_remaining/);
 });
 async function backfill(){
  let changed=0;
  for(const table of ['profiles','monthly','appointments','outbox','idempotency']){
   let cursor='';
   for(;;){
    const page=(await client.query('select public.booking_customer_data_page($1,$2,10) rows',[table,cursor])).rows[0].rows;
    if(!page.length)break;
    const updates=[];
    for(const row of page){
     const options={profile:table==='profiles'};
     const after=transformCustomerData(row.data,encryptCustomerField,options);
     assert.deepEqual(transformCustomerData(after,decryptCustomerField,options),transformCustomerData(row.data,decryptCustomerField,options));
     if(JSON.stringify(after)!==JSON.stringify(row.data))updates.push({id:row.id,before:row.data,after});
    }
    if(updates.length)changed+=(await client.query('select public.booking_customer_data_batch($1,$2) n',[table,JSON.stringify(updates)])).rows[0].n;
    cursor=page.at(-1).id;
   }
  }
  return changed;
 }
 await check('backfill encrypts all stored contact copies, preserves metadata and queues no mail; replay is idempotent',async()=>{
  assert.ok(await backfill()>0);
  assert.deepEqual(await snapshot(),before);
  const status=(await client.query('select public.booking_customer_encryption_status() s')).rows[0].s;
  assert.ok(Object.values(status.remaining).every(n=>n===0));
  assert.equal(await backfill(),0);
  const profiles=(await client.query('select full_name,phone from public.guest_profiles')).rows;
  assert.ok(profiles.length>0);
  for(const p of profiles){assert.match(p.full_name,/^enc:v1:/);assert.match(p.phone,/^enc:v1:/);assert.ok(decryptCustomerField(p.full_name,'name'));}
 });
 await check('CAS backfill rejects stale snapshots, non-whitelisted storage and plaintext replacement',async()=>{
  await assert.rejects(()=>client.query("select public.booking_customer_data_page('auth.users')"),/invalid_customer_migration/);
  const row=(await client.query("select public.booking_customer_data_page('profiles') rows")).rows[0].rows[0];
  const after=transformCustomerData({full_name:'Changed',phone:'+36301234567'},encryptCustomerField,{profile:true});
  await assert.rejects(()=>client.query('select public.booking_customer_data_batch($1,$2)',['profiles',JSON.stringify([{id:row.id,before:{...row.data,phone:'stale'},after}])]),/customer_migration_conflict/);
  await assert.rejects(()=>client.query('select public.booking_customer_data_batch($1,$2)',['profiles',JSON.stringify([{id:row.id,before:row.data,after:{full_name:'Visible Name',phone:'+36301234567'}}])]),/invalid_customer_ciphertext/);
  assert.deepEqual((await client.query("select public.booking_customer_data_page('profiles') rows")).rows[0].rows[0],row);
 });
 await check('strict activation rejects subsequent plaintext writes, including nested outbox payloads',async()=>{
  assert.equal((await client.query('select public.booking_customer_encryption_activate() active')).rows[0].active,true);
  await client.query('set role service_role');
  await assert.rejects(()=>client.query("update public.guest_profiles set full_name='Visible Name'"),/customer_encryption_required/);
  await client.query('reset role');
  await assert.rejects(()=>client.query("insert into private.notification_outbox(dedup_key,kind,audience,payload) values('bad-plaintext','receipt','guest','{\"booking\":{\"guest_email\":\"exposed@example.com\"}}')"),/customer_encryption_required/);
 });
 let series;
 const email='encrypted.monthly@example.invalid';
 const service=(await client.query("select id from public.booking_services where staff_id='qa-one' and active and archived_at is null limit 1")).rows[0].id;
 await check('encrypted calendars preserve owner and barber RLS boundaries',async()=>{
  await identity(barber);
  const rows=(await client.query('select staff_id,guest_name from public.booking_appointments')).rows;
  assert.ok(rows.length>0);assert.ok(rows.every(r=>r.staff_id==='qa-one'));
  const encrypted=rows.find(r=>r.guest_name?.startsWith('enc:'));
  assert.ok(encrypted);assert.ok(decryptCustomerField(encrypted.guest_name,'name'));
  assert.equal((await client.query("update public.booking_appointments set status='cancelled' where staff_id='qa-two' returning id")).rowCount,0);
  await identity(owner);
  assert.ok((await client.query('select distinct staff_id from public.booking_appointments')).rowCount>1);
  await client.query('reset role');await client.query("select set_config('request.jwt.claims','{}',false)");
 });
 await check('monthly series retain encrypted contacts and match independent ciphertexts through the blind index',async()=>{
  const booking=encryptCustomerRequest('rpc/booking_create_monthly',{staff_id:'qa-one',service_id:service,starts_at:'2196-01-03 11:00+01',ends_at:'2196-01-03 11:30+01',guest_name:'Encrypted Monthly Guest',guest_phone:'+36301234567',guest_email:email,is_manual:true,status:'confirmed'});
  await identity(barber);
  const first=(await client.query('select * from public.booking_create_monthly($1)',[JSON.stringify(booking)])).rows[0];
  await client.query('reset role');await client.query("select set_config('request.jwt.claims','{}',false)");
  series=first.monthly_series_id;
  // A separately encrypted online snapshot has a different nonce, same index.
  const second=encryptCustomerRequest('booking_appointments',{guest_name:'Encrypted Monthly Guest',guest_email:email});
  assert.notEqual(second.guest_email,first.guest_email);
  await client.query(`insert into public.booking_appointments(user_id,staff_id,service_id,starts_at,ends_at,price_huf,is_manual,guest_name,guest_email)
   values($1,'qa-one',$2,'2196-01-04 12:00+01','2196-01-04 12:30+01',5000,true,$3,$4)`,[guest,service,second.guest_name,second.guest_email]);
  // Creation also checks four years of rule collisions; use a fresh later month.
  assert.equal((await client.query("select id from public.booking_appointments where monthly_series_id=$1 and monthly_date='2202-02-03'",[series])).rowCount,0);
  await client.query("select public.booking_materialize_monthly('2202-02-01','2202-03-01','qa-one')");
  const occurrence=(await client.query("select * from public.booking_appointments where monthly_series_id=$1 and monthly_date='2202-02-03'",[series])).rows[0];
  assert.equal(occurrence.guest_email_lookup,customerEmailLookup(email));
  assert.equal(occurrence.user_id,guest);
  assert.equal(decryptCustomerField(occurrence.guest_name,'name'),'Encrypted Monthly Guest');
  assert.equal(decryptCustomerField(occurrence.guest_email,'email'),email);
  // Moving the linked guest to another barber still sees the reserved monthly slot.
  const otherService=(await client.query("select id from public.booking_services where staff_id='qa-two' and active and archived_at is null limit 1")).rows[0].id;
  await assert.rejects(()=>client.query(`insert into public.booking_appointments(user_id,staff_id,service_id,starts_at,ends_at,price_huf,is_manual,guest_name)
   values($1,'qa-two',$2,'2202-03-03 11:00+01','2202-03-03 11:30+01',5000,true,$3)`,[guest,otherService,second.guest_name]),e=>e.code==='23P01');
 });
 await check('online booking RPC, transactional receipt and reminder store ciphertext; worker can recover the recipient',async()=>{
  const request=encryptCustomerRequest('rpc/booking_create_idempotent',{guest_email:'secure.online@example.invalid',guest_name:'Encrypted Online',guest_phone:'+36307778888',staff_id:'qa-one',service_id:service,starts_at:'2096-04-05 15:00+02',ends_at:'2096-04-05 15:30+02',price_huf:5000});
  const saved=(await client.query("select public.booking_create_idempotent($1,'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',$2,$3) r",[onlineGuest,'f'.repeat(64),JSON.stringify(request)])).rows[0].r;
  assert.ok(!saved.guest_email);assert.ok(saved.id);
  const jobs=(await client.query("select payload from private.notification_outbox where payload->'booking'->>'id'=$1",[saved.id])).rows;
  assert.ok(jobs.length>=3);
  for(const job of jobs){
   const raw=JSON.stringify(job.payload);assert.ok(!raw.includes('secure.online@example.invalid'));assert.ok(!raw.includes('Encrypted Online'));assert.ok(!raw.includes('+36307778888'));
   assert.equal(transformCustomerData(job.payload,decryptCustomerField).booking.guest_email,'secure.online@example.invalid');
  }
 });
 await check('account deletion still redacts encrypted snapshots and erases pending contact payloads',async()=>{
  await client.query('delete from auth.users where id=$1',[guest]);
  const remaining=(await client.query("select count(*)::int n from public.booking_appointments where guest_email_lookup=$1",[customerEmailLookup(email)])).rows[0].n;
  assert.equal(remaining,0);
  const rule=(await client.query('select guest_name,guest_email,guest_phone,active from private.booking_monthly_series where id=$1',[series])).rows[0];
  assert.deepEqual(rule,{guest_name:'Törölt vendég',guest_email:null,guest_phone:'',active:false});
 });
}
