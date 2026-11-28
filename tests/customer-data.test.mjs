import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import './fixtures/customer-data.mjs';
import {encryptCustomerField as encrypt,decryptCustomerField as decrypt,transformCustomerData,customerEmailLookup,customerQuery} from '../lib/server/customerData.js';
import {bookingDb} from '../lib/server/bookingDb.js';

const originalFetch=globalThis.fetch;
const originalEnv={...process.env};
test.afterEach(()=>{
 globalThis.fetch=originalFetch;
 for(const key of ['CUSTOMER_DATA_ACTIVE_KEY','CUSTOMER_DATA_KEYS','CUSTOMER_DATA_LOOKUP_KEY','SUPABASE_URL','SUPABASE_SECRET_KEY']){
  if(originalEnv[key]===undefined)delete process.env[key];else process.env[key]=originalEnv[key];
 }
});
test('randomized authenticated encryption round-trips Unicode and hides repeated values',()=>{
 const plaintext='Árvíztűrő Vendég 👩🏽';
 const a=encrypt(plaintext,'name'),b=encrypt(plaintext,'name');
 assert.notEqual(a,b);assert.ok(!a.includes(plaintext));
 assert.equal(decrypt(a,'name'),plaintext);assert.equal(decrypt(b,'name'),plaintext);
 assert.equal(encrypt(a,'name'),a);
 for(const value of [null,undefined,''])assert.equal(encrypt(value,'phone'),value);
});
test('tampering, field substitution, malformed versions and changing the lookup fail closed',()=>{
 const name=encrypt('Vendég','name'),email=encrypt('Guest@Example.com','email');
 const parts=name.split(':');parts[5]=(parts[5][0]==='A'?'B':'A')+parts[5].slice(1);
 assert.throws(()=>decrypt(parts.join(':'),'name'),{code:'customer_ciphertext_invalid'});
 assert.throws(()=>decrypt(name,'phone'),{code:'customer_ciphertext_invalid'});
 assert.throws(()=>decrypt(name.replace('enc:v1:','enc:v2:'),'name'),{code:'customer_ciphertext_invalid'});
 assert.throws(()=>encrypt('enc:forged','name'),{code:'customer_ciphertext_invalid'});
 assert.throws(()=>decrypt(email.replace(customerEmailLookup('guest@example.com'),'f'.repeat(64)),'email'),{code:'customer_ciphertext_invalid'});
 assert.equal(customerEmailLookup(' Guest@Example.com '),customerEmailLookup('guest@example.com'));
 assert.equal(decrypt(email,'email'),'Guest@Example.com');
});
test('missing/invalid keys never silently write plaintext; old keys remain readable after rotation',()=>{
 const encrypted=encrypt('Private','name');
 delete process.env.CUSTOMER_DATA_KEYS;
 assert.throws(()=>encrypt('Private','name'),{code:'customer_encryption_configuration'});
 process.env.CUSTOMER_DATA_KEYS=JSON.stringify({fixture:Buffer.alloc(31).toString('base64')});
 assert.throws(()=>decrypt(encrypted,'name'),{code:'customer_encryption_configuration'});
 const keys={...JSON.parse(originalEnv.CUSTOMER_DATA_KEYS),next:randomBytes(32).toString('base64')};
 process.env.CUSTOMER_DATA_KEYS=JSON.stringify(keys);process.env.CUSTOMER_DATA_ACTIVE_KEY='next';
 assert.equal(decrypt(encrypted,'name'),'Private');
 assert.match(encrypt('Private','name'),/^enc:v1:next:/);
 delete keys.fixture;process.env.CUSTOMER_DATA_KEYS=JSON.stringify(keys);
 assert.throws(()=>decrypt(encrypted,'name'),{code:'customer_encryption_key_missing'});
 process.env.CUSTOMER_DATA_LOOKUP_KEY=keys.next;
 assert.throws(()=>encrypt('Private','name'),{code:'customer_encryption_configuration'});
});
test('nested outbox snapshots encrypt contacts, while staff routing and service labels stay usable',()=>{
 const payload={booking:{guest_name:'Vendég',guest_email:'guest@example.com',guest_phone:'+36301112222',staff_name:'Barber',guest_email_lookup:'private-index'},staff_email:'staff@example.com'};
 const encrypted=transformCustomerData(payload,encrypt);
 assert.ok(!JSON.stringify(encrypted).includes('guest@example.com'));
 assert.ok(!JSON.stringify(encrypted).includes('+36301112222'));
 assert.equal(encrypted.staff_email,payload.staff_email);assert.equal(encrypted.booking.staff_name,'Barber');
 const decrypted=transformCustomerData(encrypted,decrypt);
 const expected=structuredClone(payload);delete expected.booking.guest_email_lookup;
 assert.deepEqual(decrypted,expected);
});
test('booking transport encrypts writes, preserves RLS credentials, decrypts reads and removes lookup indexes',async()=>{
 process.env.SUPABASE_URL='https://fixture.invalid';process.env.SUPABASE_SECRET_KEY='sb_secret_fixture';
 const data={guest_name:'Private Name',guest_phone:'+36301112222',guest_email:'guest@example.com'};
 let captured;
 globalThis.fetch=async(url,options)=>{
  captured={url:new URL(url),options,body:JSON.parse(options.body)};
  return new Response(JSON.stringify([{...captured.body,guest_email_lookup:'hidden'}]));
 };
 const saved=await bookingDb('booking_appointments',{method:'POST',body:data,bearer:'jwt',adminDevice:'device'});
 for(const [key,value] of Object.entries(data)){assert.notEqual(captured.body[key],value);assert.equal(saved[0][key],value);}
 assert.equal(captured.options.headers.Authorization,'Bearer jwt');assert.equal(captured.options.headers['X-Demeters-Admin-Device'],'device');
 assert.ok(!('guest_email_lookup' in saved[0]));
 await bookingDb('guest_profiles',{method:'POST',body:{full_name:'Private Name',phone:'+36301112222'}});
 assert.match(captured.body.full_name,/^enc:v1:/);assert.match(captured.body.phone,/^enc:v1:/);
});
test('email filters use keyed lookups plus transitional digest, without query injection or plaintext URLs',()=>{
 const query=customerQuery('booking_appointments',{guest_email:'eq.Someone@Example.com',user_id:'is.null'});
 assert.ok(!JSON.stringify(query).includes('@'));assert.match(query.guest_email_lookup,/^in\.\([a-f0-9]{64},[a-f0-9]{64}\)$/);
 assert.equal(query.user_id,'is.null');assert.equal(query.guest_email,undefined);
 const injection=customerQuery('booking_appointments',{guest_email:'eq.a,staff_id.neq.other@example.com'});
 assert.match(injection.guest_email_lookup,/^in\.\([a-f0-9]{64},[a-f0-9]{64}\)$/);
 assert.throws(()=>customerQuery('booking_appointments',{guest_email:'ilike.*'}),{code:'customer_email_filter_unsupported'});
});
test('unconfigured encryption blocks a contact write before any upstream request',async()=>{
 process.env.SUPABASE_URL='https://fixture.invalid';process.env.SUPABASE_SECRET_KEY='sb_secret_fixture';
 delete process.env.CUSTOMER_DATA_KEYS;
 let calls=0;globalThis.fetch=async()=>{calls++;throw new Error('Unexpected upstream call');};
 await assert.rejects(()=>bookingDb('guest_profiles',{method:'POST',body:{full_name:'Private Name',phone:'+36301112222'}}),{code:'customer_encryption_configuration'});
 assert.equal(calls,0);
});
