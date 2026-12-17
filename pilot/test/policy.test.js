import test from 'node:test';
import assert from 'node:assert/strict';
import {listing,day,clock,policy,km,screen,decide,texts} from '../policy.js';
import {asCsv,localStamp,manual,updateForOwner} from '../inputs.js';
import {estimate,photoData} from '../ai.js';

const p=policy(JSON.stringify({origin:[48.2,16.38],boundary:[48.2,17.1],radius:30,floor:40}));
const now=Date.parse('2026-07-14T08:03:00Z');
const input={url:'https://www.willhaben.at/iad/kaufen-und-verkaufen/d/apple-watch-1234567/?src=mail',
  title:'Apple Watch',published:'2026-07-14T10:01:02+02:00',country:'AT',price:0,gift:true,postcode:'1010'};
const good={low:45,high:75,confidence:0.9,free:'yes',portable:'yes',parcel:'yes',
  shipping:'unknown',rideable:'unknown',bike:false,target:true,risky:false,reason:'Hodinky'};
function result(values={}, valuation={}) {
  const ad=listing({...input,...values});
  return decide(ad,screen(ad,p,now,now-3600000),{...good,...valuation},p);
}
test('only canonical listing ids, no tracking, no redirects or untrusted hosts',()=>{
  const a=listing(input);
  assert.equal(a.id,'1234567'); assert.ok(!a.url.includes('?'));
  for(const url of ['https://www.willhaben.at.example.net/iad/kaufen-und-verkaufen/d/b-1234567/',
    input.url.replace('https','http'),input.url.replace('www.','foo@www.'),'javascript:alert(1)'])
    assert.throws(()=>listing({...input,url}));
  assert.throws(()=>listing({...input,id:'7654321'}));
});
test('gift, AT, original publication today, after activation, no future dates',()=>{
  for (const bad of [{country:'DE'},{price:1},{gift:false},{price:null},{published:'2026-07-13T23:59:59+02:00'},
    {published:'2026-07-14T07:00:00Z'},{published:'2026-07-14T08:05:00Z'}])
    assert.equal(result(bad).state,'ignored');
  assert.equal(result({published:'2026-07-14T07:58:00'}).state,'maybe');
});
test('Vienna midnight, summer time, DST missing and ambiguous times',()=>{
  assert.equal(day(Date.parse('2026-07-01T22:01:00Z')),'2026-07-02');
  assert.equal(clock(Date.parse('2026-12-01T23:01:02Z')),'00:01:02');
  assert.equal(localStamp('2026-03-29','02:16:00'),null);
  assert.equal(localStamp('2026-10-25','02:16:00'),null);
  assert.equal(localStamp('2026-07-14','10:01:02'),'2026-07-14T08:01:02.000Z');
});
test('any local category, but only selected categories outside',()=>{
  const harp={title:'Alte Tischharfe',lat:48.2+29.99/111.195,lon:16.38};
  assert.ok(km(p.origin,[harp.lat,harp.lon])<30);
  assert.equal(result(harp,{target:false}).stream,'B');
  assert.equal(result({...harp,lat:48.2+30.01/111.195,postcode:'',town:''},{target:false}).state,'ignored');
  assert.equal(result({title:'Tischharfe',postcode:'6020'},{target:false}).state,'ignored');
  assert.equal(result({title:'Tischharfe',postcode:''}).state,'maybe');
});
test('national category coverage including older Apple, actual goods versus accessories',()=>{
  for (const title of ['iPhone 7','iPhone X defekt','PlayStation 4','Switch OLED','Apple iPod','AirPods Pro',
    'MacBook Pro','Xbox Series X','Nintendo 3DS','LEGO','DJI Mini','Makita','Canon EOS','Garmin Uhr'])
    assert.equal(result({title,postcode:'6020'}).mode,'parcel',title);
  assert.equal(result({title:'Handyhülle iPhone 11',postcode:'6020'},{target:false}).state,'ignored');
  assert.equal(result({title:'Leere Apple Box',postcode:'6020'},{target:false}).state,'ignored');
});
test('low bound strictly greater than 40, no travel deduction, damaged as-is, no unsupported price assumptions',()=>{
  assert.equal(result({title:'iPhone X defekt'},{low:41}).state,'ready');
  assert.equal(result({},{low:38,high:40}).state,'ignored');
  for(const v of [{low:40},{low:30},{low:88},{low:'49'},{high:null},{risky:true},{confidence:0.7},{portable:'unknown'}])
    assert.equal(result({},v).state,'maybe');
  assert.equal(result({},{free:'no'}).state,'ignored');
});
test('rideable bicycles, parcel suitability, personal transport and explicit no shipping',()=>{
  const bike={title:'Cube Mountainbike'};
  const v={bike:true,rideable:'yes',portable:'no',parcel:'no'};
  assert.equal(result(bike,v).mode,'bike');
  assert.equal(result({...bike,postcode:'6020'},v).state,'ignored');
  assert.equal(result(bike,{...v,rideable:'unknown'}).state,'maybe');
  assert.equal(result({title:'Schrank'},{portable:'no'}).state,'ignored');
  for(const description of ['nur Abholung','Kein Versand','Nur Selbstabholung','Versand nicht möglich'])
    assert.equal(result({postcode:'6020',description}).state,'ignored');
  assert.equal(result({postcode:'6020'},{parcel:'no'}).state,'ignored');
  assert.equal(result({postcode:'6020'},{shipping:'no'}).state,'ignored');
  assert.equal(result({postcode:'6020'},{shipping:'unknown'}).shipConfirmed,false);
});
test('three independent messages, only times, correct shipping translation',()=>{
  const ad=listing({...input,postcode:'6020'});
  const parts=texts(ad,result({postcode:'6020'}),now);
  assert.equal(parts.length,3); assert.ok(parts[0].endsWith(ad.url));
  assert.match(parts[0],/10:01:02.*10:03:00/); assert.doesNotMatch(parts[0],/2026/);
  assert.match(parts[1],/^Hallo!.*Versand/);assert.match(parts[2],/^Dobrý deň.*poslať/);
  assert.doesNotMatch(parts[1]+parts[2],/http|Telegram|SK:|DE:/);
});
test('private owner only, including callback sender and destination',()=>{
  const m={chat:{type:'private',id:7},from:{id:7},date:100,text:'/status'};
  assert.ok(updateForOwner({update_id:99,message:m},'7'));
  assert.equal(updateForOwner({update_id:99,message:m},'8'),null);
  assert.equal(updateForOwner({update_id:99,message:{...m,chat:{type:'group',id:7}}},'7'),null);
  assert.equal(updateForOwner({update_id:99,callback_query:{from:{id:9},message:m}},'7'),null);
});
test('explicit manual listing, no timestamp from arrival, CSV formula neutralization',()=>{
  const data=manual('/dar 1010 10:01:02\n=1+1\nPopis\n'+input.url,now);
  const ad=listing(data);
  assert.equal(clock(ad.published),'10:01:02');
  assert.throws(()=>manual('no time '+input.url,now));
  const csv=asCsv([{ad,v:{},state:'sent',received:now,sent:now+1000}]);
  assert.match(csv,/"'=1\+1"/);
  assert.match(csv,/"118";"1"/);
});
test('AI sees only product fields, optional photo bytes, no external image fetch',async()=>{
  let modelInput;
  const ai={run:async (_,x)=>{modelInput=JSON.stringify(x);return {choices:[{message:{content:JSON.stringify(good)}}]};}};
  const ad=listing({...input,description:'Mail a@b.com, Tel +43 123456789'});
  assert.equal(photoData('https://untrusted.invalid'),null);
  assert.deepEqual(await estimate(ai,ad,photoData('data:image/jpeg;base64,/9j/AAAA')),good);
  assert.doesNotMatch(modelInput,/a@b\.com|123456789|willhaben\.at/);
  assert.match(modelInput,/image_url/);
});
