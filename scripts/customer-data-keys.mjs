// Writes only to an explicitly supplied, ignored env file, never to stdout.
import {randomBytes} from 'node:crypto';
import {readFile,appendFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
const target=process.argv[2];
if(!target)throw new Error('Usage: node scripts/customer-data-keys.mjs .env.local');
execFileSync('git',['check-ignore','--quiet','--',target],{stdio:'ignore'});
const existing=await readFile(target,'utf8').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
if(/^CUSTOMER_DATA_(?:ACTIVE_KEY|KEYS|LOOKUP_KEY)=/m.test(existing))throw new Error('Customer keys already present; refusing to replace them.');
const keys=JSON.stringify({v1:randomBytes(32).toString('base64')});
await appendFile(target,`\n# Customer data: keep an independent secure backup of these keys.\nCUSTOMER_DATA_ACTIVE_KEY=v1\nCUSTOMER_DATA_KEYS='${keys}'\nCUSTOMER_DATA_LOOKUP_KEY=${randomBytes(32).toString('base64')}\n`,{mode:0o600});
console.log('Customer encryption keys saved; values withheld.');
