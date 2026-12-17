import {listing,day,clock,screen,decide,texts} from './policy.js';
import {estimate,translate,photoData} from './ai.js';
import {button,home,copyButton,alertButtons,Deferred,Rejected} from './telegram.js';
import {manual,help,howTo} from './inputs.js';
const encode=JSON.stringify, parse=JSON.parse;
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const readable = {ready:'Čaká',sent:'Odoslané',maybe:'Neisté',ignored:'Vyradené',muted:'Stíšené',assess:'Posudzujem',error:'Chyba',unknown:'Bez potvrdenia'};
const dayMs=86400000;
class Invalid extends Error {name='Invalid';}

export class Engine {
  constructor(sql,config,bot,ai,now=Date.now,wait=pause) {
    this.q=(query,...args)=>Array.from(sql.exec(query,...args));
    this.p=config; this.bot=bot; this.ai=ai; this.now=now; this.wait=wait;
    this.q('CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,value TEXT NOT NULL)');
    this.q('CREATE TABLE IF NOT EXISTS items(id TEXT PRIMARY KEY,received INTEGER,ad TEXT,v TEXT,state TEXT,sent INTEGER,saved INTEGER DEFAULT 0,hidden INTEGER DEFAULT 0,source TEXT)');
    this.q('CREATE TABLE IF NOT EXISTS jobs(k TEXT PRIMARY KEY,kind TEXT,payload TEXT,due INTEGER,attempt INTEGER DEFAULT 0,pos INTEGER DEFAULT 0,posting INTEGER DEFAULT 0)');
    this.q('CREATE INDEX IF NOT EXISTS by_due ON jobs(due)');
    this.q('CREATE TABLE IF NOT EXISTS processed(k TEXT PRIMARY KEY,ts INTEGER)');
    this.q('CREATE TABLE IF NOT EXISTS errors(ts INTEGER,kind TEXT)');
    if (!this.meta('since')) this.set('since',now());
    this.maintain();
  }
  meta(k){return this.q('SELECT value FROM meta WHERE k=?',k)[0]?.value;}
  set(k,v){this.q('INSERT OR REPLACE INTO meta VALUES (?,?)',k,String(v));}
  issue(label){this.q('INSERT INTO errors VALUES (?,?)',this.now(),label);}
  maintain(){
    const t=this.now();
    if (Number(this.meta('clean')||0)>t) return;
    this.q('DELETE FROM items WHERE (saved=0 AND received<?) OR received<?',t-3*dayMs,t-30*dayMs);
    this.q('DELETE FROM processed WHERE ts<?',t-2*dayMs);
    this.q('DELETE FROM errors WHERE ts<?',t-3*dayMs);
    this.set('clean',t+6*3600000);
  }
  queue(k,kind,payload){
    if (this.q('SELECT 1 FROM processed WHERE k=?',k).length) return;
    this.q('INSERT OR IGNORE INTO jobs(k,kind,payload,due) VALUES(?,?,?,?)',k,kind,encode(payload),this.now());
  }
  next(){
    const job=this.q('SELECT due FROM jobs ORDER BY (pos>0) DESC, due ASC, rowid ASC LIMIT 1')[0];
    const clean=Number(this.meta('clean'));
    return job? Math.min(clean,Math.max(job.due,Number(this.meta('limit')||0))):clean;
  }
  row(id){
    const row=this.q('SELECT * FROM items WHERE id=?',id)[0];
    return row?{...row,ad:parse(row.ad),v:parse(row.v)}:null;
  }
  input(input,source,photoId){
    let ad;
    try{ad=listing(input);}catch{throw new Invalid();}
    const now=this.now();
    const photo=photoData(input.photo);
    if(input.photo&&!photo) throw new Invalid();
    if(source==='feed') this.set('feed',now);
    // An explicit owner request may evaluate an earlier listing from today.
    // Automatic alerts always require first publication after activation.
    const v=screen(ad,this.p,now,source==='owner'?0:Number(this.meta('since')));
    const old=this.row(ad.id);
    // One id across both feeds. An incomplete notice can be upgraded with
    // authoritative metadata as long as it never generated an alert.
    if(old && !(v.state==='assess' && ['maybe','ignored'].includes(old.state) &&
        screen(old.ad,this.p,now,Number(this.meta('since'))).state!=='assess')) return 'duplicate';
    delete ad.lat; delete ad.lon;
    this.q('INSERT INTO items(id,received,ad,v,state,source) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ad=excluded.ad,v=excluded.v,state=excluded.state,source=excluded.source,received=excluded.received',
      ad.id,now,encode(ad),encode(v),v.state,source);
    if (v.state==='assess') this.queue('ad:'+ad.id,'estimate',{id:ad.id,photo,photoId});
    return v.state;
  }
  finish(job){
    if(job.kind==='chat') this.q('INSERT OR REPLACE INTO processed VALUES (?,?)',job.k,this.now());
    this.q('DELETE FROM jobs WHERE k=?',job.k);
  }
  mark(id,state,why){
    const row=this.row(id);
    if (!row) return;
    this.q('UPDATE items SET state=?,v=? WHERE id=?',state,encode({...row.v,state,why}),id);
  }
  async assess(job,payload) {
    const row=this.row(payload.id);
    if(!row || row.state!=='assess') return this.finish(job);
    if(day(row.ad.published)!==day(this.now())){
      this.mark(row.id,'ignored','Skončil deň ponuky');
      return this.finish(job);
    }
    const today=day(this.now());
    if(this.meta('budgetDay')!==today){this.set('calls',0);this.set('budgetDay',today);}
    const calls=Number(this.meta('calls')||0);
    if(calls>=250){
      this.mark(row.id,'maybe','Dosiahnutý denný limit AI');
      return this.finish(job);
    }
    this.set('calls',calls+1);
    const image=payload.photoId ? await this.bot.picture(payload.photoId):payload.photo;
    const ai=await estimate(this.ai,row.ad,image);
    const v=decide(row.ad,row.v,ai,this.p);
    v.photo=!!image;
    if(v.state==='ready' && this.meta('muted')==='1') v.state='muted';
    this.q('UPDATE items SET v=?,state=? WHERE id=?',encode(v),v.state,row.id);
    if(v.state==='ready') this.queue('send:'+row.id,'send',{id:row.id});
    this.finish(job);
  }
  async send(job,id) {
    const row=this.row(id);
    if(!row || row.state!=='ready') return this.finish(job);
    if(job.posting) {
      this.mark(id,'unknown','Chýba potvrdenie časti '+(job.pos+1));
      this.issue('Prerušené odoslanie časti '+(job.pos+1));
      return this.finish(job);
    }
    for (let i=job.pos;i<3;i++){
      const now=this.now();
      if(day(row.ad.published)!==day(now)){
        this.mark(id,'ignored','Skončil deň ponuky');
        return this.finish(job);
      }
      if(i===0 && this.meta('muted')==='1'){
        this.mark(id,'muted','Pozastavené');
        return this.finish(job);
      }
      const text=texts(row.ad,row.v,now)[i];
      this.q('UPDATE jobs SET posting=1 WHERE k=?',job.k);
      const ack=await this.bot.send(text,alertButtons(row.ad,i,text),i>0);
      if(!ack?.message_id) throw Error('missing_ack');
      if(i===0) this.q('UPDATE items SET sent=? WHERE id=?',ack.date?ack.date*1000:now,id);
      this.q('UPDATE jobs SET pos=?,posting=0 WHERE k=?',i+1,job.k);
      if(i<2) await this.wait(1100);
    }
    this.q("UPDATE items SET state='sent' WHERE id=?",id);
    this.set('limit',this.now()+1100);
    this.finish(job);
  }
  async step(){
    this.maintain();
    if(Number(this.meta('limit')||0)>this.now()) return;
    const job=this.q('SELECT * FROM jobs ORDER BY (pos>0) DESC,due ASC,rowid ASC LIMIT 1')[0];
    if(!job || job.due>this.now()) return;
    const payload=parse(job.payload);
    try {
      if(job.kind==='estimate') return await this.assess(job,payload);
      if(job.kind==='send') return await this.send(job,payload.id);
      await this.chat(payload);
      this.finish(job);
      this.set('limit',this.now()+1050);
    } catch (e) {
      if(e instanceof Deferred) {
        const retry=this.now()+1000*e.seconds;
        this.set('limit',retry);
        this.q('UPDATE jobs SET due=?,posting=0 WHERE k=?',retry,job.k);
        return;
      }
      if(job.kind==='estimate'){
        this.issue('Vyhodnotenie AI alebo fotografie zlyhalo');
        if(job.attempt<2){
          this.q('UPDATE jobs SET attempt=attempt+1,due=? WHERE k=?',this.now()+[15000,60000][job.attempt],job.k);
          return;
        }
        this.mark(payload.id,'maybe','Vyhodnotenie nedostupné');
      }else if(job.kind==='send'){
        const rejected=e instanceof Rejected;
        this.mark(payload.id,rejected?'error':'unknown',rejected?'Telegram odmietol správu':'Doručenie nepotvrdené');
        this.issue(rejected?'Telegram odmietol správu':'Nepotvrdená správa, bez automatického opakovania');
      }else this.issue('Príkaz alebo preklad zlyhal');
      this.finish(job);
    }
  }
  today(){
    const today=day(this.now());
    return this.q('SELECT * FROM items WHERE received>=? ORDER BY received DESC',this.now()-26*3600000)
      .filter(x=>day(x.received)===today).map(x=>({...x,ad:parse(x.ad),v:parse(x.v)}));
  }
  async chat(u){
    const send=(text,buttons)=>this.bot.send(text,buttons,true);
    const cmd=(u.data||u.text||'').trim().split(/\s+/)[0].split('@')[0].replace(/^\//,'').toLowerCase();
    if(u.qid){
      const action=/^(save|hide):(\d{5,14})$/.exec(cmd);
      let label='OK';
      if(action) {
        const id=action[2];
        if(!this.row(id)) label='Ponuka už vypršala.';
        else if(action[1]==='save'){
          this.q('UPDATE items SET saved=1,hidden=0 WHERE id=?',id);
          label='Uložené v /saved';
        }else{
          this.q('UPDATE items SET hidden=1,saved=0 WHERE id=?',id);
          label='Skryté v prehľade';
        }
      }
      try{await this.bot.call('answerCallbackQuery',{callback_query_id:u.qid,text:label});}
      catch(e){if(e instanceof Deferred) throw e;}
      if(action) return;
    }
    if(cmd==='dar'){
      try{
        if(u.hadPhoto && !u.photo) return send('Fotka je priveľká. Pošli menšiu fotku s popisom.');
        const ad=manual(u.text,u.ts);
        const state=this.input(ad,'owner',u.photo);
        if(state==='assess') return;
        return send(state==='duplicate'?'Túto ponuku už evidujem.':'Výsledok nájdeš v /maybe alebo /ignored.');
      }catch{return send(howTo);}
    }
    if(['de','sk'].includes(cmd)) {
      const phrase=(u.text||'').replace(/^\S+\s*/,'').trim();
      if(!phrase) return send('Za príkaz napíš text na preklad. Osobné údaje vynechaj.');
      let text;
      try{text=await translate(this.ai,phrase,cmd==='de'?'German':'Slovak');}
      catch {return send('Preklad je momentálne nedostupný.');}
      return send(text,cmd==='de'?copyButton(text):[]);
    }
    if(cmd==='pause'||cmd==='resume') {
      this.set('muted',cmd==='pause'?1:0);
      return send(cmd==='pause'?'Upozornenia sú stíšené. Prehľad zostáva v /today.':'Upozornenia na nové ponuky sú zapnuté.',home);
    }
    if(cmd==='settings') {
      const paused=this.meta('muted')==='1';
      return send('A · vybrané predmety v Rakúsku\nB · všetky kategórie do '+this.p.radius+' km\nLen dnešné darované veci s odhadom nad '+this.p.floor+' € v súčasnom stave. Ďaleko len ľahké zásielky. PSČ sú orientačné (GeoNames.org, CC BY 4.0).\n/dar · /de · /sk · /ignored · /errors',
        [[paused?button('Zapnúť','resume'):button('Stíšiť','pause'),button('Rýchlosť','speed')],...home]);
    }
    const rows=this.today();
    if(cmd==='csv') return this.bot.csv(rows);
    if(cmd==='status'){
      const feed=Number(this.meta('feed'));
      const count=state=>rows.filter(r=>r.state===state).length;
      return send([
        this.meta('muted')==='1'?'🔕 Stíšené':'🔔 Upozornenia zapnuté',
        feed?'Posledný vstup zo zdroja pred '+Math.max(0,Math.floor((this.now()-feed)/60000))+' min':'Automatický zdroj zatiaľ nič nedoručil.',
        'Dnes '+rows.length+' prijatých · '+count('sent')+' odoslaných · '+count('maybe')+' neistých',
        'Na posúdenie '+count('assess')+' · čaká '+count('ready')+' · problémy '+(count('unknown')+count('error')),
        'Začiatok sledovania nie je zárukou úplnosti zdroja.'
      ].join('\n'),home);
    }
    if(cmd==='speed') {
      const sent=rows.filter(r=>r.sent && r.ad.published);
      const stats=(f)=>{
        const v=sent.map(r=>Math.max(0,Math.round(f(r)/1000))).sort((a,b)=>a-b);
        const at=p=>v[Math.ceil(p*v.length)-1];
        return at(0.5)+' / '+at(0.95)+' s';
      };
      return send(sent.length?['Dnes '+sent.length+' ponúk · medián / 95. percentil',
        'Zverejnenie → vstup '+stats(r=>r.received-r.ad.published),
        'Vstup → Telegram '+stats(r=>r.sent-r.received),
        'Celkovo '+stats(r=>r.sent-r.ad.published)].join('\n'):'Dnes ešte chýbajú merania.',home);
    }
    if(cmd==='errors'){
      const entries=this.q('SELECT ts,kind FROM errors ORDER BY ts DESC LIMIT 8').map(x=>clock(x.ts)+' '+x.kind);
      const pending=rows.filter(r=>['unknown','error'].includes(r.state)).slice(0,5).map(r=>r.ad.url);
      return send([...entries,...pending].join('\n')||'Bez záznamov o chybách.',home);
    }
    if(['today','saved','maybe','ignored'].includes(cmd)){
      const list=cmd==='saved'?this.q('SELECT id FROM items WHERE saved=1 ORDER BY received DESC LIMIT 12').map(x=>this.row(x.id)):
        rows.filter(r=>!r.hidden && (cmd==='today'?['sent','muted','ready'].includes(r.state):r.state===cmd));
      if(!list.length) return send('Zatiaľ prázdne.',home);
      const recent=list.slice(0,7);
      const summary=recent.map(({ad,v,state},i)=>[i+1+'. '+ad.title.slice(0,88),
        readable[state],v.why].filter(Boolean).join(' · ')).join('\n\n');
      return send(summary+'\n\nĎalšie dnešné záznamy sú v /csv.',recent.map(({ad},i)=>[
        {text:(i+1)+'. Otvoriť',url:ad.url},button(cmd==='saved'?'Skryť':'Uložiť',(cmd==='saved'?'hide:':'save:')+ad.id)]));
    }
    return send(help,home);
  }
}
