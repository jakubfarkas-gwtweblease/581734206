// Called only by manual dispatch from main. Never print responses, account
// identifiers, URLs, temporary credentials or exception objects in public logs.
import {createHmac} from 'node:crypto';
import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {policy} from './policy.js';
import {commands} from './inputs.js';
import {Bot} from './telegram.js';

let stage='settings';
const check=value=>{if(!value) throw Error('precondition');};
async function main(){
  const {BOT_TOKEN,OWNER,POLICY,FEED_KEY,CLOUDFLARE_API_TOKEN,CLOUDFLARE_ACCOUNT_ID,MODE}=process.env;
  check(['verify','deploy'].includes(MODE));
  stage='PILOT_POLICY';
  const config=policy(POLICY);
  check(config.bot && config.bot.endsWith('_bot'));
  stage='PILOT_TELEGRAM_TOKEN';
  check(/^\d+:[A-Za-z0-9_-]{35}$/.test(BOT_TOKEN||''));
  const bot=new Bot({BOT_TOKEN,OWNER});
  const me=await bot.call('getMe',{});
  check(me.is_bot && me.username.toLowerCase()===config.bot.toLowerCase());
  stage='private chat (press Start on the new bot)';
  check(/^\d+$/.test(OWNER||''));
  const chat=await bot.call('getChat',{chat_id:OWNER});
  check(chat.type==='private' && String(chat.id)===OWNER);
  console.log('Verified expected bot identity and private chat.');
  if (MODE==='verify') return;
  stage='Cloudflare credentials and workers.dev subdomain';
  check(CLOUDFLARE_API_TOKEN && /^[a-f0-9]{32}$/.test(CLOUDFLARE_ACCOUNT_ID));
  const configFile=JSON.parse(await readFile('wrangler.jsonc','utf8'));
  const account='https://api.cloudflare.com/client/v4/accounts/'+CLOUDFLARE_ACCOUNT_ID;
  const res=await fetch(account+'/workers/subdomain',{
    headers:{Authorization:'Bearer '+CLOUDFLARE_API_TOKEN},redirect:'error',signal:AbortSignal.timeout(15000)});
  check(res.ok);
  const subdomain=(await res.json()).result?.subdomain;
  check(/^[a-z0-9-]{1,63}$/.test(subdomain||''));
  const site='https://'+configFile.name+'.'+subdomain+'.workers.dev';
  stage='existing webhook ownership';
  const current=await bot.call('getWebhookInfo',{});
  check(!current.url||current.url===site+'/telegram');
  const key=purpose=>createHmac('sha256',BOT_TOKEN).update('pilot-v1:'+purpose+':'+site).digest('hex');
  const HOOK=key('telegram'), HEALTH_KEY=key('status');
  const secrets={BOT_TOKEN,OWNER,POLICY,HOOK,HEALTH_KEY,FEED_KEY:FEED_KEY||'disabled'};
  if(FEED_KEY){stage='PILOT_FEED_KEY';check(/^[A-Za-z0-9_-]{32,160}$/.test(FEED_KEY));}
  stage='deploy Worker';
  const dir=await mkdtemp(join(tmpdir(),'pilot-'));
  try{
    const file=join(dir,'bindings.json');
    await writeFile(file,JSON.stringify(secrets),{mode:0o600,flag:'wx'});
    const {PATH,HOME}=process.env;
    execFileSync('node_modules/.bin/wrangler',['deploy','--secrets-file',file,'--strict'],{
      env:{PATH,HOME,CLOUDFLARE_ACCOUNT_ID,CLOUDFLARE_API_TOKEN,CI:'true',
        WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_PATH:join(dir,'private.log')},
      timeout:150000,stdio:'pipe'});
  }finally{await rm(dir,{recursive:true,force:true});}
  stage='authenticated readiness check';
  let ready=false;
  for(let attempt=0;attempt<12&&!ready;attempt++){
    await wait(3000);
    try {
      const health=await fetch(site+'/check',{method:'POST',body:'{}',headers:{authorization:'Bearer '+HEALTH_KEY},
        redirect:'error',signal:AbortSignal.timeout(7000)});
      ready=health.status===204;
    }catch{/* allow time for the route to propagate */}
  }
  check(ready);
  stage='Telegram commands';
  await bot.call('setMyCommands',{commands:Object.entries(commands).map(([command,description])=>({command,description}))});
  stage='Telegram webhook';
  await bot.call('setWebhook',{url:site+'/telegram',allowed_updates:['message','callback_query'],
    secret_token:HOOK,max_connections:1,drop_pending_updates:false});
  const info=await bot.call('getWebhookInfo',{});
  check(info.url===site+'/telegram');
  console.log('Private endpoint and Telegram webhook verified. Inbound feed configured: '+Boolean(FEED_KEY));
}
main().catch(()=>{console.error('Pilot stopped at '+stage+'. No private diagnostic data printed.');process.exitCode=1;});
