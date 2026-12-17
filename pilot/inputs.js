import {day,clock,clean} from './policy.js';

export function localStamp(date,value) {
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || !/^\d\d:\d\d:\d\d$/.test(value)) return null;
  const times = ['+01:00','+02:00'].map(zone=>Date.parse(date+'T'+value+zone))
    .filter(t=>Number.isFinite(t)&&day(t)===date&&clock(t)===value);
  return times.length===1 ? new Date(times[0]).toISOString() : null;
}

// Manual input is a declaration by the authorized owner. Never guess a first
// publication timestamp from the mail delivery time or a "last changed" field.
export function manual(text, created) {
  const lines=text.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  const fields=/^\/dar\s+(\d{4})\s+(\d{2}:\d\d:\d\d)$/i.exec(lines[0]);
  const url=lines.find(x=>/^https:\/\/(?:www\.)?willhaben\.at\/iad\/kaufen-und-verkaufen\/d\//i.test(x));
  if (!fields || lines.length<3 || !url || url===lines[1]) throw Error('format');
  const published=localStamp(day(created),fields[2]);
  if (!published) throw Error('time');
  return {title:lines[1],description:lines.slice(2).filter(x=>x!==url).join(' '),
          url,postcode:fields[1],country:'AT',price:0,gift:true,published};
}

export const commands={
  start:'Ako používať bota',status:'Stav zdroja a doručovania',today:'Dnešné nálezy',
  maybe:'Neisté ponuky',ignored:'Vyradené ponuky',saved:'Uložené ponuky',speed:'Rýchlosť upozornení',
  errors:'Chyby a nepotvrdené správy',csv:'Stiahnuť dnešný prehľad',settings:'Filtre a ovládanie',
  dar:'Posúdiť darovanú vec',de:'Preložiť text do nemčiny',sk:'Preložiť odpoveď do slovenčiny',
  pause:'Stíšiť nové nálezy',resume:'Zapnúť nové nálezy'
};
export const help='Sledujem bezplatné ponuky nad 40 €. Predajcovi nič neposielam.\n\n/status · /today · /maybe · /saved · /csv · /settings\n\n/de text pripraví nemecký návrh a /sk text preloží odpoveď. Osobné údaje vynechaj.';
export const howTo='Pošli cez /dar iba dnešnú darovanú vec z Rakúska. V prvom riadku uveď PSČ a čas prvého zverejnenia. Pridať môžeš aj fotku s týmto popisom.\n\n/dar 1010 12:34:56\nNázov\nPopis\nCelý odkaz na inzerát';
export function updateForOwner(update,id) {
  const q=update?.callback_query;
  const m=q?.message||update?.message;
  const u=q?.from||m?.from;
  if (!/^\d+$/.test(String(id)) || !Number.isSafeInteger(update?.update_id) ||
      !m?.chat || m.chat.type!=='private'||String(m.chat.id)!==String(id)||
      String(u?.id)!==String(id) || u?.is_bot) return null;
  if (q) return {type:'click',data:clean(q.data,64),qid:q.id};
  const text=(m.text||m.caption||'').trim();
  const pic=(m.photo||[]).filter(p=>p.file_size>0&&p.file_size<300000).pop();
  return {type:'message',text,ts:m.date*1000,photo:pic?.file_id,hadPhoto:!!m.photo?.length};
}

export function asCsv(rows) {
  const fmt=v=>{
    let s=String(v??'').replace(/[\r\n\t]/g,' ');
    if (/^\s*[=+@-]/.test(s)) s="'"+s;
    return '"'+s.replaceAll('"','""')+'"';
  };
  return '\uFEFF'+[['ID','Predmet','Stav','Dôvod','Skupina','PSČ','Km','Odhad od','Odhad do','Pridané','Prijaté','Telegram','Zdroj s','Spracovanie s','Odkaz'],
    ...rows.map(({ad,v,state,received,sent})=>[ad.id,ad.title,state,v.why,v.stream,ad.postcode,
      v.km,v.low,v.high,ad.published?clock(ad.published):'',clock(received),sent?clock(sent):'',
      ad.published?Math.round((received-ad.published)/1000):'',sent?Math.round((sent-received)/1000):'',ad.url])
  ].map(r=>r.map(fmt).join(';')).join('\r\n');
}
