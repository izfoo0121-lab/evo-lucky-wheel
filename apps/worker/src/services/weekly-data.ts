const FUEL = 'https://api.data.gov.my/data-catalogue/?id=fuelprice&limit=3&sort=-date';
const FX = 'https://api.bnm.gov.my/public/exchange-rate';
export const FUEL_DAYS = 8;
export const FX_DAYS = 5;
const DAY = 86400;
const MYT = 8 * 3600;
export const today = (seconds:number) => new Date((seconds + MYT) * 1000).toISOString().slice(0,10);

export function calendar(seconds:number) {
  const date = new Date((seconds + MYT) * 1000);
  const sinceThursday = (date.getUTCDay() + 3) % 7;
  const week = today(seconds - sinceThursday * DAY);
  const hour = date.getUTCHours();
  return {week, morning: sinceThursday === 0 && hour >= 9 && hour < 12,
    end: Date.parse(week)/1000 + 7*DAY - MYT};
}

class Invalid extends Error {}
function dateOf(value:unknown, source:string, now:number):string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10)!==value ||
      value>today(now)) throw new Invalid(source+' · tarikh tidak sah.');
  return value;
}
function expiry(date:string, days:number, source:string, now:number) {
  const until = Date.parse(date)/1000 + (days+1)*DAY - MYT;
  if (now>=until) throw new Invalid(source+' · data '+date+' melebihi '+days+' hari.');
  return until;
}
function number(value:unknown, min:number, max:number, name:string) {
  if (typeof value!=='number' || !Number.isFinite(value) || value<min || value>max)
    throw new Invalid(name+' · nilai tiada atau di luar julat.');
  return value;
}
function prices(input:unknown, now:number) {
  if (!Array.isArray(input) || !input.length) throw new Invalid('data.gov.my · format tidak sah.');
  const ordered = input.map(row=>{
    const date=dateOf(row?.date,'data.gov.my',now);
    if (!['level','change_weekly'].includes(row.series_type)) throw new Invalid('data.gov.my · siri tidak sah.');
    return {date,row};
  }).sort((a,b)=>b.date.localeCompare(a.date));
  const date=ordered[0]!.date;
  const levels=ordered.filter(x=>x.date===date && x.row.series_type==='level');
  if (levels.length!==1) throw new Invalid('data.gov.my · harga terkini tidak dapat dipastikan.');
  const row=levels[0]!.row;
  const rm=(key:string)=>number(row[key],0.1,20,'data.gov.my '+key).toFixed(2);
  const diesel=rm('diesel'),east=rm('diesel_eastmsia');
  const lines=['BUDI95  RM'+rm('ron95_budi95'),'RON95  RM'+rm('ron95'),'RON97  RM'+rm('ron97'),
    'Diesel (Semenanjung)  RM'+diesel];
  if (east!==diesel) lines.push('Diesel (Malaysia Timur)  RM'+east);
  return {date,lines,until:expiry(date,FUEL_DAYS,'data.gov.my',now)};
}

type Rate = {currency_code?:string;unit?:number;rate?:{date?:string;middle_rate?:number}};
function rates(input:unknown, now:number) {
  const payload=input as {meta?:{quote?:string};data?:Rate[]};
  const items=payload?.data;
  if (payload?.meta?.quote!=='rm' || !Array.isArray(items)) throw new Invalid('BNM · format atau mata wang asas tidak sah.');
  let date='';
  const lines=[];
  for (const [code,min,max] of [['IDR',500,20000],['NPR',5,150],['INR',3,100]] as const) {
    const matches=items.filter(x=>x?.currency_code===code);
    const row=matches[0];
    if (!row || matches.length!==1 || ![1,10,100,1000].includes(row.unit!))
      throw new Invalid('BNM '+code+' · unit atau rekod tidak sah.');
    const actual=dateOf(row.rate?.date,'BNM '+code,now);
    if (date && date!==actual) throw new Invalid('BNM · tarikh kadar berbeza.');
    date=actual;
    const middle=number(row.rate?.middle_rate,0.000001,10000,'BNM '+code);
    const value=number(row.unit!/middle,min,max,'BNM '+code);
    lines.push(code+' '+value.toFixed(code==='IDR'?0:2));
  }
  return {date,lines,until:expiry(date,FX_DAYS,'BNM',now)};
}

// Only constant labels, checked ISO dates and formatted numbers enter Telegram HTML.
export function bulletin(oil:unknown, fx:unknown, now:number) {
  const a=prices(oil,now), b=rates(fx,now);
  const body=['<b>Info mingguan EVO Club</b>','','⛽ <b>Harga bahan api seliter</b>',...a.lines,'',
    '💱 <b>RM1 ≈</b> '+b.lines.join(' · '),
    'Kadar rujukan BNM sahaja. Kadar kiriman wang sebenar mungkin berbeza.','',
    'Sumber: data.gov.my · '+a.date,'Bank Negara Malaysia (BNM) · '+b.date,
    '/stop untuk hentikan semua makluman.'].join('\n');
  return {body,until:Math.min(a.until,b.until,calendar(now).end)};
}
async function get(url:string) {
  const fx=url===FX;
  const name=fx?'BNM':'data.gov.my';
  const signal=AbortSignal.timeout(7000);
  try {
    const response=await fetch(url,{redirect:'error',cache:'no-store',signal,
      headers:{Accept:fx?'application/vnd.BNM.API.v1+json':'application/json'}});
    if (response.status!==200) throw new Invalid(name+' · HTTP '+response.status+'.');
    return await response.json();
  } catch (e) {
    if (e instanceof Invalid) throw e;
    throw new Invalid(name+(signal.aborted?' · masa tamat.':' · gagal memuatkan data.'));
  }
}
export async function fetchBulletin(now:number) {
  try {
    const [oil,fx]=await Promise.all([get(FUEL),get(FX)]);
    return bulletin(oil,fx,now);
  } catch (e) {
    return {body:'Data tidak tersedia. '+(e instanceof Invalid?e.message:'Sila cuba lagi.'),until:0};
  }
}
