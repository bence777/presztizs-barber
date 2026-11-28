// Read-only live verification against the approved encrypted pre-change snapshot.
import {isDeepStrictEqual} from 'node:util';
import {readCustomerBackup} from './customer-db-backup.mjs';
import {bookingDb,bookingDbRows} from '../lib/server/bookingDb.js';
import {transformCustomerData,decryptCustomerField} from '../lib/server/customerData.js';
const snapshot=await readCustomerBackup(process.argv[2]);
const fail=code=>{throw new Error(code);};
let rawEncrypted=0;
for(const [name,key] of [['public.guest_profiles','user_id'],['public.booking_appointments','id']]){
 const table=name.split('.')[1];
 const current=await bookingDbRows(table,{query:{select:'*',order:key+'.asc'}});
 const originals=snapshot.data[name];
 if(current.length!==originals.length)fail('row_count_changed:'+table);
 for(const original of originals){
  const row=current.find(r=>r[key]===original[key]);
  if(!row)fail('row_missing:'+table);
  // Compare every original column, not just contacts; ignore additive columns.
  for(const [field,value] of Object.entries(original))if(!isDeepStrictEqual(row[field],value))fail('stored_value_changed:'+table+':'+field);
 }
 console.log(JSON.stringify({table,rows:current.length,contactsAndMetadataMatchBackup:true}));
}
for(const table of ['profiles','monthly','appointments','outbox','idempotency']){
 let cursor='';
 for(;;){
  const response=await fetch(new URL('/rest/v1/rpc/booking_customer_data_page',process.env.SUPABASE_URL),{
   method:'POST',headers:{apikey:process.env.SUPABASE_SECRET_KEY,'Content-Type':'application/json'},body:JSON.stringify({p_table:table,p_after:cursor,p_limit:100}),signal:AbortSignal.timeout(15000),
  });
  if(!response.ok)fail('raw_verification_unavailable:'+table);
  const page=await response.json();if(!page.length)break;
  for(const row of page){
   const profile=table==='profiles';
   const decrypted=transformCustomerData(row.data,decryptCustomerField,{profile});
   if(table==='monthly'){
    const original=snapshot.data['private.booking_monthly_series'].find(r=>r.id===row.id);
    if(!original)fail('monthly_row_missing');
    for(const field of ['guest_name','guest_email','guest_phone'])if(decrypted[field]!==original[field])fail('monthly_contact_changed');
   }
   const walk=value=>{
    if(!value||typeof value!=='object')return;
    for(const [field,item] of Object.entries(value)){
     if(['guest_name','guest_email','guest_phone',...(profile?['full_name','phone']:[])].includes(field)&&typeof item==='string'&&item&&!['Törölt vendég'].includes(item)){
      if(!item.startsWith('enc:v1:'))fail('plaintext_detected:'+table);rawEncrypted++;
     }else walk(item);
    }
   };walk(row.data);
  }
  cursor=page.at(-1).id;
 }
}
const status=await bookingDb('rpc/booking_customer_encryption_status',{method:'POST',body:{}});
if(!status.enforced||Object.values(status.remaining).some(n=>n!==0))fail('encryption_not_enforced');
const base='http://localhost:3000';
for(const endpoint of ['/','/api/booking/config','/api/guest/me']){
 const response=await fetch(base+endpoint,{signal:AbortSignal.timeout(30000)});
 const expected=endpoint==='/api/guest/me'?401:200; // no guest cookies in this check
 if(response.status!==expected)fail('local_http_failed:'+endpoint+':'+response.status);
 if(endpoint==='/api/booking/config'){
  const data=await response.json();console.log(JSON.stringify({endpoint,status:200,barbers:data.barbers.length,services:data.services.length}));
 }else{await response.arrayBuffer();console.log(JSON.stringify({endpoint,status:response.status}));}
}
console.log(JSON.stringify({verified:true,encryptedFields:rawEncrypted,enforced:status.enforced,remaining:status.remaining}));
