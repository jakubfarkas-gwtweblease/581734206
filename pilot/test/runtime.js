// Real workerd SQLite and alarms, in-memory AI and network. No outbound traffic.
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {readFile} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import assert from 'node:assert/strict';

const p=JSON.stringify({origin:[48.2,16.38],boundary:[48.2,17.1],radius:30,floor:40});
const fake={low:65,high:90,confidence:0.91,free:'yes',portable:'yes',parcel:'yes',
  shipping:'unknown',rideable:'unknown',bike:false,target:true,risky:false,reason:'Hodinky'};
const sent=[];
const mf=new Miniflare(await convertV4MiniflareOptions({workers:[{
  name:'pilot',
  modules:[
    {type:'ESModule',path:'mock.js',contents:
      "import api,{Inbox as Base} from './app.js'; export default api; export class Inbox extends Base {constructor(ctx,env){super(ctx,{...env,AI:{run:async()=>({response:"+JSON.stringify(fake)+"})}});}}"},
    {type:'ESModule',path:'app.js',contents:await readFile('.bundle/worker.js','utf8')}
  ],
  compatibilityDate:'2026-09-01',compatibilityFlags:['nodejs_compat'],
  durableObjects:{INBOX:{className:'Inbox',useSQLite:true}},
  bindings:{OWNER:'7',BOT_TOKEN:'fake',POLICY:p,HOOK:'a'.repeat(46),FEED_KEY:'f'.repeat(48),HEALTH_KEY:'b'.repeat(46)},
  outboundService:async req=>{
    assert.equal(req.url,'https://api.telegram.org/botfake/sendMessage');
    sent.push(await req.json());
    return Response.json({ok:true,result:{message_id:sent.length,date:Math.floor(Date.now()/1000)}});
  }
}]}));
const post=async(path,data,auth)=>mf.dispatchFetch('https://host.test/'+path,{method:'POST',
  headers:{...auth,'content-type':'application/json'},body:JSON.stringify(data)});
try {
  assert.equal((await post('check',{}, {authorization:'Bearer '+'b'.repeat(46)})).status,204);
  const ad={url:'https://www.willhaben.at/iad/kaufen-und-verkaufen/d/apple-watch-1234567/',
    title:'Apple Watch',published:new Date().toISOString(),country:'AT',price:0,gift:true,postcode:'1010'};
  const key={authorization:'Bearer '+'f'.repeat(48)};
  assert.equal((await post('feed',ad,{})).status,404);
  assert.equal((await post('feed',{...ad,url:'https://example.test'},key)).status,422);
  assert.equal((await post('feed',ad,key)).status,202);
  assert.equal((await post('feed',ad,key)).status,202);
  const upd={update_id:33,message:{chat:{type:'private',id:7},from:{id:7},text:'/status',date:Math.floor(Date.now()/1000)}};
  const hook={'x-telegram-bot-api-secret-token':'a'.repeat(46)};
  assert.equal((await post('telegram',upd,hook)).status,202);
  for(let i=0;i<100 && sent.length<4;i++) await wait(120);
  assert.equal(sent.length,4);
  const ix=sent.findIndex(x=>x.text.includes(ad.url));
  assert.ok(ix>=0);assert.match(sent[ix+1].text,/^Hallo/);assert.match(sent[ix+2].text,/^Dobrý/);
  assert.ok(sent.every(x=>x.chat_id==='7'));
  assert.ok(sent.some(x=>x.text.includes('prijatých')));
  console.log('workerd: authenticated feed and Telegram, deduplication, SQLite, alarms, owner and three ordered messages OK');
} finally {await mf.dispose();}
