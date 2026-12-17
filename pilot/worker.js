import {timingSafeEqual} from 'node:crypto';
import {Bot} from './telegram.js';
import {Engine} from './engine.js';
import {updateForOwner} from './inputs.js';
import {policy} from './policy.js';

function equal(a,b){
  if (typeof b!=='string' || b.length<30 || !a || a.length!==b.length) return false;
  const bytes=new TextEncoder();
  const x=bytes.encode(a), y=bytes.encode(b);
  return x.length===y.length && timingSafeEqual(x,y);
}
const reply=(status)=>new Response(null,{status,headers:{'cache-control':'no-store'}});
export default {
  async fetch(req,env){
    try {
      if (req.method!=='POST' || !env.OWNER || !env.BOT_TOKEN) return reply(404);
      const path=new URL(req.url).pathname;
      const authorized=path==='/telegram' ? equal(req.headers.get('x-telegram-bot-api-secret-token'),env.HOOK)
        : path==='/feed' ? (env.FEED_KEY?.length>=32 && equal(req.headers.get('authorization'),'Bearer '+env.FEED_KEY))
        : path==='/check' && equal(req.headers.get('authorization'),'Bearer '+env.HEALTH_KEY);
      if (!authorized) return reply(404);
      const cap=path==='/feed'?450000:48000;
      if (Number(req.headers.get('content-length'))>cap) return reply(413);
      const raw=await req.text();
      if(raw.length>cap) return reply(413);
      let body;
      try{body=JSON.parse(raw);}catch{return reply(400);}
      if(path==='/telegram' && !updateForOwner(body,env.OWNER)) return reply(204);
      const mailbox=env.INBOX.get(env.INBOX.idFromName('personal'));
      return await mailbox.fetch('https://inbox.invalid'+path,{method:'POST',body:raw});
    } catch {return reply(503);}
  }
};

export class Inbox {
  constructor(ctx,env){
    this.storage=ctx.storage;
    this.engine=new Engine(ctx.storage.sql,policy(env.POLICY),new Bot(env),env.AI);
    this.env=env;
  }
  async wake(afterStep=false){
    const next=this.engine.next();
    if (next==null) return;
    const when=Math.max(Date.now()+1,next);
    if(afterStep) return this.storage.setAlarm(when);
    const pending=await this.storage.getAlarm();
    if (pending==null || pending>when) await this.storage.setAlarm(when);
  }
  async fetch(req){
    const path=new URL(req.url).pathname;
    const body=await req.json();
    if(path==='/check') return reply(204);
    if(path==='/feed'){
      try {this.engine.input(body,'feed');}
      catch(e){if (e.name==='Invalid') return reply(422); throw e;}
    } else if(path==='/telegram'){
      const u=updateForOwner(body,this.env.OWNER);
      if (u) this.engine.queue('tg:'+body.update_id,'chat',u);
    } else return reply(404);
    await this.wake();
    return reply(202);
  }
  async alarm(){
    // Durable watchdog also covers a process restart during an external call.
    await this.storage.setAlarm(Date.now()+75000);
    try {await this.engine.step();}
    finally {await this.wake(true);}
  }
}
