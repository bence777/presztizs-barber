// Receives a read-only SQL snapshot on stdin. Never prints its plaintext or keys.
import {randomBytes,createCipheriv,createDecipheriv} from 'node:crypto';
import {readFile,writeFile,appendFile,mkdir,chmod} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const PROJECT='fdvhdpguhqjmoojarurz';
const aad=Buffer.from(`demeters/database-backup/v1/${PROJECT}`);
function key(){
 const value=process.env.CUSTOMER_DATA_BACKUP_KEY;
 if(!/^[A-Za-z0-9+/]{43}=$/.test(value||''))throw new Error('backup_key_missing_or_invalid');
 return Buffer.from(value,'base64');
}
export async function readCustomerBackup(file){
 const envelope=JSON.parse(await readFile(file,'utf8'));
 if(envelope.version!==1||envelope.project!==PROJECT)throw new Error('invalid_backup');
 const decipher=createDecipheriv('aes-256-gcm',key(),Buffer.from(envelope.nonce,'base64'),{authTagLength:16});
 decipher.setAAD(aad);decipher.setAuthTag(Buffer.from(envelope.tag,'base64'));
 const data=Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext,'base64')),decipher.final()]);
 return JSON.parse(data.toString('utf8'));
}
export async function writeCustomerBackup(snapshot,file,{overwrite=false}={}){
 if(!path.resolve(file).startsWith(path.resolve('.backups')+path.sep))throw new Error('backup_destination_must_be_in_ignored_backups');
 const raw=Buffer.from(JSON.stringify(snapshot));
 const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key(),nonce,{authTagLength:16});cipher.setAAD(aad);
 const ciphertext=Buffer.concat([cipher.update(raw),cipher.final()]);
 await mkdir(path.dirname(file),{recursive:true,mode:0o700});
 await writeFile(file,JSON.stringify({version:1,project:PROJECT,nonce:nonce.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')}),{mode:0o600,flag:overwrite?'w':'wx'});
 const restored=await readCustomerBackup(file);
 if(JSON.stringify(restored)!==JSON.stringify(snapshot))throw new Error('backup_roundtrip_failed');
}
async function receive(file){
 if(!path.resolve(file).startsWith(path.resolve('.backups')+path.sep))throw new Error('backup_destination_must_be_in_ignored_backups');
 if(!process.env.CUSTOMER_DATA_BACKUP_KEY){
  const existing=await readFile('.env.local','utf8');
  if(/^CUSTOMER_DATA_BACKUP_KEY=/m.test(existing))throw new Error('load_existing_backup_key_with_env_file');
  const generated=randomBytes(32).toString('base64');
  await appendFile('.env.local',`\n# Independent key for encrypted database snapshots.\nCUSTOMER_DATA_BACKUP_KEY=${generated}\n`);
  await chmod('.env.local',0o600);process.env.CUSTOMER_DATA_BACKUP_KEY=generated;
 }
 if(process.stdin.isTTY)process.stdin.setRawMode(true);
 process.stdin.resume();
 console.log('READY_FOR_BASE64_SNAPSHOT');
 const raw=await new Promise((resolve,reject)=>{
  let text='';
  process.stdin.on('data',chunk=>{
   text+=chunk.toString('utf8');
   if(text.length>20_000_000){reject(new Error('snapshot_too_large'));return;}
   const end=text.indexOf('\nEND_SNAPSHOT\n');
   if(end>=0){process.stdin.pause();resolve(Buffer.from(text.slice(0,end),'base64'));}
  });
  process.stdin.on('error',reject);
 });
 const snapshot=JSON.parse(raw.toString('utf8'));
 if(snapshot.project!==PROJECT||!snapshot.tables||!snapshot.data)throw new Error('invalid_snapshot');
 await writeCustomerBackup(snapshot,file);
 console.log(JSON.stringify({backup:file,authenticated:true,tables:snapshot.tables.length,rows:Object.fromEntries(Object.entries(snapshot.data).map(([name,rows])=>[name,rows.length]))}));
 if(process.stdin.isTTY)process.stdin.setRawMode(false);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 if(process.argv[2]==='--receive'&&process.argv[3])await receive(process.argv[3]);
 else if(process.argv[2]==='--check'&&process.argv[3]){
  const snapshot=await readCustomerBackup(process.argv[3]);
  console.log(JSON.stringify({authenticated:true,tables:snapshot.tables.length}));
 }else throw new Error('Usage: node --env-file=.env.local scripts/customer-db-backup.mjs --receive|--check .backups/snapshot.json.enc');
}
