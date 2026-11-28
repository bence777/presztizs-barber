// Preview by default. Run under a maintenance window with workers/writes paused.
// node --experimental-default-type=module --env-file=.env.local scripts/encrypt-customer-data.mjs --apply --activate
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {assertCustomerEncryptionConfigured,transformCustomerData,encryptCustomerField,decryptCustomerField} from '../lib/server/customerData.js';
assertCustomerEncryptionConfigured();
const apply=process.argv.includes('--apply'),activate=process.argv.includes('--activate');
if(activate&&!apply)throw new Error('--activate requires --apply');
if(!process.env.SUPABASE_SECRET_KEY?.startsWith('sb_secret_'))throw new Error('Missing server credential');
async function rpc(name,body={}){
 const response=await fetch(new URL(`/rest/v1/${name}`,process.env.SUPABASE_URL),{
  method:'POST',headers:{apikey:process.env.SUPABASE_SECRET_KEY,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(30000),
 });
 const result=await response.json();
 if(!response.ok)throw new Error(`Migration RPC ${name}: ${response.status}/${result.code||'failed'}`);
 return result;
}
for(const table of ['profiles','monthly','appointments','outbox','idempotency']){
 let cursor='',changed=0,scanned=0;
 for(;;){
  const page=await rpc('rpc/booking_customer_data_page',{p_table:table,p_after:cursor,p_limit:100});
  if(!Array.isArray(page))throw new Error('Invalid migration page');
  if(!page.length)break;
  const updates=[];
  for(const row of page){
   const options={profile:table==='profiles'};
   const after=transformCustomerData(row.data,encryptCustomerField,options);
   // Authenticates existing envelopes as well as checking every new ciphertext.
   if(!isDeepStrictEqual(transformCustomerData(after,decryptCustomerField,options),transformCustomerData(row.data,decryptCustomerField,options)))throw new Error('customer_roundtrip_failed');
   if(JSON.stringify(row.data)!==JSON.stringify(after))updates.push({id:row.id,before:row.data,after});
  }
  if(apply&&updates.length)assert.equal(await rpc('rpc/booking_customer_data_batch',{p_table:table,p_rows:updates}),updates.length);
  scanned+=page.length;changed+=updates.length;cursor=page.at(-1).id;
 }
 console.log(JSON.stringify({table,mode:apply?'apply':'preview',scanned,changed}));
}
if(activate)assert.equal(await rpc('rpc/booking_customer_encryption_activate'),true);
console.log(JSON.stringify(await rpc('rpc/booking_customer_encryption_status')));
