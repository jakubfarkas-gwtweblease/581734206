import {photoData} from './ai.js';
import {asCsv} from './inputs.js';

export class Deferred extends Error {
  constructor(seconds){super('wait'); this.seconds=seconds;}
}
export class Rejected extends Error {}
export class Bot {
  constructor(env){ this.env=env; }
  async call(method,payload) {
    const form=payload instanceof FormData;
    const resp=await fetch('https://api.telegram.org/bot'+this.env.BOT_TOKEN+'/'+method,{
      method:'POST',redirect:'manual',signal:AbortSignal.timeout(11000),
      ...(form?{body:payload}:{headers:{'content-type':'application/json'},body:JSON.stringify(payload)})
    });
    if(resp.status>=300 && resp.status<400) throw new Rejected('redirect');
    const data=await resp.json();
    if (resp.status===429 || data.error_code===429) throw new Deferred(Math.max(1,Number(data.parameters?.retry_after)||60));
    if (resp.status>=500) throw Error('uncertain');
    if (!resp.ok || data.ok!==true) throw new Rejected('rejected');
    return data.result;
  }
  async send(text,buttons,quiet=true) {
    return this.call('sendMessage',{chat_id:this.env.OWNER,text,disable_notification:quiet,
      link_preview_options:{is_disabled:true}, ...(buttons?.length?{reply_markup:{inline_keyboard:buttons}}:{})});
  }
  async csv(rows) {
    const form=new FormData();
    form.set('chat_id',this.env.OWNER);
    form.set('document',new Blob([asCsv(rows)],{type:'text/csv;charset=utf-8'}),'ponuky.csv');
    return this.call('sendDocument',form);
  }
  async picture(fileId) {
    const file=await this.call('getFile',{file_id:fileId});
    if (file.file_size>300000 || !/^photos\/[A-Za-z0-9_-]+\.jpg$/.test(file.file_path)) throw Error('photo');
    const res=await fetch('https://api.telegram.org/file/bot'+this.env.BOT_TOKEN+'/'+file.file_path,
      {redirect:'manual',signal:AbortSignal.timeout(7000)});
    if (!res.ok) throw Error('photo');
    const bytes=new Uint8Array(await res.arrayBuffer());
    if (bytes.length>300000) throw Error('photo');
    let str='';
    for(let i=0;i<bytes.length;i+=4096) str+=String.fromCharCode(...bytes.subarray(i,i+4096));
    const data=photoData('data:image/jpeg;base64,'+btoa(str));
    if (!data) throw Error('photo');
    return data;
  }
}
export const button=(text,callback_data)=>({text,callback_data});
export const home=[
  [button('Stav','status'),button('Dnes','today'),button('Neisté','maybe')],
  [button('Uložené','saved'),button('CSV','csv'),button('Nastavenia','settings')]
];
export const copyButton=(text)=>text.length>256 ? [] : [[{text:'Kopírovať nemecký text',copy_text:{text}}]];
export function alertButtons(ad,part,text){
  if (part===0) return [[{text:'Otvoriť ponuku',url:ad.url}]];
  if (part===1) return copyButton(text);
  return [[button('⭐ Uložiť','save:'+ad.id),button('Skryť','hide:'+ad.id)]];
}
