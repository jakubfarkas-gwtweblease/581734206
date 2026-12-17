import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {Engine} from '../engine.js';
import {Deferred} from '../telegram.js';
import {policy,clock} from '../policy.js';
import worker from '../worker.js';

const config=policy(JSON.stringify({origin:[48.2,16.38],boundary:[48.2,17.1],radius:30,floor:40}));
const base=Date.parse('2026-07-14T08:03:00Z');
const ad={url:'https://www.willhaben.at/iad/kaufen-und-verkaufen/d/apple-watch-1234567/',
  title:'Apple Watch',published:'2026-07-14T10:01:02+02:00',country:'AT',price:0,gift:true,postcode:'1010'};
const good={low:45,high:75,confidence:0.9,free:'yes',portable:'yes',parcel:'yes',
  shipping:'unknown',rideable:'unknown',bike:false,target:true,risky:false,reason:'Hodinky'};
function system(){
  let now=base-3600000;
  const db=new DatabaseSync(':memory:');
  const sql={exec:(q,...args)=>db.prepare(q).all(...args)};
  const calls=[];
  const bot={
    async send(text,buttons,quiet){
      calls.push({text,buttons,quiet});
      return {message_id:calls.length,date:Math.floor(now/1000)};
    }, async call(method){calls.push({method});},async csv(rows){calls.push({count:rows.length});}
  };
  const ai={run:async()=>({response:good})};
  function open(){return new Engine(sql,config,bot,ai,()=>now,async ms=>{now+=ms;});}
  const engine=open(); now=base;
  return {e:engine,open,bot,calls,ai,advance:ms=>{now+=ms;},db};
}
test('duplicate through A and B, restart between inference and delivery, one alert only',async()=>{
  const {e,open,calls}=system();
  assert.equal(e.input(ad,'feed'),'assess');
  assert.equal(e.input(ad,'owner'),'duplicate');
  await e.step();
  assert.equal(e.row('1234567').state,'ready');
  await open().step();
  assert.equal(open().input(ad,'feed'),'duplicate');
  assert.equal(calls.length,3);
  assert.deepEqual(calls.map(x=>x.quiet),[false,true,true]);
  assert.equal(calls[1].buttons[0][0].copy_text.text,calls[1].text);
  assert.equal(calls[2].buttons[0][0].callback_data,'save:1234567');
  assert.equal(open().row('1234567').state,'sent');
});
test('a Telegram 429 on the German draft resumes part two, in order, even after restart',async()=>{
  const {e,open,calls,bot,advance}=system();
  const send=bot.send;
  let limited=false;
  bot.send=async(...args)=>{if(calls.length===1&&!limited){limited=true;throw new Deferred(31);} return send(...args);};
  e.input(ad,'feed');
  await e.step(); await e.step();
  assert.equal(calls.length,1);
  advance(30000); await open().step();assert.equal(calls.length,1);
  advance(1000); await open().step();
  assert.equal(calls.length,3);
  assert.match(calls[1].text,/Hallo/);assert.match(calls[2].text,/Dobrý/);
});
test('ambiguous receipt is exposed and not sent a second time',async()=>{
  const {e,bot,calls,open}=system();
  const send=bot.send;
  bot.send=async(...args)=>{await send(...args); throw Error('timeout');};
  e.input(ad,'feed'); await e.step(); await e.step();
  await open().step();
  assert.equal(calls.length,1);
  assert.equal(e.row('1234567').state,'unknown');
});
test('termination between storing intent and receiving acknowledgement',async()=>{
  const {e,db,open,calls}=system();
  e.input(ad,'feed');await e.step();
  db.exec("UPDATE jobs SET posting=1 WHERE kind='send'");
  await open().step();
  assert.equal(calls.length,0);
  assert.equal(e.row('1234567').state,'unknown');
});
test('no automated alert for incomplete metadata, a complete record can follow',async()=>{
  const {e,calls}=system();
  assert.equal(e.input({...ad,published:null},'feed'),'maybe');
  await e.step();assert.equal(calls.length,0);
  assert.equal(e.input(ad,'feed'),'assess');
  await e.step();await e.step();
  assert.equal(calls.length,3);
});
test('AI down or invalid output fails quietly and is visible in maybe',async()=>{
  const {e,calls,ai,advance}=system();
  ai.run=async()=>{throw Error('down');};
  e.input(ad,'feed');
  for(const ms of [0,15000,60000]){advance(ms);await e.step();}
  assert.equal(calls.length,0); assert.equal(e.row('1234567').state,'maybe');
  await e.chat({text:'/maybe'});
  assert.match(calls[0].text,/Apple Watch/);
});
test('pause, unpause, save, hide, private statistics and CSV export',async()=>{
  const {e,calls}=system();
  await e.chat({text:'/pause'}); e.input(ad,'feed');await e.step();
  assert.equal(e.row('1234567').state,'muted');
  await e.chat({text:'/resume'});
  await e.chat({data:'save:1234567',qid:'1'});
  assert.equal(e.row('1234567').saved,1);
  await e.chat({text:'/saved'});assert.match(calls.at(-1).text,/Apple Watch/);
  await e.chat({data:'hide:1234567',qid:'2'});
  assert.equal(e.row('1234567').hidden,1);
  await e.chat({text:'/csv'});assert.equal(calls.at(-1).count,1);
  await e.chat({text:'/status'});assert.match(calls.at(-1).text,/1 prijatých/);
});
test('does not send yesterday’s queued results after midnight', async()=>{
  const {e,calls,advance}=system();
  e.input(ad,'feed');await e.step();
  advance(15*3600000);await e.step();
  assert.equal(calls.length,0);assert.equal(e.row('1234567').state,'ignored');
});
test('commands once per incoming update across restarts',async()=>{
  const {e,calls,open,advance}=system();
  const command={text:'/status'};
  e.queue('tg:1','chat',command);await e.step();advance(2000);
  open().queue('tg:1','chat',command);await open().step();
  assert.equal(calls.length,1);
  assert.equal(clock(base),'10:03:00');
});
test('no public dashboard, secret and owner gate',async()=>{
  const env={BOT_TOKEN:'test',OWNER:'7',HOOK:'h'.repeat(50),FEED_KEY:'f'.repeat(50),
    INBOX:{idFromName:()=>1,get:()=>({fetch:async()=>new Response(null,{status:202})})}};
  const post=async(path,key,id)=>worker.fetch(new Request('https://example.test/'+path,{method:'POST',
    headers:{'x-telegram-bot-api-secret-token':key},body:JSON.stringify({update_id:5,
      message:{chat:{type:'private',id},text:'/start',from:{id}}})}),env);
  assert.equal((await worker.fetch(new Request('https://example.test/'),env)).status,404);
  assert.equal((await post('feed','',7)).status,404);
  assert.equal((await post('telegram','x'.repeat(50),7)).status,404);
  assert.equal((await post('telegram',env.HOOK,5)).status,204);
  assert.equal((await post('telegram',env.HOOK,7)).status,202);
});
