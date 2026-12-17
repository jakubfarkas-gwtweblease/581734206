import postcodes from './postcodes.json' with {type:'json'};

const zone = 'Europe/Vienna';
const date = new Intl.DateTimeFormat('sv-SE', {timeZone: zone, year:'numeric', month:'2-digit', day:'2-digit'});
const time = new Intl.DateTimeFormat('sk-SK', {timeZone: zone, hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'});
export const day = ms => date.format(ms);
export const clock = ms => time.format(ms);
export const clean = (s,n=180) => typeof s === 'string'
  ? s.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g,' ').trim().slice(0,n) : '';
export const scrub = text => clean(text,1800).replace(/[\w+.-]+@[\w.-]+|\+?\d(?:[ \d/.-]{6,}\d)|https?:\/\/\S+/gi,'…');
const pattern = /\b(?:apple|iphones?\s*\d*|ipads?\s*\d*|ipods?|imac|mac\s*(?:mini|book|studio)|macbook\w*|airpods?\w*|watch\s+ultra|nintendo|switch\s*(?:lite|oled|2)?|game\s*boy|gamecube|wii|xbox|playstation|ps\s*[1-5]|psp|ps\s*vita|steam\s*deck|rog\s+ally|thinkpad|surface|latitude|laptop|notebook|gaming[- ]?pc|grafikkarte|geforce|rtx\s*\d+|radeon|samsung\s+galaxy|google\s+pixel|garmin|gopro|dji|drohne|canon|nikon|fuji(?:film)?|sony|leica|objektiv|bose|sennheiser|sonos|jbl|makita|de[- ]?walt|milwaukee|hilti|festool|bosch\s+professional|dyson|espresso(?:maschine)?|delonghi|sage|lego|thermomix|kitchenaid|e[- ]?reader|kindle)\b/i;
const bikes = /fahrr[aä]d|fahrrad|fahrad|\b(?:rad|mtb|bmx|cube|trek|giant|scott|specialized|canyon|ktm|bike|e-?bike|brompton|merida)\b|rennrad|mountainbike|citybike|gravelbike|trekkingrad|herrenrad|damenrad|liegerad|lastenrad|klapprad|kinderrad|pedelec|cityrad|tourenrad/i;
const pickupOnly = /(?:kein(?:e|en)?\s+(?:post)?versand|versand\s+(?:ist\s+)?(?:ausgeschlossen|nicht|nein)|(?:nur|ausschlie[ßs]lich)\s+(?:an\s+|zur\s+|bei\s+|gegen\s+)?(?:selbst)?abhol|nur\s+persönlich|pickup only|no shipping)/i;
const strings = ['yes','no','unknown'];
export function policy(value) {
  const p = JSON.parse(value);
  for (const point of [p.origin,p.boundary]) {
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite) ||
        point[0]<46 || point[0]>50 || point[1]<9 || point[1]>18) throw Error('policy coordinates');
  }
  if (p.radius !== 30 || p.floor !== 40) throw Error('policy limits');
  return p;
}

export function km(a,b) {
  const r = Math.PI / 180;
  const h = Math.sin((b[0]-a[0])*r/2)**2 +
    Math.cos(a[0]*r) * Math.cos(b[0]*r) * Math.sin((b[1]-a[1])*r/2)**2;
  return 12742*Math.asin(Math.sqrt(h));
}
function place(ad,p) {
  const exact = Number.isFinite(ad.lat) && Number.isFinite(ad.lon);
  const pos = exact ? [ad.lat,ad.lon,0] : postcodes[ad.postcode];
  const vienna = /^1(?:0[1-9]|1\d|2[0-3])0$/.test(ad.postcode) || /^(wien|vienna)(?:\s+\d+\.?)?$/i.test(ad.town);
  if (!pos && vienna) return {zone:'near', approximate:true};
  if (!pos || pos[0]<46 || pos[0]>50 || pos[1]<9 || pos[1]>18) return {zone:'unknown'};
  const d=km(p.origin,pos), spread=pos[2], max=km(p.origin,p.boundary);
  const zone = d+spread<=p.radius ? 'local' : d-spread<=p.radius ? 'border'
    : vienna || d+spread<=max ? 'near' : d-spread>max ? 'far' : 'edge';
  return {zone,km:Math.round(d*10)/10,approximate:!exact};
}

export function listing(input) {
  if (!input || typeof input!=='object' || typeof input.url!=='string') throw Error('input');
  const u = new URL(input.url);
  const path = u.pathname.match(/^\/iad\/kaufen-und-verkaufen\/d\/(?:[a-zA-Z0-9_%~-]+-)?([0-9]{5,14})\/?$/);
  if (u.protocol!=='https:' || !['willhaben.at','www.willhaben.at'].includes(u.host) ||
      u.username || u.password || !path || u.pathname.length>420 ||
      (input.id!=null && String(input.id)!==path[1])) throw Error('link');
  const published = typeof input.published==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(input.published)
    ? Date.parse(input.published) : NaN;
  const postcode = String(input.postcode||'');
  const ad = {
    id:path[1], url:'https://www.willhaben.at'+u.pathname, title:clean(input.title),
    description:clean(input.description,1500), town:clean(input.town,60),
    postcode:/^\d{4}$/.test(postcode) ? postcode : '',
    published:Number.isFinite(published) ? published : null,
    gift:input.gift===true && input.price===0, country:clean(input.country,16),
    category:clean(input.category,96), lat:input.lat,lon:input.lon
  };
  if (!ad.title) throw Error('title');
  return ad;
}

const decision = (state,why,extra={}) => ({state,why,...extra});
export function screen(ad,p,now,since) {
  if (ad.country!=='AT') return decision('ignored','Mimo Rakúska alebo bez potvrdenej krajiny');
  if (!ad.gift) return decision('ignored','Chýba potvrdenie darovania za 0 €');
  if (!ad.published) return decision('maybe','Chýba presný čas prvého zverejnenia');
  if (day(ad.published)!==day(now) || ad.published<since || ad.published>now)
    return decision('ignored','Starý alebo neplatný čas ponuky');
  const location=place(ad,p);
  const text=[ad.title,ad.category,ad.description].join(' ');
  const national = pattern.test(text) || bikes.test(text);
  if (location.zone==='unknown') return decision('maybe','Neznáma poloha');
  if (!national && location.zone==='border') return decision('maybe','PSČ na hranici okruhu',location);
  if (!national && location.zone!=='local') return decision('ignored','Mimo miestneho výberu',location);
  if (location.zone==='far' && pickupOnly.test(text)) return decision('ignored','Ďaleko a iba odber',location);
  return decision('assess','', {...location,stream:location.zone==='local'?'B':'A'});
}

export function decide(ad,base,ai,p) {
  if (base.state!=='assess') return base;
  const result=(state,why) => ({...base,state,why});
  if (!ai || ![ai.low,ai.high,ai.confidence].every(Number.isFinite) ||
      ai.low<0 || ai.high<ai.low || ai.high>100000 || ai.confidence<0 || ai.confidence>1 ||
      !['free','portable','parcel','shipping','rideable'].every(k=>strings.includes(ai[k])) ||
      typeof ai.bike!=='boolean' || typeof ai.target!=='boolean' || typeof ai.risky!=='boolean')
    return result('maybe','Chýba spoľahlivý odhad');
  if (ai.free==='no') return result('ignored','Predaj, protihodnota alebo dopyt');
  if (ai.risky || ai.free==='unknown') return result('maybe','Riziková ponuka alebo nejasné podmienky');
  if (base.stream==='A' && !ai.target) return result('ignored','Ponúkaný predmet nezodpovedá vybraným kategóriám');
  if (ai.high<=p.floor) return result('ignored','Odhad najviac '+p.floor+' €');
  if (ai.low<=p.floor || ai.confidence<0.8) return result('maybe','Odhad nie je bezpečne nad hranicou');
  const ride=ai.bike && ai.rideable==='yes';
  const far=base.zone==='far' || base.zone==='edge';
  if (far && (ai.bike || ai.parcel==='no' || ai.shipping==='no' || pickupOnly.test(ad.description+' '+ad.title)))
    return result(base.zone==='edge'?'maybe':'ignored','Ďaleko a nevhodné na odoslanie');
  if (far && ai.parcel!=='yes') return result('maybe','Nejasná možnosť odoslania');
  if (!far && !ride && ai.portable!=='yes')
    return result(ai.bike && ai.rideable==='unknown' || ai.portable==='unknown' ? 'maybe':'ignored','Nejasný alebo náročný odvoz');
  if (ai.bike && !ride && ai.portable!=='yes') return result('maybe','Treba preveriť pojazdnosť');
  const mode=far?'parcel':ride?'bike':'pickup';
  return {...result('ready',scrub(ai.reason).slice(0,130)),mode,low:ai.low,high:ai.high,
    shipConfirmed:far && ai.shipping==='yes'};
}

export function texts(ad, verdict, now) {
  const from = verdict.stream==='B' ? 'Okolie' : 'Rakúsko';
  const where = [ad.postcode,ad.town].filter(Boolean).join(' ');
  const distance=verdict.km==null?'':(' · '+(verdict.approximate?'cca ':'')+verdict.km+' km vzdušne');
  const how = verdict.mode==='parcel' ? (verdict.shipConfirmed?'Zaslanie uvedené':'Zaslanie treba overiť') :
     verdict.mode==='bike'?'Osobne · overiť pojazdnosť':'Osobný odber';
  const first=['🔔 '+from+' · '+ad.title,where+distance,
    'Zadarmo · odhad '+verdict.low+'–'+verdict.high+' €',how,verdict.why,ad.description,
    'Pridané '+clock(ad.published)+' · odosielam '+clock(now),ad.url].filter(Boolean).join('\n\n');
  const drafts = {
    bike:['Hallo! Ich hätte Interesse am Fahrrad. Ist es noch da und fahrbereit, funktionieren die Bremsen? Wann und wo könnte ich es abholen? Vielen Dank!',
          'Dobrý deň, mám záujem o bicykel. Je ešte dostupný a pojazdný, fungujú brzdy? Kedy a kde by som si ho mohol vyzdvihnúť? Ďakujem!'],
    parcel:['Hallo! Ich hätte Interesse. Ist der Artikel noch zu haben und wäre ein Versand möglich? Vielen Dank!',
            'Dobrý deň, mám záujem. Je vec ešte dostupná a bolo by možné ju poslať? Ďakujem!'],
    pickup:['Hallo! Ich hätte Interesse. Ist der Artikel noch zu haben? Wann und wo könnte ich ihn abholen? Vielen Dank!',
            'Dobrý deň, mám záujem. Je vec ešte dostupná? Kedy a kde by som si ju mohol vyzdvihnúť? Ďakujem!']
  };
  return [first,...drafts[verdict.mode]];
}
