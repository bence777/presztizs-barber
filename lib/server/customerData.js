// SERVER ONLY. Keys stay outside PostgreSQL and must never use NEXT_PUBLIC_.
import {createCipheriv,createDecipheriv,createHash,createHmac,randomBytes} from 'node:crypto';

const PREFIX='enc:v1:';
const FIELDS={guest_name:'name',guest_phone:'phone',guest_email:'email'};
export class CustomerDataError extends Error {
  constructor(code){super(code);this.code=code;this.status=503;}
}
const fail=code=>{throw new CustomerDataError(code);};
function keyBytes(value){
  if(typeof value!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(value))fail('customer_encryption_configuration');
  const key=Buffer.from(value,'base64');
  if(key.length!==32||key.toString('base64')!==value)fail('customer_encryption_configuration');
  return key;
}
function config(){
  let keys;
  try{keys=JSON.parse(process.env.CUSTOMER_DATA_KEYS||'');}catch{fail('customer_encryption_configuration');}
  const active=process.env.CUSTOMER_DATA_ACTIVE_KEY;
  if(!keys||typeof keys!=='object'||Array.isArray(keys)||!/^[a-zA-Z0-9_-]{1,32}$/.test(active||''))fail('customer_encryption_configuration');
  // Validate the whole keyring, including keys needed to read older records.
  const decoded=new Map(Object.entries(keys).map(([id,value])=>{
    if(!/^[a-zA-Z0-9_-]{1,32}$/.test(id))fail('customer_encryption_configuration');
    return [id,keyBytes(value)];
  }));
  const lookup=keyBytes(process.env.CUSTOMER_DATA_LOOKUP_KEY);
  if(!decoded.has(active)||[...decoded.values()].some(key=>key.equals(lookup)))fail('customer_encryption_configuration');
  return {active,keys:decoded,lookup};
}
export function assertCustomerEncryptionConfigured(){config();}
export function customerEmailLookup(email){
  return createHmac('sha256',config().lookup).update('demeters/customer-email/v1\0').update(email.trim().toLowerCase()).digest('hex');
}
function aad(field,id,lookup){return Buffer.from(`demeters/customer/v1\0${field}\0${id}\0${lookup}`);}
export function encryptCustomerField(value,field){
  if(value===null||value===undefined||value==='')return value;
  if(typeof value!=='string')fail('customer_encryption_value');
  if(value.startsWith('enc:')){
    // Only reuse envelopes that authenticate; a supplied string is never trusted.
    decryptCustomerField(value,field);
    return value;
  }
  const {active,keys}=config();
  const lookup=field==='email'?customerEmailLookup(value):'-';
  const nonce=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',keys.get(active),nonce,{authTagLength:16});
  cipher.setAAD(aad(field,active,lookup));
  const encrypted=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
  return `${PREFIX}${active}:${lookup}:${nonce.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${encrypted.toString('base64url')}`;
}
export function decryptCustomerField(value,field){
  if(typeof value!=='string'||!value.startsWith('enc:'))return value; // staged legacy backfill
  const match=/^enc:v1:([a-zA-Z0-9_-]{1,32}):(-|[a-f0-9]{64}):([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]{22}):([A-Za-z0-9_-]+)$/.exec(value);
  if(!match||(field==='email')!==(match[2]!=='-'))fail('customer_ciphertext_invalid');
  const [,id,lookup,nonce,tag,data]=match;
  const key=config().keys.get(id);
  if(!key)fail('customer_encryption_key_missing');
  try{
    const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(nonce,'base64url'),{authTagLength:16});
    decipher.setAAD(aad(field,id,lookup));decipher.setAuthTag(Buffer.from(tag,'base64url'));
    const plaintext=Buffer.concat([decipher.update(Buffer.from(data,'base64url')),decipher.final()]).toString('utf8');
    if(field==='email'&&customerEmailLookup(plaintext)!==lookup)fail('customer_ciphertext_invalid');
    return plaintext;
  }catch{fail('customer_ciphertext_invalid');}
}
export function transformCustomerData(value,operation,{profile=false}={}){
  if(Array.isArray(value))return value.map(item=>transformCustomerData(item,operation,{profile}));
  if(!value||typeof value!=='object')return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key,item])=>{
    if(key==='guest_email_lookup')return []; // never serialize blind indexes to a browser
    const field=FIELDS[key]||(profile?{full_name:'name',phone:'phone'}[key]:null);
    return [[key,field?operation(item,field):transformCustomerData(item,operation,{profile})]];
  }));
}
const supported=table=>table==='guest_profiles'||table==='booking_appointments'||table.startsWith('rpc/booking_');
export function encryptCustomerRequest(table,body){
  return supported(table)?transformCustomerData(body,encryptCustomerField,{profile:table==='guest_profiles'}):body;
}
export function decryptCustomerResponse(table,data){
  return supported(table)?transformCustomerData(data,decryptCustomerField,{profile:table==='guest_profiles'}):data;
}
export function customerQuery(table,query){
  if(table!=='booking_appointments'||!query.guest_email||['is.null','not.is.null'].includes(query.guest_email))return query;
  if(!query.guest_email.startsWith('eq.'))fail('customer_email_filter_unsupported');
  const email=query.guest_email.slice(3).trim().toLowerCase();
  const lookup=customerEmailLookup(email);
  // Legacy digest permits a rolling backfill without putting addresses in URLs.
  const legacy=createHash('sha256').update(email).digest('hex');
  const result={...query,guest_email_lookup:`in.(${lookup},${legacy})`};
  delete result.guest_email;
  return result;
}
