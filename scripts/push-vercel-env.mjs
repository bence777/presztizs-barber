// Uploads only the explicitly listed production variables; values use stdin.
// node --env-file=.env.local --env-file=.env.vercel-production.local --experimental-default-type=module scripts/push-vercel-env.mjs --apply
import {spawnSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {assertCustomerEncryptionConfigured} from '../lib/server/customerData.js';
assertCustomerEncryptionConfigured();
const link=JSON.parse(await readFile('.vercel/project.json','utf8'));
if(link.projectName!=='presztizs-barber')throw new Error('unexpected_vercel_project');
const required=['CUSTOMER_DATA_ACTIVE_KEY','CUSTOMER_DATA_KEYS','CUSTOMER_DATA_LOOKUP_KEY','RATE_LIMIT_SECRET','CRON_SECRET'];
const optional=['TURNSTILE_SECRET_KEY','NEXT_PUBLIC_TURNSTILE_SITE_KEY','TURNSTILE_HOSTNAMES','SITE_URL'];
const publicValues=new Set(['CUSTOMER_DATA_ACTIVE_KEY','NEXT_PUBLIC_TURNSTILE_SITE_KEY','TURNSTILE_HOSTNAMES','SITE_URL']);
const apply=process.argv.includes('--apply'),turnstileOnly=process.argv.includes('--turnstile-only');
const listing=spawnSync('vercel',['env','list','production'],{encoding:'utf8',timeout:30000});
if(listing.status!==0)throw new Error('vercel_environment_listing_failed');
const existing=new Set((listing.stdout+'\n'+listing.stderr).match(/\b[A-Z][A-Z0-9_]{2,}\b/g)||[]);
for(const name of turnstileOnly?optional:[...required,...optional]){
 const value=process.env[name];
 if(!value){
  if(required.includes(name)||turnstileOnly)throw new Error('missing_environment_value:'+name);
  console.log(JSON.stringify({name,status:'not_configured_locally'}));continue;
 }
 if(!apply){console.log(JSON.stringify({name,environment:'production',action:existing.has(name)?'update':'add',secret:!publicValues.has(name)}));continue;}
 const args=['env','add',name,'production','--force',...(!publicValues.has(name)?['--sensitive']:[])];
 const result=spawnSync('vercel',args,{input:value,encoding:'utf8',timeout:30000});
 // CLI output is intentionally withheld: an upstream error might echo a value.
 if(result.status!==0)throw new Error('vercel_environment_upload_failed:'+name+':'+result.status);
 console.log(JSON.stringify({name,environment:'production',saved:true,secret:!publicValues.has(name)}));
}
