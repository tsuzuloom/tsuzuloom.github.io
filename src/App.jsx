import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { createClient } from '@supabase/supabase-js';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { AppIcon } from '@capacitor-community/app-icon';
import { canPurchase, startPurchases, stopPurchases, storePremium, loadPlans, buyPlan, restorePlans } from './purchases';

const SUPABASE_URL = "https://gtivdpvuisquzkdsolla.supabase.co";
const SUPABASE_KEY = "sb_publishable_yys0XxZWiAMOIh1Pgx6lsg_cK1u5qso";
const APP_VERSION = "0.19.1";
// アップデート後に最初に開いたとき出すお知らせ。文言はオーナーに確認してから入れる。
// { version:"x.y.z", title:"…", items:["…"] } 空なら何も出さない
const WHATS_NEW = {
  version:"0.19.1",
  title:"より安心してお使いいただくために",
  items:[
    "アカウントと作品を守るしくみを見直し、セキュリティを強化しました。",
    "パスワードは8文字以上になりました。過去に流出したことのあるパスワードは使えないようにしています。今のパスワードのままで、ログインできます。",
    "ゴミ箱から作品を戻せないときに、理由が分かるようにしました。",
  ],
};
const SEEN_KEY = "tl_seen_version";
const db = createClient(SUPABASE_URL, SUPABASE_KEY);

// ===================== UTILS =====================
const uid = () => `${Date.now()}_${Math.random().toString(36).slice(2,9)}`;
const joinName = (parts) => parts.filter(x=>x&&String(x).trim()).map(x=>String(x).trim()).join(" ");
const charName = (ch) => { if (!ch) return "（不明）";
  const n = ch.nameOrder==="last_first"
    ? joinName([ch.lastName,ch.middleName,ch.firstName])
    : joinName([ch.firstName,ch.middleName,ch.lastName]);
  return n||"（無名）"; };
const charFuri = (ch) => { if(!ch) return "";
  return ch.nameOrder==="last_first"
    ? joinName([ch.lastNameFuri,ch.middleNameFuri,ch.firstNameFuri])
    : joinName([ch.firstNameFuri,ch.middleNameFuri,ch.lastNameFuri]); };
const charInitial = (ch) => ((ch&&(ch.nameOrder==="last_first"?(ch.lastName||ch.firstName):(ch.firstName||ch.lastName)))||"?").slice(0,1);
const calcAge = (birth,target) => { if(!birth||!target) return null; const b=new Date(birth),t=new Date(target); let age=t.getFullYear()-b.getFullYear(); const m=t.getMonth()-b.getMonth(); if(m<0||(m===0&&t.getDate()<b.getDate())) age--; return age>=0?age:null; };
const IMG_BUCKET = "character-images";
// 無料プランの上限。アプリ内課金が使えるようになったら enabled を true にする
const PLAN = { enabled:true, maxStories:10, maxImages:100 };
// 作品数の上限は、サーバー側（supabase/story_limit.sql のトリガー）でも止めている。そこで止まったときのエラーかどうか
const isStoryLimitError = (e) => !!e && (e.hint==="story_limit" || /story_limit/.test(e.message||""));
// パスワードの決まり（Supabase の Auth 設定と合わせる）
const PW_MIN = 8;
const pwErrorText = (e) => {
  if(!e) return "";
  const m = e.message||"";
  if(e.code==="weak_password" || /weak|pwned|leaked|easy to guess/i.test(m)) return `このパスワードは使えません。過去に流出したことがあるか、推測されやすいパスワードです。${PW_MIN}文字以上の、別のパスワードにしてください。`;
  if(/at least|characters/i.test(m)) return `パスワードは${PW_MIN}文字以上にしてください。`;
  return m;
};
// プレミアムを買えるようになるまでは、鍵つきの機能や「準備中」の表示を出さない（審査で未完成と見られないように）
const SHOW_PREMIUM = true;
const countImages = (d) => { let n=0; Object.values(d||{}).forEach(v=>{ if(Array.isArray(v)) v.forEach(x=>{ if(x&&typeof x==="object"&&typeof x.image==="string"&&x.image) n++; }); }); return n; };
// 画像を新しく足してよいかを確かめる（App が中身を差し込む）
let imageGuard = null;
// プレミアムプランの画面を開く（App が中身を入れる）
let openPremium = () => {};
// 画像は作品データに埋め込まず、別の倉庫に置いて住所だけ持つ
const compressBlob = (dataUrl) => new Promise((resolve,reject) => {
  const img=new Image();
  img.onload=()=>{ const max=800; let w=img.width,h=img.height;
    if(w>max||h>max){ if(w>h){h=Math.round(h*max/w);w=max;} else {w=Math.round(w*max/h);h=max;} }
    const c=document.createElement("canvas"); c.width=w; c.height=h;
    c.getContext("2d").drawImage(img,0,0,w,h);
    c.toBlob(b=>b?resolve(b):reject(new Error("変換できませんでした")),"image/jpeg",0.82);
  };
  img.onerror=()=>reject(new Error("画像を読み込めませんでした"));
  img.src=dataUrl;
});
const readAsDataUrl = (file) => new Promise((resolve,reject)=>{ const r=new FileReader(); r.onload=e=>resolve(e.target.result); r.onerror=()=>reject(new Error("ファイルを読めませんでした")); r.readAsDataURL(file); });
const uploadImage = async (blob) => {
  const { data:{ user } } = await db.auth.getUser();
  if(!user) throw new Error("ログインが切れています");
  const path = `${user.id}/${uid()}.jpg`;
  const { error } = await db.storage.from(IMG_BUCKET).upload(path, blob, { contentType:"image/jpeg", upsert:false });
  if(error) throw error;
  return db.storage.from(IMG_BUCKET).getPublicUrl(path).data.publicUrl;
};
const isEmbedded = (src) => !!src && src.startsWith("data:");

// ===== 端末内の保存（IndexedDB）：オフラインでも書けるようにする =====
// stories: `${userId}:${storyId}` -> { data, title, localAt(ms), baseServerAt(ISO|null), dirty(bool) }
// kv:      `${userId}:list` -> 作品一覧のキャッシュ ／ `${userId}:file:${storyId}` -> ファイルアプリでのファイル名
const localDB = (() => {
  let opening = null;
  const open = () => opening || (opening = new Promise((res, rej) => {
    try {
      const r = indexedDB.open("tsuzuloom", 1);
      r.onupgradeneeded = () => { const d = r.result; if(!d.objectStoreNames.contains("stories")) d.createObjectStore("stories"); if(!d.objectStoreNames.contains("kv")) d.createObjectStore("kv"); };
      r.onsuccess = () => res(r.result);
      r.onerror = () => { opening = null; rej(r.error); };
    } catch(e){ opening = null; rej(e); }
  }));
  const run = async (store, mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode); const req = fn(t.objectStore(store));
      t.oncomplete = () => res(req ? req.result : undefined);
      t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  };
  const safe = (f) => async (...a) => { try { return await f(...a); } catch(e){ console.warn("localDB", e); return undefined; } };
  return {
    get: safe((store, key) => run(store, "readonly", s => s.get(key))),
    set: safe((store, key, val) => run(store, "readwrite", s => s.put(val, key))),
    del: safe((store, key) => run(store, "readwrite", s => s.delete(key))),
    keys: safe((store) => run(store, "readonly", s => s.getAllKeys())),
  };
})();
const lkey = (uid, id) => `${uid}:${id}`;
const localGetStory = (uid, id) => localDB.get("stories", lkey(uid, id));
const localPutStory = (uid, id, rec) => localDB.set("stories", lkey(uid, id), rec);
const localDelStory = (uid, id) => localDB.del("stories", lkey(uid, id));
const localDirtyIds = async (uid) => {
  const ks = (await localDB.keys("stories")) || [];
  const out = [];
  for(const k of ks){ if(typeof k==="string" && k.startsWith(uid+":")){ const rec = await localDB.get("stories", k); if(rec && rec.dirty) out.push(k.slice(uid.length+1)); } }
  return out;
};
const localClearUser = async (uid) => {
  for(const st of ["stories","kv"]){ const ks=(await localDB.keys(st))||[]; for(const k of ks){ if(typeof k==="string"&&k.startsWith(uid+":")) await localDB.del(st,k); } }
};

// ===== iPhoneの「ファイル」アプリへの保存（このiPhone内 › Tsuzu Loom） =====
const filesEnabled = () => { try { return Capacitor.isNativePlatform() && localStorage.getItem("tl_files")==="1"; } catch(e){ return false; } };
const fileTimers = {};
const writeStoryFile = (uid, id, data, allTitles) => {
  if(!filesEnabled() || !data) return;
  clearTimeout(fileTimers[id]);
  fileTimers[id] = setTimeout(async () => {
    try {
      const title = data.storyTitle || "無題";
      const dup = (allTitles||[]).filter(t => (t||"") === title).length > 1;
      const name = safeFileName(dup ? `${title}_${String(id).slice(0,6)}` : title) + ".json";
      const prev = await localDB.get("kv", `${uid}:file:${id}`);
      await Filesystem.writeFile({ path: name, data: JSON.stringify(data, null, 2), directory: Directory.Documents, encoding: Encoding.UTF8 });
      if(prev && prev !== name){ try { await Filesystem.deleteFile({ path: prev, directory: Directory.Documents }); } catch(e){} }
      await localDB.set("kv", `${uid}:file:${id}`, name);
    } catch(e){ console.warn("writeStoryFile", e); }
  }, 1200);
};
const deleteStoryFile = async (uid, id) => {
  if(!Capacitor.isNativePlatform()) return;
  try { const prev = await localDB.get("kv", `${uid}:file:${id}`); if(prev){ await Filesystem.deleteFile({ path: prev, directory: Directory.Documents }); } } catch(e){}
  await localDB.del("kv", `${uid}:file:${id}`);
};
// 読み込んだJSONが、Tsuzu Loomの作品データらしいか
const looksLikeStory = (o) => !!o && typeof o==="object" && !Array.isArray(o) && (Array.isArray(o.characters)||Array.isArray(o.scenes)||Array.isArray(o.chapters)||typeof o.storyTitle==="string");

// ファイルの書き出し：Webはダウンロード、iPhoneアプリは共有シート（「ファイルに保存」など）を開く
const safeFileName = (name) => (name||"file").replace(/[\\/:*?"<>|\n\r]+/g,"_").slice(0,80);
const saveTextFile = async (name, text, mime) => {
  const fname = safeFileName(name);
  if(Capacitor.isNativePlatform()){
    const { uri } = await Filesystem.writeFile({ path: fname, data: text, directory: Directory.Cache, encoding: Encoding.UTF8 });
    try { await Share.share({ title: fname, url: uri, dialogTitle: fname }); }
    catch(e){ if(!/cancel/i.test(String(e&&e.message||e))) throw e; }
    return;
  }
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a"); a.href = url; a.download = fname; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url), 1000);
};

// ===== 画像の表示（非公開バケット用の署名付きURL） =====
// 保存している値は「…/storage/v1/object/public/character-images/<パス>」の形（以前の公開URLと同じ形）で、
// 表示するときだけ、ログイン中の本人にしか発行されない期限付きURLに置き換える。
const SIGN_TTL = 60*60;          // 署名付きURLの有効期間（秒）
const SIGN_REFRESH = 5*60*1000;  // 期限の5分前になったら取り直す
const storagePathOf = (src) => {
  if(!src || typeof src!=="string" || src.startsWith("data:") || src.startsWith("blob:")) return null;
  const m = src.match(new RegExp("/storage/v1/object/(?:public|sign|authenticated)/" + IMG_BUCKET + "/([^?#]+)"));
  return m ? decodeURIComponent(m[1]) : null;
};
const signCache = new Map();   // path -> { url, exp }
const signWaiters = new Map(); // path -> Set(callback)
let signQueue = new Set(), signTimer = null;
const flushSign = async () => {
  const paths=[...signQueue]; signQueue=new Set(); signTimer=null;
  if(!paths.length) return;
  let rows=[];
  try { const { data, error } = await db.storage.from(IMG_BUCKET).createSignedUrls(paths, SIGN_TTL); if(!error&&data) rows=data; } catch(e){}
  const exp = Date.now() + SIGN_TTL*1000;
  paths.forEach(p=>{
    const row = rows.find(r=>r&&r.path===p);
    const url = row&&row.signedUrl&&!row.error ? row.signedUrl : null;
    signCache.set(p, { url, exp: url ? exp : Date.now()+30*1000 }); // 失敗時は30秒後に再試行
    const ws = signWaiters.get(p); signWaiters.delete(p);
    ws&&ws.forEach(cb=>cb(url));
  });
};
const requestSigned = (path, cb) => {
  if(!signWaiters.has(path)) signWaiters.set(path, new Set());
  signWaiters.get(path).add(cb);
  signQueue.add(path);
  if(!signTimer) signTimer = setTimeout(flushSign, 0);
  return () => { const ws=signWaiters.get(path); ws&&ws.delete(cb); };
};
const freshSigned = (path) => { const c=signCache.get(path); return c && c.exp - Date.now() > SIGN_REFRESH ? c : null; };
const useSignedSrc = (src) => {
  const path = storagePathOf(src);
  const cached = path ? freshSigned(path) : null;
  const [url,setUrl] = useState(()=> path ? (cached&&cached.url) || null : src);
  useEffect(()=>{
    if(!path){ setUrl(src); return; }
    const c = freshSigned(path);
    if(c){ setUrl(c.url || src); return; }
    let alive=true;
    const off = requestSigned(path, u=>{ if(alive) setUrl(u || src); });
    return ()=>{ alive=false; off(); };
  },[src,path]);
  return url;
};
const SImg = ({ src, ...rest }) => { const u=useSignedSrc(src); return u ? <img src={u} {...rest}/> : <span style={{ ...(rest.style||{}), display:"block",background:"rgba(127,127,127,0.12)" }}/>; };
const SvgImage = ({ href, ...rest }) => { const u=useSignedSrc(href); return u ? <image href={u} {...rest}/> : null; };

const compressImage = (dataUrl) => new Promise(resolve => { const img=new Image(); img.onload=()=>{ const max=800; let w=img.width,h=img.height; if(w>max||h>max){if(w>h){h=Math.round(h*max/w);w=max;}else{w=Math.round(w*max/h);h=max;}} const c=document.createElement("canvas"); c.width=w;c.height=h; c.getContext("2d").drawImage(img,0,0,w,h); resolve(c.toDataURL("image/jpeg",0.82)); }; img.src=dataUrl; });
const countChars = (str) => { if(!str) return 0; return str.replace(/\s/g,"").length; };
const storyChars = (d) => (d.scenes||[]).reduce((sum,s)=>sum+countChars(s.script),0);
const mkSummary = (d) => ({ synopsis:(d.storySynopsis||"").slice(0,80), chars:(d.characters||[]).length, scenes:(d.scenes||[]).length, words:storyChars(d), images:countImages(d) });

const DEFAULT_MONTHS = Array.from({length:12},(_,i)=>({name:`${i+1}月`,days:30}));
const normCal = (c) => ({ enabled:false, yearLabel:"", eraOnly:false, display:"both", months:DEFAULT_MONTHS, eras:[], ...(c||{}),
  months:((c&&c.months&&c.months.length)?c.months:DEFAULT_MONTHS).map(m=>({name:m.name||"",days:Math.max(1,Number(m.days)||30)})),
  eras:((c&&c.eras)||[]).map(e=>({id:e.id||uid(),name:e.name||"",y:Number(e.y)||1,m:Number(e.m)||1,d:Number(e.d)||1})) });
const calYearDays = (cal) => cal.months.reduce((n,m)=>n+m.days,0)||1;
const pad2 = (n) => String(n).padStart(2,"0");
const parseYMD = (str) => { if(!str) return null; const p=String(str).split("-"); if(p.length<3) return null; const y=Number(p[0]),m=Number(p[1]),d=Number(p[2]); if([y,m,d].some(v=>!Number.isFinite(v))) return null; return {y,m,d}; };
const parseFlexibleDate = (str) => { if(!str) return null; const s=String(str).trim(); if(!s) return null; const patterns=[/^(\d{1,4})\D(\d{1,2})\D(\d{1,2})$/,/^(\d{4})-(\d{1,2})-(\d{1,2})$/,/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/,/^(\d{4})\s+(\d{1,2})\s+(\d{1,2})$/]; for(const pat of patterns){ const m=s.match(pat); if(m){ const y=Number(m[1]),mo=Number(m[2]),d=Number(m[3]); if(y>0&&mo>=1&&mo<=12&&d>=1&&d<=31) return {y,m:mo,d}; } } return null; };
const joinYMD = (t) => t?`${t.y}-${pad2(t.m)}-${pad2(t.d)}`:"";
const calIndex = (cal,str) => { const t=parseYMD(str); if(!t) return null; let before=0; for(let i=0;i<Math.min(t.m-1,cal.months.length);i++) before+=cal.months[i].days; return t.y*calYearDays(cal)+before+(t.d-1); };
const cmpYMD = (a,b) => a.y!==b.y?a.y-b.y:(a.m!==b.m?a.m-b.m:a.d-b.d);
const eraFor = (cal,t) => { let best=null; cal.eras.forEach(e=>{ if(cmpYMD(t,e)>=0 && (!best||cmpYMD(e,best)>0)) best=e; }); return best; };
// 物語の暦が有効なら通日、そうでなければ現実の暦の通日
const dayIndex = (data,str) => { if(!str) return null; const cal=data.calendar; if(cal&&cal.enabled) return calIndex(cal,str); const ms=new Date(str).getTime(); return Number.isFinite(ms)?Math.floor(ms/86400000):null; };
const ageBetween = (data,birth,target) => { const cal=data.calendar;
  if(cal&&cal.enabled){ const a=calIndex(cal,birth),b=calIndex(cal,target); if(a===null||b===null) return null; const v=Math.floor((b-a)/calYearDays(cal)); return v>=0?v:null; }
  return calcAge(birth,target); };
// 作中の「現在」を基準に年齢を出す。没していれば享年
const storyAge = (data,ch) => {
  if(!ch||!ch.birthday) return null;
  if(ch.deathDate){ const a=ageBetween(data,ch.birthday,ch.deathDate); return a===null?null:{age:a,gone:true}; }
  const cal=data.calendar;
  const base = data.nowDate || ((cal&&cal.enabled) ? "" : new Date().toISOString().slice(0,10));
  if(!base) return null;
  const a=ageBetween(data,ch.birthday,base);
  return a===null?null:{age:a,gone:false};
};
const ageText = (data,ch) => { const r=storyAge(data,ch); return r?(r.gone?`享年${r.age}`:`${r.age}歳`):null; };

const dateLabel = (data,str,opt) => { if(!str) return ""; const cal=data.calendar;
  if(!cal||!cal.enabled) return str;
  const t=parseYMD(str); if(!t) return str;
  const mo=cal.months[t.m-1];
  const md=`${mo?mo.name:t.m+"月"}${t.d}日`;
  const base=`${cal.yearLabel||""}${t.y}年 ${md}`;
  const e=eraFor(cal,t);
  const eraTxt=e?`${e.name}${(t.y-e.y+1)===1?"元":(t.y-e.y+1)}年 ${md}`:null;
  const mode=opt||cal.display;
  if(mode==="era") return eraTxt||base;
  if(mode==="base"||!eraTxt) return base;
  return `${eraTxt}（${base}）`; };

const norm = (d) => {
  if (!d) d = {};
  const mkChar = c => ({ image:"",imageColor:"#8EA3C3",genderId:"",birthday:"",deathDate:"",notes:"",lastName:"",firstName:"",middleName:"",lastNameFuri:"",firstNameFuri:"",middleNameFuri:"",nameOrder:"last_first",relatedCharacters:[],relatedGroups:[],relatedTerms:[],parameters:[],abilities:[],abilityStages:null, ...c,
    relatedCharacters:(c.relatedCharacters||[]).map(r=>r&&typeof r==="object"&&r.charId?{charId:r.charId,callName:r.callName||"",calledName:r.calledName||"",relTypeId:r.relTypeId||"",direction:r.direction||"both",text:r.text||"",arrowOut:r.arrowOut,lineStyle:r.lineStyle||"solid"}:{charId:r&&r.charId?r.charId:r,callName:(r&&r.callName)||"",calledName:(r&&r.calledName)||"",relTypeId:"",direction:"both"}),
    relatedGroups:(c.relatedGroups||[]).map(r=>r&&typeof r==="object"&&r.groupId?r:{groupId:r&&r.groupId?r.groupId:r,position:(r&&r.position)||""}),
  });
  const migChar = c => { const ch=mkChar(c); if(!ch.abilityStages||!Array.isArray(ch.abilityStages)||ch.abilityStages.length===0){ ch.abilityStages=[{id:uid(),name:"現在",abilities:ch.abilities||[]}]; } return ch; };
  return { storyTitle:d.storyTitle||"新しいストーリー",storySynopsis:d.storySynopsis||"",
    characters:(d.characters||[]).map(migChar),
    groups:(d.groups||[]).map(g=>({name:"",description:"",notes:"",relatedCharacters:[],memberNotes:{},...g,relatedCharacters:(g.relatedCharacters||[]).map(r=>typeof r==="object"?(r.charId||r.id||""):r).filter(Boolean),memberNotes:g.memberNotes||{}})),
    locations:d.locations||[],
    scenes:(d.scenes||[]).map(s=>({title:"",startDate:"",endDate:"",relatedChapterId:"",relatedLocationId:"",script:"",notes:"",relatedCharacters:[],relatedTerms:[],...s})),
    chapters:(d.chapters||[]).map(c=>({title:"",notes:"",relatedScenes:[],...c})),
    terms:d.terms||[],
    genders:d.genders||[{id:uid(),name:"男性",color:"#5B9BD5"},{id:uid(),name:"女性",color:"#D9618A"},{id:uid(),name:"その他",color:"#888"}],
    parameters:(d.parameters||[]).map(p=>({description:"",...p,type:p.type||"text",options:(p.options||[]).filter(o=>o&&o.id)})),
    abilityParams:d.abilityParams||[],
    graphPositions:d.graphPositions||{},
    nowDate:d.nowDate||"",
    calendar:normCal(d.calendar),
    family:Array.isArray(d.family)?d.family.filter(l=>l&&l.a&&l.b&&["parent","spouse","sibling"].includes(l.type)):[],
    familySort:(d.familySort&&typeof d.familySort==="object"&&!Array.isArray(d.familySort))?d.familySort:{},
    events:(d.events||[]).filter(e=>e&&e.id).map(e=>({title:"",startDate:"",endDate:"",notes:"",color:"",...e,relatedCharacters:Array.isArray(e.relatedCharacters)?e.relatedCharacters:[]})),
    relationTypes:d.relationTypes||[{id:uid(),name:"親子",color:"#E8916E"},{id:uid(),name:"友人",color:"#4CAF82"},{id:uid(),name:"恋愛",color:"#D9618A"},{id:uid(),name:"敵対",color:"#C0392B"}],
  };
};

// ===================== THEMES =====================
const THEMES = {
  mono:   { label:"モノクロ", accentColor:"#1F2937", light:{ bg:"#F8F9FA",surface:"#FFFFFF",border:"#E4E7EB",borderL:"#F0F2F5",text:"#111827",sub:"#6B7280",hint:"#9CA3AF",accent:"#1F2937",accentFg:"#FFF",tag:"#F3F4F6",tagTxt:"#4B5563",danger:"#EF4444",font:"" }, dark:{ bg:"#0F1115",surface:"#1A1D23",border:"#2A2E37",borderL:"#22262E",text:"#F3F4F6",sub:"#9CA3AF",hint:"#6B7280",accent:"#E5E7EB",accentFg:"#111827",tag:"#252A32",tagTxt:"#B8BEC8",danger:"#F87171",font:"" } },
  orange: { label:"オレンジ", accentColor:"#E8720C", light:{ bg:"#FDF9F4",surface:"#FFFFFF",border:"#F0E4D6",borderL:"#F7EFE5",text:"#3A2C1E",sub:"#8A7A66",hint:"#B8A992",accent:"#E8720C",accentFg:"#FFF",tag:"#FCEEDD",tagTxt:"#B5651A",danger:"#EF4444",font:"" }, dark:{ bg:"#1A1410",surface:"#241C15",border:"#3A2E22",borderL:"#2E241B",text:"#F5EDE2",sub:"#B8A992",hint:"#7D7061",accent:"#F5943A",accentFg:"#241C15",tag:"#33271C",tagTxt:"#E0A76B",danger:"#F87171",font:"" } },
  yellow: { label:"イエロー", accentColor:"#D9A404", light:{ bg:"#FEFCF3",surface:"#FFFFFF",border:"#EFE8D0",borderL:"#F6F1E2",text:"#3A3418",sub:"#877E5A",hint:"#B5AC86",accent:"#C99700",accentFg:"#FFF",tag:"#FBF3D8",tagTxt:"#A67F0A",danger:"#EF4444",font:"" }, dark:{ bg:"#181509",surface:"#221E10",border:"#38311A",borderL:"#2C2614",text:"#F5EFD9",sub:"#B5AC86",hint:"#7D765A",accent:"#EBC544",accentFg:"#221E10",tag:"#332C16",tagTxt:"#DCC168",danger:"#F87171",font:"" } },
  navy:   { label:"ネイビー", accentColor:"#3B5BA8", light:{ bg:"#F4F6FB",surface:"#FFFFFF",border:"#DBE1EE",borderL:"#EAEEF6",text:"#1A2238",sub:"#5C6B8A",hint:"#94A0BC",accent:"#3B5BA8",accentFg:"#FFF",tag:"#E7ECF7",tagTxt:"#3B5BA8",danger:"#EF4444",font:"" }, dark:{ bg:"#0E121F",surface:"#171D30",border:"#28304A",borderL:"#1E263B",text:"#E8ECF6",sub:"#94A0BC",hint:"#5C6B8A",accent:"#6B8BD6",accentFg:"#141A2B",tag:"#20283F",tagTxt:"#9DB2E0",danger:"#F87171",font:"" } },
  aqua:   { label:"アクア", accentColor:"#0E9BB5", light:{ bg:"#F2FAFB",surface:"#FFFFFF",border:"#D4EBEF",borderL:"#E5F4F6",text:"#123338",sub:"#5B8288",hint:"#8FB4B9",accent:"#0E9BB5",accentFg:"#FFF",tag:"#DEF3F6",tagTxt:"#0E8299",danger:"#EF4444",font:"" }, dark:{ bg:"#0A1618",surface:"#122224",border:"#1F383C",borderL:"#182C2F",text:"#E2F3F5",sub:"#8FB4B9",hint:"#5B8288",accent:"#3EC3DB",accentFg:"#0F2226",tag:"#193034",tagTxt:"#77CEDD",danger:"#F87171",font:"" } },
  paper:  { label:"紙とインク", accentColor:"#8A6D3B", light:{ bg:"#F7F3EB",surface:"#FDFBF6",border:"#E4DBC9",borderL:"#EFE8D9",text:"#4A3F35",sub:"#8A7B67",hint:"#B3A78F",accent:"#8A6D3B",accentFg:"#FDFBF6",tag:"#EEE6D5",tagTxt:"#7A6033",danger:"#C0562F",font:'"Hiragino Mincho ProN","Yu Mincho",serif' }, dark:{ bg:"#211C16",surface:"#2A241C",border:"#3D3529",borderL:"#332C22",text:"#EDE4D4",sub:"#B3A78F",hint:"#7A6F5C",accent:"#C9A968",accentFg:"#2A241C",tag:"#372F24",tagTxt:"#D4BC85",danger:"#D8734A",font:'"Hiragino Mincho ProN","Yu Mincho",serif' } },
  sakura: { label:"桜", accentColor:"#D46A86", premium:true, light:{ bg:"#FDF6F8",surface:"#FFFFFF",border:"#F2DCE3",borderL:"#F8E9EE",text:"#3D2830",sub:"#8E6F79",hint:"#BFA3AC",accent:"#D46A86",accentFg:"#FFF",tag:"#FBE8EE",tagTxt:"#B44D6B",danger:"#E5484D",font:"" }, dark:{ bg:"#1A1316",surface:"#251B1F",border:"#3A2A30",borderL:"#2E2126",text:"#F7E9EE",sub:"#C2A3AD",hint:"#806670",accent:"#F08DA8",accentFg:"#251B1F",tag:"#33232A",tagTxt:"#F0A3B8",danger:"#F87171",font:"" } },
  wakakusa: { label:"若草", accentColor:"#4E8C5E", premium:true, light:{ bg:"#F5FAF4",surface:"#FFFFFF",border:"#DCEAD9",borderL:"#EAF3E8",text:"#1F3324",sub:"#627A66",hint:"#98AE9B",accent:"#4E8C5E",accentFg:"#FFF",tag:"#E5F2E2",tagTxt:"#3F7A4F",danger:"#EF4444",font:"" }, dark:{ bg:"#111813",surface:"#1A231C",border:"#2A3A2D",borderL:"#223024",text:"#E8F3E9",sub:"#9FB8A3",hint:"#67806B",accent:"#7CC08E",accentFg:"#1A231C",tag:"#223326",tagTxt:"#8FCC9F",danger:"#F87171",font:"" } },
  yozora: { label:"夜空", accentColor:"#E0B25C", premium:true, light:{ bg:"#F4F5F9",surface:"#FFFFFF",border:"#DDE0EA",borderL:"#ECEEF4",text:"#1B2138",sub:"#5E6584",hint:"#969CB5",accent:"#2B3A67",accentFg:"#FFF",tag:"#E6E9F2",tagTxt:"#2B3A67",danger:"#EF4444",font:"" }, dark:{ bg:"#0D1020",surface:"#161B30",border:"#273050",borderL:"#1E2540",text:"#EEF0F8",sub:"#A3A9C6",hint:"#6A7194",accent:"#E0B25C",accentFg:"#161B30",tag:"#212844",tagTxt:"#E8C580",danger:"#F87171",font:"" } },
  washi: { label:"和紙", accentColor:"#3B2F2A", premium:true, light:{ bg:"#F5F0E6",surface:"#FBF8F1",border:"#E2D8C6",borderL:"#EDE6D8",text:"#2E2620",sub:"#7D7062",hint:"#ADA290",accent:"#3B2F2A",accentFg:"#FBF8F1",tag:"#EDE5D6",tagTxt:"#5A4636",danger:"#C2410C",font:"" }, dark:{ bg:"#1B1814",surface:"#25211B",border:"#3A3329",borderL:"#2E2922",text:"#EFE8DC",sub:"#B5A994",hint:"#7C7262",accent:"#D9C9A8",accentFg:"#25211B",tag:"#312B23",tagTxt:"#D3C2A0",danger:"#F87171",font:"" } },
  lavender: { label:"ラベンダー", accentColor:"#8A6CC8", premium:true, light:{ bg:"#F8F6FC",surface:"#FFFFFF",border:"#E5DFF2",borderL:"#F0ECF8",text:"#2B2340",sub:"#776E8F",hint:"#A9A1BE",accent:"#8A6CC8",accentFg:"#FFF",tag:"#EEE8FA",tagTxt:"#6E52AE",danger:"#EF4444",font:"" }, dark:{ bg:"#15121D",surface:"#1F1A2A",border:"#322A44",borderL:"#282236",text:"#EFEAF8",sub:"#B1A7C8",hint:"#776E8F",accent:"#B79CF0",accentFg:"#1F1A2A",tag:"#2A2338",tagTxt:"#C3ADF2",danger:"#F87171",font:"" } },
};
const SANS_STACK = '-apple-system, BlinkMacSystemFont, "Hiragino Sans", "Yu Gothic UI", sans-serif';
const SERIF_STACK = '"Hiragino Mincho ProN","Yu Mincho","YuMincho","Times New Roman",serif';
// 本文の書体（ゴシック以外はプレミアム）。gf = Google Fonts から読み込む書体
const FONTS = {
  sans:    { label:"ゴシック",       stack: SANS_STACK },
  mincho:  { label:"明朝",           stack: SERIF_STACK, premium:true },
  maru:    { label:"丸ゴシック",     stack: '"Zen Maru Gothic", ' + SANS_STACK, gf:"Zen+Maru+Gothic:wght@400;500;700", premium:true },
  hand:    { label:"手書き風",       stack: '"Klee One", ' + SANS_STACK, gf:"Klee+One:wght@400;600", premium:true },
  classic: { label:"クラシック明朝", stack: '"Shippori Mincho", ' + SERIF_STACK, gf:"Shippori+Mincho:wght@400;600", premium:true },
};
const loadedFonts = new Set();
const ensureFont = (key) => {
  const f = FONTS[key]; if(!f||!f.gf||loadedFonts.has(key)) return;
  loadedFonts.add(key);
  const l = document.createElement("link"); l.rel = "stylesheet";
  l.href = `https://fonts.googleapis.com/css2?family=${f.gf}&display=swap`;
  document.head.appendChild(l);
};
let C = { ...THEMES.mono.light, display:"var(--font-display)" };
const applyTheme = (themeKey, dark, serifHeads, fontKey) => {
  const t = THEMES[themeKey] || THEMES.mono;
  const pal = (dark && t.dark) ? t.dark : t.light;
  C = { ...pal, display:"var(--font-display)" };
  const fk = FONTS[fontKey] ? fontKey : "sans";
  ensureFont(fk);
  const body = FONTS[fk].stack;
  const r = document.documentElement.style;
  r.setProperty("--bg", pal.bg);
  r.setProperty("--font", body);
  r.setProperty("--font-display", serifHeads ? (fk==="classic" ? FONTS.classic.stack : SERIF_STACK) : body);
};

// ===================== HASH ROUTER =====================
// URLの # に今いる場所を書いておく。リロードしても戻ってこられるようにする
const parseHash = () => {
  const h = (window.location.hash||"").replace(/^#\/?/,"");
  const p = h.split("/").filter(Boolean);
  if(p[0]==="s"&&p[1]) return { screen:"editor", storyId:p[1], section:p[2]||null, charId:(p[2]==="characters"&&p[3])?p[3]:null };
  if(p[0]==="settings") return { screen:"settings", storyId:null, section:p[1]||null, charId:null };
  if(p[0]==="ideas")    return { screen:"ideas",    storyId:null, section:null, charId:null };
  if(p[0]==="trash")    return { screen:"trash",    storyId:null, section:null, charId:null };
  return { screen:"list", storyId:null, section:null, charId:null };
};
const buildHash = (r) => {
  if(r.screen==="editor"&&r.storyId){
    let s=`#/s/${r.storyId}`;
    if(r.section) s+=`/${r.section}`;
    if(r.section==="characters"&&r.charId) s+=`/${r.charId}`;
    return s;
  }
  if(r.screen==="settings") return r.section ? `#/settings/${r.section}` : "#/settings";
  if(r.screen==="ideas")    return "#/ideas";
  if(r.screen==="trash")    return "#/trash";
  return "#/";
};

// ===================== RESPONSIVE =====================
const DESKTOP_BP = 900;
const useIsDesktop = () => {
  const [d,setD]=useState(typeof window!=="undefined"&&window.innerWidth>=DESKTOP_BP);
  useEffect(()=>{ const mq=window.matchMedia(`(min-width: ${DESKTOP_BP}px)`); const on=e=>setD(e.matches); setD(mq.matches); mq.addEventListener("change",on); return ()=>mq.removeEventListener("change",on); },[]);
  return d;
};

// ===================== ICONS =====================
const Ico = ({ n, s=20, c="currentColor", sw=1.5 }) => {
  const d = {
    person:<><circle cx="12" cy="7" r="3.5"/><path d="M5 21v-1.5a5 5 0 015-5h4a5 5 0 015 5V21"/></>,
    pencil:<><path d="M4 20h4l10.5-10.5a2.1 2.1 0 10-3-3L5 17v3z"/><path d="M13.5 6.5l4 4"/></>,
    world:<><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a15 15 0 010 18a15 15 0 010-18"/></>,
    share:<><circle cx="6" cy="12" r="2.6"/><circle cx="18" cy="6" r="2.6"/><circle cx="18" cy="18" r="2.6"/><path d="M8.3 10.8l7.4-3.6M8.3 13.2l7.4 3.6"/></>,
    calendar:<><rect x="3.5" y="5" width="17" height="16" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/></>,
    chart:<><path d="M4 20V10M10 20V4M16 20v-7M4 20h17"/></>,
    group:<><circle cx="9" cy="8" r="3"/><circle cx="17" cy="9.5" r="2.3"/><path d="M3 20v-1a4.5 4.5 0 014.5-4.5h3A4.5 4.5 0 0115 19v1"/><path d="M17 14.5h.5A3.5 3.5 0 0121 18v2"/></>,
    pin:<><path d="M12 21s6.5-6.6 6.5-11.2A6.5 6.5 0 005.5 9.8C5.5 14.4 12 21 12 21z"/><circle cx="12" cy="9.6" r="2.2"/></>,
    scene:<><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M3 9h18M3 15h18M8 4.5v15M16 4.5v15"/></>,
    book:<><path d="M12 6.5C10.5 5 8.5 4.5 5 4.5v13c3.5 0 5.5.5 7 2 1.5-1.5 3.5-2 7-2v-13c-3.5 0-5.5.5-7 2z"/><path d="M12 6.5V21"/></>,
    term:<><path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01"/></>,
    gender:<><circle cx="10" cy="13" r="5"/><path d="M15 8l5-5M18 3h3v3"/></>,
    param:<><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="1.5" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="9" cy="18" r="1.5" fill="currentColor" stroke="none"/></>,
    radar:<><polygon points="12,3 21,8 21,16 12,21 3,16 3,8"/><path d="M12 3v18M3 8l9 5 9-5M3 16l9-5 9 5"/></>,
    plus:<path d="M12 5v14M5 12h14"/>,
    search:<><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></>,
    link:<><path d="M10 13a5 5 0 007.5.8l3-3a5 5 0 00-7.1-7.1L12 5.2"/><path d="M14 11a5 5 0 00-7.5.8l-3 3a5 5 0 007.1 7.1L12 18.8"/></>,
    back:<path d="M19 12H5M11 6l-6 6 6 6"/>,
    x:<path d="M18 6L6 18M6 6l12 12"/>,
    edit:<path d="M12 20h9M16.5 3.5a2.12 2.12 0 013 3L7 19l-4 1 1-4z"/>,
    trash:<><path d="M3 6h18"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6M8 6V4a1 1 0 011-1h4a1 1 0 011 1v2"/></>,
    settings:<><circle cx="12" cy="12" r="3"/><path d="M12 1v3M12 20v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M1 12h3M20 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></>,
    timeline:<><path d="M2 12h20"/><circle cx="6" cy="12" r="2.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="2.5" fill="currentColor" stroke="none"/><path d="M6 4v5M12 4v5M18 4v5M6 15v5M12 15v5M18 15v5"/></>,
    check:<path d="M20 6L9 17l-5-5"/>,
    info:<><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="7.8" r="0.9" fill="currentColor" stroke="none"/></>,
    chevR:<path d="M9 18l6-6-6-6"/>,
    chevL:<path d="M15 18l-6-6 6-6"/>,
    chevU:<path d="M18 15l-6-6-6 6"/>,
    chevD:<path d="M6 9l6 6 6-6"/>,
    save:<><path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z"/><polyline points="17,21 17,13 7,13 7,21"/><polyline points="7,3 7,8 15,8"/></>,
    camera:<><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></>,
    download:<><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></>,
    upload:<><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></>,
    logout:<><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></>,
    copy:<><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></>,
    dots:<><circle cx="12" cy="5" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="19" r="1.6" fill="currentColor" stroke="none"/></>,
    bulb:<><path d="M9 18h6M10 21h4M12 2a7 7 0 00-4 12.7c.6.5 1 1.3 1 2.1V17h6v-.2c0-.8.4-1.6 1-2.1A7 7 0 0012 2z"/></>,
    moon:<path d="M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z"/>,
    mail:<><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3.5 6.5L12 13l8.5-6.5"/></>,
    lock:<><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 018 0v4"/></>,
    sparkle:<><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/></>,
    chat:<><path d="M20 15a2 2 0 01-2 2H8l-4 4V6a2 2 0 012-2h12a2 2 0 012 2z"/></>,
    doc:<><path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/></>,
    shield:<><path d="M12 3l7 3v5c0 4.5-3 8.5-7 10c-4-1.5-7-5.5-7-10V6z"/></>,
    monitor:<><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></>,
    palette:<><path d="M12 3a9 9 0 100 18c1.1 0 1.8-.8 1.8-1.7 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-.9.8-1.7 1.7-1.7H16a5 5 0 005-5c0-4-4-7.2-9-7.2z"/><circle cx="7.5" cy="11" r="1.1"/><circle cx="10.5" cy="7" r="1.1"/><circle cx="15" cy="7.5" r="1.1"/></>,
    help:<><circle cx="12" cy="12" r="9"/><path d="M9.5 9.3a2.6 2.6 0 015 .9c0 1.7-2.5 2.2-2.5 3.8"/><path d="M12 17.2v.1"/></>,
    expand:<><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></>,
    tree:<><circle cx="12" cy="5" r="2.2"/><circle cx="6" cy="19" r="2.2"/><circle cx="18" cy="19" r="2.2"/><path d="M12 7.2V12M6 16.8V12h12v4.8"/></>,
    minus:<><path d="M5 12h14"/></>,
    sun:<><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M2 12h2M20 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4"/></>,
    grid:<><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></>,
    filter:<><path d="M4 5.5h16l-6.2 7.3V19l-3.6 1.8v-8L4 5.5z"/></>,
    list:<><path d="M8 6h13M8 12h13M8 18h13"/><circle cx="3.5" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="3.5" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="3.5" cy="18" r="1.3" fill="currentColor" stroke="none"/></>,
  };
  return <svg viewBox="0 0 24 24" width={s} height={s} fill="none" stroke={c} strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round">{d[n]||null}</svg>;
};

// ===================== BASE UI =====================
const Tag = ({ label, color, onRemove }) => (<span style={{ display:"inline-flex",alignItems:"center",gap:3,padding:"2px 9px",borderRadius:20,fontSize:11,background:color?color+"1A":C.tag,color:color||C.tagTxt,border:color?`0.5px solid ${color}66`:"none",fontWeight:500,letterSpacing:"0.2px" }}>{label}{onRemove&&<button onClick={onRemove} style={{ border:"none",background:"transparent",padding:0,cursor:"pointer",display:"flex",opacity:0.5,lineHeight:0 }}><Ico n="x" s={9} c="currentColor"/></button>}</span>);
const Lbl = ({ children }) => <div style={{ fontSize:10.5,color:C.hint,marginBottom:5,fontWeight:600,letterSpacing:"0.1em" }}>{children}</div>;
const Field = ({ label, children, mb=14 }) => <div style={{ marginBottom:mb,minWidth:0,maxWidth:"100%" }}>{label&&<Lbl>{label}</Lbl>}{children}</div>;
const IS = () => ({ width:"100%",padding:"10px 12px",border:`0.5px solid ${C.border}`,borderRadius:10,color:C.text,background:C.surface,boxSizing:"border-box",fontFamily:"inherit",minWidth:0,maxWidth:"100%" });
const DateInp = ({ label, value, onChange, cal, around }) => {
  const useCal = !!(cal && cal.enabled);
  const [showPicker,setShowPicker]=useState(false);
  const [yearMode,setYearMode]=useState(false);
  const [textInput,setTextInput]=useState(value||"");
  const yearBoxRef=useRef(null);
  useEffect(()=>{ setTextInput(value||""); },[value]);

  const today=new Date();
  // 空のときは、作中の「現在」→ 独自の暦なら最後の元号の始まり → 今日、の順で近いところから開く
  const near=(()=>{ const a=parseYMD(around); if(a) return a; if(useCal){ const eras=(cal.eras||[]).filter(e=>e&&e.y); if(eras.length){ const e=eras.reduce((x,y)=>y.y>x.y?y:x); return {y:e.y,m:1,d:1}; } } return null; })();
  const t=parseYMD(value)||(near?{y:near.y,m:near.m||1,d:near.d||1}:{y:today.getFullYear(),m:useCal?1:today.getMonth()+1,d:useCal?1:today.getDate()});

  const monthCount = useCal ? cal.months.length : 12;
  const daysInMonth = useCal
    ? ((cal.months[t.m-1]||{days:30}).days)
    : new Date(t.y, t.m, 0).getDate();
  const firstDow = useCal ? 0 : new Date(t.y, t.m-1, 1).getDay();
  const monthName = useCal ? ((cal.months[t.m-1]||{}).name || `${t.m}月`) : `${t.m}月`;

  const yStart = Math.max(1, t.y-130);
  const yEnd = t.y+30;
  const years = Array.from({length:yEnd-yStart+1},(_,i)=>yStart+i);

  // 年の一覧を開いたら、いま選ばれている年のあたりまで自動で送る
  useEffect(()=>{
    if(!yearMode||!yearBoxRef.current) return;
    const row=Math.floor((t.y-yStart)/4);
    yearBoxRef.current.scrollTop=Math.max(0,row*44-90);
  },[yearMode]);

  const commit=(n)=>{ const ymd=joinYMD(n); onChange(ymd); setTextInput(ymd); };
  const set=(patch)=>{
    const n={y:t.y,m:t.m,d:t.d,...patch};
    if(n.m<1){ n.m=monthCount; n.y=n.y-1; }
    if(n.m>monthCount){ n.m=1; n.y=n.y+1; }
    const max = useCal ? ((cal.months[n.m-1]||{days:30}).days) : new Date(n.y, n.m, 0).getDate();
    if(n.d>max) n.d=max;
    commit(n);
  };
  const handleTextChange=(text)=>{ setTextInput(text); const p=parseFlexibleDate(text); if(p) onChange(joinYMD(p)); };
  const clearAll=()=>{ onChange(""); setTextInput(""); };
  const closePicker=()=>{ setShowPicker(false); setYearMode(false); };

  const navBtn=(icon,onClick)=>(
    <button type="button" onClick={onClick} style={{ border:"none",background:"transparent",cursor:"pointer",padding:"6px 7px",display:"flex",alignItems:"center",borderRadius:8 }}><Ico n={icon} s={15} c={C.sub}/></button>
  );

  return (
    <Field label={label}>
      <div style={{ display:"flex",gap:6,alignItems:"stretch" }}>
        <input
          type="text"
          value={textInput}
          onChange={e=>handleTextChange(e.target.value)}
          placeholder={`例: ${useCal&&near?`${near.y}/1/1`:"2021/1/1"}`}
          style={{ ...IS(),flex:1,minWidth:0 }}
        />
        <button type="button" onClick={()=>setShowPicker(true)} title="カレンダーから選ぶ" style={{ flexShrink:0,width:42,minHeight:42,borderRadius:10,border:`0.5px solid ${C.border}`,background:"transparent",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center" }}><Ico n="calendar" s={17} c={C.sub}/></button>
        <button type="button" onClick={clearAll} disabled={!value} style={{ flexShrink:0,padding:"0 12px",borderRadius:10,border:`0.5px solid ${C.border}`,background:"transparent",color:value?C.sub:C.hint,opacity:value?1:0.4,cursor:value?"pointer":"default",fontFamily:"inherit",fontSize:11.5,minHeight:42 }}>消す</button>
      </div>
      {useCal&&value&&parseYMD(value)&&<div style={{ fontSize:11,color:C.sub,marginTop:5,lineHeight:1.6 }}>{dateLabel({calendar:cal},value)}</div>}

      {showPicker&&(
        <div style={{ position:"fixed",inset:0,zIndex:3000,background:"rgba(0,0,0,0.4)",display:"flex",alignItems:"flex-end",justifyContent:"center" }} onClick={e=>{ if(e.target===e.currentTarget) closePicker(); }}>
          <div style={{ background:C.surface,borderRadius:"16px 16px 0 0",width:"100%",maxWidth:420,padding:"14px 14px calc(14px + env(safe-area-inset-bottom,0px))",boxShadow:"0 -4px 22px rgba(0,0,0,0.18)" }}>

            <div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10 }}>
              <div style={{ display:"flex",alignItems:"center",gap:1 }}>
                {navBtn("chevL",()=>set({y:t.y-1}))}
                <button type="button" onClick={()=>setYearMode(v=>!v)} style={{ display:"flex",alignItems:"center",gap:3,border:"none",background:yearMode?C.accent+"14":"transparent",borderRadius:8,padding:"5px 8px",cursor:"pointer",fontFamily:"inherit" }}>
                  <span style={{ fontSize:14,fontWeight:600,color:yearMode?C.accent:C.text }}>{useCal&&cal.yearLabel?cal.yearLabel:""}{t.y}年</span>
                  <Ico n={yearMode?"chevU":"chevD"} s={12} c={yearMode?C.accent:C.hint}/>
                </button>
                {navBtn("chevR",()=>set({y:t.y+1}))}
              </div>
              <div style={{ display:"flex",alignItems:"center",gap:1,opacity:yearMode?0.35:1,pointerEvents:yearMode?"none":"auto" }}>
                {navBtn("chevL",()=>set({m:t.m-1}))}
                <span style={{ fontSize:14,fontWeight:600,color:C.text,minWidth:52,textAlign:"center" }}>{monthName}</span>
                {navBtn("chevR",()=>set({m:t.m+1}))}
              </div>
            </div>

            {yearMode?(
              <div ref={yearBoxRef} style={{ height:236,overflowY:"auto",WebkitOverflowScrolling:"touch",marginBottom:10,paddingRight:2 }}>
                <div style={{ display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:6 }}>
                  {years.map(y=>{
                    const sel=y===t.y;
                    return <button key={y} type="button" onClick={()=>{ set({y}); setYearMode(false); }} style={{ height:38,borderRadius:9,border:"none",background:sel?C.accent:"transparent",color:sel?C.accentFg:C.text,fontSize:13,fontWeight:sel?700:400,cursor:"pointer",fontFamily:"inherit",padding:0 }}>{y}</button>;
                  })}
                </div>
              </div>
            ):(
              <div style={{ display:"grid",gridTemplateColumns:"repeat(7,1fr)",gap:3,marginBottom:10 }}>
                {!useCal&&["日","月","火","水","木","金","土"].map((d,i)=>(
                  <div key={d} style={{ height:24,display:"flex",alignItems:"center",justifyContent:"center",fontSize:10,fontWeight:600,color:i===0?"#C0392B":(i===6?"#3B5BA8":C.hint) }}>{d}</div>
                ))}
                {Array.from({length:firstDow},(_,i)=><div key={"b"+i}/>)}
                {Array.from({length:daysInMonth},(_,i)=>{
                  const day=i+1;
                  const sel=!!value&&t.d===day;
                  const isToday=!useCal&&t.y===today.getFullYear()&&t.m===today.getMonth()+1&&day===today.getDate();
                  return (
                    <button key={day} type="button" onClick={()=>set({d:day})} style={{ height:36,borderRadius:9,border:isToday&&!sel?`1px solid ${C.accent}`:"none",background:sel?C.accent:"transparent",color:sel?C.accentFg:C.text,fontSize:13,fontWeight:sel?700:400,cursor:"pointer",fontFamily:"inherit",padding:0 }}>{day}</button>
                  );
                })}
              </div>
            )}

            <div style={{ display:"flex",alignItems:"center",gap:8,paddingTop:10,borderTop:`0.5px solid ${C.borderL}` }}>
              {!useCal&&!yearMode&&<Btn small variant="ghost" onClick={()=>commit({y:today.getFullYear(),m:today.getMonth()+1,d:today.getDate()})}>今日</Btn>}
              <div style={{ flex:1 }}/>
              {value&&<Btn small variant="ghost" onClick={()=>{ clearAll(); closePicker(); }}>クリア</Btn>}
              <Btn small variant="primary" onClick={closePicker}>完了</Btn>
            </div>

          </div>
        </div>
      )}
    </Field>
  );
};

const Inp = ({ label, value, onChange, type="text", placeholder, rows }) => <Field label={label}>{rows?<textarea value={value} onChange={e=>onChange(e.target.value)} placeholder={placeholder} rows={rows} style={{ ...IS(),resize:"vertical" }}/>:<input type={type} value={value} onChange={e=>onChange(e.target.value)} placeholder={placeholder} style={{ ...IS(), WebkitAppearance:"none", appearance:"none", minWidth:0 }}/>}</Field>;
const Sel = ({ label, value, onChange, options }) => <Field label={label}><select value={value} onChange={e=>onChange(e.target.value)} style={{ ...IS(),cursor:"pointer" }}><option value="">-- 未選択 --</option>{options.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select></Field>;
const Btn = ({ children, onClick, variant="default", small, icon, full, accent }) => { const ac=accent||C.accent; const vs={default:{bg:"transparent",cl:C.text,br:`0.5px solid ${C.hint}`},primary:{bg:ac+"12",cl:ac,br:`0.5px solid ${ac}`},danger:{bg:C.danger+"10",cl:C.danger,br:`0.5px solid ${C.danger}`},ghost:{bg:"transparent",cl:C.sub,br:"none"}}; const v=vs[variant]||vs.default; return <button onClick={onClick} style={{ display:"inline-flex",alignItems:"center",gap:5,padding:small?"8px 12px":"11px 16px",borderRadius:10,border:v.br,background:v.bg,color:v.cl,fontSize:small?12:13,fontWeight:500,lineHeight:1.6,minHeight:small?36:44,boxSizing:"border-box",cursor:"pointer",fontFamily:"inherit",width:full?"100%":"auto",justifyContent:full?"center":"flex-start",whiteSpace:"nowrap" }}>{icon&&<Ico n={icon} s={small?13:15} c={v.cl}/>}{children}</button>; };
const Divider = () => <div style={{ height:1,background:C.border,margin:"14px 0" }}/>;

// 自由項目：選択式は選択肢IDで保存し、表示時に名前へ変換する（設定側で名前を変えても追随する）
const paramOpts = p => p.options||[];
const paramIsSelect = p => p.type==="select"||p.type==="multi";
const paramValueIds = entry => (entry&&Array.isArray(entry.values))?entry.values:[];
const paramDisplay = (p,entry) => {
  if(!entry) return "";
  if(paramIsSelect(p)) return paramValueIds(entry).map(id=>{const o=paramOpts(p).find(x=>x.id===id);return o?o.label:null;}).filter(Boolean).join("、");
  return entry.value||"";
};

const ImageUpload = ({ value, onChange }) => {
  const ref=useRef();
  const [busy,setBusy]=useState(false);
  const [err,setErr]=useState("");
  const pick=async(f)=>{
    setErr("");
    if(imageGuard&&!(await imageGuard(!!value))) return;
    setBusy(true);
    try {
      const dataUrl=await readAsDataUrl(f);
      const blob=await compressBlob(dataUrl);
      onChange(await uploadImage(blob));
    } catch(e){ setErr("画像を保存できませんでした。"+(e&&e.message?e.message:"")); }
    setBusy(false);
  };
  return (
    <Field label="キャラクター画像">
      <div style={{ display:"flex",gap:14,alignItems:"flex-start",padding:"2px 0 4px" }}>
        <div onClick={()=>!busy&&ref.current.click()} style={{ width:76,height:76,borderRadius:14,border:value?`0.5px solid ${C.border}`:`1.5px dashed ${C.border}`,overflow:"hidden",cursor:busy?"default":"pointer",display:"flex",alignItems:"center",justifyContent:"center",background:value?"transparent":C.bg,flexShrink:0 }}>
          {busy?<span style={{ fontSize:10.5,color:C.hint }}>保存中</span>
            :value?<SImg src={value} style={{ width:"100%",height:"100%",objectFit:"cover",display:"block" }}/>
            :<Ico n="camera" s={24} c={C.hint}/>}
        </div>
        <div style={{ flex:1,minWidth:0,display:"flex",flexDirection:"column",gap:8,paddingTop:2 }}>
          <Btn small icon="camera" onClick={()=>!busy&&ref.current.click()}>{busy?"保存中...":value?"画像を変更":"画像を選択"}</Btn>
          {value
            ? <Btn small variant="ghost" onClick={()=>onChange("")}>画像を削除</Btn>
            : <div style={{ fontSize:11,color:C.hint,lineHeight:1.7 }}>正方形に近い画像がきれいに入ります</div>}
          {isEmbedded(value)&&<div style={{ fontSize:10.5,color:C.hint,lineHeight:1.7 }}>古い形式で保存されています。作品の設定から軽くできます。</div>}
          {err&&<div style={{ fontSize:11.5,color:C.danger,lineHeight:1.7 }}>{err}</div>}
        </div>
      </div>
      <input ref={ref} type="file" accept="image/*" style={{ display:"none" }} onChange={e=>{ const f=e.target.files[0]; e.target.value=""; if(f) pick(f); }}/>
    </Field>
  );
};

const AdditiveLinker = ({ available, onAdd, getLabel, getColor, placeholder="追加して紐付け" }) => {
  const [open,setOpen]=useState(false);
  const [q,setQ]=useState("");
  const filtered=available.filter(x=>getLabel(x).includes(q));
  const close=()=>{ setOpen(false); setQ(""); };
  return (<><button onClick={()=>setOpen(true)} style={{ display:"flex",alignItems:"center",gap:6,width:"100%",padding:"11px 12px",border:`1.5px dashed ${C.border}`,borderRadius:10,background:"transparent",color:C.hint,cursor:"pointer",fontFamily:"inherit",fontSize:13,minHeight:44 }}><Ico n="plus" s={14} c={C.hint}/>{placeholder}</button>{open&&(<div style={{ position:"fixed",inset:0,zIndex:2000,background:"rgba(0,0,0,0.4)",display:"flex",alignItems:"flex-start",justifyContent:"center",paddingTop:"8vh" }} onClick={e=>{ if(e.target===e.currentTarget) close(); }}><div style={{ background:C.surface,borderRadius:"16px",width:"calc(100% - 24px)",maxWidth:460,maxHeight:"52vh",display:"flex",flexDirection:"column",overflow:"hidden" }}><div style={{ display:"flex",alignItems:"center",gap:8,padding:"12px 14px 10px",borderBottom:`0.5px solid ${C.border}`,flexShrink:0 }}><input autoFocus value={q} onChange={e=>setQ(e.target.value)} placeholder="検索..." style={{ flex:1,border:`0.5px solid ${C.border}`,borderRadius:10,padding:"9px 12px",color:C.text,fontFamily:"inherit",outline:"none",background:C.bg }}/><button onClick={close} style={{ border:"none",background:"transparent",cursor:"pointer",padding:4,display:"flex" }}><Ico n="x" s={18} c={C.sub}/></button></div><div style={{ overflowY:"auto",flex:1 }}>{filtered.length===0?<div style={{ textAlign:"center",padding:"28px 0",color:C.hint,fontSize:13 }}>{available.length===0?"追加できるデータがありません":"見つかりません"}</div>:filtered.map(x=>(<div key={x.id} onClick={()=>{ onAdd(x.id); close(); }} style={{ display:"flex",alignItems:"center",gap:10,padding:"14px 16px",borderBottom:`0.5px solid ${C.borderL}`,cursor:"pointer" }}>{getColor&&getColor(x)&&<div style={{ width:8,height:8,borderRadius:"50%",background:getColor(x),flexShrink:0 }}/>}<span style={{ fontSize:14,color:C.text,flex:1 }}>{getLabel(x)}</span><Ico n="plus" s={15} c={C.hint}/></div>))}</div></div></div>)}</>);
};

const CharRelCard = ({ rel, character, relationTypes, onUpdate, onRemove }) => {
  const rt=relationTypes.find(t=>t.id===rel.relTypeId);
  return (<div style={{ border:`0.5px solid ${C.border}`,borderRadius:11,padding:"11px 12px",marginBottom:6,maxWidth:"100%",overflow:"hidden" }}>
    <div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8 }}>
      <div style={{ display:"flex",alignItems:"center",gap:7,minWidth:0 }}>{character.image?<SImg src={character.image} style={{ width:24,height:24,borderRadius:"50%",objectFit:"cover",flexShrink:0 }}/>:<div style={{ width:24,height:24,borderRadius:"50%",background:(character.imageColor||"#ccc")+"30",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0 }}><Ico n="person" s={13} c={character.imageColor||C.hint}/></div>}<span style={{ fontSize:13,fontWeight:600,color:C.text,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap" }}>{charName(character)}</span>{rt&&<span style={{ fontSize:10,padding:"1px 7px",borderRadius:20,background:rt.color+"22",color:rt.color,border:`0.5px solid ${rt.color}`,flexShrink:0,fontWeight:600 }}>{rt.name}</span>}</div>
      <button onClick={onRemove} style={{ border:"none",background:"transparent",cursor:"pointer",padding:3,opacity:0.4,flexShrink:0 }}><Ico n="x" s={14} c={C.text}/></button>
    </div>
    <div style={{ marginBottom:8 }}><Lbl>この人から見た関係</Lbl>
      <select value={rel.relTypeId||""} onChange={e=>onUpdate({...rel,relTypeId:e.target.value})} style={{ ...IS(),padding:"7px 9px",cursor:"pointer" }}>
        <option value="">-- 未設定 --</option>
        {relationTypes.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}
      </select>
    </div>
    <div style={{ display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr)",gap:8 }}>
      <div style={{minWidth:0}}><Lbl>呼び方</Lbl><input value={rel.callName||""} onChange={e=>onUpdate({...rel,callName:e.target.value})} placeholder="呼び方" style={{ ...IS(),padding:"7px 9px" }}/></div>
      <div style={{minWidth:0}}><Lbl>呼ばれ方</Lbl><input value={rel.calledName||""} onChange={e=>onUpdate({...rel,calledName:e.target.value})} placeholder="呼ばれ方" style={{ ...IS(),padding:"7px 9px" }}/></div>
    </div>
    <div style={{ fontSize:10.5,color:C.hint,lineHeight:1.7,marginTop:7 }}>関係は片方向です。相手から見た関係は、相手のページか相関図から別に設定できます。</div>
  </div>);
};
const GroupRelCard = ({ rel, group, onUpdate, onRemove }) => (<div style={{ border:`0.5px solid ${C.border}`,borderRadius:11,padding:"11px 12px",marginBottom:6 }}><div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8 }}><div style={{ display:"flex",alignItems:"center",gap:6 }}><Ico n="group" s={14} c={C.hint}/><span style={{ fontSize:13,fontWeight:600,color:C.text }}>{group.name||"（無名）"}</span></div><button onClick={onRemove} style={{ border:"none",background:"transparent",cursor:"pointer",padding:3,opacity:0.4 }}><Ico n="x" s={14} c={C.text}/></button></div><div><Lbl>立ち位置</Lbl><input value={rel.position||""} onChange={e=>onUpdate({...rel,position:e.target.value})} placeholder="例：リーダー、新入り..." style={{ ...IS(),padding:"7px 9px" }}/></div></div>);

const RadarChart = ({ params, values, color="#5B9BD5", size=200 }) => {
  if (!params||params.length<3) return (<div style={{ textAlign:"center",padding:"20px 0",color:C.hint,fontSize:12,lineHeight:1.6 }}>能力項目を3つ以上追加すると<br/>チャートが表示されます</div>);
  const cx=size/2,cy=size/2,r=size*0.36;
  const ang=(i)=>(2*Math.PI*i/params.length)-Math.PI/2;
  const getV=(pid)=>(values.find(x=>x.paramId===pid)?.value||0)/100;
  const axisEnd=params.map((_,i)=>({x:cx+r*Math.cos(ang(i)),y:cy+r*Math.sin(ang(i))}));
  const valuePts=params.map((p,i)=>{ const v=getV(p.id); return {x:cx+r*v*Math.cos(ang(i)),y:cy+r*v*Math.sin(ang(i))}; });
  const polyStr=valuePts.map(p=>`${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const grids=[0.25,0.5,0.75,1.0].map(lv=>params.map((_,i)=>`${(cx+r*lv*Math.cos(ang(i))).toFixed(1)},${(cy+r*lv*Math.sin(ang(i))).toFixed(1)}`).join(" "));
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ display:"block",margin:"0 auto" }}>
      {grids.map((g,i)=><polygon key={i} points={g} fill={i===3?C.bg:"none"} stroke={C.border} strokeWidth="0.8"/>)}
      {axisEnd.map((p,i)=><line key={i} x1={cx} y1={cy} x2={p.x} y2={p.y} stroke={C.border} strokeWidth="0.8"/>)}
      <polygon points={polyStr} fill={(color||"#5B9BD5")+"44"} stroke={color||"#5B9BD5"} strokeWidth="2"/>
      {valuePts.map((p,i)=><circle key={i} cx={p.x} cy={p.y} r="3.5" fill={color||"#5B9BD5"}/>)}
      {params.map((p,i)=>{ const ep=axisEnd[i]; const dx=ep.x-cx,dy=ep.y-cy; const len=Math.sqrt(dx*dx+dy*dy)||1; const lx=ep.x+(dx/len)*18; const ly=ep.y+(dy/len)*16; return <text key={i} x={lx} y={ly} textAnchor="middle" dominantBaseline="middle" fontSize="10" fill={C.sub}>{p.name}</text>; })}
    </svg>
  );
};

const Modal = ({ title, onClose, children, footer, compact }) => { const isDesktop=useIsDesktop();
  if(compact) return (
    <div style={{ position:"fixed",inset:0,zIndex:1000,background:"rgba(0,0,0,0.38)",display:"flex",alignItems:"center",justifyContent:"center",padding:20 }}>
      <div style={{ background:C.surface,borderRadius:16,width:"100%",maxWidth:400,maxHeight:"80vh",display:"flex",flexDirection:"column",overflow:"hidden",boxShadow:"0 18px 50px rgba(0,0,0,0.22)" }}>
        <div style={{ padding:"15px 16px 11px",borderBottom:`0.5px solid ${C.border}`,flexShrink:0 }}><span style={{ fontFamily:C.display,fontSize:15.5,color:C.text }}>{title}</span></div>
        <div style={{ overflowY:"auto",padding:16,flex:1 }}>{children}</div>
        {footer&&<div style={{ padding:"10px 16px 14px",borderTop:`0.5px solid ${C.border}`,display:"flex",gap:8,flexShrink:0 }}>{footer}</div>}
      </div>
    </div>
  );
  return (
    <div style={{ position:"fixed",inset:0,paddingTop:"env(safe-area-inset-top, 0px)",zIndex:1000,background:C.bg,display:"flex",flexDirection:"column" }}>
      <div style={{ display:"flex",alignItems:"center",gap:8,padding:"10px 12px",background:C.surface,borderBottom:`0.5px solid ${C.border}`,flexShrink:0 }}>
        <button onClick={onClose} style={{ background:"none",border:"none",cursor:"pointer",padding:"6px 8px",display:"flex",alignItems:"center",gap:3,flexShrink:0 }}><Ico n="back" s={17} c={C.accent}/><span style={{ fontSize:12.5,color:C.accent }}>戻る</span></button>
        <span style={{ fontFamily:C.display,fontSize:15.5,color:C.text,flex:1,minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap" }}>{title}</span>
      </div>
      <div style={{ flex:1,overflowY:"auto",overflowX:"hidden" }}>
        <div style={{ maxWidth:isDesktop?720:"none",margin:"0 auto",padding:16,boxSizing:"border-box" }}>{children}</div>
      </div>
      {footer&&<div style={{ padding:"10px 16px calc(14px + env(safe-area-inset-bottom,0px))",borderTop:`0.5px solid ${C.border}`,background:C.surface,flexShrink:0 }}>
        <div style={{ display:"flex",gap:8,width:"100%",maxWidth:isDesktop?720:"none",margin:"0 auto",alignItems:"center" }}>{footer}</div>
      </div>}
    </div>
  );
};

const Tabs = ({ tabs, active, onChange }) => (<div style={{ display:"flex",gap:2,marginBottom:16,background:C.bg,borderRadius:12,padding:3 }}>{tabs.map(t=><button key={t.key} onClick={()=>onChange(t.key)} style={{ flex:1,padding:"8px 4px",borderRadius:9,border:"none",background:active===t.key?C.surface:"transparent",color:active===t.key?C.text:C.hint,fontSize:12,fontWeight:active===t.key?600:400,cursor:"pointer",fontFamily:"inherit",boxShadow:active===t.key?"0 1px 3px rgba(0,0,0,0.07)":"none" }}>{t.label}</button>)}</div>);

// 空状態 — 「何もない」ではなく「ここから始める」導線にする
const EMPTY_HINTS = {
  "人物":"主人公でも、まだ名前のない誰かでもかまいません。\n名前だけ決めて、あとから肉付けできます。",
  "集団":"学校・ギルド・家族など、人がまとまる単位を登録します。\n人物ページからも所属を結べます。",
  "場所":"街・部屋・世界そのもの。シーンの舞台になります。",
  "シーン":"物語のひとかたまり。日付を入れると年表に並びます。",
  "章":"シーンをまとめる入れ物です。章から作ってもかまいません。",
  "用語":"魔法・組織名・造語など、あとで揺れやすい言葉を固定します。",
  "性別":"作品に合わせて自由に定義できます。色は相関図などに使われます。",
  "自由項目":"「好きな食べ物」「口癖」など、人物に持たせたい欄を自分で作れます。\n自由入力・長文（メモ）・選択式（1つ／複数）から選べます。\n「テンプレート」から、生い立ち・性格などをまとめて追加することもできます。",
  "能力の軸":"「攻撃力」「魔力」など、レーダーチャートの軸になる項目です。\n3つ以上でチャートが描かれます。",
  "関係の種類":"「親子」「宿敵」など、つながりの線につく名前と色です。",
};
const EmptyState = ({ icon, title, onAdd, actionLabel }) => (
  <div style={{ padding:"26px 16px" }}>
    <div style={{ textAlign:"center",marginBottom:16 }}>
      <div style={{ fontFamily:C.display,fontSize:16,color:C.text,marginBottom:7 }}>{title}はまだありません</div>
      <div style={{ fontSize:12,color:C.hint,lineHeight:1.9,whiteSpace:"pre-line" }}>{EMPTY_HINTS[title]||""}</div>
    </div>
    {onAdd&&(
      <button onClick={onAdd} style={{ display:"flex",alignItems:"center",justifyContent:"center",gap:8,width:"100%",minHeight:92,border:`0.5px dashed ${C.hint}`,borderRadius:12,background:"transparent",color:C.sub,cursor:"pointer",fontFamily:"inherit",fontSize:13 }}>
        <Ico n="plus" s={16} c={C.sub}/>{actionLabel||`${title}を追加`}
      </button>
    )}
  </div>
);

const EntityCard = ({ icon, iconColor, name, subtitle, tags, onClick, onDelete, onMoveUp, onMoveDown, image }) => (<div onClick={onClick} style={{ display:"flex",alignItems:"center",padding:"11px 14px",borderBottom:`0.5px solid ${C.borderL}`,cursor:"pointer",background:C.surface,gap:10,minHeight:44 }}>{(onMoveUp!==undefined||onMoveDown!==undefined)&&(<div style={{ display:"flex",flexDirection:"column",gap:1,flexShrink:0 }}><button onClick={e=>{e.stopPropagation();onMoveUp&&onMoveUp();}} style={{ border:"none",background:"transparent",cursor:onMoveUp?"pointer":"default",padding:"3px 3px",opacity:onMoveUp?0.5:0.15,lineHeight:0 }}><Ico n="chevU" s={13} c={C.text}/></button><button onClick={e=>{e.stopPropagation();onMoveDown&&onMoveDown();}} style={{ border:"none",background:"transparent",cursor:onMoveDown?"pointer":"default",padding:"3px 3px",opacity:onMoveDown?0.5:0.15,lineHeight:0 }}><Ico n="chevD" s={13} c={C.text}/></button></div>)}<div style={{ width:38,height:38,borderRadius:10,background:C.bg,border:`0.5px solid ${C.border}`,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,overflow:"hidden" }}>{image?<SImg src={image} style={{ width:"100%",height:"100%",objectFit:"cover" }}/>:<Ico n={icon} s={17} c={iconColor||C.hint}/>}</div><div style={{ flex:1,minWidth:0 }}><div style={{ fontFamily:C.display,fontSize:14,color:C.text,marginBottom:1 }}>{name||"（無題）"}</div>{subtitle&&<div style={{ fontSize:11,color:C.sub }}>{subtitle}</div>}{tags&&tags.length>0&&<div style={{ display:"flex",flexWrap:"wrap",gap:3,marginTop:3 }}>{tags.slice(0,3).map((t,i)=><Tag key={i} label={t.label} color={t.color}/>)}</div>}</div><div style={{ display:"flex",gap:2,flexShrink:0,alignItems:"center" }}><button onClick={e=>{e.stopPropagation();onDelete();}} style={{ background:"none",border:"none",cursor:"pointer",padding:6,display:"flex",opacity:0.35 }}><Ico n="trash" s={14} c={C.text}/></button><Ico n="chevR" s={15} c={C.hint}/></div></div>);

const EntityList = ({ title, icon, iconColor, items, onAdd, onEdit, onDelete, renderName, renderSubtitle, renderTags, renderImage, onMoveUp, onMoveDown, headerExtra, subHeader, body, emptyEl }) => (<div style={{ flex:1,display:"flex",flexDirection:"column",overflow:"hidden" }}><div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",padding:"14px 16px",borderBottom:`0.5px solid ${C.border}`,background:C.surface,flexShrink:0 }}><div style={{ display:"flex",alignItems:"center",gap:7,minWidth:0 }}><Ico n={icon} s={15} c={iconColor||C.hint}/><span style={{ fontFamily:C.display,fontSize:15,color:C.text }}>{title}</span><span style={{ fontSize:11,color:C.hint }}>{items.length}</span></div><div style={{ display:"flex",alignItems:"center",gap:6,flexShrink:0 }}>{headerExtra}<button onClick={onAdd} style={{ display:"flex",alignItems:"center",gap:4,padding:"6px 13px",background:"transparent",color:C.text,border:`0.5px solid ${C.hint}`,borderRadius:20,fontSize:12,cursor:"pointer",fontFamily:"inherit" }}><Ico n="plus" s={12} c={C.text}/>追加</button></div></div>{subHeader&&<div style={{ padding:"8px 12px",borderBottom:`0.5px solid ${C.borderL}`,background:C.surface,flexShrink:0 }}>{subHeader}</div>}<div style={{ flex:1,overflowY:"auto",background:C.surface }}>{items.length===0?(emptyEl||<EmptyState icon={icon} title={title} onAdd={onAdd}/>):(body||items.map((item,i)=><EntityCard key={item.id} icon={icon} iconColor={item.imageColor||item.color||iconColor} image={renderImage?renderImage(item):null} name={renderName(item)} subtitle={renderSubtitle?renderSubtitle(item):null} tags={renderTags?renderTags(item):null} onClick={()=>onEdit(item)} onDelete={()=>onDelete(item.id)} onMoveUp={onMoveUp&&i>0?()=>onMoveUp(i):onMoveUp!==undefined?null:undefined} onMoveDown={onMoveDown&&i<items.length-1?()=>onMoveDown(i):onMoveDown!==undefined?null:undefined}/>))}</div></div>);

// ===================== LOGIN =====================
const RESET_REDIRECT = "https://tsuzuloom.github.io/";

const LoginScreen = ({ onDemo }) => {
  const [email,setEmail]=useState("");
  const [password,setPassword]=useState("");
  const [mode,setMode]=useState("login");      // login | signup | forgot
  const [loading,setLoading]=useState(false);
  const [msg,setMsg]=useState("");
  const [isErr,setIsErr]=useState(false);
  const say=(t,err)=>{ setMsg(t); setIsErr(!!err); };

  const handle = async () => {
    if(mode==="forgot"){
      if(!email){ say("メールアドレスを入力してください",true); return; }
      setLoading(true); say("");
      const { error } = await db.auth.resetPasswordForEmail(email,{ redirectTo:RESET_REDIRECT });
      setLoading(false);
      if(error) say("送信できませんでした。"+error.message,true);
      else say("再設定用のメールを送りました。届いたリンクを開いて、新しいパスワードを決めてください。迷惑メールに入っていることがあります。",false);
      return;
    }
    if(!email||!password){ say("メールアドレスとパスワードを入力してください",true); return; }
    if(mode==="signup"&&password.length<PW_MIN){ say(`パスワードは${PW_MIN}文字以上にしてください`,true); return; }
    setLoading(true); say("");
    if(mode==="login"){
      const { error } = await db.auth.signInWithPassword({email,password});
      if(error) say("ログインできませんでした。メールアドレスとパスワードをご確認ください。",true);
    } else {
      const { error } = await db.auth.signUp({email,password,options:{emailRedirectTo:RESET_REDIRECT}});
      if(error) say(pwErrorText(error),true);
      else say("アカウントを作成しました。そのままログインできます。",false);
    }
    setLoading(false);
  };

  const title = mode==="login"?"ログイン":mode==="signup"?"新規登録":"パスワードの再設定";
  const btn   = loading?"処理中...":mode==="login"?"ログイン":mode==="signup"?"登録する":"再設定メールを送る";

  return (
    <div style={{ height:"100%",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",background:C.bg,padding:24 }}>
      <div style={{ width:"100%",maxWidth:360,background:C.surface,borderRadius:18,padding:28,border:`0.5px solid ${C.border}` }}>
        <div style={{ fontFamily:C.display,fontSize:24,color:C.text,marginBottom:3,letterSpacing:"0.02em" }}>Tsuzu Loom</div>
        <div style={{ fontSize:11.5,color:C.hint,marginBottom:22,letterSpacing:"0.5px" }}>物語を織る</div>
        <div style={{ fontSize:13,color:C.sub,marginBottom:16 }}>{title}</div>

        {mode==="forgot"&&<div style={{ fontSize:11.5,color:C.hint,lineHeight:1.9,marginBottom:14 }}>登録したメールアドレスを入れてください。再設定用のリンクをお送りします。</div>}

        <Inp label="メールアドレス" value={email} onChange={setEmail} type="email" placeholder="example@email.com"/>
        {mode!=="forgot"&&<Inp label="パスワード" value={password} onChange={setPassword} type="password" placeholder={`${PW_MIN}文字以上`}/>}
        {msg&&<div style={{ fontSize:12,color:isErr?C.danger:"#10B981",marginBottom:12,lineHeight:1.8 }}>{msg}</div>}
        <Btn variant="primary" full onClick={handle}>{btn}</Btn>

        {mode==="login"&&onDemo&&(
          <div style={{ marginTop:18,paddingTop:16,borderTop:`0.5px solid ${C.borderL}` }}>
            <Btn full icon="bulb" onClick={onDemo}>登録せずに試す</Btn>
            <div style={{ fontSize:11,color:C.hint,lineHeight:1.8,marginTop:8,textAlign:"center" }}>見本の作品が入った状態で、すぐに触れます。<br/>この端末の中だけで動き、保存はされません。</div>
          </div>
        )}

        <div style={{ display:"flex",flexDirection:"column",gap:2,marginTop:14 }}>
          {mode==="login"&&<>
            <button onClick={()=>{setMode("forgot");say("");}} style={{ background:"none",border:"none",color:C.hint,fontSize:12,cursor:"pointer",fontFamily:"inherit",padding:"6px 0" }}>パスワードをお忘れですか？</button>
            <button onClick={()=>{setMode("signup");say("");}} style={{ background:"none",border:"none",color:C.hint,fontSize:12,cursor:"pointer",fontFamily:"inherit",padding:"6px 0" }}>アカウントをお持ちでない方 → 新規登録</button>
          </>}
          {mode!=="login"&&<button onClick={()=>{setMode("login");say("");}} style={{ background:"none",border:"none",color:C.hint,fontSize:12,cursor:"pointer",fontFamily:"inherit",padding:"6px 0" }}>← ログインに戻る</button>}
        </div>
        <div style={{ marginTop:16,padding:"11px 12px",borderRadius:10,background:C.bg,border:`0.5px solid ${C.borderL}`,fontSize:10.5,color:C.hint,lineHeight:1.85,textAlign:"left" }}>
          作品は暗号化された通信で保存され、あなたのアカウントからだけ開けます。<br/>
          <a href="https://tsuzuloom.github.io/docs/about.html" target="_blank" rel="noopener" style={{ color:C.sub }}>このアプリについて</a>　<a href="https://tsuzuloom.github.io/docs/privacy.html" target="_blank" rel="noopener" style={{ color:C.sub }}>プライバシーポリシー</a>
        </div>
      </div>
    </div>
  );
};

// メールのリンクから戻ってきたときだけ出る、新しいパスワードの入力画面
const NewPasswordScreen = ({ onDone }) => {
  const [pw,setPw]=useState("");
  const [pw2,setPw2]=useState("");
  const [loading,setLoading]=useState(false);
  const [msg,setMsg]=useState("");
  const [isErr,setIsErr]=useState(false);
  const submit=async()=>{
    if(pw.length<PW_MIN){ setMsg(`パスワードは${PW_MIN}文字以上にしてください`); setIsErr(true); return; }
    if(pw!==pw2){ setMsg("2つのパスワードが一致しません"); setIsErr(true); return; }
    setLoading(true); setMsg("");
    const { error } = await db.auth.updateUser({ password:pw });
    setLoading(false);
    if(error){ setMsg("変更できませんでした。"+pwErrorText(error)); setIsErr(true); }
    else { setMsg("パスワードを変更しました。"); setIsErr(false); setTimeout(onDone,900); }
  };
  return (
    <div style={{ height:"100%",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",background:C.bg,padding:24 }}>
      <div style={{ width:"100%",maxWidth:360,background:C.surface,borderRadius:18,padding:28,border:`0.5px solid ${C.border}` }}>
        <div style={{ fontFamily:C.display,fontSize:20,color:C.text,marginBottom:6 }}>新しいパスワード</div>
        <div style={{ fontSize:11.5,color:C.hint,lineHeight:1.9,marginBottom:18 }}>新しいパスワードを決めてください。変更するとそのままログインした状態になります。</div>
        <Inp label="新しいパスワード" value={pw} onChange={setPw} type="password" placeholder={`${PW_MIN}文字以上`}/>
        <Inp label="もう一度入力" value={pw2} onChange={setPw2} type="password" placeholder="確認のため"/>
        {msg&&<div style={{ fontSize:12,color:isErr?C.danger:"#10B981",marginBottom:12,lineHeight:1.8 }}>{msg}</div>}
        <Btn variant="primary" full onClick={submit}>{loading?"変更中...":"パスワードを変更する"}</Btn>
      </div>
    </div>
  );
};

// ===================== EDIT MODALS =====================
const CharacterEdit = ({ char: init, data, onSave, onClose, onDelete }) => {
  const applyAllDefaults = data.abilityParams.filter(p=>p.applyAll).map(p=>({paramId:p.id,value:50}));
  const seed = init || {id:uid(),lastName:"",firstName:"",middleName:"",lastNameFuri:"",firstNameFuri:"",middleNameFuri:"",nameOrder:"last_first",genderId:"",imageColor:"#8EA3C3",image:"",birthday:"",deathDate:"",notes:"",relatedCharacters:[],relatedGroups:[],relatedTerms:[],parameters:[],abilities:[],abilityStages:[{id:uid(),name:"現在",abilities:applyAllDefaults}]};
  const [c,setC]=useState(()=>{ const s={...seed}; if(!s.abilityStages||s.abilityStages.length===0) s.abilityStages=[{id:uid(),name:"現在",abilities:s.abilities||[]}]; return s; });
  const u=(k,v)=>setC(p=>({...p,[k]:v}));
  const [tab,setTab]=useState("basic");
  const [midOpen,setMidOpen]=useState(false);
  const [stageIdx,setStageIdx]=useState(0);
  const stage=c.abilityStages[stageIdx]||c.abilityStages[0];
  const setStage=(patch)=>{ const next=c.abilityStages.map((s,i)=>i===stageIdx?{...s,...patch}:s); u("abilityStages",next); };
  const getAbilityVal=(pid)=>(stage.abilities.find(x=>x.paramId===pid)?.value)||0;
  const setAbilityVal=(pid,val)=>{ const next=stage.abilities.filter(x=>x.paramId!==pid); next.push({paramId:pid,value:Number(val)}); setStage({abilities:next}); };
  const removeAbility=(pid)=>setStage({abilities:stage.abilities.filter(x=>x.paramId!==pid)});
  const [stagePrompt,setStagePrompt]=useState(null);
  const [stageDel,setStageDel]=useState(false);
  const addStage=()=>setStagePrompt({mode:"add",value:""});
  const renameStage=()=>setStagePrompt({mode:"rename",value:stage.name});
  const commitStage=()=>{
    const name=(stagePrompt.value||"").trim();
    if(stagePrompt.mode==="add"){ const seedAb=data.abilityParams.filter(p=>p.applyAll).map(p=>({paramId:p.id,value:50})); const ns={id:uid(),name:name||`時期${c.abilityStages.length+1}`,abilities:seedAb}; const next=[...c.abilityStages,ns]; u("abilityStages",next); setStageIdx(next.length-1); }
    else setStage({name:name||stage.name});
    setStagePrompt(null);
  };
  const deleteStage=()=>{ const next=c.abilityStages.filter((_,i)=>i!==stageIdx); u("abilityStages",next); setStageIdx(0); setStageDel(false); };
  const includedParams=data.abilityParams.filter(p=>stage.abilities.some(a=>a.paramId===p.id));
  const availableParams=data.abilityParams.filter(p=>!stage.abilities.some(a=>a.paramId===p.id));
  const saveAll=()=>{ const out={...c,abilities:(c.abilityStages[0]&&c.abilityStages[0].abilities)||[]}; onSave(out); };
  return (<Modal title={charName(c)||"新しい人物"} onClose={onClose} footer={<>{init&&<Btn variant="danger" icon="trash" small onClick={onDelete}>削除</Btn>}<div style={{ flex:1 }}/><Btn variant="primary" icon="save" onClick={saveAll}>保存</Btn></>}>
    <Tabs active={tab} onChange={setTab} tabs={[{key:"basic",label:"基本"},{key:"links",label:"つながり"},{key:"ability",label:"能力値"},{key:"params",label:"自由項目"}]}/>
    {tab==="basic"&&<><ImageUpload value={c.image} onChange={v=>u("image",v)}/><Field label="名前の順序"><div style={{ display:"flex",gap:6 }}>{[["last_first","姓 → 名"],["first_last","名 → 姓"]].map(([v,l])=><button key={v} onClick={()=>u("nameOrder",v)} style={{ padding:"6px 13px",borderRadius:18,border:`1.5px solid ${c.nameOrder===v?C.accent:C.border}`,background:c.nameOrder===v?C.accent:C.surface,color:c.nameOrder===v?C.accentFg:C.sub,fontSize:12,cursor:"pointer",fontFamily:"inherit",fontWeight:500 }}>{l}</button>)}</div></Field>
    {c.nameOrder==="last_first"?<><div style={{ display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr)",gap:8 }}><Inp label="姓" value={c.lastName} onChange={v=>u("lastName",v)} placeholder="山田"/><Inp label="名" value={c.firstName} onChange={v=>u("firstName",v)} placeholder="太郎"/></div><div style={{ display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr)",gap:8 }}><Inp label="姓（ふりがな）" value={c.lastNameFuri} onChange={v=>u("lastNameFuri",v)} placeholder="やまだ"/><Inp label="名（ふりがな）" value={c.firstNameFuri} onChange={v=>u("firstNameFuri",v)} placeholder="たろう"/></div></>:<><div style={{ display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr)",gap:8 }}><Inp label="名" value={c.firstName} onChange={v=>u("firstName",v)} placeholder="太郎"/><Inp label="姓" value={c.lastName} onChange={v=>u("lastName",v)} placeholder="山田"/></div><div style={{ display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr)",gap:8 }}><Inp label="名（ふりがな）" value={c.firstNameFuri} onChange={v=>u("firstNameFuri",v)} placeholder="たろう"/><Inp label="姓（ふりがな）" value={c.lastNameFuri} onChange={v=>u("lastNameFuri",v)} placeholder="やまだ"/></div></>}
    {(midOpen||c.middleName||c.middleNameFuri)?(
      <div style={{ border:`0.5px solid ${C.border}`,borderRadius:12,padding:"12px 12px 2px",marginBottom:14,background:C.bg }}>
        <div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8 }}>
          <span style={{ fontSize:11,color:C.sub,fontWeight:600,letterSpacing:"0.06em" }}>ミドルネーム</span>
          <button onClick={()=>{ u("middleName",""); u("middleNameFuri",""); setMidOpen(false); }} style={{ display:"flex",alignItems:"center",gap:4,border:"none",background:"transparent",color:C.hint,cursor:"pointer",fontFamily:"inherit",fontSize:11,padding:"2px 4px" }}><Ico n="x" s={12} c={C.hint}/>使わない</button>
        </div>
        <div style={{ display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr)",gap:8 }}>
          <Inp label="ミドルネーム" value={c.middleName} onChange={v=>u("middleName",v)} placeholder="Ronald"/>
          <Inp label="ふりがな" value={c.middleNameFuri} onChange={v=>u("middleNameFuri",v)} placeholder="ロナルド"/>
        </div>
        <div style={{ fontSize:10.5,color:C.hint,lineHeight:1.7,paddingBottom:10 }}>姓と名のあいだに入ります。今は「{charName(c)}」と表示されます。</div>
      </div>
    ):(
      <div style={{ marginBottom:14 }}>
        <button onClick={()=>setMidOpen(true)} style={{ display:"flex",alignItems:"center",gap:6,padding:"9px 12px",border:`0.5px dashed ${C.hint}`,borderRadius:10,background:"transparent",color:C.sub,cursor:"pointer",fontFamily:"inherit",fontSize:12.5 }}><Ico n="plus" s={13} c={C.sub}/>ミドルネームを追加</button>
      </div>
    )}
    <Sel label="性別" value={c.genderId} onChange={v=>u("genderId",v)} options={data.genders.map(g=>({value:g.id,label:g.name}))}/><Field label="イメージカラー"><div style={{ display:"flex",gap:10,alignItems:"center" }}><input type="color" value={c.imageColor} onChange={e=>u("imageColor",e.target.value)} style={{ width:36,height:36,border:`0.5px solid ${C.border}`,borderRadius:8,cursor:"pointer",padding:2 }}/><span style={{ fontSize:12,color:C.sub }}>{c.imageColor}</span></div></Field>
    <div data-date-grid style={{ display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr)",gap:8 }}><DateInp cal={data.calendar} around={data.nowDate} label="誕生日" value={c.birthday} onChange={v=>u("birthday",v)}/><DateInp cal={data.calendar} around={data.nowDate} label="死亡日" value={c.deathDate} onChange={v=>u("deathDate",v)}/></div><Inp label="備考" value={c.notes} onChange={v=>u("notes",v)} rows={3} placeholder="メモ・設定など..."/>
      {data.parameters.filter(p=>p.type==="long").map(p=>{ const ex=c.parameters.find(x=>x.paramId===p.id); return <Inp key={p.id} label={p.name||"（無名）"} value={ex?(ex.value||""):""} rows={4} onChange={v=>{const np=c.parameters.filter(x=>x.paramId!==p.id);if(v) np.push({paramId:p.id,value:v});u("parameters",np);}} placeholder={p.description||`${p.name||"この項目"}を書く...`}/>; })}</>}
    {tab==="links"&&<>
      <Field label="関連人物" mb={16}>        {c.relatedCharacters.map(rel=>{const ch=data.characters.find(x=>x.id===rel.charId);return ch?<CharRelCard key={rel.charId} rel={rel} character={ch} relationTypes={data.relationTypes} onUpdate={up=>u("relatedCharacters",c.relatedCharacters.map(r=>r.charId===up.charId?up:r))} onRemove={()=>u("relatedCharacters",c.relatedCharacters.filter(r=>r.charId!==rel.charId))}/>:null;})}
        <AdditiveLinker available={data.characters.filter(ch=>ch.id!==c.id&&!c.relatedCharacters.some(r=>r.charId===ch.id))} onAdd={id=>u("relatedCharacters",[...c.relatedCharacters,{charId:id,callName:"",calledName:"",relTypeId:"",direction:"both"}])} getLabel={charName} getColor={ch=>ch.imageColor}/></Field>
      <Divider/>
      <Field label="関連集団" mb={16}>{c.relatedGroups.map(rel=>{const g=data.groups.find(x=>x.id===rel.groupId);return g?<GroupRelCard key={rel.groupId} rel={rel} group={g} onUpdate={up=>u("relatedGroups",c.relatedGroups.map(r=>r.groupId===up.groupId?up:r))} onRemove={()=>u("relatedGroups",c.relatedGroups.filter(r=>r.groupId!==rel.groupId))}/>:null;})}<AdditiveLinker available={data.groups.filter(g=>!c.relatedGroups.some(r=>r.groupId===g.id))} onAdd={id=>u("relatedGroups",[...c.relatedGroups,{groupId:id,position:""}])} getLabel={g=>g.name||"（無名）"}/></Field>
      <Divider/>
      <Field label="関連用語" mb={0}><div style={{ display:"flex",flexWrap:"wrap",gap:5,marginBottom:8 }}>{c.relatedTerms.map(id=>{const t=data.terms.find(x=>x.id===id);return t?<Tag key={id} label={t.name} onRemove={()=>u("relatedTerms",c.relatedTerms.filter(x=>x!==id))}/>:null;})}</div><AdditiveLinker available={data.terms.filter(t=>!c.relatedTerms.includes(t.id))} onAdd={id=>u("relatedTerms",[...c.relatedTerms,id])} getLabel={t=>t.name||"（無名）"}/></Field>
    </>}
    {tab==="ability"&&<>
      <div style={{ display:"flex",gap:6,alignItems:"center",marginBottom:12,overflowX:"auto",paddingBottom:2 }}>
        {c.abilityStages.map((st,i)=>(<button key={st.id} onClick={()=>setStageIdx(i)} style={{ flexShrink:0,padding:"6px 12px",borderRadius:18,border:`1.5px solid ${i===stageIdx?C.accent:C.border}`,background:i===stageIdx?C.accent:C.surface,color:i===stageIdx?C.accentFg:C.sub,fontSize:12,cursor:"pointer",fontFamily:"inherit",fontWeight:i===stageIdx?600:400,whiteSpace:"nowrap" }}>{st.name}</button>))}
        <button onClick={addStage} style={{ flexShrink:0,width:30,height:30,borderRadius:"50%",border:`1.5px dashed ${C.border}`,background:"transparent",color:C.hint,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center" }}><Ico n="plus" s={14} c={C.hint}/></button>
      </div>
      <div style={{ display:"flex",gap:6,marginBottom:12 }}>
        <Btn small variant="ghost" icon="edit" onClick={renameStage}>時期名変更</Btn>
        {c.abilityStages.length>1&&<Btn small variant="ghost" onClick={()=>setStageDel(true)}>この時期を削除</Btn>}
      </div>
      <div style={{ background:C.bg,borderRadius:14,padding:"16px 8px 8px",marginBottom:16 }}>
        <div style={{ textAlign:"center",fontSize:11,color:C.sub,marginBottom:4,fontWeight:600 }}>{stage.name}</div>
        <RadarChart params={includedParams} values={stage.abilities} color={c.imageColor||C.accent} size={200}/>
      </div>
      {data.abilityParams.length===0?<div style={{ textAlign:"center",padding:"12px 0",color:C.hint,fontSize:13 }}>設定 → 能力の軸 で項目を追加してください</div>:<>
        {includedParams.map(p=>(<div key={p.id} style={{ marginBottom:14 }}><div style={{ display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6 }}><span style={{ fontSize:13,fontWeight:600,color:C.text }}>{p.name}</span><div style={{ display:"flex",alignItems:"center",gap:8 }}><span style={{ fontSize:13,fontWeight:700,color:c.imageColor||C.accent,minWidth:28,textAlign:"right" }}>{getAbilityVal(p.id)}</span><button onClick={()=>removeAbility(p.id)} style={{ border:"none",background:"transparent",cursor:"pointer",padding:2,opacity:0.35 }}><Ico n="x" s={14} c={C.text}/></button></div></div><input type="range" min="0" max="100" value={getAbilityVal(p.id)} onChange={e=>setAbilityVal(p.id,e.target.value)} style={{ width:"100%",accentColor:c.imageColor||C.accent }}/></div>))}
        {availableParams.length>0&&<AdditiveLinker available={availableParams} onAdd={id=>setAbilityVal(id,50)} getLabel={p=>p.name||"（無名）"} placeholder="能力項目を追加"/>}
      </>}
    </>}
    {tab==="params"&&(data.parameters.filter(p=>p.type!=="long").length===0?<div style={{ textAlign:"center",padding:"24px 0",color:C.hint,fontSize:13 }}>{data.parameters.length?"長文の項目は「基本」タブにあります。":"設定 → 自由項目 で欄を追加してください"}</div>:data.parameters.filter(p=>p.type!=="long").map(p=>{
      const ex=c.parameters.find(x=>x.paramId===p.id);
      if(paramIsSelect(p)){
        const sel=paramValueIds(ex).filter(id=>paramOpts(p).some(o=>o.id===id));
        const setSel=ids=>{ const np=c.parameters.filter(x=>x.paramId!==p.id); if(ids.length) np.push({paramId:p.id,values:ids}); u("parameters",np); };
        const toggle=id=>{ if(p.type==="multi") setSel(sel.includes(id)?sel.filter(x=>x!==id):[...sel,id]); else setSel(sel.includes(id)?[]:[id]); };
        return (<Field key={p.id} label={p.name}>
          {paramOpts(p).length===0
            ? <div style={{ fontSize:11.5,color:C.hint,lineHeight:1.7 }}>設定 → 自由項目 で「{p.name||"この項目"}」の選択肢を追加してください</div>
            : <div style={{ display:"flex",flexWrap:"wrap",gap:6 }}>{paramOpts(p).map(o=>{ const on=sel.includes(o.id); return (
                <button key={o.id} onClick={()=>toggle(o.id)} style={{ padding:"8px 13px",borderRadius:20,border:`1px solid ${on?C.accent:C.border}`,background:on?C.accent+"18":C.surface,color:on?C.accent:C.sub,fontSize:12.5,fontWeight:on?600:500,cursor:"pointer",fontFamily:"inherit",lineHeight:1.5 }}>{o.label}</button>); })}</div>}
          {p.type==="multi"&&paramOpts(p).length>0&&<div style={{ fontSize:10.5,color:C.hint,marginTop:7 }}>いくつでも選べます</div>}
        </Field>);
      }
      return <Inp key={p.id} label={p.name} value={ex?(ex.value||""):""} onChange={v=>{const np=c.parameters.filter(x=>x.paramId!==p.id);if(v) np.push({paramId:p.id,value:v});u("parameters",np);}} placeholder={`${p.name}を入力...`}/>;
    }))}
    {stagePrompt&&(
      <Modal compact title={stagePrompt.mode==="add"?"時期を追加":"時期の名前を変更"} onClose={()=>setStagePrompt(null)} footer={<><Btn onClick={()=>setStagePrompt(null)}>キャンセル</Btn><div style={{ flex:1 }}/><Btn variant="primary" onClick={commitStage}>{stagePrompt.mode==="add"?"追加":"変更"}</Btn></>}>
        <Inp label="時期の名前" value={stagePrompt.value} onChange={v=>setStagePrompt(prev=>({...prev,value:v}))} placeholder="例：初期、中盤、完結後"/>
        <div style={{ fontSize:11,color:C.hint,lineHeight:1.8 }}>能力値を時期ごとに分けて記録できます。空のままでも自動で名前が付きます。</div>
      </Modal>
    )}
    {stageDel&&(
      <Modal compact title="時期を削除" onClose={()=>setStageDel(false)} footer={<><Btn onClick={()=>setStageDel(false)}>キャンセル</Btn><div style={{ flex:1 }}/><Btn variant="danger" icon="trash" onClick={deleteStage}>削除する</Btn></>}>
        <div style={{ fontSize:13,color:C.text,lineHeight:1.9 }}>「{stage.name}」の能力値を削除します。この時期に入れた数値は元に戻せません。</div>
      </Modal>
    )}
  </Modal>);
};

const SceneEdit = ({ scene: init, preset, data, onSave, onClose, onDelete }) => {
  const [s,setS]=useState(init||{id:uid(),title:"",startDate:"",endDate:"",relatedCharacters:[],relatedLocationId:"",relatedChapterId:"",relatedTerms:[],script:"",notes:"",...(preset||{})});
  const u=(k,v)=>setS(p=>({...p,[k]:v}));
  const [tab,setTab]=useState("basic");
  return (<Modal title={s.title||"新しいシーン"} onClose={onClose} footer={<>{init&&<Btn variant="danger" icon="trash" small onClick={onDelete}>削除</Btn>}<div style={{ flex:1 }}/><Btn variant="primary" icon="save" onClick={()=>onSave(s)}>保存</Btn></>}>
    <Tabs active={tab} onChange={setTab} tabs={[{key:"basic",label:"基本"},{key:"script",label:"脚本"},{key:"links",label:"紐付け"}]}/>
    {tab==="basic"&&<><Inp label="シーンタイトル" value={s.title} onChange={v=>u("title",v)} placeholder="タイトルを入力..."/><div data-date-grid style={{ display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr)",gap:8 }}><DateInp cal={data.calendar} around={data.nowDate} label="開始日" value={s.startDate} onChange={v=>u("startDate",v)}/><DateInp cal={data.calendar} around={data.nowDate} label="終了日" value={s.endDate} onChange={v=>u("endDate",v)}/></div>
    {s.startDate&&s.relatedCharacters.length>0&&<div style={{ background:C.tag,borderRadius:10,padding:"10px 12px",marginBottom:14 }}><Lbl>登場人物の年齢（開始日時点）</Lbl>{s.relatedCharacters.map(cid=>{const ch=data.characters.find(c=>c.id===cid);if(!ch||!ch.birthday) return null;const age=ageBetween(data,ch.birthday,s.startDate);return age!==null?<div key={cid} style={{ display:"flex",gap:6,fontSize:12,marginBottom:1 }}><span style={{ color:ch.imageColor,fontWeight:700 }}>●</span><span style={{color:C.text}}>{charName(ch)}</span><span style={{ color:C.sub }}>{age}歳</span></div>:null;})}</div>}
    <Sel label="関連場所" value={s.relatedLocationId} onChange={v=>u("relatedLocationId",v)} options={data.locations.map(l=>({value:l.id,label:l.name||"（無名）"}))}/>
    <Sel label="関連する章" value={s.relatedChapterId} onChange={v=>u("relatedChapterId",v)} options={data.chapters.map(c=>({value:c.id,label:c.title||"（無題）"}))}/><Inp label="備考" value={s.notes} onChange={v=>u("notes",v)} rows={3} placeholder="メモ..."/></>}
    {tab==="script"&&<><Inp label="脚本" value={s.script} onChange={v=>u("script",v)} rows={12} placeholder="シーンの脚本..."/><div style={{ textAlign:"right",fontSize:11,color:C.hint,marginTop:-8 }}>{countChars(s.script)}文字（空白除く） / {(s.script||"").length}文字</div></>}
    {tab==="links"&&<><Field label="関連人物" mb={16}><div style={{ display:"flex",flexWrap:"wrap",gap:5,marginBottom:8 }}>{s.relatedCharacters.map(id=>{const ch=data.characters.find(c=>c.id===id);return ch?<Tag key={id} label={charName(ch)} color={ch.imageColor} onRemove={()=>u("relatedCharacters",s.relatedCharacters.filter(x=>x!==id))}/>:null;})}</div><AdditiveLinker available={data.characters.filter(ch=>!s.relatedCharacters.includes(ch.id))} onAdd={id=>u("relatedCharacters",[...s.relatedCharacters,id])} getLabel={charName} getColor={ch=>ch.imageColor}/></Field>
      <Divider/><Field label="関連用語" mb={0}><div style={{ display:"flex",flexWrap:"wrap",gap:5,marginBottom:8 }}>{s.relatedTerms.map(id=>{const t=data.terms.find(x=>x.id===id);return t?<Tag key={id} label={t.name} onRemove={()=>u("relatedTerms",s.relatedTerms.filter(x=>x!==id))}/>:null;})}</div><AdditiveLinker available={data.terms.filter(t=>!s.relatedTerms.includes(t.id))} onAdd={id=>u("relatedTerms",[...s.relatedTerms,id])} getLabel={t=>t.name||"（無名）"}/></Field></>}
  </Modal>);
};

const GroupEdit = ({ group: init, data, onSave, onClose, onDelete }) => {
  const [g,setG]=useState(init||{id:uid(),name:"",description:"",notes:"",relatedCharacters:[],memberNotes:{}});
  const u=(k,v)=>setG(p=>({...p,[k]:v}));
  const setMemberNote=(cid,note)=>{ const mn={...(g.memberNotes||{})}; if(note) mn[cid]=note; else delete mn[cid]; u("memberNotes",mn); };
  return (<Modal title={g.name||"新しい集団"} onClose={onClose} footer={<>{init&&<Btn variant="danger" icon="trash" small onClick={onDelete}>削除</Btn>}<div style={{ flex:1 }}/><Btn variant="primary" icon="save" onClick={()=>onSave(g)}>保存</Btn></>}>
    <Inp label="集団名" value={g.name} onChange={v=>u("name",v)} placeholder="例：冒険者ギルド"/>
    <Inp label="説明" value={g.description} onChange={v=>u("description",v)} rows={3} placeholder="集団の説明..."/>
    <Field label="所属人物" mb={16}>
      {g.relatedCharacters.map(cid=>{ const ch=data.characters.find(x=>x.id===cid); if(!ch) return null; return (
        <div key={cid} style={{ border:`0.5px solid ${C.border}`,borderRadius:11,padding:"10px 12px",marginBottom:6 }}>
          <div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:7 }}>
            <div style={{ display:"flex",alignItems:"center",gap:7,minWidth:0 }}>{ch.image?<SImg src={ch.image} style={{ width:24,height:24,borderRadius:"50%",objectFit:"cover",flexShrink:0 }}/>:<div style={{ width:24,height:24,borderRadius:"50%",background:(ch.imageColor||"#ccc")+"30",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0 }}><Ico n="person" s={13} c={ch.imageColor||C.hint}/></div>}<span style={{ fontSize:13,fontWeight:600,color:C.text,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap" }}>{charName(ch)}</span></div>
            <button onClick={()=>u("relatedCharacters",g.relatedCharacters.filter(x=>x!==cid))} style={{ border:"none",background:"transparent",cursor:"pointer",padding:3,opacity:0.4,flexShrink:0 }}><Ico n="x" s={14} c={C.text}/></button>
          </div>
          <input value={(g.memberNotes||{})[cid]||""} onChange={e=>setMemberNote(cid,e.target.value)} placeholder="立ち位置・役職メモ（例：団長）" style={{ ...IS(),padding:"7px 9px" }}/>
        </div>
      ); })}
      <AdditiveLinker available={data.characters.filter(ch=>!g.relatedCharacters.includes(ch.id))} onAdd={id=>u("relatedCharacters",[...g.relatedCharacters,id])} getLabel={charName} getColor={ch=>ch.imageColor}/>
    </Field>
    <Inp label="備考" value={g.notes} onChange={v=>u("notes",v)} rows={3} placeholder="メモ..."/>
  </Modal>);
};

const ChapterEdit = ({ chapter: init, data, onSave, onClose, onDelete }) => { const [ch,setCh]=useState(init||{id:uid(),title:"",relatedScenes:[],notes:""}); const u=(k,v)=>setCh(p=>({...p,[k]:v})); return (<Modal title={ch.title||"新しい章"} onClose={onClose} footer={<>{init&&<Btn variant="danger" icon="trash" small onClick={onDelete}>削除</Btn>}<div style={{ flex:1 }}/><Btn variant="primary" icon="save" onClick={()=>onSave(ch)}>保存</Btn></>}><Inp label="章タイトル" value={ch.title} onChange={v=>u("title",v)} placeholder="第一章: ..."/><Field label="関連シーン" mb={14}><div style={{ display:"flex",flexWrap:"wrap",gap:5,marginBottom:8 }}>{ch.relatedScenes.map(id=>{const s=data.scenes.find(x=>x.id===id);return s?<Tag key={id} label={s.title||"（無題）"} onRemove={()=>u("relatedScenes",ch.relatedScenes.filter(x=>x!==id))}/>:null;})}</div><AdditiveLinker available={data.scenes.filter(s=>!ch.relatedScenes.includes(s.id))} onAdd={id=>u("relatedScenes",[...ch.relatedScenes,id])} getLabel={s=>s.title||"（無題）"}/></Field><Inp label="備考" value={ch.notes} onChange={v=>u("notes",v)} rows={3} placeholder="メモ..."/></Modal>); };

const SimpleEdit = ({ item: init, entityName, fields, data, onSave, onClose, onDelete }) => { const defs={id:uid(),name:""}; fields.forEach(f=>{if(!(f.key in defs)) defs[f.key]=f.type==="links"?[]:""; }); const [item,setItem]=useState({...defs,...(init||{})}); const u=(k,v)=>setItem(p=>({...p,[k]:v})); return (<Modal title={item.name||`新しい${entityName}`} onClose={onClose} footer={<>{init&&<Btn variant="danger" icon="trash" small onClick={onDelete}>削除</Btn>}<div style={{ flex:1 }}/><Btn variant="primary" icon="save" onClick={()=>onSave(item)}>保存</Btn></>}>{fields.map(f=>{ if(f.type==="text") return <Inp key={f.key} label={f.label} value={item[f.key]||""} onChange={v=>u(f.key,v)} placeholder={f.placeholder}/>; if(f.type==="textarea") return <Inp key={f.key} label={f.label} value={item[f.key]||""} onChange={v=>u(f.key,v)} rows={3} placeholder={f.placeholder}/>; if(f.type==="color") return <Field key={f.key} label={f.label}><div style={{ display:"flex",gap:10,alignItems:"center" }}><input type="color" value={item[f.key]||"#888"} onChange={e=>u(f.key,e.target.value)} style={{ width:36,height:36,border:`0.5px solid ${C.border}`,borderRadius:8,cursor:"pointer",padding:2 }}/><span style={{ fontSize:12,color:C.sub }}>{item[f.key]}</span></div></Field>; if(f.type==="links") return <Field key={f.key} label={f.label} mb={14}><div style={{ display:"flex",flexWrap:"wrap",gap:5,marginBottom:8 }}>{(item[f.key]||[]).map(id=>{const x=(data[f.dataKey]||[]).find(d=>d.id===id);return x?<Tag key={id} label={f.getLabel?f.getLabel(x):(x.name||"?")} color={f.getColor?f.getColor(x):null} onRemove={()=>u(f.key,(item[f.key]||[]).filter(i=>i!==id))}/>:null;})}</div><AdditiveLinker available={(data[f.dataKey]||[]).filter(x=>!(item[f.key]||[]).includes(x.id))} onAdd={id=>u(f.key,[...(item[f.key]||[]),id])} getLabel={f.getLabel||(x=>x.name||"（無名）")} getColor={f.getColor}/></Field>; return null; })}</Modal>); };

const AbilityParamEdit = ({ param: init, onSave, onClose, onDelete }) => {
  const [p,setP]=useState(init||{id:uid(),name:"",applyAll:false});
  const u=(k,v)=>setP(prev=>({...prev,[k]:v}));
  return (<Modal title={p.name||"新しい能力項目"} onClose={onClose} footer={<>{init?<Btn variant="danger" icon="trash" small onClick={onDelete}>削除</Btn>:null}<div style={{ flex:1 }}/><Btn variant="primary" icon="save" onClick={()=>onSave(p)}>保存</Btn></>}>
    <Inp label="項目名" value={p.name} onChange={v=>u("name",v)} placeholder="例：攻撃力、魔力、素早さ..."/>
    <div onClick={()=>u("applyAll",!p.applyAll)} style={{ display:"flex",alignItems:"flex-start",gap:11,padding:"14px",borderRadius:12,border:`1.5px solid ${p.applyAll?C.accent:C.border}`,background:p.applyAll?C.accent+"14":C.surface,cursor:"pointer",marginTop:4 }}>
      <div style={{ width:22,height:22,borderRadius:6,border:`1.5px solid ${p.applyAll?C.accent:C.border}`,background:p.applyAll?C.accent:"transparent",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,marginTop:1 }}>
        {p.applyAll?<Ico n="check" s={14} c={C.accentFg}/>:null}
      </div>
      <div>
        <div style={{ fontSize:14,fontWeight:600,color:C.text,marginBottom:3 }}>全人物に適用</div>
        <div style={{ fontSize:11.5,color:C.sub,lineHeight:1.6 }}>ONにして保存すると、いま登録されている全人物の全時期チャートにこの項目が追加されます。今後作る人物にも自動で入ります。OFFの場合は各人物ページで個別に追加します。</div>
      </div>
    </div>
  </Modal>);
};


// 自由項目のテンプレート：よく使う長文の項目をまとめて追加する
const PARAM_TEMPLATES = [
  { name:"生い立ち", description:"生まれた場所、育った環境、これまでの歩み" },
  { name:"性格", description:"長所・短所、癖、ふるまい" },
  { name:"家庭環境", description:"家族構成、家族との関係" },
  { name:"外見", description:"髪・目・体格・服装など" },
  { name:"口調", description:"一人称、話し方、口癖" },
  { name:"好きなもの・苦手なもの", description:"" },
  { name:"秘密", description:"本人しか知らないこと、物語の伏線" },
];
const ParamTemplateButton = ({ data, onAdd }) => {
  const [open,setOpen]=useState(false);
  const exists=(n)=>data.parameters.some(p=>(p.name||"").trim()===n);
  const [on,setOn]=useState({});
  const start=()=>{ const o={}; PARAM_TEMPLATES.forEach(t=>{ o[t.name]=!exists(t.name); }); setOn(o); setOpen(true); };
  const n=PARAM_TEMPLATES.filter(t=>on[t.name]&&!exists(t.name)).length;
  const add=()=>{ onAdd(PARAM_TEMPLATES.filter(t=>on[t.name]&&!exists(t.name)).map(t=>({ id:uid(),name:t.name,description:t.description,type:"long",options:[] }))); setOpen(false); };
  return (<>
    <button onClick={start} style={{ display:"flex",alignItems:"center",gap:4,padding:"6px 11px",background:"transparent",color:C.sub,border:`0.5px solid ${C.border}`,borderRadius:20,fontSize:12,cursor:"pointer",fontFamily:"inherit" }}><Ico n="doc" s={12} c={C.sub}/>テンプレート</button>
    {open&&(
      <Modal compact title="テンプレートから追加" onClose={()=>setOpen(false)} footer={<><Btn small variant="ghost" onClick={()=>setOpen(false)}>やめる</Btn><div style={{ flex:1 }}/><Btn small variant="primary" onClick={add}>{n}件を追加</Btn></>}>
        <div style={{ fontSize:11.5,color:C.hint,lineHeight:1.8,marginBottom:10 }}>「長文（メモ）」の項目として追加します。人物の編集画面の「基本」タブで書けて、人物ページでは見出し付きで並びます。名前の変更や削除は、あとから自由にできます。</div>
        {PARAM_TEMPLATES.map(t=>{ const ex=exists(t.name); const v=!!on[t.name]&&!ex; return (
          <button key={t.name} onClick={()=>{ if(!ex) setOn(o=>({...o,[t.name]:!o[t.name]})); }} style={{ display:"flex",alignItems:"center",gap:10,width:"100%",padding:"9px 2px",background:"none",border:"none",borderBottom:`0.5px solid ${C.borderL}`,cursor:ex?"default":"pointer",fontFamily:"inherit",textAlign:"left",opacity:ex?0.5:1 }}>
            <div style={{ width:22,height:22,borderRadius:6,border:`1.5px solid ${v?C.accent:C.border}`,background:v?C.accent:"transparent",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0 }}>{v&&<Ico n="check" s={13} c={C.accentFg}/>}</div>
            <div style={{ flex:1,minWidth:0 }}>
              <div style={{ fontSize:13,color:C.text }}>{t.name}</div>
              {(ex||t.description)&&<div style={{ fontSize:10.5,color:C.hint }}>{ex?"追加済み":t.description}</div>}
            </div>
          </button>
        ); })}
      </Modal>
    )}
  </>);
};
const ParameterEdit = ({ param: init, onSave, onClose, onDelete }) => {
  const [p,setP]=useState(()=>({id:uid(),name:"",description:"",type:"text",options:[],...(init||{})}));
  const u=(k,v)=>setP(prev=>({...prev,[k]:v}));
  const opts=p.options||[];
  const setOpt=(id,label)=>u("options",opts.map(o=>o.id===id?{...o,label}:o));
  const addOpt=()=>u("options",[...opts,{id:uid(),label:""}]);
  const delOpt=id=>u("options",opts.filter(o=>o.id!==id));
  const moveOpt=(i,d)=>{ const n=[...opts]; const t=i+d; if(t<0||t>=n.length) return; [n[i],n[t]]=[n[t],n[i]]; u("options",n); };
  const TYPES=[{v:"text",label:"自由入力",desc:"文章や数字を自由に書けます"},{v:"select",label:"選択式（1つ）",desc:"用意した選択肢から1つ選びます"},{v:"long",label:"長文（メモ）",desc:"生い立ちや性格など、長めの文章を書けます。人物ページでは見出し付きで並びます"},{v:"multi",label:"選択式（複数）",desc:"選択肢をいくつでも選べます"}];
  const save=()=>onSave({...p,options:opts.filter(o=>(o.label||"").trim()).map(o=>({...o,label:o.label.trim()}))});
  return (<Modal title={p.name||"新しい自由項目"} onClose={onClose} footer={<>{init?<Btn variant="danger" icon="trash" small onClick={onDelete}>削除</Btn>:null}<div style={{ flex:1 }}/><Btn variant="primary" icon="save" onClick={save}>保存</Btn></>}>
    <Inp label="項目名" value={p.name} onChange={v=>u("name",v)} placeholder="例：属性、種族、好きな食べ物..."/>
    <Field label="入力形式">
      <div style={{ display:"flex",flexDirection:"column",gap:7 }}>
        {TYPES.map(t=>{ const on=(p.type||"text")===t.v; return (
          <div key={t.v} onClick={()=>u("type",t.v)} style={{ display:"flex",alignItems:"flex-start",gap:10,padding:"11px 13px",borderRadius:11,border:`1.5px solid ${on?C.accent:C.border}`,background:on?C.accent+"12":C.surface,cursor:"pointer" }}>
            <div style={{ width:19,height:19,borderRadius:10,border:`1.5px solid ${on?C.accent:C.border}`,background:on?C.accent:"transparent",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,marginTop:1 }}>{on?<Ico n="check" s={12} c={C.accentFg}/>:null}</div>
            <div style={{ minWidth:0 }}>
              <div style={{ fontSize:13.5,fontWeight:600,color:C.text,marginBottom:2 }}>{t.label}</div>
              <div style={{ fontSize:11,color:C.sub,lineHeight:1.6 }}>{t.desc}</div>
            </div>
          </div>); })}
      </div>
    </Field>
    {paramIsSelect(p)&&(
      <Field label="選択肢">
        <div style={{ display:"flex",flexDirection:"column",gap:6,marginBottom:9 }}>
          {opts.length===0&&<div style={{ fontSize:11.5,color:C.hint,padding:"8px 0 2px",lineHeight:1.7 }}>選択肢がまだありません。下のボタンで追加してください。</div>}
          {opts.map((o,i)=>(
            <div key={o.id} style={{ display:"flex",gap:5,alignItems:"center" }}>
              <input value={o.label} onChange={e=>setOpt(o.id,e.target.value)} placeholder={`選択肢 ${i+1}`} style={{ ...IS(),flex:1,minWidth:0,padding:"8px 10px" }}/>
              <button onClick={()=>moveOpt(i,-1)} disabled={i===0} style={{ flexShrink:0,width:32,minHeight:38,borderRadius:9,border:`0.5px solid ${C.border}`,background:"transparent",opacity:i===0?0.25:1,cursor:i===0?"default":"pointer",display:"flex",alignItems:"center",justifyContent:"center" }}><Ico n="chevU" s={13} c={C.sub}/></button>
              <button onClick={()=>moveOpt(i,1)} disabled={i===opts.length-1} style={{ flexShrink:0,width:32,minHeight:38,borderRadius:9,border:`0.5px solid ${C.border}`,background:"transparent",opacity:i===opts.length-1?0.25:1,cursor:i===opts.length-1?"default":"pointer",display:"flex",alignItems:"center",justifyContent:"center" }}><Ico n="chevD" s={13} c={C.sub}/></button>
              <button onClick={()=>delOpt(o.id)} style={{ flexShrink:0,width:32,minHeight:38,borderRadius:9,border:`0.5px solid ${C.border}`,background:"transparent",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center" }}><Ico n="x" s={13} c={C.danger}/></button>
            </div>))}
        </div>
        <Btn small icon="plus" full onClick={addOpt}>選択肢を追加</Btn>
        <div style={{ fontSize:10.5,color:C.hint,lineHeight:1.8,marginTop:9 }}>選択肢の名前はあとから変えられます。変更すると、すでに設定済みの人物にも反映されます。</div>
      </Field>
    )}
    <Inp label="説明（任意）" value={p.description||""} onChange={v=>u("description",v)} rows={2} placeholder="この項目が何を表すかのメモ..."/>
  </Modal>);
};

// ===================== CHARACTER VIEW（閲覧ビュー）=====================
const VSection = ({ title, count, accent, children, action }) => (
  <div style={{ marginBottom:12,background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:12,overflow:"hidden" }}>
    <div style={{ display:"flex",alignItems:"center",gap:8,padding:"8px 14px",background:C.bg,borderBottom:`0.5px solid ${C.border}` }}>
      <span style={{ fontSize:10.5,fontWeight:600,color:C.hint,letterSpacing:"0.1em" }}>{title}</span>
      {count!==undefined&&<span style={{ fontSize:10,color:C.hint }}>{count}</span>}
      {action&&<div style={{ marginLeft:"auto" }}>{action}</div>}
    </div>
    <div>{children}</div>
  </div>
);
const InfoRows = ({ rows }) => (<>{rows.map(([label,value],i)=>(
  <div key={i} style={{ display:"flex",gap:10,padding:"11px 14px",borderBottom:i<rows.length-1?`0.5px solid ${C.borderL}`:"none",alignItems:"flex-start" }}>
    <div style={{ width:76,flexShrink:0,fontSize:11.5,color:C.hint,paddingTop:2 }}>{label}</div>
    <div style={{ flex:1,minWidth:0,fontSize:13,color:C.text,lineHeight:1.75,wordBreak:"break-word",whiteSpace:"pre-wrap" }}>{value}</div>
  </div>
))}</>);

const CharacterView = ({ char, data, onClose, onEdit, onJump, onEditRel, embedded, onFindCommon }) => {
  const acc = char.imageColor || C.accent;
  const stages = (char.abilityStages&&char.abilityStages.length)?char.abilityStages:[{id:"s0",name:"現在",abilities:char.abilities||[]}];
  const [sIdx,setSIdx]=useState(0);
  const stage = stages[Math.min(sIdx,stages.length-1)];
  const abParams = data.abilityParams.filter(p=>stage.abilities.some(a=>a.paramId===p.id));
  const gender = data.genders.find(g=>g.id===char.genderId);
  const cal = data.calendar;
  const today = new Date().toISOString().slice(0,10);
  const ageInfo = storyAge(data,char);
  const age = ageInfo?ageInfo.age:null;
  const groups = char.relatedGroups.map(r=>({ ...r, g:data.groups.find(x=>x.id===r.groupId) })).filter(x=>x.g);
  const terms = char.relatedTerms.map(id=>data.terms.find(t=>t.id===id)).filter(Boolean);
  const allParams = data.parameters.map(p=>({ p, v:paramDisplay(p,char.parameters.find(x=>x.paramId===p.id)) })).filter(x=>x.v);
  const params = allParams.filter(x=>x.p.type!=="long");
  const memos = allParams.filter(x=>x.p.type==="long");
  const rels = char.relatedCharacters.map(r=>({ ...r, other:data.characters.find(c=>c.id===r.charId) })).filter(x=>x.other);
  const scenes = data.scenes.filter(s=>(s.relatedCharacters||[]).includes(char.id));
  const furi = charFuri(char);
  const basics=[];
  if(char.birthday) basics.push(["誕生日",dateLabel(data,char.birthday)+(age!==null&&!char.deathDate?`　${age}歳`:"")]);
  if(char.deathDate) basics.push(["死亡日",dateLabel(data,char.deathDate)+(age!==null?`　享年${age}`:"")]);
  if(char.notes) basics.push(["備考",char.notes]);

  return (
    <div style={embedded
      ? { flex:1,minWidth:0,background:C.bg,display:"flex",flexDirection:"column",overflow:"hidden" }
      : { position:"fixed",inset:0,paddingTop:"env(safe-area-inset-top, 0px)",zIndex:900,background:C.bg,maxWidth:480,margin:"0 auto",display:"flex",flexDirection:"column",animation:"tlSlideUp 0.18s ease-out" }}>
      <div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",padding:"10px 10px 10px 6px",background:C.surface,borderBottom:`0.5px solid ${C.border}`,flexShrink:0 }}>
        <button onClick={onClose} style={{ background:"none",border:"none",cursor:"pointer",padding:"6px 8px",display:"flex",alignItems:"center",gap:3 }}><Ico n="back" s={17} c={acc}/><span style={{ fontSize:12.5,color:acc }}>人物一覧</span></button>
        <span style={{ fontSize:12,color:C.hint }}>人物</span>
        <Btn small variant="primary" accent={acc} icon="edit" onClick={onEdit}>編集</Btn>
      </div>

      <div style={{ flex:1,overflowY:"auto" }}>
        <div style={{ padding:"22px 18px 18px",display:"flex",gap:16,alignItems:"center",borderBottom:`0.5px solid ${C.border}` }}>
          <div style={{ width:74,height:74,borderRadius:14,overflow:"hidden",flexShrink:0,background:C.surface,border:`0.5px solid ${C.border}`,display:"flex",alignItems:"center",justifyContent:"center",position:"relative" }}>
            {char.image?<SImg src={char.image} style={{ width:"100%",height:"100%",objectFit:"cover" }}/>:<span style={{ fontFamily:C.display,fontSize:30,color:acc }}>{charInitial(char)}</span>}
            <div style={{ position:"absolute",left:0,right:0,bottom:0,height:2,background:acc }}/>
          </div>
          <div style={{ minWidth:0,flex:1 }}>
            <div style={{ fontFamily:C.display,fontSize:23,color:C.text,lineHeight:1.2,marginBottom:2,wordBreak:"break-word" }}>{charName(char)}</div>
            {furi&&<div style={{ fontSize:11.5,color:C.hint,marginBottom:6 }}>{furi}</div>}
            <div style={{ display:"flex",flexWrap:"wrap",gap:5,marginTop:6 }}>
              {gender&&<Tag label={gender.name} color={gender.color}/>}
              {ageText(data,char)&&<Tag label={ageText(data,char)}/>}
              {groups.slice(0,2).map(x=><Tag key={x.groupId} label={x.position?`${x.g.name}・${x.position}`:x.g.name}/>)}
            </div>
            {onFindCommon&&data.characters.length>1&&<button onClick={onFindCommon} style={{ display:"inline-flex",alignItems:"center",gap:5,marginTop:9,padding:"5px 11px",borderRadius:16,border:`0.5px solid ${acc}`,background:acc+"12",color:acc,fontSize:11.5,cursor:"pointer",fontFamily:"inherit" }}><Ico n="bulb" s={12} c={acc}/>ネタをさがす</button>}
          </div>
        </div>

        <div style={{ padding:"14px 12px calc(28px + env(safe-area-inset-bottom,0px))" }}>
          {basics.length>0&&<VSection title="基本情報" accent={acc}><InfoRows rows={basics}/></VSection>}

          {abParams.length>0&&(
            <VSection title="能力値" accent={acc} action={stages.length>1?(
              <div style={{ display:"flex",gap:4 }}>{stages.map((st,i)=>(
                <button key={st.id} onClick={()=>setSIdx(i)} style={{ padding:"3px 10px",borderRadius:14,border:`0.5px solid ${i===sIdx?acc:C.border}`,background:i===sIdx?acc+"1F":"transparent",color:i===sIdx?acc:C.hint,fontSize:10.5,fontWeight:i===sIdx?700:400,cursor:"pointer",fontFamily:"inherit" }}>{st.name}</button>
              ))}</div>
            ):null}>
              <div style={{ padding:"14px 8px 6px" }}>
                <RadarChart params={abParams} values={stage.abilities} color={acc} size={210}/>
              </div>
              <div style={{ padding:"4px 14px 14px",display:"flex",flexWrap:"wrap",gap:"6px 14px" }}>
                {abParams.map(p=>{ const v=(stage.abilities.find(a=>a.paramId===p.id)||{}).value||0; return (
                  <div key={p.id} style={{ display:"flex",alignItems:"baseline",gap:5,fontSize:12 }}>
                    <span style={{ color:C.sub }}>{p.name}</span>
                    <span style={{ fontWeight:700,color:acc }}>{v}</span>
                  </div>
                ); })}
              </div>
            </VSection>
          )}

          {memos.length>0&&<VSection title="プロフィール" accent={acc}>
            {memos.map((x,i)=>(<div key={x.p.id} style={{ padding:"12px 14px",borderBottom:i<memos.length-1?`0.5px solid ${C.borderL}`:"none" }}>
              <div style={{ fontSize:11.5,fontWeight:600,color:acc,marginBottom:5 }}>{x.p.name}</div>
              <div style={{ fontSize:13,color:C.text,lineHeight:1.9,whiteSpace:"pre-wrap",wordBreak:"break-word" }}>{x.v}</div>
            </div>))}
          </VSection>}
          {params.length>0&&<VSection title="自由項目" accent={acc}><InfoRows rows={params.map(x=>[x.p.name,x.v])}/></VSection>}

          {rels.length>0&&(
            <VSection title="関連人物" count={rels.length} accent={acc}>
              {rels.map((r,i)=>{ const rt=data.relationTypes.find(t=>t.id===r.relTypeId); const arrow=r.direction==="to"?"→":r.direction==="from"?"←":"↔"; return (
                <div key={r.charId} onClick={()=>onJump(r.charId)} style={{ display:"flex",gap:10,padding:"11px 14px",borderBottom:i<rels.length-1?`0.5px solid ${C.borderL}`:"none",cursor:"pointer",alignItems:"center" }}>
                  <div style={{ width:34,height:34,borderRadius:"50%",overflow:"hidden",flexShrink:0,background:(r.other.imageColor||"#ccc")+"26",display:"flex",alignItems:"center",justifyContent:"center" }}>
                    {r.other.image?<SImg src={r.other.image} style={{ width:"100%",height:"100%",objectFit:"cover" }}/>:<span style={{ fontSize:14,fontWeight:700,color:r.other.imageColor||C.hint }}>{charInitial(r.other)}</span>}
                  </div>
                  <div style={{ flex:1,minWidth:0 }}>
                    <div style={{ display:"flex",alignItems:"center",gap:5,flexWrap:"wrap" }}>
                      <span style={{ fontSize:11,color:C.hint }}>{arrow}</span>
                      <span style={{ fontSize:13.5,fontWeight:600,color:C.text }}>{charName(r.other)}</span>
                      {rt&&<span style={{ fontSize:10,padding:"1px 7px",borderRadius:20,background:rt.color+"22",color:rt.color,border:`0.5px solid ${rt.color}`,fontWeight:600 }}>{rt.name}</span>}
                    </div>
                    <div style={{ fontSize:11,color:C.sub,lineHeight:1.6,marginTop:2 }}>
                      {r.callName&&<span>「{r.callName}」と呼ぶ</span>}
                      {r.callName&&r.calledName&&<span style={{ color:C.hint }}> ／ </span>}
                      {r.calledName&&<span>「{r.calledName}」と呼ばれる</span>}
                      {!r.callName&&!r.calledName&&<span style={{ color:C.hint }}>呼び方は未設定</span>}
                    </div>
                  </div>
                  <div style={{ display:"flex",alignItems:"center",gap:2,flexShrink:0 }}>
                    <button onClick={e=>{e.stopPropagation();onEditRel&&onEditRel(char.id,r.charId);}} style={{ border:"none",background:"transparent",cursor:"pointer",padding:5,display:"flex" }}><Ico n="edit" s={14} c={C.sub}/></button>
                    <Ico n="chevR" s={14} c={C.hint}/>
                  </div>
                </div>
              ); })}
            </VSection>
          )}

          {groups.length>0&&(
            <VSection title="所属集団" count={groups.length} accent={acc}>
              <InfoRows rows={groups.map(x=>[x.g.name||"（無名）",x.position||"（立ち位置は未設定）"])}/>
            </VSection>
          )}

          {terms.length>0&&(
            <VSection title="関連用語" count={terms.length} accent={acc}>
              <div style={{ padding:"12px 14px",display:"flex",flexWrap:"wrap",gap:5 }}>{terms.map(t=><Tag key={t.id} label={t.name||"（無名）"}/>)}</div>
            </VSection>
          )}

          {(()=>{ const n=buildTimeline(data,{ charId:char.id, kinds:{scene:true,event:true,life:true} }).length; return n>0&&(
            <VSection title="年表" count={n} accent={acc}><CharTimeline data={data} char={char}/></VSection>
          ); })()}

          {scenes.length>0&&(
            <VSection title="登場シーン" count={scenes.length} accent={acc}>
              <InfoRows rows={scenes.map(s=>[dateLabel(data,s.startDate)||"日付なし",s.title||"（無題）"])}/>
            </VSection>
          )}

          {basics.length===0&&rels.length===0&&groups.length===0&&params.length===0&&memos.length===0&&abParams.length===0&&terms.length===0&&scenes.length===0&&(
            <div style={{ textAlign:"center",padding:"36px 24px",color:C.hint }}>
              <div style={{ fontSize:13,color:C.text,fontWeight:600,marginBottom:6 }}>まだ名前だけの人物です</div>
              <div style={{ fontSize:12,lineHeight:1.8,marginBottom:16,whiteSpace:"pre-line" }}>誕生日や備考、関係を書き足すと{"\n"}このページに並んでいきます。</div>
              <Btn variant="primary" accent={acc} icon="edit" onClick={onEdit}>書き足す</Btn>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

// ===================== CHARACTER GRID（カード表示）=====================
const FaceGrid = ({ chars, onOpen }) => (
  <div style={{ display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(78px,1fr))",gap:12,padding:14 }}>
    {chars.map(c=>{ const col=c.imageColor||"#8EA3C3"; return (
      <button key={c.id} onClick={()=>onOpen(c)} style={{ background:"transparent",border:"none",padding:0,cursor:"pointer",fontFamily:"inherit",display:"flex",flexDirection:"column",alignItems:"center",gap:6 }}>
        <div style={{ width:"100%",aspectRatio:"1 / 1",borderRadius:"50%",overflow:"hidden",background:C.bg,border:`0.5px solid ${C.border}`,display:"flex",alignItems:"center",justifyContent:"center" }}>
          {c.image?<SImg src={c.image} style={{ width:"100%",height:"100%",objectFit:"cover" }}/>:<span style={{ fontFamily:C.display,fontSize:26,color:col }}>{charInitial(c)}</span>}
        </div>
        <span style={{ fontSize:11,color:C.text,textAlign:"center",lineHeight:1.35,wordBreak:"break-word" }}>{charName(c)}</span>
      </button>
    ); })}
  </div>
);

const CharacterGrid = ({ chars, data, onOpen }) => (
  <div style={{ display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,padding:12 }}>
    {chars.map(c=>{ const col=c.imageColor||"#8EA3C3"; const g=data.genders.find(x=>x.id===c.genderId); const grp=c.relatedGroups.map(r=>(data.groups.find(x=>x.id===r.groupId)||{}).name).filter(Boolean); return (
      <button key={c.id} onClick={()=>onOpen(c)} style={{ display:"block",textAlign:"left",padding:14,background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:12,cursor:"pointer",fontFamily:"inherit" }}>
        <div style={{ display:"flex",alignItems:"center",gap:10,marginBottom:10 }}>
          <div style={{ width:44,height:44,borderRadius:"50%",overflow:"hidden",flexShrink:0,background:C.bg,border:`0.5px solid ${C.border}`,display:"flex",alignItems:"center",justifyContent:"center" }}>
            {c.image?<SImg src={c.image} style={{ width:"100%",height:"100%",objectFit:"cover" }}/>:<span style={{ fontFamily:C.display,fontSize:17,color:col }}>{charInitial(c)}</span>}
          </div>
          <div style={{ minWidth:0 }}>
            <div style={{ fontFamily:C.display,fontSize:15,color:C.text,lineHeight:1.2,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap" }}>{charName(c)}</div>
            <div style={{ fontSize:10.5,color:C.hint,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap" }}>{charFuri(c)||"　"}</div>
          </div>
        </div>
        <div style={{ display:"flex",gap:5,flexWrap:"wrap" }}>
          {g&&<Tag label={g.name} color={g.color}/>}
          {ageText(data,c)&&<Tag label={ageText(data,c)}/>}
          {grp[0]&&<Tag label={grp[0]}/>}
        </div>
      </button>
    ); })}
  </div>
);

// ===================== CHAPTER BOARD（章＝カード／シーン＝積み木）=====================
const ChapterBoard = ({ data, onOpenChapter, onOpenScene, onAddChapter, onAddScene, onMoveChapter }) => {
  const sceneOf = id => data.scenes.find(s=>s.id===id);
  const chapterScenes = ch => (ch.relatedScenes||[]).map(sceneOf).filter(Boolean);
  const unassigned = data.scenes.filter(s=>!s.relatedChapterId||!data.chapters.some(c=>c.id===s.relatedChapterId));
  const sceneBlock = (s, color) => (
    <div key={s.id} onClick={()=>onOpenScene(s)} style={{ display:"flex",alignItems:"center",gap:9,padding:"9px 11px",background:C.bg,borderRadius:9,borderLeft:`3px solid ${color}`,marginBottom:5,cursor:"pointer" }}>
      <div style={{ flex:1,minWidth:0 }}>
        <div style={{ fontSize:12.5,fontWeight:600,color:C.text,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap" }}>{s.title||"（無題）"}</div>
        <div style={{ fontSize:10,color:C.hint,marginTop:1 }}>{[dateLabel(data,s.startDate)||null,countChars(s.script)>0?`${countChars(s.script).toLocaleString()}字`:"未執筆"].filter(Boolean).join(" · ")}</div>
      </div>
      <Ico n="chevR" s={13} c={C.hint}/>
    </div>
  );
  return (
    <div style={{ flex:1,display:"flex",flexDirection:"column",overflow:"hidden" }}>
      <div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",padding:"14px 16px",borderBottom:`0.5px solid ${C.border}`,background:C.surface,flexShrink:0 }}>
        <div style={{ display:"flex",alignItems:"center",gap:7 }}><Ico n="book" s={16} c="#9B7DD4"/><span style={{ fontFamily:C.display,fontSize:15,color:C.text }}>章</span><span style={{ fontSize:11,color:C.hint }}>{data.chapters.length}章 · {data.scenes.length}シーン</span></div>
        <button onClick={onAddChapter} style={{ display:"flex",alignItems:"center",gap:4,padding:"7px 13px",background:C.accent,color:C.accentFg,border:"none",borderRadius:20,fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit" }}><Ico n="plus" s={11} c={C.accentFg}/>章を追加</button>
      </div>
      <div style={{ flex:1,overflowY:"auto",padding:"12px 12px 24px" }}>
        <div style={{ fontSize:11,color:C.hint,lineHeight:1.8,padding:"0 4px 12px" }}>章のカードに、その章のシーンが積み上がります。並び順がそのまま物語の流れになります。</div>
        {data.chapters.length===0&&unassigned.length===0?(
          <EmptyState icon="book" title="章" onAdd={onAddChapter} actionLabel="最初の章を作る"/>
        ):(<>
          {data.chapters.map((ch,i)=>{ const scenes=chapterScenes(ch); const words=scenes.reduce((n,s)=>n+countChars(s.script),0); return (
            <div key={ch.id} style={{ background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:16,padding:"12px 12px 10px",marginBottom:10 }}>
              <div style={{ display:"flex",alignItems:"flex-start",gap:9,marginBottom:10 }}>
                <div style={{ display:"flex",flexDirection:"column",gap:1,flexShrink:0,paddingTop:2 }}>
                  <button onClick={()=>onMoveChapter(i,-1)} disabled={i===0} style={{ border:"none",background:"transparent",cursor:i===0?"default":"pointer",padding:"1px 2px",opacity:i===0?0.15:0.4,lineHeight:0 }}><Ico n="chevU" s={12} c={C.text}/></button>
                  <button onClick={()=>onMoveChapter(i,1)} disabled={i===data.chapters.length-1} style={{ border:"none",background:"transparent",cursor:i===data.chapters.length-1?"default":"pointer",padding:"1px 2px",opacity:i===data.chapters.length-1?0.15:0.4,lineHeight:0 }}><Ico n="chevD" s={12} c={C.text}/></button>
                </div>
                <div onClick={()=>onOpenChapter(ch)} style={{ flex:1,minWidth:0,cursor:"pointer" }}>
                  <div style={{ fontSize:10,fontWeight:700,color:"#9B7DD4",letterSpacing:"1px",marginBottom:2 }}>第{i+1}章</div>
                  <div style={{ fontFamily:C.display,fontSize:15.5,color:C.text,lineHeight:1.3,wordBreak:"break-word" }}>{ch.title||"（無題）"}</div>
                  <div style={{ fontSize:10.5,color:C.hint,marginTop:3 }}>{scenes.length}シーン · {words.toLocaleString()}字</div>
                </div>
                <button onClick={()=>onOpenChapter(ch)} style={{ border:"none",background:"transparent",cursor:"pointer",padding:6,display:"flex",flexShrink:0,opacity:0.5 }}><Ico n="edit" s={14} c={C.text}/></button>
              </div>
              {scenes.map(s=>sceneBlock(s,"#5B9BD5"))}
              <button onClick={()=>onAddScene(ch.id)} style={{ display:"flex",alignItems:"center",justifyContent:"center",gap:5,width:"100%",padding:"9px",border:`1.5px dashed ${C.border}`,borderRadius:9,background:"transparent",color:C.hint,cursor:"pointer",fontFamily:"inherit",fontSize:12 }}><Ico n="plus" s={12} c={C.hint}/>この章にシーンを追加</button>
            </div>
          ); })}
          {unassigned.length>0&&(
            <div style={{ background:C.surface,border:`1px dashed ${C.border}`,borderRadius:16,padding:"12px 12px 10px",marginBottom:10 }}>
              <div style={{ fontSize:12.5,fontWeight:700,color:C.sub,marginBottom:3 }}>章に入っていないシーン</div>
              <div style={{ fontSize:10.5,color:C.hint,marginBottom:9 }}>シーンを開いて「関連する章」を選ぶと、上のカードに移ります</div>
              {unassigned.map(s=>sceneBlock(s,C.hint))}
            </div>
          )}
        </>)}
      </div>
    </div>
  );
};

const RelFace = ({ c, size=38 }) => (
  <div style={{ width:size,height:size,borderRadius:"50%",overflow:"hidden",flexShrink:0,background:(c.imageColor||"#ccc")+"22",display:"flex",alignItems:"center",justifyContent:"center" }}>
    {c.image?<SImg src={c.image} style={{ width:"100%",height:"100%",objectFit:"cover" }}/>:<span style={{ fontFamily:C.display,fontSize:size*0.44,color:c.imageColor||C.hint }}>{charInitial(c)}</span>}
  </div>
);
const LINE_KINDS=[["solid","一本線"],["double","二重線"],["dashed","点線"],["heart","ハート"],["cross","バツ"]];
const LinePreview = ({ kind, color }) => (
  <svg width="26" height="10" viewBox="0 0 26 10">
    {kind==="double"
      ? <><line x1="1" y1="3.5" x2="25" y2="3.5" stroke={color} strokeWidth="1.3"/><line x1="1" y1="6.5" x2="25" y2="6.5" stroke={color} strokeWidth="1.3"/></>
      : <line x1="1" y1="5" x2="25" y2="5" stroke={color} strokeWidth="1.4" strokeDasharray={kind==="dashed"?"4 3":undefined}/>}
    {kind==="heart"&&<text x="13" y="8" textAnchor="middle" fontSize="9" fill={color}>♥</text>}
    {kind==="cross"&&<text x="13" y="8.5" textAnchor="middle" fontSize="9" fill={color}>✕</text>}
  </svg>
);

const RelSide = ({ from, to, type, setType, call, setCall, text, setText, arrow, setArrow, line, setLine, relationTypes }) => {
  const t=relationTypes.find(x=>x.id===type);
  return (
    <div style={{ background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:12,overflow:"hidden",marginBottom:14 }}>
      <div style={{ display:"flex",alignItems:"center",gap:7,padding:"9px 13px",background:C.bg,borderBottom:`0.5px solid ${C.border}` }}>
        <RelFace c={from} size={22}/>
        <span style={{ fontSize:12,color:C.sub,minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap" }}>{charName(from)}</span>
        <span style={{ fontSize:13,color:t?t.color:C.hint,flexShrink:0 }}>→</span>
        <span style={{ fontSize:12,color:C.sub,minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap" }}>{charName(to)}</span>
      </div>
      <div style={{ padding:"12px 13px 4px" }}>
        <Sel label="関係（線の色になります）" value={type} onChange={setType} options={relationTypes.map(x=>({value:x.id,label:x.name}))}/>
        <Inp label="この向きの気持ち・関係の言葉" value={text} onChange={setText} placeholder="例：頭が上がらない"/>
        <Inp label={`${charName(from)} は相手を何と呼ぶ`} value={call} onChange={setCall} placeholder="例：たろー"/>
        <Field label="この向きの線">
          <div style={{ display:"grid",gridTemplateColumns:"repeat(5,1fr)",gap:6,marginBottom:8 }}>
            {LINE_KINDS.map(([v,cap])=>(
              <button key={v} onClick={()=>setLine(v)} style={{ padding:"9px 3px",borderRadius:10,border:`1.5px solid ${line===v?C.accent:C.border}`,background:line===v?C.accent+"12":"transparent",cursor:"pointer",fontFamily:"inherit",display:"flex",flexDirection:"column",alignItems:"center",gap:4 }}>
                <LinePreview kind={v} color={line===v?C.accent:C.sub}/>
                <span style={{ fontSize:9.5,color:C.hint }}>{cap}</span>
              </button>
            ))}
          </div>
          <div style={{ display:"grid",gridTemplateColumns:"1fr 1fr",gap:6 }}>
            {[[true,"矢印を出す"],[false,"矢印なし"]].map(([v,cap])=>(
              <button key={String(v)} onClick={()=>setArrow(v)} style={{ padding:"9px 4px",borderRadius:10,border:`1.5px solid ${arrow===v?C.accent:C.border}`,background:arrow===v?C.accent+"12":"transparent",color:arrow===v?C.accent:C.sub,fontSize:12,cursor:"pointer",fontFamily:"inherit" }}>{v?"→ ":"— "}{cap}</button>
            ))}
          </div>
        </Field>
      </div>
    </div>
  );
};

const RelationEdit = ({ charId, otherId, data, onSave, onClose, onRemove }) => {
  const me = data.characters.find(c=>c.id===charId);
  const other = data.characters.find(c=>c.id===otherId);
  const ea = me ? me.relatedCharacters.find(r=>r.charId===otherId) : null;
  const eb = other ? other.relatedCharacters.find(r=>r.charId===charId) : null;
  const has=(e)=>!!(e&&(e.relTypeId||e.text||e.arrowOut));
  const fresh=!ea&&!eb; const t0=(data.relationTypes[0]&&data.relationTypes[0].id)||"";
  const [aType,setAType]=useState((ea&&ea.relTypeId)||(fresh?t0:""));
  const [bType,setBType]=useState((eb&&eb.relTypeId)||(fresh?t0:""));
  const [aCall,setACall]=useState((ea&&ea.callName)||(eb&&eb.calledName)||"");
  const [bCall,setBCall]=useState((eb&&eb.callName)||(ea&&ea.calledName)||"");
  const [aText,setAText]=useState((ea&&ea.text)||"");
  const [bText,setBText]=useState((eb&&eb.text)||"");
  const [aLine,setALine]=useState((ea&&ea.lineStyle)||"solid");
  const [bLine,setBLine]=useState((eb&&eb.lineStyle)||"solid");
  const [aArrow,setAArrow]=useState(fresh?true:(ea&&ea.arrowOut!==undefined?!!ea.arrowOut:has(ea)));
  const [bArrow,setBArrow]=useState(fresh?true:(eb&&eb.arrowOut!==undefined?!!eb.arrowOut:has(eb)));
  const [detail,setDetail]=useState(false);
  if(!me||!other) return null;
  const onA=!!(aType||aText||aArrow), onB=!!(bType||bText||bArrow);
  const mode = onA&&onB ? "both" : onB ? "ba" : onA ? "ab" : "";
  const firstType = (data.relationTypes[0]&&data.relationTypes[0].id)||"";
  // 向き：片方だけ（片想いなど）／両方（両想いなど）
  const setMode=(m)=>{
    if(m==="ab"){ if(!aType) setAType(bType||firstType); if(!aText&&bText&&!onA) setAText(bText); setAArrow(true); setBType(""); setBText(""); setBArrow(false); }
    if(m==="ba"){ if(!bType) setBType(aType||firstType); if(!bText&&aText&&!onB) setBText(aText); setBArrow(true); setAType(""); setAText(""); setAArrow(false); }
    if(m==="both"){ const t=aType||bType||firstType; if(!aType) setAType(t); if(!bType) setBType(t); setAArrow(true); setBArrow(true); }
  };
  // ワンタップで向きを逆にする（呼び方は人についているので、そのまま）
  const swap=()=>{ setAType(bType); setBType(aType); setAText(bText); setBText(aText); setAArrow(bArrow); setBArrow(aArrow); setALine(bLine); setBLine(aLine); };
  const sameType = !(onA&&onB) || aType===bType;
  const simpleType = onA ? aType : bType;
  const setSimpleType=(v)=>{ if(onA||!onB) setAType(v); if(onB) setBType(v); if(!onA&&!onB){ setAArrow(true); } };
  const save=()=>onSave(charId,otherId,
    { charId:otherId, relTypeId:aType, callName:aCall, calledName:bCall, text:aText, arrowOut:aArrow, lineStyle:aLine, direction:"both" },
    { charId:charId,  relTypeId:bType, callName:bCall, calledName:aCall, text:bText, arrowOut:bArrow, lineStyle:bLine, direction:"both" });
  const nm=(c)=>{ const s=charName(c); return s.length>7?s.slice(0,7)+"…":s; };
  const modeBtn=(m,label)=>(
    <button key={m} onClick={()=>setMode(m)} style={{ flex:1,padding:"10px 4px",borderRadius:10,border:`1.5px solid ${mode===m?C.accent:C.border}`,background:mode===m?C.accent+"14":"transparent",color:mode===m?C.text:C.sub,fontSize:12,cursor:"pointer",fontFamily:"inherit",lineHeight:1.4 }}>{label}</button>
  );
  const typeColor=(id)=>{ const t=data.relationTypes.find(x=>x.id===id); return t?t.color:C.hint; };
  const arrowGlyph = mode==="both"?"⇄":mode==="ba"?"←":mode==="ab"?"→":"―";
  return (
    <Modal title="関係を編集" onClose={onClose} footer={<>{(ea||eb)&&<Btn variant="danger" icon="trash" small onClick={onRemove}>関係を解除</Btn>}<div style={{ flex:1 }}/><Btn variant="primary" icon="save" onClick={save}>保存</Btn></>}>
      <div style={{ display:"flex",alignItems:"center",justifyContent:"center",gap:10,padding:"4px 2px 6px" }}>
        <div style={{ textAlign:"center",width:90 }}><RelFace c={me}/><div style={{ fontSize:11,color:C.sub,marginTop:5 }}>{nm(me)}</div></div>
        <div style={{ display:"flex",flexDirection:"column",alignItems:"center",gap:4,paddingBottom:14 }}>
          <div style={{ fontSize:24,color:typeColor(simpleType),lineHeight:1 }}>{arrowGlyph}</div>
          {(mode==="ab"||mode==="ba")&&<button onClick={swap} style={{ display:"flex",alignItems:"center",gap:3,background:"none",border:`0.5px solid ${C.border}`,borderRadius:12,cursor:"pointer",padding:"3px 9px",fontSize:10.5,color:C.sub,fontFamily:"inherit" }}>⇄ 逆にする</button>}
        </div>
        <div style={{ textAlign:"center",width:90 }}><RelFace c={other}/><div style={{ fontSize:11,color:C.sub,marginTop:5 }}>{nm(other)}</div></div>
      </div>
      <Field label="向き">
        <div style={{ display:"flex",gap:6 }}>
          {modeBtn("ab",<>{nm(me)}<br/>→ {nm(other)}</>)}
          {modeBtn("both",<>おたがい<br/>⇄</>)}
          {modeBtn("ba",<>{nm(other)}<br/>→ {nm(me)}</>)}
        </div>
        <div style={{ fontSize:10.5,color:C.hint,marginTop:6,lineHeight:1.7 }}>片想いや「一方的に慕っている」は片方の向き、両想いや友人同士は「おたがい」。</div>
      </Field>
      {sameType
        ? <Sel label="関係の種類（線の色になります）" value={simpleType} onChange={setSimpleType} options={data.relationTypes.map(x=>({value:x.id,label:x.name}))}/>
        : <div style={{ fontSize:11.5,color:C.sub,background:C.tag,borderRadius:10,padding:"9px 11px",marginBottom:14,lineHeight:1.7 }}>向きごとに違う種類になっています。「くわしく設定」で変えられます。</div>}
      {(mode==="ab"||mode==="both")&&<Inp label={`${nm(me)} → ${nm(other)} のひとこと`} value={aText} onChange={setAText} placeholder="例：頭が上がらない"/>}
      {(mode==="ba"||mode==="both")&&<Inp label={`${nm(other)} → ${nm(me)} のひとこと`} value={bText} onChange={setBText} placeholder="例：放っておけない"/>}
      <button onClick={()=>setDetail(v=>!v)} style={{ display:"flex",alignItems:"center",gap:5,background:"none",border:"none",padding:"4px 0 12px",cursor:"pointer",color:C.accent,fontSize:12.5,fontFamily:"inherit" }}><Ico n={detail?"chevU":"chevD"} s={14} c={C.accent}/>くわしく設定（呼び方・線の形・向きごとの種類）</button>
      {detail&&<>
        <RelSide from={me} to={other} type={aType} setType={setAType} call={aCall} setCall={setACall} text={aText} setText={setAText} arrow={aArrow} setArrow={setAArrow} line={aLine} setLine={setALine} relationTypes={data.relationTypes}/>
        <RelSide from={other} to={me} type={bType} setType={setBType} call={bCall} setCall={setBCall} text={bText} setText={setBText} arrow={bArrow} setArrow={setBArrow} line={bLine} setLine={setBLine} relationTypes={data.relationTypes}/>
      </>}
    </Modal>
  );
};

// ===================== RELATIONSHIP GRAPH =====================
// つながっている人を近くに、つながっていない人は離して置く（はじめの自動配置）
const graphAutoLayout = (ids, pairs, S) => {
  const pos={}; const M=50;
  const deg={}; pairs.forEach(([a,b])=>{ deg[a]=(deg[a]||0)+1; deg[b]=(deg[b]||0)+1; });
  const con=ids.filter(id=>deg[id]), iso=ids.filter(id=>!deg[id]);
  // つながりのある人：ばね（つながりは引き合い、全員は少しずつ離れる）で並べる
  const k=95, n=con.length;
  con.forEach((id,i)=>{ const a=2*Math.PI*i/Math.max(1,n); const r=k*Math.sqrt(n)*0.6; pos[id]={ x:r*Math.cos(a), y:r*Math.sin(a) }; });
  for(let it=0; it<450&&n>1; it++){
    const temp=k*2*(1-it/450)+2;
    const d={}; con.forEach(id=>d[id]={x:0,y:0});
    for(let i=0;i<n;i++) for(let j=i+1;j<n;j++){
      const p=pos[con[i]], q=pos[con[j]]; let dx=p.x-q.x, dy=p.y-q.y; let dist=Math.sqrt(dx*dx+dy*dy);
      if(dist<0.01){ dx=((i*7+j*3)%5)-2||1; dy=((i*3+j*5)%5)-2||1; dist=1; }
      if(dist>k*6) continue;
      const f=k*k/dist; d[con[i]].x+=dx/dist*f; d[con[i]].y+=dy/dist*f; d[con[j]].x-=dx/dist*f; d[con[j]].y-=dy/dist*f;
    }
    pairs.forEach(([a,b])=>{ const p=pos[a], q=pos[b]; if(!p||!q) return; const dx=p.x-q.x, dy=p.y-q.y; const dist=Math.sqrt(dx*dx+dy*dy)||0.01; const f=dist*dist/k; d[a].x-=dx/dist*f; d[a].y-=dy/dist*f; d[b].x+=dx/dist*f; d[b].y+=dy/dist*f; });
    con.forEach(id=>{ const p=pos[id]; d[id].x-=p.x*0.08; d[id].y-=p.y*0.08;
      const dl=Math.sqrt(d[id].x*d[id].x+d[id].y*d[id].y)||1; const m=Math.min(dl,temp); p.x+=d[id].x/dl*m; p.y+=d[id].y/dl*m; });
  }
  // 横幅 S に収まるように、つながりのある人のまとまりを縮める（広げはしない）
  let bottom=M;
  if(n){
    const xs=con.map(i=>pos[i].x), ys=con.map(i=>pos[i].y);
    const x0=Math.min(...xs), x1=Math.max(...xs), y0=Math.min(...ys), y1=Math.max(...ys);
    const sc=Math.min(1,(S-2*M)/Math.max(1,x1-x0),(S-2*M)/Math.max(1,y1-y0));
    const ox=(S-(x1-x0)*sc)/2;
    con.forEach(id=>{ pos[id]={ x:ox+(pos[id].x-x0)*sc, y:M+(pos[id].y-y0)*sc }; });
    bottom=M+(y1-y0)*sc+90;
  }
  // つながりのない人：下にまとめて並べる
  const cols=Math.max(1,Math.floor((S-2*M)/96)+1);
  iso.forEach((id,i)=>{ const r=Math.floor(i/cols), c=i%cols; const inRow=Math.min(cols,iso.length-r*cols); const w=(inRow-1)*96; pos[id]={ x:S/2-w/2+c*96, y:bottom+r*90 }; });
  return pos;
};

const RelationGraph = ({ data, onOpenChar, onEditRel, onMoveNodes, onResetNodes }) => {
  const [selectedId,setSelectedId]=useState(null);
  const [groupFilter,setGroupFilter]=useState("");
  const [drafts,setDrafts]=useState({});          // 指を離すまでの仮位置
  const [view,setView]=useState(null);            // 拡大率と位置 {k,tx,ty}
  const [addOpen,setAddOpen]=useState(false);
  const [addA,setAddA]=useState(""); const [addB,setAddB]=useState("");
  const svgRef=useRef(null); const boxRef=useRef(null);
  const ptrs=useRef(new Map()); const gest=useRef(null);
  const chars=groupFilter?data.characters.filter(c=>c.relatedGroups.some(r=>r.groupId===groupFilter)):data.characters;
  const n=chars.length;
  const S=Math.round(Math.max(460,Math.min(2000,150*Math.sqrt(n)+160)));   // 人数に合わせて広げる
  const nodeR=20;
  const boxH=Math.round(Math.max(340,Math.min(window.innerHeight*0.6,640)));

  // 双方向を別々に持つ：A側の関係とB側の関係をひとつの線にまとめる
  const relOf=(aId,bId)=>{ const a=data.characters.find(c=>c.id===aId); return a?a.relatedCharacters.find(r=>r.charId===bId):null; };
  const idSet=new Set(chars.map(c=>c.id));
  const edges=[]; const seen=new Set();
  chars.forEach(c=>{ c.relatedCharacters.forEach(rel=>{
    if(!idSet.has(rel.charId)) return;
    const key=[c.id,rel.charId].sort().join("|"); if(seen.has(key)) return; seen.add(key);
    const [aId,bId]=key.split("|");
    const ra=relOf(aId,bId), rb=relOf(bId,aId);
    const tA=data.relationTypes.find(t=>t.id===(ra&&ra.relTypeId));
    const tB=data.relationTypes.find(t=>t.id===(rb&&rb.relTypeId));
    const textA=(ra&&ra.text)||"", textB=(rb&&rb.text)||"";
    const hasA=!!(tA||textA||(ra&&ra.arrowOut));
    const hasB=!!(tB||textB||(rb&&rb.arrowOut));
    edges.push({ a:aId,b:bId,tA,tB,textA,textB,hasA,hasB,
      outA: ra&&ra.arrowOut!==undefined ? !!ra.arrowOut : !!tA,
      outB: rb&&rb.arrowOut!==undefined ? !!rb.arrowOut : !!tB,
      lineA:(ra&&ra.lineStyle)||"solid", lineB:(rb&&rb.lineStyle)||"solid" });
  }); });

  const ids=chars.map(c=>c.id);
  const auto=useMemo(()=>graphAutoLayout(ids,edges.map(e=>[e.a,e.b]),S),[ids.join(","),edges.map(e=>e.a+e.b).join(","),S]);
  const saved=data.graphPositions||{};
  const pos={};
  chars.forEach(c=>{ const d=drafts[c.id]||saved[c.id]; pos[c.id]=d?{x:d.x*S,y:d.y*S}:auto[c.id]; });

  // 画面に全体が収まる大きさ
  const fit=()=>{ const el=boxRef.current; if(!el) return; const W=el.clientWidth, H=el.clientHeight;
    const xs=ids.map(i=>pos[i].x), ys=ids.map(i=>pos[i].y);
    const x0=Math.min(...xs)-nodeR-30, x1=Math.max(...xs)+nodeR+30, y0=Math.min(...ys)-nodeR-20, y1=Math.max(...ys)+nodeR+40;
    const k=Math.max(0.2,Math.min(1.1,Math.min(W/(x1-x0),H/(y1-y0))));
    setView({ k, tx:(W-(x1+x0)*k)/2, ty:(H-(y1+y0)*k)/2 }); };
  useEffect(()=>{ if(n>=2) fit(); },[n,groupFilter,S]);
  const V=view||{k:1,tx:0,ty:0};
  const zoomAt=(f,sx,sy)=>setView(v=>{ const cur=v||V; const k=Math.max(0.2,Math.min(3,cur.k*f)); const wx=(sx-cur.tx)/cur.k, wy=(sy-cur.ty)/cur.k; return { k, tx:sx-wx*k, ty:sy-wy*k }; });
  const zoomCenter=(f)=>{ const el=boxRef.current; if(el) zoomAt(f,el.clientWidth/2,el.clientHeight/2); };
  useEffect(()=>{ const el=boxRef.current; if(!el) return;
    const wh=(e)=>{ if(!e.ctrlKey&&!e.metaKey) return; e.preventDefault(); const r=el.getBoundingClientRect(); zoomAt(e.deltaY<0?1.1:0.9,e.clientX-r.left,e.clientY-r.top); };
    el.addEventListener("wheel",wh,{passive:false}); return ()=>el.removeEventListener("wheel",wh); });

  const local=(e)=>{ const r=svgRef.current.getBoundingClientRect(); return { x:e.clientX-r.left, y:e.clientY-r.top }; };
  const toWorld=(p)=>({ x:(p.x-V.tx)/V.k, y:(p.y-V.ty)/V.k });
  const clampW=(v)=>Math.max(nodeR+4,Math.min(S*3,v));
  const onDown=(e,nodeId)=>{
    e.stopPropagation(); try { svgRef.current.setPointerCapture(e.pointerId); } catch(_){}
    const p=local(e); ptrs.current.set(e.pointerId,p);
    if(ptrs.current.size===2){ const [a,b]=[...ptrs.current.values()]; gest.current={ type:"pinch", d:Math.hypot(a.x-b.x,a.y-b.y), k:V.k, mid:{x:(a.x+b.x)/2,y:(a.y+b.y)/2}, tx:V.tx, ty:V.ty }; return; }
    gest.current= nodeId ? { type:"node", id:nodeId, start:p, moved:false } : { type:"pan", start:p, tx:V.tx, ty:V.ty, moved:false };
  };
  const onMove=(e)=>{
    if(!ptrs.current.has(e.pointerId)) return;
    const p=local(e); ptrs.current.set(e.pointerId,p); const g=gest.current; if(!g) return;
    if(g.type==="pinch"&&ptrs.current.size>=2){ const [a,b]=[...ptrs.current.values()]; const d=Math.hypot(a.x-b.x,a.y-b.y); const k=Math.max(0.2,Math.min(3,g.k*d/g.d)); const mid={x:(a.x+b.x)/2,y:(a.y+b.y)/2}; const wx=(g.mid.x-g.tx)/g.k, wy=(g.mid.y-g.ty)/g.k; setView({ k, tx:mid.x-wx*k, ty:mid.y-wy*k }); return; }
    const far=Math.hypot(p.x-g.start.x,p.y-g.start.y)>5; if(far) g.moved=true; if(!g.moved) return;
    if(g.type==="pan") setView({ k:V.k, tx:g.tx+(p.x-g.start.x), ty:g.ty+(p.y-g.start.y) });
    if(g.type==="node"){ const w=toWorld(p); setDrafts(prev=>({...prev,[g.id]:{x:clampW(w.x)/S,y:clampW(w.y)/S}})); }
  };
  const onUp=(e)=>{
    ptrs.current.delete(e.pointerId); const g=gest.current;
    if(ptrs.current.size>0){ if(g&&g.type==="pinch"){ const [p]=[...ptrs.current.values()]; gest.current={ type:"pan", start:p, tx:V.tx, ty:V.ty, moved:true }; } return; }
    gest.current=null; if(!g) return;
    if(g.type==="node"){ if(g.moved){ setDrafts(prev=>{ const q=prev[g.id]; if(q&&onMoveNodes) onMoveNodes({[g.id]:q}); const nn={...prev}; delete nn[g.id]; return nn; }); } else setSelectedId(s=>s===g.id?null:g.id); }
    if(g.type==="pan"&&!g.moved) setSelectedId(null);
  };

  const isDim=(id)=>selectedId&&id!==selectedId&&!edges.some(e=>(e.a===selectedId&&e.b===id)||(e.b===selectedId&&e.a===id));
  const edgeActive=(e)=>!selectedId||e.a===selectedId||e.b===selectedId;
  const selChar=selectedId?data.characters.find(c=>c.id===selectedId):null;
  const moved=Object.keys(saved).length>0;
  const showLabels=!!selectedId||n<=12||V.k>=0.9;     // 人が多いときは、選んだ人の線だけ文字を出す
  const fz=(px)=>px/Math.max(V.k,0.7);                  // 縮小しても文字が小さくなりすぎないように

  const Label=({x,y,color,name,text})=>{
    if(!name&&!text) return null;
    const f=fz(10); const w=name?name.length*f*1.05+f*1.3:0; const h=f*1.75;
    return (<g>
      {name&&<><rect x={x-w/2} y={y-h/2} width={w} height={h} rx={h/2} fill={C.surface} stroke={color} strokeWidth="0.8"/>
        <text x={x} y={y+f*0.05} textAnchor="middle" dominantBaseline="middle" fontSize={f} fill={color} fontWeight="600">{name}</text></>}
      {text&&<text x={x} y={y+(name?h*0.95:0)} textAnchor="middle" dominantBaseline="middle" fontSize={f*0.92} fill={C.sub} style={{ paintOrder:"stroke",stroke:C.surface,strokeWidth:3 }}>{text}</text>}
    </g>);
  };
  const ctlBtn=(ic,label,fn)=>(<button key={label} onClick={fn} aria-label={label} title={label} style={{ width:36,height:36,borderRadius:18,border:`0.5px solid ${C.border}`,background:C.surface,boxShadow:"0 2px 8px rgba(0,0,0,0.12)",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",padding:0 }}><Ico n={ic} s={16} c={C.sub}/></button>);

  return (
    <div style={{ flex:1,overflowY:"auto",padding:12 }}>
      <div style={{ display:"flex",alignItems:"center",gap:6,marginBottom:10,flexWrap:"wrap" }}>
        <span style={{ fontFamily:C.display,fontSize:15,color:C.text,marginRight:"auto" }}>相関図</span>
        <select value={groupFilter} onChange={e=>{setGroupFilter(e.target.value);setSelectedId(null);}} style={{ ...IS(),width:"auto",maxWidth:140,padding:"6px 10px",fontSize:12.5 }}>
          <option value="">すべての人物</option>
          {data.groups.map(g=><option key={g.id} value={g.id}>{g.name||"（無名）"}</option>)}
        </select>
        {n>=2&&<Btn small variant="primary" icon="plus" onClick={()=>{ setAddA(selectedId||""); setAddB(""); setAddOpen(true); }}>関係</Btn>}
      </div>
      {n<2?<div style={{ textAlign:"center",padding:"50px 20px",color:C.hint,fontSize:13 }}>人物を2人以上登録すると<br/>相関図が表示されます</div>:<>
      <div ref={boxRef} style={{ position:"relative",height:boxH,background:C.surface,borderRadius:14,border:`0.5px solid ${C.border}`,marginBottom:8,overflow:"hidden" }}>
        <svg ref={svgRef} width="100%" height="100%" style={{ display:"block",touchAction:"none",userSelect:"none",WebkitUserSelect:"none" }}
          onPointerDown={e=>onDown(e,null)} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}>
          <defs>
            {data.relationTypes.map(t=>(<marker key={t.id} id={`ah_${t.id}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" fill={t.color}/></marker>))}
            <marker id="ah_plain" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" fill={C.hint}/></marker>
          </defs>
          <g transform={`translate(${V.tx} ${V.ty}) scale(${V.k})`}>
          {edges.map((e,i)=>{ const pa=pos[e.a],pb=pos[e.b]; const act=edgeActive(e);
            const dx=pb.x-pa.x, dy=pb.y-pa.y, len=Math.sqrt(dx*dx+dy*dy)||1, ux=dx/len, uy=dy/len;
            const nx=-uy, ny=ux;
            const sides=[];
            if(e.hasA) sides.push({ from:pa,to:pb,type:e.tA,text:e.textA,arrow:e.outA,line:e.lineA,sign:1 });
            if(e.hasB) sides.push({ from:pb,to:pa,type:e.tB,text:e.textB,arrow:e.outB,line:e.lineB,sign:-1 });
            const off = sides.length>1 ? 4 : 0;
            const sw  = (act&&selectedId?2.2:1.5)/Math.max(V.k,0.8);
            const sameType = !!(e.tA&&e.tB&&e.tA.id===e.tB.id);
            const baseMid = { x:(pa.x+pb.x)/2, y:(pa.y+pb.y)/2 };
            return (<g key={i} opacity={act?(selectedId?1:0.75):0.08}>
              {sides.length===0&&<line x1={pa.x+ux*(nodeR+3)} y1={pa.y+uy*(nodeR+3)} x2={pb.x-ux*(nodeR+3)} y2={pb.y-uy*(nodeR+3)} stroke={C.border} strokeWidth={sw}/>}
              {sides.map((sd,k)=>{
                const ox=nx*off*sd.sign, oy=ny*off*sd.sign;
                const fx=sd.from.x+ox, fy=sd.from.y+oy, tx=sd.to.x+ox, ty=sd.to.y+oy;
                const ddx=tx-fx, ddy=ty-fy, dl=Math.sqrt(ddx*ddx+ddy*ddy)||1, dux=ddx/dl, duy=ddy/dl;
                const x1=fx+dux*(nodeR+3), y1=fy+duy*(nodeR+3), x2=tx-dux*(nodeR+4), y2=ty-duy*(nodeR+4);
                const col=sd.type?sd.type.color:C.hint;
                const mid={x:(x1+x2)/2,y:(y1+y2)/2};
                const mk=sd.type?`ah_${sd.type.id}`:"ah_plain";
                const glyph = sd.line==="heart"||sd.line==="cross";
                // ラベルは線の真ん中から、向きごとに少し前後へずらして重ならないようにする
                const lp = sameType ? null : { x:mid.x+(sides.length>1?dux*fz(16)*sd.sign*0:0)+nx*fz(11)*sd.sign*(sides.length>1?1:0), y:mid.y+ny*fz(11)*sd.sign*(sides.length>1?1:0)+(glyph?fz(14):0) };
                return (<g key={k}>
                  {sd.line==="double"
                    ? <><line x1={x1+nx*1.6} y1={y1+ny*1.6} x2={x2+nx*1.6} y2={y2+ny*1.6} stroke={col} strokeWidth={sw}/>
                        <line x1={x1-nx*1.6} y1={y1-ny*1.6} x2={x2-nx*1.6} y2={y2-ny*1.6} stroke={col} strokeWidth={sw} markerEnd={sd.arrow?`url(#${mk})`:undefined}/></>
                    : <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={col} strokeWidth={sw} strokeDasharray={sd.line==="dashed"?"6 4":undefined} markerEnd={sd.arrow?`url(#${mk})`:undefined}/>}
                  {glyph&&<>
                    <circle cx={mid.x} cy={mid.y} r={fz(7.5)} fill={C.surface} stroke={col} strokeWidth="0.7"/>
                    <text x={mid.x} y={mid.y+0.5} textAnchor="middle" dominantBaseline="middle" fontSize={fz(9)} fill={col}>{sd.line==="heart"?"♥":"✕"}</text>
                  </>}
                  {act&&showLabels&&lp&&<Label x={lp.x} y={lp.y} color={col} name={sd.type?sd.type.name:""} text={selectedId?sd.text:""}/>}
                  {act&&selectedId&&sameType&&sd.text&&<text x={mid.x+nx*fz(15)*sd.sign} y={mid.y+ny*fz(15)*sd.sign} textAnchor="middle" dominantBaseline="middle" fontSize={fz(9.5)} fill={C.sub} style={{ paintOrder:"stroke",stroke:C.surface,strokeWidth:3 }}>{sd.text}</text>}
                </g>);
              })}
              {act&&showLabels&&sameType&&<Label x={baseMid.x} y={baseMid.y} color={e.tA.color} name={e.tA.name} text=""/>}
            </g>); })}
          {chars.map(c=>{ const p=pos[c.id]; const dim=isDim(c.id); const sel=c.id===selectedId; const f=fz(11); return (
            <g key={c.id} style={{ cursor:"grab" }} opacity={dim?0.18:1} onPointerDown={e=>onDown(e,c.id)}>
              <circle cx={p.x} cy={p.y} r={nodeR+10} fill="transparent"/>
              {sel&&<circle cx={p.x} cy={p.y} r={nodeR+4} fill="none" stroke={C.accent} strokeWidth="2.2"/>}
              <circle cx={p.x} cy={p.y} r={nodeR} fill={(c.imageColor||"#8EA3C3")}/>
              {c.image
                ? <SvgImage href={c.image} x={p.x-nodeR} y={p.y-nodeR} width={nodeR*2} height={nodeR*2} clipPath={`circle(${nodeR}px at ${nodeR}px ${nodeR}px)`} preserveAspectRatio="xMidYMid slice"/>
                : <text x={p.x} y={p.y+1} textAnchor="middle" dominantBaseline="middle" fontSize={nodeR*0.8} fill="#fff" fontWeight="700" style={{ pointerEvents:"none" }}>{charInitial(c)}</text>}
              <text x={p.x} y={p.y+nodeR+f*1.1} textAnchor="middle" fontSize={f} fill={C.text} fontWeight={sel?"700":"500"} style={{ paintOrder:"stroke",stroke:C.surface,strokeWidth:f*0.35,pointerEvents:"none" }}>{charName(c).length>8?charName(c).slice(0,8)+"…":charName(c)}</text>
            </g>
          ); })}
          </g>
        </svg>
        <div style={{ position:"absolute",right:10,bottom:10,display:"flex",flexDirection:"column",gap:6 }}>
          {ctlBtn("plus","拡大",()=>zoomCenter(1.25))}
          {ctlBtn("minus","縮小",()=>zoomCenter(0.8))}
          {ctlBtn("expand","全体を表示",fit)}
        </div>
        {moved&&<button onClick={()=>{ onResetNodes&&onResetNodes(); setTimeout(fit,50); }} style={{ position:"absolute",left:10,bottom:10,padding:"7px 11px",borderRadius:16,border:`0.5px solid ${C.border}`,background:C.surface,color:C.sub,fontSize:11.5,cursor:"pointer",fontFamily:"inherit",boxShadow:"0 2px 8px rgba(0,0,0,0.1)" }}>自動で並べ直す</button>}
      </div>
      <div style={{ textAlign:"center",fontSize:10.5,color:C.hint,padding:"0 0 10px",lineHeight:1.7 }}>人物をドラッグで移動・背景をドラッグで画面を動かす・2本指で拡大縮小<br/>人物をタップすると、その人の関係だけが見られます</div>
      {selChar&&(
        <div style={{ background:C.surface,borderRadius:14,border:`0.5px solid ${C.border}`,padding:"12px 14px" }}>
          <div style={{ display:"flex",alignItems:"center",gap:8,marginBottom:10 }}>
            {selChar.image?<SImg src={selChar.image} style={{ width:32,height:32,borderRadius:"50%",objectFit:"cover" }}/>:<div style={{ width:32,height:32,borderRadius:"50%",background:(selChar.imageColor||"#ccc")+"30",display:"flex",alignItems:"center",justifyContent:"center" }}><Ico n="person" s={16} c={selChar.imageColor||C.hint}/></div>}
            <span style={{ fontFamily:C.display,fontSize:15,color:C.text }}>{charName(selChar)}</span>
            <div style={{ marginLeft:"auto" }}><Btn small icon="person" onClick={()=>onOpenChar&&onOpenChar(selChar)}>ページ</Btn></div>
          </div>
          {selChar.relatedCharacters.length===0?<div style={{ fontSize:12,color:C.hint,padding:"6px 0" }}>関係がまだありません</div>:
            selChar.relatedCharacters.map(rel=>{ const other=data.characters.find(c=>c.id===rel.charId); if(!other) return null;
              const tA=data.relationTypes.find(t=>t.id===rel.relTypeId);
              const back=other.relatedCharacters.find(r=>r.charId===selChar.id);
              const tB=data.relationTypes.find(t=>t.id===(back&&back.relTypeId));
              return (
              <div key={rel.charId} style={{ display:"flex",alignItems:"center",gap:9,padding:"9px 0",borderBottom:`0.5px solid ${C.borderL}` }}>
                <div style={{ width:30,height:30,borderRadius:"50%",overflow:"hidden",flexShrink:0,background:(other.imageColor||"#ccc")+"26",display:"flex",alignItems:"center",justifyContent:"center" }}>
                  {other.image?<SImg src={other.image} style={{ width:"100%",height:"100%",objectFit:"cover" }}/>:<span style={{ fontFamily:C.display,fontSize:13,color:other.imageColor||C.hint }}>{charInitial(other)}</span>}
                </div>
                <div style={{ minWidth:0,flex:1 }}>
                  <div style={{ fontSize:13.5,color:C.text,marginBottom:3 }}>{charName(other)}</div>
                  <div style={{ display:"flex",flexWrap:"wrap",gap:4,alignItems:"center" }}>
                    <span style={{ fontSize:10,color:C.hint }}>→</span>{(rel.text||tA)?<Tag label={rel.text||tA.name} color={tA?tA.color:null}/>:<span style={{ fontSize:10.5,color:C.hint }}>なし</span>}
                    <span style={{ fontSize:10,color:C.hint,marginLeft:4 }}>←</span>{((back&&back.text)||tB)?<Tag label={(back&&back.text)||tB.name} color={tB?tB.color:null}/>:<span style={{ fontSize:10.5,color:C.hint }}>なし</span>}
                  </div>
                  {(rel.callName||rel.calledName)&&<div style={{ fontSize:11,color:C.sub,lineHeight:1.6,marginTop:3 }}>{rel.callName&&<span>「{rel.callName}」と呼ぶ</span>}{rel.callName&&rel.calledName&&<span style={{ color:C.hint }}> ／ </span>}{rel.calledName&&<span>「{rel.calledName}」と呼ばれる</span>}</div>}
                </div>
                <div style={{ display:"flex",alignItems:"center",gap:2,flexShrink:0 }}>
                  <button onClick={()=>onEditRel&&onEditRel(selChar.id,other.id)} aria-label="編集" style={{ border:"none",background:"transparent",cursor:"pointer",padding:6,display:"flex" }}><Ico n="edit" s={15} c={C.sub}/></button>
                  <button onClick={()=>setSelectedId(other.id)} aria-label="この人を見る" style={{ border:"none",background:"transparent",cursor:"pointer",padding:6,display:"flex" }}><Ico n="chevR" s={15} c={C.hint}/></button>
                </div>
              </div>
            ); })}
          <div style={{ paddingTop:10 }}>
            <AdditiveLinker available={data.characters.filter(c=>c.id!==selChar.id&&!selChar.relatedCharacters.some(r=>r.charId===c.id))} onAdd={id=>onEditRel&&onEditRel(selChar.id,id)} getLabel={charName} getColor={c=>c.imageColor} placeholder="この人物に関係を追加"/>
          </div>
        </div>
      )}
      {addOpen&&(
        <Modal compact title="関係を追加" onClose={()=>setAddOpen(false)} footer={<><Btn small variant="ghost" onClick={()=>setAddOpen(false)}>やめる</Btn><div style={{ flex:1 }}/><Btn small variant="primary" onClick={()=>{ if(addA&&addB&&addA!==addB){ setAddOpen(false); onEditRel&&onEditRel(addA,addB); } }}>次へ</Btn></>}>
          <Sel label="ひとり目" value={addA} onChange={setAddA} options={data.characters.map(c=>({value:c.id,label:charName(c)}))}/>
          <Sel label="ふたり目" value={addB} onChange={setAddB} options={data.characters.filter(c=>c.id!==addA).map(c=>({value:c.id,label:charName(c)}))}/>
          <div style={{ fontSize:11,color:C.hint,lineHeight:1.7 }}>すでに関係がある2人を選ぶと、その関係を編集できます。</div>
        </Modal>
      )}
      </>}
    </div>
  );
};

// ===================== GLOBAL SEARCH =====================
const SearchScreen = ({ data, onClose, onOpenItem }) => {
  const isDesktop=useIsDesktop();
  const [q,setQ]=useState("");
  const query=q.trim();
  const snip=(text,kw)=>{ if(!text) return ""; const i=text.indexOf(kw); if(i<0) return text.slice(0,40); const s=Math.max(0,i-20); return (s>0?"…":"")+text.slice(s,i+kw.length+20)+(i+kw.length+20<text.length?"…":""); };
  const results=[];
  if(query){
    const hit=(v)=>v&&String(v).includes(query);
    data.characters.forEach(c=>{ const fields=[["名前",charName(c)],["ふりがな",charFuri(c)],["備考",c.notes]]; const f=fields.find(([_,v])=>hit(v)); const pf=c.parameters.map(e=>{const def=data.parameters.find(x=>x.id===e.paramId);return def?{def,text:paramDisplay(def,e)}:null;}).find(x=>x&&hit(x.text)); if(f||pf){ const label=f?f[0]:(pf.def.name||"自由項目"); const text=f?f[1]:pf.text; results.push({type:"character",kind:"人物",icon:"person",color:"#E8916E",id:c.id,title:charName(c),label,snippet:snip(String(text),query),item:c}); } });
    data.groups.forEach(g=>{ const f=[["集団名",g.name],["説明",g.description],["備考",g.notes]].find(([_,v])=>hit(v)); if(f) results.push({type:"group",kind:"集団",icon:"group",color:"#D9618A",id:g.id,title:g.name||"（無名）",label:f[0],snippet:snip(String(f[1]),query),item:g}); });
    data.locations.forEach(l=>{ const f=[["場所名",l.name],["説明",l.description],["備考",l.notes]].find(([_,v])=>hit(v)); if(f) results.push({type:"location",kind:"場所",icon:"pin",color:"#4CAF82",id:l.id,title:l.name||"（無名）",label:f[0],snippet:snip(String(f[1]),query),item:l}); });
    data.scenes.forEach(s=>{ const f=[["タイトル",s.title],["脚本",s.script],["備考",s.notes]].find(([_,v])=>hit(v)); if(f) results.push({type:"scene",kind:"シーン",icon:"scene",color:"#5B9BD5",id:s.id,title:s.title||"（無題）",label:f[0],snippet:snip(String(f[1]),query),item:s}); });
    (data.events||[]).forEach(e=>{ const f=[["出来事",e.title],["メモ",e.notes]].find(([_,v])=>hit(v)); if(f) results.push({type:"event",kind:"出来事",icon:"calendar",color:e.color||"#C0392B",id:e.id,title:e.title||"（無題の出来事）",label:f[0],snippet:snip(String(f[1]),query),item:e}); });
    data.chapters.forEach(c=>{ const f=[["章タイトル",c.title],["備考",c.notes]].find(([_,v])=>hit(v)); if(f) results.push({type:"chapter",kind:"章",icon:"book",color:"#9B7DD4",id:c.id,title:c.title||"（無題）",label:f[0],snippet:snip(String(f[1]),query),item:c}); });
    data.terms.forEach(t=>{ const f=[["用語名",t.name],["説明",t.description],["備考",t.notes]].find(([_,v])=>hit(v)); if(f) results.push({type:"term",kind:"用語",icon:"term",color:"#C0392B",id:t.id,title:t.name||"（無名）",label:f[0],snippet:snip(String(f[1]),query),item:t}); });
  }
  const grouped={};
  results.forEach(r=>{ if(!grouped[r.kind]) grouped[r.kind]=[]; grouped[r.kind].push(r); });
  const Hi=({text})=>{ if(!query||!text.includes(query)) return <span>{text}</span>; const parts=text.split(query); return <span>{parts.map((p,i)=>(<React.Fragment key={i}>{p}{i<parts.length-1?<mark style={{ background:C.accent+"40",color:C.text,padding:"0 1px",borderRadius:2 }}>{query}</mark>:null}</React.Fragment>))}</span>; };
  return (
    <div style={{ position:"fixed",inset:0,paddingTop:"env(safe-area-inset-top, 0px)",zIndex:1500,background:C.bg,display:"flex",flexDirection:"column",maxWidth:isDesktop?780:480,margin:"0 auto",borderLeft:isDesktop?`0.5px solid ${C.border}`:"none",borderRight:isDesktop?`0.5px solid ${C.border}`:"none" }}>
      <div style={{ display:"flex",alignItems:"center",gap:8,padding:"12px 12px 10px",background:C.surface,borderBottom:`0.5px solid ${C.border}`,flexShrink:0 }}>
        <input autoFocus value={q} onChange={e=>setQ(e.target.value)} placeholder="人物・シーン・用語などを横断検索..." style={{ ...IS(),background:C.bg }}/>
        <button onClick={onClose} style={{ border:"none",background:"transparent",cursor:"pointer",padding:6,display:"flex",flexShrink:0 }}><Ico n="x" s={20} c={C.sub}/></button>
      </div>
      <div style={{ flex:1,overflowY:"auto",padding:"8px 12px 24px" }}>
        {!query?(
          <div style={{ textAlign:"center",padding:"50px 20px",color:C.hint }}><div style={{ opacity:0.25,marginBottom:10 }}><Ico n="term" s={38} c={C.sub}/></div><div style={{ fontSize:13 }}>作品全体から検索します</div><div style={{ fontSize:11.5,marginTop:6,lineHeight:1.7 }}>人物名・ふりがな・脚本本文・用語<br/>説明・備考・パラメータの値まで対象</div></div>
        ):results.length===0?(
          <div style={{ textAlign:"center",padding:"50px 20px",color:C.hint,fontSize:13 }}>「{query}」に一致する項目はありません</div>
        ):(
          <>
            <div style={{ fontSize:11,color:C.hint,padding:"6px 2px 10px" }}>{results.length}件</div>
            {Object.keys(grouped).map(kind=>(
              <div key={kind} style={{ marginBottom:16 }}>
                <div style={{ display:"flex",alignItems:"center",gap:6,marginBottom:6,padding:"0 2px" }}>
                  <Ico n={grouped[kind][0].icon} s={13} c={grouped[kind][0].color}/>
                  <span style={{ fontSize:11.5,fontWeight:700,color:C.sub }}>{kind}</span>
                  <span style={{ fontSize:10,color:C.hint,background:C.tag,padding:"1px 6px",borderRadius:8 }}>{grouped[kind].length}</span>
                </div>
                {grouped[kind].map((r,i)=>(
                  <div key={r.type+r.id+i} onClick={()=>onOpenItem(r)} style={{ background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:12,padding:"11px 13px",marginBottom:6,cursor:"pointer",display:"flex",gap:10,alignItems:"flex-start" }}>
                    <div style={{ width:32,height:32,borderRadius:9,background:r.color+"18",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,overflow:"hidden" }}>
                      {r.type==="character"&&r.item.image?<SImg src={r.item.image} style={{ width:"100%",height:"100%",objectFit:"cover" }}/>:<Ico n={r.icon} s={15} c={r.color}/>}
                    </div>
                    <div style={{ flex:1,minWidth:0 }}>
                      <div style={{ fontSize:13.5,fontWeight:600,color:C.text,marginBottom:2 }}><Hi text={r.title}/></div>
                      <div style={{ fontSize:11,color:C.hint,marginBottom:2 }}>{r.label}</div>
                      <div style={{ fontSize:11.5,color:C.sub,lineHeight:1.6,wordBreak:"break-all" }}><Hi text={r.snippet}/></div>
                    </div>
                    <div style={{ flexShrink:0,paddingTop:8 }}><Ico n="chevR" s={14} c={C.hint}/></div>
                  </div>
                ))}
              </div>
            ))}
          </>
        )}
      </div>
    </div>
  );
};

// ===================== WORD COUNT VIEW =====================
const WordCountView = ({ data }) => {
  const [mode,setMode]=useState("chapter");
  const sceneChars=(s)=>countChars(s.script);
  const total=data.scenes.reduce((sum,s)=>sum+sceneChars(s),0);
  const totalRaw=data.scenes.reduce((sum,s)=>sum+((s.script||"").length),0);
  const written=data.scenes.filter(s=>sceneChars(s)>0).length;

  const chapterRows=data.chapters.map(ch=>{ const scenes=ch.relatedScenes.map(id=>data.scenes.find(s=>s.id===id)).filter(Boolean); return { id:ch.id,name:ch.title||"（無題）",count:scenes.reduce((sum,s)=>sum+sceneChars(s),0),sub:`${scenes.length}シーン` }; });
  const unassigned=data.scenes.filter(s=>!s.relatedChapterId);
  if(unassigned.length>0) chapterRows.push({ id:"__none",name:"章未割り当て",count:unassigned.reduce((sum,s)=>sum+sceneChars(s),0),sub:`${unassigned.length}シーン`,muted:true });
  const sceneRows=data.scenes.map(s=>{ const ch=data.chapters.find(c=>c.id===s.relatedChapterId); return { id:s.id,name:s.title||"（無題）",count:sceneChars(s),sub:ch?ch.title||"（無題）":"未割り当て" }; });

  const rows=mode==="chapter"?chapterRows:sceneRows;
  const max=rows.reduce((m,r)=>Math.max(m,r.count),0)||1;
  const pages=Math.ceil(total/400);
  const sheets=Math.ceil(total/(20*20));

  return (
    <div style={{ flex:1,overflowY:"auto",padding:"0 12px 20px" }}>
      <div style={{ background:C.surface,borderRadius:14,border:`0.5px solid ${C.border}`,padding:"16px 14px",marginBottom:12 }}>
        <div style={{ fontSize:11,color:C.sub,fontWeight:600,letterSpacing:"0.4px",marginBottom:6 }}>作品の総文字数</div>
        <div style={{ display:"flex",alignItems:"baseline",gap:6,marginBottom:10 }}>
          <span style={{ fontSize:32,fontWeight:700,color:C.text,letterSpacing:-1 }}>{total.toLocaleString()}</span>
          <span style={{ fontSize:13,color:C.sub }}>字</span>
          <span style={{ fontSize:11,color:C.hint,marginLeft:4 }}>（空白込み {totalRaw.toLocaleString()}字）</span>
        </div>
        <div style={{ display:"flex",gap:14,flexWrap:"wrap",paddingTop:10,borderTop:`0.5px solid ${C.borderL}` }}>
          <div><div style={{ fontSize:10,color:C.hint,marginBottom:2 }}>原稿用紙</div><div style={{ fontSize:14,fontWeight:600,color:C.text }}>{sheets.toLocaleString()}<span style={{ fontSize:10,color:C.sub,fontWeight:400 }}> 枚</span></div></div>
          <div><div style={{ fontSize:10,color:C.hint,marginBottom:2 }}>文庫換算</div><div style={{ fontSize:14,fontWeight:600,color:C.text }}>{pages.toLocaleString()}<span style={{ fontSize:10,color:C.sub,fontWeight:400 }}> ページ</span></div></div>
          <div><div style={{ fontSize:10,color:C.hint,marginBottom:2 }}>執筆済シーン</div><div style={{ fontSize:14,fontWeight:600,color:C.text }}>{written}<span style={{ fontSize:10,color:C.sub,fontWeight:400 }}> / {data.scenes.length}</span></div></div>
        </div>
      </div>

      <Tabs tabs={[{key:"chapter",label:"章ごと"},{key:"scene",label:"シーンごと"}]} active={mode} onChange={setMode}/>

      {rows.length===0?<div style={{ textAlign:"center",padding:"40px 0",color:C.hint,fontSize:13 }}>{mode==="chapter"?"章がまだありません":"シーンがまだありません"}</div>:
        rows.map(r=>(
          <div key={r.id} style={{ background:C.surface,borderRadius:11,border:`0.5px solid ${C.border}`,padding:"11px 13px",marginBottom:6 }}>
            <div style={{ display:"flex",alignItems:"baseline",justifyContent:"space-between",gap:8,marginBottom:7 }}>
              <div style={{ minWidth:0,flex:1 }}>
                <div style={{ fontSize:13,fontWeight:600,color:r.muted?C.sub:C.text,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap" }}>{r.name}</div>
                <div style={{ fontSize:10.5,color:C.hint,marginTop:1 }}>{r.sub}</div>
              </div>
              <div style={{ flexShrink:0,textAlign:"right" }}>
                <span style={{ fontSize:14,fontWeight:700,color:C.text }}>{r.count.toLocaleString()}</span>
                <span style={{ fontSize:10,color:C.sub }}> 字</span>
                {total>0&&<div style={{ fontSize:10,color:C.hint }}>{Math.round(r.count/total*100)}%</div>}
              </div>
            </div>
            <div style={{ height:6,background:C.bg,borderRadius:3,overflow:"hidden" }}>
              <div style={{ width:`${Math.max(r.count/max*100,r.count>0?2:0)}%`,height:"100%",background:r.muted?C.hint:C.accent,borderRadius:3,transition:"width 0.3s" }}/>
            </div>
          </div>
        ))}
    </div>
  );
};

// ===================== TIMELINE =====================
// 年表の項目：シーン・出来事・誕生・死去を1本の時間軸に並べる
const TL_KIND_ORDER = { birth:0, event:1, scene:2, death:3 };
const EVENT_COLORS = ["#C0392B","#E8916E","#D9A404","#4CAF82","#0E9BB5","#5B9BD5","#9B7DD4","#7B8DA6"];
const tlYearLabel = (data,y) => {
  const cal=data.calendar;
  if(!cal||!cal.enabled) return `${y}年`;
  const base=`${cal.yearLabel||""}${y}年`;
  const e=eraFor(cal,{y,m:1,d:1});
  if(!e||cal.display==="base") return base;
  const n=y-e.y+1; const era=`${e.name}${n===1?"元":n}年`;
  return cal.display==="era"?era:`${era}（${base}）`;
};
const tlAgesAt = (data,charIds,date) => charIds.map(id=>data.characters.find(c=>c.id===id)).filter(Boolean).map(ch=>{
  let age=null;
  if(ch.birthday&&date){ const di=dayIndex(data,date), bi=dayIndex(data,ch.birthday), de=ch.deathDate?dayIndex(data,ch.deathDate):null;
    if(di!=null&&bi!=null&&di>=bi&&(de==null||di<=de)) age=ageBetween(data,ch.birthday,date); }
  return { ch, age };
});
const buildTimeline = (data, f={}) => {
  const kinds=f.kinds||{scene:true,event:true,life:true};
  const out=[];
  if(kinds.scene) (data.scenes||[]).forEach(s=>{ if(!s.startDate) return; if(f.chapterId&&s.relatedChapterId!==f.chapterId) return; out.push({ key:"s"+s.id, kind:"scene", date:s.startDate, end:s.endDate, title:s.title||"（無題）", chars:s.relatedCharacters||[], item:s }); });
  if(kinds.event&&!f.chapterId) (data.events||[]).forEach(e=>{ if(!e.startDate) return; out.push({ key:"e"+e.id, kind:"event", date:e.startDate, end:e.endDate, title:e.title||"（無題の出来事）", chars:e.relatedCharacters||[], item:e }); });
  if(kinds.life&&!f.chapterId) (data.characters||[]).forEach(c=>{
    if(c.birthday) out.push({ key:"b"+c.id, kind:"birth", date:c.birthday, title:`${charName(c)} 誕生`, chars:[c.id], item:c });
    if(c.deathDate){ const a=c.birthday?ageBetween(data,c.birthday,c.deathDate):null; out.push({ key:"d"+c.id, kind:"death", date:c.deathDate, title:`${charName(c)} 死去${a!=null?`（享年${a}）`:""}`, chars:[c.id], item:c }); }
  });
  const fromI=f.from?dayIndex(data,f.from):null, toI=f.to?dayIndex(data,f.to):null;
  const res=out.map(x=>({ ...x, idx:dayIndex(data,x.date), endIdx:x.end?dayIndex(data,x.end):null })).filter(x=>{
    if(x.idx==null) return false;
    if(f.charId&&!x.chars.includes(f.charId)) return false;
    const last=x.endIdx!=null&&x.endIdx>x.idx?x.endIdx:x.idx;
    if(fromI!=null&&last<fromI) return false;
    if(toI!=null&&x.idx>toI) return false;
    return true;
  });
  res.sort((a,b)=>a.idx-b.idx||TL_KIND_ORDER[a.kind]-TL_KIND_ORDER[b.kind]);
  return res;
};

const EventMark = ({ color, size=10 }) => <div style={{ width:size,height:size,transform:"rotate(45deg)",background:color,borderRadius:2,flexShrink:0 }}/>;

const EventEdit = ({ ev: init, data, onSave, onClose, onDelete }) => {
  const [e,setE]=useState(()=>({ id:uid(),title:"",startDate:"",endDate:"",notes:"",color:EVENT_COLORS[0],relatedCharacters:[],...(init||{}) }));
  const u=(k,v)=>setE(p=>({...p,[k]:v}));
  const ages=tlAgesAt(data,e.relatedCharacters,e.startDate).filter(x=>x.age!=null);
  return (<Modal title={e.title||"新しい出来事"} onClose={onClose} footer={<>{init&&<Btn variant="danger" icon="trash" small onClick={onDelete}>削除</Btn>}<div style={{ flex:1 }}/><Btn variant="primary" icon="save" onClick={()=>onSave(e)}>保存</Btn></>}>
    <Inp label="出来事の名前" value={e.title} onChange={v=>u("title",v)} placeholder="例：王国の建国、大戦の終結、主人公の家出..."/>
    <div data-date-grid style={{ display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr)",gap:8 }}>
      <DateInp cal={data.calendar} around={data.nowDate} label="日付（始まり）" value={e.startDate} onChange={v=>u("startDate",v)}/>
      <DateInp cal={data.calendar} around={data.nowDate} label="終わり（任意）" value={e.endDate} onChange={v=>u("endDate",v)}/>
    </div>
    {!e.startDate&&<div style={{ fontSize:11,color:C.hint,margin:"-6px 0 12px",lineHeight:1.7 }}>日付を入れると年表に並びます。</div>}
    <Field label="色">
      <div style={{ display:"flex",gap:8,flexWrap:"wrap" }}>{EVENT_COLORS.map(col=>(
        <button key={col} onClick={()=>u("color",col)} aria-label={col} style={{ width:30,height:30,borderRadius:8,border:`2px solid ${e.color===col?C.text:"transparent"}`,background:"transparent",padding:3,cursor:"pointer" }}><div style={{ width:"100%",height:"100%",borderRadius:5,background:col }}/></button>
      ))}</div>
    </Field>
    <Field label="関わる人物" mb={14}>
      <div style={{ display:"flex",flexWrap:"wrap",gap:5,marginBottom:8 }}>{e.relatedCharacters.map(id=>{const ch=data.characters.find(c=>c.id===id);return ch?<Tag key={id} label={charName(ch)} color={ch.imageColor} onRemove={()=>u("relatedCharacters",e.relatedCharacters.filter(x=>x!==id))}/>:null;})}</div>
      <AdditiveLinker available={data.characters.filter(c=>!e.relatedCharacters.includes(c.id))} onAdd={id=>u("relatedCharacters",[...e.relatedCharacters,id])} getLabel={c=>charName(c)} getColor={c=>c.imageColor}/>
    </Field>
    {ages.length>0&&<div style={{ background:C.tag,borderRadius:10,padding:"10px 12px",marginBottom:14 }}><Lbl>この時の年齢</Lbl>{ages.map(x=><div key={x.ch.id} style={{ display:"flex",justifyContent:"space-between",fontSize:12.5,color:C.text,padding:"2px 0" }}><span>{charName(x.ch)}</span><span>{x.age}歳</span></div>)}</div>}
    <Inp label="メモ" value={e.notes} onChange={v=>u("notes",v)} rows={3} placeholder="何が起きたか、物語への影響など..."/>
  </Modal>);
};

const TimelineView = ({ data, onEditScene, onEditEvent, onAddEvent, onOpenChar }) => {
  const [kinds,setKinds]=useState(()=>{ try { const v=JSON.parse(localStorage.getItem("tl_tlKinds")||"null"); if(v&&typeof v==="object") return {scene:v.scene!==false,event:v.event!==false,life:!!v.life}; } catch(e){} return {scene:true,event:true,life:false}; });
  const [filterOpen,setFilterOpen]=useState(false);
  const [charId,setCharId]=useState("");
  const [chapterId,setChapterId]=useState("");
  const [from,setFrom]=useState("");
  const [to,setTo]=useState("");
  const setKind=(k)=>setKinds(p=>{ const n={...p,[k]:!p[k]}; try { localStorage.setItem("tl_tlKinds",JSON.stringify(n)); } catch(e){} return n; });
  const entries=buildTimeline(data,{ kinds, charId, chapterId, from, to });
  const nFilters=[charId,chapterId,from,to].filter(Boolean).length;
  const focus=charId?data.characters.find(c=>c.id===charId):null;
  const nowI=data.nowDate?dayIndex(data,data.nowDate):null;
  const undated=(data.events||[]).filter(e=>!e.startDate);

  // 年 → 同じ日付 の順にまとめる。「いまここ」の位置も差し込む
  const blocks=[]; let nowPlaced=nowI==null;
  const nowY=data.nowDate?(parseYMD(data.nowDate)||{}).y:null;
  const yearBlock=(y)=>{ let yb=blocks[blocks.length-1]; if(!yb||yb.year!==y){ yb={ year:y, days:[] }; blocks.push(yb); } return yb; };
  entries.forEach(x=>{
    if(!nowPlaced&&x.idx>nowI){ yearBlock(nowY).days.push({ now:true }); nowPlaced=true; }
    const yb=yearBlock((parseYMD(x.date)||{}).y);
    let db=yb.days[yb.days.length-1];
    if(!db||db.now||db.date!==x.date){ db={ date:x.date, items:[] }; yb.days.push(db); }
    db.items.push(x);
  });
  if(!nowPlaced&&entries.length) yearBlock(nowY).days.push({ now:true });
  const chip=(k,label,mark)=>(
    <button key={k} onClick={()=>setKind(k)} style={{ display:"flex",alignItems:"center",gap:6,padding:"6px 11px",borderRadius:18,border:`1px solid ${kinds[k]?C.accent:C.border}`,background:kinds[k]?C.accent+"14":"transparent",color:kinds[k]?C.text:C.hint,fontSize:12,cursor:"pointer",fontFamily:"inherit",whiteSpace:"nowrap" }}>{mark}{label}</button>
  );
  const ageTags=(x)=>tlAgesAt(data,x.chars,x.date);
  const card=(x)=>{
    if(x.kind==="birth"||x.kind==="death") return (
      <button key={x.key} onClick={()=>onOpenChar&&onOpenChar(x.item.id)} style={{ display:"flex",alignItems:"center",gap:8,padding:"5px 2px",background:"none",border:"none",cursor:"pointer",fontFamily:"inherit",textAlign:"left" }}>
        <div style={{ width:8,height:8,borderRadius:"50%",border:`1.5px solid ${x.item.imageColor||C.hint}`,background:x.kind==="birth"?x.item.imageColor||C.hint:"transparent",flexShrink:0 }}/>
        <span style={{ fontSize:12.5,color:C.sub }}>{x.title}</span>
      </button>
    );
    const isEv=x.kind==="event";
    const col=isEv?(x.item.color||EVENT_COLORS[0]):C.accent;
    const chap=!isEv?data.chapters.find(c=>c.id===x.item.relatedChapterId):null;
    return (
      <button key={x.key} onClick={()=>isEv?onEditEvent(x.item):onEditScene(x.item)} style={{ display:"block",width:"100%",textAlign:"left",background:C.surface,borderRadius:11,padding:"10px 12px",border:`0.5px solid ${C.border}`,borderLeft:`3px solid ${col}`,cursor:"pointer",fontFamily:"inherit" }}>
        <div style={{ display:"flex",alignItems:"center",gap:7,marginBottom:4 }}>
          {isEv?<EventMark color={col} size={8}/>:<div style={{ width:8,height:8,borderRadius:"50%",background:col,flexShrink:0 }}/>}
          <span style={{ fontSize:10,color:C.hint }}>{isEv?"出来事":"シーン"}{x.end&&x.end!==x.date?`　〜 ${dateLabel(data,x.end)}`:""}</span>
        </div>
        <div style={{ fontFamily:C.display,fontSize:14,color:C.text,marginBottom:(chap||x.chars.length||(isEv&&x.item.notes))?5:0,wordBreak:"break-word" }}>{x.title}</div>
        {isEv&&x.item.notes&&<div style={{ fontSize:11.5,color:C.sub,lineHeight:1.7,marginBottom:5,whiteSpace:"pre-wrap",display:"-webkit-box",WebkitLineClamp:3,WebkitBoxOrient:"vertical",overflow:"hidden" }}>{x.item.notes}</div>}
        <div style={{ display:"flex",flexWrap:"wrap",gap:3 }}>
          {chap&&<Tag label={chap.title||"（無題）"}/>}
          {ageTags(x).map(({ch,age})=><Tag key={ch.id} label={age!=null?`${charName(ch)} ${age}歳`:charName(ch)} color={ch.imageColor}/>)}
        </div>
      </button>
    );
  };

  return (
    <div style={{ flex:1,overflowY:"auto",padding:16 }}>
      <div style={{ display:"flex",alignItems:"center",gap:6,marginBottom:10 }}>
        <span style={{ fontFamily:C.display,fontSize:15,color:C.text,marginRight:"auto" }}>年表</span>
        <button onClick={()=>setFilterOpen(v=>!v)} style={{ display:"flex",alignItems:"center",gap:4,padding:"6px 11px",borderRadius:20,border:`0.5px solid ${nFilters?C.accent:C.border}`,background:nFilters?C.accent+"14":"transparent",color:nFilters?C.accent:C.sub,fontSize:12,cursor:"pointer",fontFamily:"inherit" }}><Ico n="filter" s={12} c={nFilters?C.accent:C.sub}/>絞り込み{nFilters?` ${nFilters}`:""}</button>
        <button onClick={onAddEvent} style={{ display:"flex",alignItems:"center",gap:4,padding:"6px 12px",borderRadius:20,border:`0.5px solid ${C.hint}`,background:"transparent",color:C.text,fontSize:12,cursor:"pointer",fontFamily:"inherit" }}><Ico n="plus" s={12} c={C.text}/>出来事</button>
      </div>
      <div style={{ display:"flex",gap:6,marginBottom:12,overflowX:"auto",paddingBottom:2 }}>
        {chip("scene","シーン",<div style={{ width:7,height:7,borderRadius:"50%",background:C.accent }}/>)}
        {chip("event","出来事",<EventMark color={C.danger} size={7}/>)}
        {chip("life","誕生・死去",<div style={{ width:7,height:7,borderRadius:"50%",border:`1.5px solid ${C.sub}` }}/>)}
      </div>
      {filterOpen&&(
        <div style={{ background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:12,padding:"12px 12px 2px",marginBottom:14 }}>
          <Sel label="人物（その人が関わるものだけ）" value={charId} onChange={setCharId} options={data.characters.map(c=>({value:c.id,label:charName(c)}))}/>
          <Sel label="章（その章のシーンだけ）" value={chapterId} onChange={setChapterId} options={data.chapters.map(c=>({value:c.id,label:c.title||"（無題）"}))}/>
          <div data-date-grid style={{ display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr)",gap:8 }}>
            <DateInp cal={data.calendar} around={data.nowDate} label="この日から" value={from} onChange={setFrom}/>
            <DateInp cal={data.calendar} around={data.nowDate} label="この日まで" value={to} onChange={setTo}/>
          </div>
          {nFilters>0&&<div style={{ textAlign:"right",marginBottom:10 }}><Btn small variant="ghost" onClick={()=>{ setCharId(""); setChapterId(""); setFrom(""); setTo(""); }}>条件をクリア</Btn></div>}
        </div>
      )}
      {focus&&(
        <div style={{ display:"flex",alignItems:"center",gap:10,background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:12,padding:"10px 12px",marginBottom:14 }}>
          <FamAvatar ch={focus} size={34}/>
          <div style={{ flex:1,minWidth:0 }}>
            <div style={{ fontFamily:C.display,fontSize:14,color:C.text }}>{charName(focus)}の年表</div>
            <div style={{ fontSize:11,color:C.hint }}>{[focus.birthday&&`${dateLabel(data,focus.birthday)} 生`,ageText(data,focus)].filter(Boolean).join("・")||"誕生日を入れると、各出来事での年齢が出ます"}</div>
          </div>
        </div>
      )}
      {entries.length===0
        ? <div style={{ textAlign:"center",padding:"40px 10px",color:C.hint,fontSize:13,lineHeight:1.9,whiteSpace:"pre-line" }}>{nFilters||!kinds.scene||!kinds.event?"条件に合う項目がありません":"日付が入ったシーンや出来事がここに並びます。\n「＋出来事」から、シーン以外の出来事も置けます。"}</div>
        : blocks.map((b,bi)=>(
          <div key={"y"+bi+b.year} style={{ marginBottom:6 }}>
            <div style={{ fontFamily:C.display,fontSize:13,color:C.text,padding:"4px 0 8px",borderBottom:`0.5px solid ${C.border}`,marginBottom:10 }}>{tlYearLabel(data,b.year)}</div>
            {b.days.map((d,di)=>d.now?(
              <div key={"now"+di} style={{ display:"flex",alignItems:"center",gap:8,margin:"2px 0 12px" }}>
                <div style={{ height:0,flex:1,borderTop:`1.5px dashed ${C.accent}` }}/>
                <span style={{ fontSize:11,color:C.accent,fontWeight:600,whiteSpace:"nowrap" }}>いまここ（{dateLabel(data,data.nowDate)}）</span>
                <div style={{ height:0,flex:1,borderTop:`1.5px dashed ${C.accent}` }}/>
              </div>
            ):(
              <div key={d.date+di} style={{ display:"flex",gap:12,marginBottom:10 }}>
                <div style={{ display:"flex",flexDirection:"column",alignItems:"center",flexShrink:0,paddingTop:5,width:10 }}>
                  <div style={{ width:7,height:7,borderRadius:"50%",background:C.hint,flexShrink:0 }}/>
                  {di<b.days.length-1&&!b.days[di+1].now&&<div style={{ width:1,flex:1,background:C.border,marginTop:4 }}/>}
                </div>
                <div style={{ flex:1,minWidth:0 }}>
                  <div style={{ fontSize:11.5,color:C.sub,fontWeight:600,marginBottom:5 }}>{dateLabel(data,d.date)}</div>
                  <div style={{ display:"flex",flexDirection:"column",gap:6 }}>{d.items.map(card)}</div>
                </div>
              </div>
            ))}
          </div>
        ))}
      {undated.length>0&&kinds.event&&!chapterId&&(
        <div style={{ marginTop:18 }}>
          <div style={{ fontSize:11,fontWeight:600,color:C.hint,marginBottom:8 }}>日付のない出来事</div>
          <div style={{ display:"flex",flexDirection:"column",gap:6 }}>{undated.filter(e=>!charId||(e.relatedCharacters||[]).includes(charId)).map(e=>card({ key:"u"+e.id,kind:"event",date:"",title:e.title||"（無題の出来事）",chars:e.relatedCharacters||[],item:e }))}</div>
        </div>
      )}
    </div>
  );
};

// 人物ページ用：その人の年表（誕生・死去・関わったシーンと出来事）
const CharTimeline = ({ data, char }) => {
  const list=buildTimeline(data,{ charId:char.id, kinds:{scene:true,event:true,life:true} });
  if(list.length===0) return null;
  return (
    <div style={{ padding:"6px 14px 8px" }}>
      {list.map((x,i)=>{ const age=(x.kind==="birth")?null:tlAgesAt(data,[char.id],x.date)[0]; const col=x.kind==="event"?(x.item.color||EVENT_COLORS[0]):x.kind==="scene"?C.accent:(char.imageColor||C.hint); return (
        <div key={x.key} style={{ display:"flex",gap:10,padding:"7px 0",borderBottom:i<list.length-1?`0.5px solid ${C.borderL}`:"none",alignItems:"flex-start" }}>
          <div style={{ paddingTop:5 }}>{x.kind==="event"?<EventMark color={col} size={7}/>:<div style={{ width:7,height:7,borderRadius:"50%",background:x.kind==="death"?"transparent":col,border:`1.5px solid ${col}` }}/>}</div>
          <div style={{ flex:1,minWidth:0 }}>
            <div style={{ fontSize:10.5,color:C.hint }}>{dateLabel(data,x.date)}{age&&age.age!=null&&x.kind!=="death"?`　${age.age}歳`:""}</div>
            <div style={{ fontSize:13,color:C.text,wordBreak:"break-word" }}>{x.kind==="birth"?"誕生":x.kind==="death"?x.title.replace(charName(char)+" ",""):x.title}</div>
          </div>
        </div>
      ); })}
    </div>
  );
};

const HelpBlock = ({ title, children }) => (
  <div style={{ marginBottom:16 }}>
    <div style={{ fontFamily:C.display,fontSize:14,color:C.text,marginBottom:5 }}>{title}</div>
    <div style={{ fontSize:12.5,color:C.sub,lineHeight:1.95 }}>{children}</div>
  </div>
);

const CalendarSettings = ({ data, upd }) => {
  const cal=data.calendar;
  const [help,setHelp]=useState(false);
  const set=(patch)=>upd(p=>({...p,calendar:{...p.calendar,...patch}}));
  const setMonth=(i,patch)=>set({months:cal.months.map((m,j)=>j===i?{...m,...patch}:m)});
  const yd=calYearDays(cal);
  return (
    <div style={{ flex:1,overflowY:"auto",padding:16 }}>
      <div style={{ maxWidth:620,margin:"0 auto" }}>
        <div style={{ display:"flex",alignItems:"center",gap:8,marginBottom:14 }}>
          <span style={{ fontFamily:C.display,fontSize:17,color:C.text }}>暦と元号</span>
          <button onClick={()=>setHelp(true)} style={{ display:"flex",alignItems:"center",gap:4,border:`0.5px solid ${C.border}`,background:"transparent",borderRadius:20,padding:"4px 10px 4px 8px",cursor:"pointer",fontFamily:"inherit" }}>
            <Ico n="info" s={14} c={C.sub}/><span style={{ fontSize:11.5,color:C.sub }}>使い方</span>
          </button>
        </div>
        <div onClick={()=>set({enabled:!cal.enabled})} style={{ display:"flex",alignItems:"flex-start",gap:11,padding:14,borderRadius:12,border:`1.5px solid ${cal.enabled?C.accent:C.border}`,background:cal.enabled?C.accent+"12":C.surface,cursor:"pointer",marginBottom:16 }}>
          <div style={{ width:22,height:22,borderRadius:6,border:`1.5px solid ${cal.enabled?C.accent:C.border}`,background:cal.enabled?C.accent:"transparent",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,marginTop:1 }}>{cal.enabled?<Ico n="check" s={14} c={C.accentFg}/>:null}</div>
          <div>
            <div style={{ fontSize:14,fontWeight:600,color:C.text,marginBottom:3 }}>この作品は独自の暦を使う</div>
            <div style={{ fontSize:11.5,color:C.sub,lineHeight:1.7 }}>ONにすると、誕生日やシーンの日付が下で決めた暦で入力・表示されます。年齢の自動計算も、この暦で行われます。OFFなら現実のカレンダーのままです。</div>
          </div>
        </div>

        {cal.enabled&&<>
          <Inp label="基準の暦の名前（西暦にあたるもの）" value={cal.yearLabel} onChange={v=>set({yearLabel:v})} placeholder="例：帝暦（空でも可）"/>

          <Field label="表示のしかた">
            <div style={{ fontSize:11,color:C.hint,lineHeight:1.8,margin:"-2px 0 8px" }}>元号は「令和」「平成」のような和暦、基準の暦は西暦にあたります。</div>
            <div style={{ display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:6 }}>
              {[["both","併記","和暦（西暦）"],["era","元号だけ","和暦のように"],["base","基準暦だけ","西暦のように"]].map(([v,l,sub])=>(
                <button key={v} onClick={()=>set({display:v})} style={{ padding:"8px 4px",borderRadius:10,border:`1.5px solid ${cal.display===v?C.accent:C.border}`,background:cal.display===v?C.accent+"12":"transparent",color:cal.display===v?C.accent:C.sub,fontSize:12,cursor:"pointer",fontFamily:"inherit",lineHeight:1.5 }}>{l}<br/><span style={{ fontSize:10,opacity:0.75 }}>{sub}</span></button>
              ))}
            </div>
            {(()=>{ // 選んだ表示のしかたに合わせた例。暦の名前や元号がまだなら仮の名前で見せる
              const eras=(cal.eras||[]).filter(e=>e&&e.name&&e.y);
              const demo=!cal.yearLabel||!eras.length;
              const pc={ ...cal, yearLabel:cal.yearLabel||"帝暦", eras:eras.length?eras:[{ id:"x", name:"新暦", y:500, m:1, d:1 }] };
              const e0=pc.eras[pc.eras.length-1];
              const ds=`${e0.y+19}-${Math.min(3,cal.months.length)}-1`;
              const label=(mode)=>dateLabel({ ...data, calendar:{ ...pc, display:mode } },ds);
              return (<div style={{ background:C.bg,border:`0.5px solid ${C.border}`,borderRadius:10,padding:"10px 12px",marginTop:8 }}>
                <div style={{ fontSize:10.5,color:C.hint,marginBottom:4 }}>例</div>
                <div style={{ fontSize:13.5,color:C.text,fontWeight:600 }}>{label(cal.display||"both")}</div>
                {demo&&<div style={{ fontSize:10.5,color:C.hint,lineHeight:1.7,marginTop:5 }}>{!cal.yearLabel&&!eras.length?"「帝暦」「新暦」は仮の名前です。":!cal.yearLabel?"「帝暦」は仮の名前です。":"「新暦」は仮の元号です。"}暦の名前や元号を決めると、ここに反映されます。</div>}
              </div>);
            })()}
          </Field>

          <Divider/>
          <Lbl>月の並び（1年 = {yd}日）</Lbl>
          <div style={{ fontSize:11,color:C.hint,lineHeight:1.8,margin:"0 0 10px" }}>月ごとに日数を変えられます。名前は「霜の月」のように自由に付けられます。</div>
          {cal.months.map((m,i)=>(
            <div key={i} style={{ display:"flex",gap:6,alignItems:"center",marginBottom:6 }}>
              <span style={{ fontSize:11,color:C.hint,width:22,flexShrink:0,textAlign:"right" }}>{i+1}</span>
              <input value={m.name} onChange={e=>setMonth(i,{name:e.target.value})} placeholder={`${i+1}月`} style={{ ...IS(),flex:1,padding:"8px 10px" }}/>
              <input type="number" inputMode="numeric" value={m.days} onChange={e=>setMonth(i,{days:Math.max(1,Number(e.target.value)||1)})} style={{ ...IS(),flex:"0 0 72px",padding:"8px 8px",textAlign:"center" }}/>
              <span style={{ fontSize:11,color:C.hint,flexShrink:0 }}>日</span>
              <button onClick={()=>set({months:cal.months.filter((_,j)=>j!==i)})} disabled={cal.months.length<=1} style={{ border:"none",background:"transparent",cursor:cal.months.length<=1?"default":"pointer",padding:5,opacity:cal.months.length<=1?0.15:0.4,flexShrink:0 }}><Ico n="x" s={14} c={C.text}/></button>
            </div>
          ))}
          <div style={{ display:"flex",gap:8,marginTop:8 }}>
            <Btn small icon="plus" onClick={()=>set({months:[...cal.months,{name:`${cal.months.length+1}月`,days:30}]})}>月を追加</Btn>
            <Btn small variant="ghost" onClick={()=>{ const d=Number(cal.months[0]?cal.months[0].days:30)||30; set({months:cal.months.map(m=>({...m,days:d}))}); }}>日数を1つ目に揃える</Btn>
          </div>

          <Divider/>
          <Lbl>元号（和暦にあたるもの）</Lbl>
          <div style={{ fontSize:11,color:C.hint,lineHeight:1.8,margin:"0 0 10px" }}>始まった日を決めると、そこから先の日付が自動でその元号で表示されます。年の途中で改元しても正しく数えます。</div>
          {cal.eras.length===0&&<div style={{ fontSize:12,color:C.hint,padding:"4px 0 10px" }}>元号はまだありません。無くてもかまいません。</div>}
          {cal.eras.map((e,i)=>(
            <div key={e.id} style={{ border:`0.5px solid ${C.border}`,borderRadius:11,padding:"11px 12px",marginBottom:8 }}>
              <div style={{ display:"flex",gap:8,alignItems:"center",marginBottom:8 }}>
                <input value={e.name} onChange={ev=>set({eras:cal.eras.map((x,j)=>j===i?{...x,name:ev.target.value}:x)})} placeholder="元号の名前" style={{ ...IS(),flex:1,padding:"8px 10px" }}/>
                <button onClick={()=>set({eras:cal.eras.filter((_,j)=>j!==i)})} style={{ border:"none",background:"transparent",cursor:"pointer",padding:5,opacity:0.4,flexShrink:0 }}><Ico n="trash" s={14} c={C.text}/></button>
              </div>
              <Lbl>始まりの日</Lbl>
              <div style={{ display:"flex",gap:6 }}>
                <input type="number" inputMode="numeric" value={e.y} onChange={ev=>set({eras:cal.eras.map((x,j)=>j===i?{...x,y:Number(ev.target.value)||0}:x)})} style={{ ...IS(),flex:"0 0 78px",padding:"8px 8px" }}/>
                <select value={e.m} onChange={ev=>set({eras:cal.eras.map((x,j)=>j===i?{...x,m:Number(ev.target.value)}:x)})} style={{ ...IS(),flex:1,padding:"8px 8px",cursor:"pointer" }}>{cal.months.map((m,j)=><option key={j} value={j+1}>{m.name||`${j+1}月`}</option>)}</select>
                <select value={e.d} onChange={ev=>set({eras:cal.eras.map((x,j)=>j===i?{...x,d:Number(ev.target.value)}:x)})} style={{ ...IS(),flex:"0 0 84px",padding:"8px 8px",cursor:"pointer" }}>{Array.from({length:(cal.months[e.m-1]||{days:30}).days},(_,k)=><option key={k} value={k+1}>{k+1}日</option>)}</select>
              </div>
            </div>
          ))}
          <Btn small icon="plus" onClick={()=>set({eras:[...cal.eras,{id:uid(),name:"",y:1,m:1,d:1}]})}>元号を追加</Btn>

          <Divider/>
          <div style={{ fontSize:11,color:C.hint,lineHeight:1.9,background:C.bg,borderRadius:10,padding:"12px 13px" }}>
            すでに入っている日付は「年-月-日」の数字として読み替えられます。月の数を減らすと、それより後ろの月に入っていた日付は表示が崩れるので、暦を先に決めてから日付を入れるのが安全です。
          </div>
        </>}
      </div>

      {help&&(
        <Modal title="暦と元号の使い方" onClose={()=>setHelp(false)} footer={<><div style={{ flex:1 }}/><Btn variant="primary" onClick={()=>setHelp(false)}>閉じる</Btn></>}>
          <HelpBlock title="そもそも、何のため？">
            ふつうの日付入力は現実のカレンダーです。1月から12月まで、2月は28日。でもファンタジーの世界に「1月」はありませんよね。<br/><br/>
            かといって自由に文字で書けるようにすると、今度は<b>アプリが日付として理解できなくなります</b>。「霜の月3日」と「芽の月20日」、どちらが先か分からない。年表も並べられないし、年齢も計算できません。<br/><br/>
            そこで<b>あなたの世界の暦を、アプリに教えてあげる</b>のがこの機能です。
          </HelpBlock>

          <HelpBlock title="教えるのは「月の並びと長さ」だけ">
            たとえばこう決めたとします。
            <div style={{ background:C.bg,borderRadius:10,padding:"10px 13px",margin:"8px 0",fontSize:12.5,lineHeight:2,color:C.text }}>
              霜の月 … 30日<br/>芽の月 … 40日<br/>灯の月 … 30日
            </div>
            これで<b>1年 = 100日の世界</b>ができました。本当にこれだけです。
          </HelpBlock>

          <HelpBlock title="アプリが裏でやっていること">
            アプリは日付を「<b>世界がはじまってから何日目か</b>」という数字に直しています。<br/><br/>
            「2年目の 芽の月 5日」なら…
            <div style={{ background:C.bg,borderRadius:10,padding:"10px 13px",margin:"8px 0",fontSize:12.5,lineHeight:2,color:C.text }}>
              1年目が丸ごと終わっている … 100日<br/>
              2年目、霜の月が終わっている … 30日<br/>
              芽の月の5日目 … 4日<br/>
              <span style={{ color:C.accent }}>合計 134日目</span>
            </div>
            この数字ひとつにしてしまえば、あとは足し算と引き算だけです。年表は数字の小さい順に並べるだけ。年齢は「シーンの日 − 誕生日 ÷ 1年の日数」。<br/><br/>
            だから<b>月の長さがバラバラでも、何も狂いません</b>。
          </HelpBlock>

          <HelpBlock title="元号は「年のあだ名」">
            日本でいう平成・令和です。<b>始まった日を教えるだけ</b>。<br/><br/>
            「動乱期は 512年 霜の月 1日から」と登録すると、こう表示されます。
            <div style={{ background:C.bg,borderRadius:10,padding:"10px 13px",margin:"8px 0",fontSize:12.5,lineHeight:2,color:C.text }}>
              511年 … 元号なし（帝暦511年）<br/>512年 … 動乱期 <b>元年</b><br/>514年 … 動乱期 <b>3年</b>
            </div>
            同じ日を2通りに呼べるようになるだけで、中の数字は変わりません。だから元号をまたいでも年齢計算は狂いません。「動乱期に生まれ、新王朝暦12年に死んだ」も平気です。<br/><br/>
            <b>元号は使わなくてもかまいません。</b>「帝暦514年」だけで足りるなら、それで十分です。
          </HelpBlock>

          <HelpBlock title="表示の3つは、ただの見た目">
            同じ日を、どう書くか選ぶだけです。
            <div style={{ background:C.bg,borderRadius:10,padding:"10px 13px",margin:"8px 0",fontSize:12,lineHeight:2,color:C.text }}>
              併記 … 動乱期3年 芽の月8日（帝暦514年 芽の月8日）<br/>
              元号だけ … 動乱期3年 芽の月8日<br/>
              基準暦だけ … 帝暦514年 芽の月8日
            </div>
          </HelpBlock>

          <HelpBlock title="使うときの順番">
            <div style={{ lineHeight:2.1 }}>
              1. このページのスイッチをONにする<br/>
              2. 月を並べる（名前と日数）<br/>
              3. 元号を足す（要らなければ飛ばす）<br/>
              4. 人物やシーンに日付を入れる
            </div>
            <br/>
            <b>2を先にやってください。</b>あとから月を減らすと、その月に入れていた日付の行き場がなくなって、表示が崩れます。
          </HelpBlock>

          <HelpBlock title="すでに入れた日付はどうなる？">
            2007-11-03 のような日付は「2007年 11月 3日」として読み替えられます。月の名前は新しい暦のものに変わります。数が少ないうちは、入れ直したほうが早いかもしれません。
          </HelpBlock>

          <div style={{ fontSize:11.5,color:C.hint,lineHeight:1.9,background:C.bg,borderRadius:10,padding:"12px 13px" }}>
            暦は作品ごとの設定です。現代物とファンタジーを同じアカウントで並行して書けます。閏年のしくみは今のところありません。
          </div>
        </Modal>
      )}
    </div>
  );
};


// ===================== SAMPLE STORY =====================
// 初めてログインした人に、暦と相関図が入った状態の見本を1つだけ用意する
const buildSample = () => {
  const id = (n)=>`s_${n}`;
  const gM=id("gM"), gF=id("gF"), gO=id("gO");
  const rTwin=id("rTwin"), rMaster=id("rMaster"), rLove=id("rLove"), rHate=id("rHate");
  const c1=id("c1"), c2=id("c2"), c3=id("c3");
  const grp1=id("grp1"), loc1=id("loc1"), loc2=id("loc2"), term1=id("term1");
  const ch1=id("ch1"), sc1=id("sc1"), sc2=id("sc2"), sc3=id("sc3");
  const pHeight=id("pHeight"), pFood=id("pFood"), pBio=id("pBio"), pPers=id("pPers");
  const c4=id("c4"), c5=id("c5"), ev1=id("ev1"), ev2=id("ev2");
  const ab1=id("ab1"), ab2=id("ab2"), ab3=id("ab3");
  const stage=(name,v)=>({id:uid(),name,abilities:[{paramId:ab1,value:v[0]},{paramId:ab2,value:v[1]},{paramId:ab3,value:v[2]}]});
  return norm({
    storyTitle:"見本：夜明けの断片",
    storySynopsis:"これは使い方を見てもらうための見本です。自由に書き換えても、まるごと削除してもかまいません。\n独自の暦・元号・相関図・家系図・年表・能力値が、ひと通り入った状態にしてあります。",
    calendar:{
      enabled:true, yearLabel:"帝暦", display:"both",
      months:[{name:"霜の月",days:30},{name:"芽の月",days:40},{name:"灯の月",days:30}],
      eras:[{id:id("e1"),name:"旧王朝暦",y:1,m:1,d:1},{id:id("e2"),name:"動乱期",y:512,m:1,d:1}],
    },
    genders:[{id:gM,name:"男性",color:"#5B9BD5"},{id:gF,name:"女性",color:"#D9618A"},{id:gO,name:"その他",color:"#888888"}],
    relationTypes:[{id:rTwin,name:"双子",color:"#8A6D3B"},{id:rMaster,name:"師",color:"#4CAF82"},{id:rLove,name:"想い",color:"#D9618A"},{id:rHate,name:"わだかまり",color:"#C0392B"}],
    parameters:[{id:pHeight,name:"身長",description:"数字で入れると身長順に並べ替えられます"},{id:pFood,name:"好きなもの",description:""},
      {id:pBio,name:"生い立ち",type:"long",description:"生まれた場所、育った環境、これまでの歩み"},{id:pPers,name:"性格",type:"long",description:"長所・短所、癖、ふるまい"}],
    abilityParams:[{id:ab1,name:"花術",applyAll:true},{id:ab2,name:"剣",applyAll:true},{id:ab3,name:"知",applyAll:true}],
    characters:[
      { id:c1, lastName:"水無瀬", firstName:"縁", lastNameFuri:"みなせ", firstNameFuri:"ゆかり", nameOrder:"last_first",
        genderId:gF, imageColor:"#8A6D3B", birthday:"512-01-03", deathDate:"", 
        notes:"花師の末裔。眠たげな藍色の瞳。物静かだが、芯のところは誰より頑固。",
        relatedCharacters:[
          {charId:c2,relTypeId:rTwin,callName:"兄さん",calledName:"縁",arrowOut:true,lineStyle:"double",direction:"both",text:""},
          {charId:c3,relTypeId:rMaster,callName:"灯様",calledName:"縁ちゃん",arrowOut:true,lineStyle:"solid",direction:"both",text:"頭が上がらない"},
        ],
        relatedGroups:[{groupId:grp1,position:"花師"}], relatedTerms:[term1],
        parameters:[{paramId:pHeight,value:"156cm"},{paramId:pFood,value:"彼岸花"},
          {paramId:pBio,value:"白霧の辺境村に、双子の妹として生まれる。六歳の冬に村の大火で父を亡くし、兄の澪とは別々の家に引き取られた。\n花師だった祖母のもとで、花術の扱いを学んで育つ。"},
          {paramId:pPers,value:"物静かで、人の話を最後まで聞く。\n一度決めたことは曲げない頑固さがあり、兄にだけは甘えが出る。"}],
        abilityStages:[stage("序盤",[45,20,60]),stage("帝都にて",[75,30,80])] },
      { id:c2, lastName:"柊", firstName:"澪", lastNameFuri:"ひいらぎ", firstNameFuri:"みお", nameOrder:"last_first",
        genderId:gM, imageColor:"#3B5BA8", birthday:"512-01-03", deathDate:"",
        notes:"縁の双子の兄。剣を持って前に立つが、口数は少ない。",
        relatedCharacters:[
          {charId:c1,relTypeId:rTwin,callName:"縁",calledName:"兄さん",arrowOut:true,lineStyle:"double",direction:"both",text:""},
          {charId:c3,relTypeId:rHate,callName:"あの人",calledName:"澪くん",arrowOut:true,lineStyle:"dashed",direction:"both",text:"信じきれない"},
        ],
        relatedGroups:[{groupId:grp1,position:"護衛"}], relatedTerms:[term1],
        parameters:[{paramId:pHeight,value:"174cm"},{paramId:pFood,value:"干し肉"}],
        abilityStages:[stage("序盤",[20,70,45]),stage("帝都にて",[25,88,50])] },
      { id:c3, lastName:"遠野", firstName:"灯", lastNameFuri:"とおの", firstNameFuri:"あかり", nameOrder:"last_first",
        genderId:gF, imageColor:"#4CAF82", birthday:"492-02-18", deathDate:"",
        notes:"帝都の薬師。双子の師にあたる。何を知っていて黙っているのか、まだ誰も知らない。",
        relatedCharacters:[
          {charId:c1,relTypeId:rMaster,callName:"縁ちゃん",calledName:"灯様",arrowOut:true,lineStyle:"solid",direction:"both",text:"見守っている"},
          {charId:c2,relTypeId:"",callName:"澪くん",calledName:"あの人",arrowOut:false,lineStyle:"dashed",direction:"both",text:""},
        ],
        relatedGroups:[], relatedTerms:[term1],
        parameters:[{paramId:pHeight,value:"168cm"},{paramId:pFood,value:"薬草茶"}],
        abilityStages:[stage("帝都にて",[90,10,95])] },
      { id:c4, lastName:"水無瀬", firstName:"透", lastNameFuri:"みなせ", firstNameFuri:"とおる", nameOrder:"last_first",
        genderId:gM, imageColor:"#7B8DA6", birthday:"486-03-10", deathDate:"518-02-01",
        notes:"双子の父。村の大火で亡くなった。", relatedCharacters:[], relatedGroups:[{groupId:grp1,position:""}], relatedTerms:[], parameters:[], abilityStages:[] },
      { id:c5, lastName:"柊", firstName:"雪", lastNameFuri:"ひいらぎ", firstNameFuri:"ゆき", nameOrder:"last_first",
        genderId:gF, imageColor:"#B8A2D9", birthday:"490-01-20", deathDate:"",
        notes:"双子の母。大火のあと、澪だけを連れて村を出た。", relatedCharacters:[], relatedGroups:[], relatedTerms:[], parameters:[], abilityStages:[] },
    ],
    family:[
      {id:id("f1"),type:"spouse",a:c4,b:c5},
      {id:id("f2"),type:"parent",a:c4,b:c2},{id:id("f3"),type:"parent",a:c5,b:c2},
      {id:id("f4"),type:"parent",a:c4,b:c1},{id:id("f5"),type:"parent",a:c5,b:c1},
    ],
    familySort:{[c2]:0,[c1]:1},
    events:[
      {id:ev1,title:"動乱期のはじまり",startDate:"512-01-01",endDate:"",color:"#7B8DA6",notes:"元号が「動乱期」に改められる。双子が生まれる二日前のこと。",relatedCharacters:[]},
      {id:ev2,title:"白霧の村の大火",startDate:"518-02-01",endDate:"",color:"#C0392B",notes:"父・透が亡くなった夜。双子は別々の家に引き取られる。",relatedCharacters:[c1,c2,c4,c5]},
    ],
    groups:[{ id:grp1, name:"白霧の民", description:"辺境の村で伝承を守ってきた一族。", notes:"",
      relatedCharacters:[c1,c2], memberNotes:{[c1]:"花師",[c2]:"護衛"} }],
    locations:[
      { id:loc1, name:"白霧の辺境村", description:"年じゅう白い霧に沈んでいる集落。", notes:"" },
      { id:loc2, name:"帝都 薬草街", description:"薬師たちの問屋が軒を連ねる、湿った路地。", notes:"" },
    ],
    terms:[{ id:term1, name:"花術", description:"花の声を聴き、薬や守りに変える技。白霧の民に代々伝わる。", relatedCharacters:[c1], notes:"" }],
    chapters:[{ id:ch1, title:"第一章　残響の芽吹き", notes:"旅立ちから帝都到着まで。", relatedScenes:[sc1,sc2,sc3] }],
    nowDate:"531-02-20",
    scenes:[
      { id:sc1, title:"旅立ちの朝", startDate:"531-01-01", endDate:"", relatedChapterId:ch1, relatedLocationId:loc1,
        script:"霧の晴れ間から、朝日が差し込む。\n「準備はできたかい、縁」\n「……うん、兄さん」",
        notes:"", relatedCharacters:[c1,c2], relatedTerms:[term1] },
      { id:sc2, title:"薬草街の再会", startDate:"531-02-10", endDate:"", relatedChapterId:ch1, relatedLocationId:loc2,
        script:"薬草の匂いが鼻を刺す路地の奥で、遠野灯は待っていた。",
        notes:"同じ日にもう一場面あります。年表で束ねて表示されます。", relatedCharacters:[c1,c2,c3], relatedTerms:[] },
      { id:sc3, title:"その夜、屋根の上で", startDate:"531-02-10", endDate:"", relatedChapterId:ch1, relatedLocationId:loc2,
        script:"「あの人を、まだ信じきれない」\n澪の声は、瓦の上を滑って消えた。",
        notes:"", relatedCharacters:[c2], relatedTerms:[] },
    ],
  });
};

// ===================== STORY EDITOR =====================
function StoryEditor({ data, setData, onBack, saveStatus, saveError, online, onRetrySave, route, onNavigate, isPremium, onSaveIdea }) {
  const [activeTab,setActiveTab]=useState("write");
  const [sub,setSub]=useState({write:"chapters",world:"groups"});
  const [deskView,setDeskView]=useState(null);
  const [defOpen,setDefOpen]=useState(false);
  const [defView,setDefView]=useState(null);
  const [modal,setModal]=useState(null);
  const [confirmBox,setConfirmBox]=useState(null);
  const [searchOpen,setSearchOpen]=useState(false);
  const [charViewId,setCharViewId]=useState((route&&route.charId)||null);
  const [charLayout,setCharLayout]=useState(localStorage.getItem("tl_charLayout")==="face"?"face":"list");
  const [charSort,setCharSort]=useState({key:"manual",asc:true});
  const [charFilterOpen,setCharFilterOpen]=useState(false);
  const [charFilter,setCharFilter]=useState({chapterId:"",groupId:"",params:{}});
  const isDesktop=useIsDesktop();

  // URLの画面キーを、スマホのタブ／PCのサイドバー選択に翻訳する
  const applySection=(key,charId)=>{
    if(!key){ setDefView(null); setDeskView(null); setCharViewId(charId||null); return; }
    if(MORE.includes(key)){ setDefView(key); setDeskView(key); setCharViewId(null); return; }
    setDefView(null); setDeskView(key);
    const t=TABS.find(x=>x.view===key||(x.subs&&x.subs.includes(key)));
    if(t){ setActiveTab(t.key); if(t.subs) setSub(p=>({...p,[t.key]:key})); }
    setCharViewId(key==="characters"?(charId||null):null);
  };
  // 画面を移るときは、状態を変えると同時にURLも書き換える
  const goSection=(key,charId)=>{ applySection(key,charId); onNavigate&&onNavigate(key,charId||null); };
  const routeSec=route?route.section:null, routeChar=route?route.charId:null;
  // ブラウザの戻る/進むでURLが変わったら、その場所へ移る
  useEffect(()=>{ applySection(routeSec,routeChar); },[routeSec,routeChar]);
  const tabSection=(tabKey)=>{ const t=TABS.find(x=>x.key===tabKey)||TABS[0]; return t.subs?(sub[t.key]||t.subs[0]):t.view; };

  const openChar=(id)=>{ goSection("characters",id); };
  const importRef=useRef();
  const upd=useCallback(fn=>setData(p=>fn(p)),[setData]);
  const upsert=useCallback((key,item)=>upd(p=>{const l=[...p[key]];const i=l.findIndex(x=>x.id===item.id);if(i>=0)l[i]=item;else l.push(item);return{...p,[key]:l};}),[upd]);
  const setFamily=useCallback((fn,sortFn)=>upd(p=>({...p,family:fn?fn(p.family||[]):(p.family||[]),familySort:sortFn?sortFn(p.familySort||{}):(p.familySort||{})})),[upd]);
  const del=useCallback((key,id)=>{upd(p=>{ const n={...p,[key]:p[key].filter(x=>x.id!==id)}; if(key==="characters"&&p.family){ n.family=p.family.filter(l=>l.a!==id&&l.b!==id); } if(key==="characters"&&p.events){ n.events=p.events.map(e=>(e.relatedCharacters||[]).includes(id)?{...e,relatedCharacters:e.relatedCharacters.filter(x=>x!==id)}:e); } return n; });setModal(null);if(key==="characters")setCharViewId(null);},[upd]);
  const moveEntity=useCallback((key,idx,dir)=>upd(p=>{const items=[...p[key]];const ni=idx+dir;if(ni<0||ni>=items.length) return p;[items[idx],items[ni]]=[items[ni],items[idx]];return{...p,[key]:items};}),[upd]);
  const setLayout=(v)=>{ setCharLayout(v); localStorage.setItem("tl_charLayout",v); };

  const alertSaveFail=(e)=>setConfirmBox({ title:"書き出せませんでした", body:"ファイルを保存できませんでした。もう一度お試しください。\n（"+String((e&&e.message)||e)+"）", okLabel:"閉じる", safe:true, alone:true });
  const exportData=useCallback(()=>{ saveTextFile(`${data.storyTitle||"story"}_${new Date().toISOString().slice(0,10)}.json`, JSON.stringify(data,null,2), "application/json").catch(e=>alertSaveFail(e)); },[data]);
  const exportMarkdown=useCallback(()=>{
    let md=`# ${data.storyTitle||"ストーリー"}\n\n`;
    if(data.storySynopsis) md+=`## あらすじ\n\n${data.storySynopsis}\n\n`;
    if(data.characters.length){ md+=`---\n\n## 登場人物\n\n`; data.characters.forEach(c=>{ md+=`### ${charName(c)}\n\n`; const lines=[]; const g=data.genders.find(x=>x.id===c.genderId); if(g) lines.push(`**性別:** ${g.name}`); if(c.birthday) lines.push(`**誕生日:** ${c.birthday}`); if(c.deathDate) lines.push(`**死亡日:** ${c.deathDate}`); const grps=c.relatedGroups.map(r=>{const grp=data.groups.find(x=>x.id===r.groupId);return grp?(r.position?`${grp.name}（${r.position}）`:grp.name):null;}).filter(Boolean); if(grps.length) lines.push(`**所属:** ${grps.join("、")}`); const rels=c.relatedCharacters.map(r=>{const ch=data.characters.find(x=>x.id===r.charId);if(!ch) return null;let s=charName(ch);const sub=[r.callName&&`${r.callName}と呼ぶ`,r.calledName&&`${r.calledName}と呼ばれる`].filter(Boolean);if(sub.length) s+=`（${sub.join("・")}）`;return s;}).filter(Boolean); if(rels.length) lines.push(`**関連人物:** ${rels.join("、")}`); data.parameters.forEach(p=>{ if(p.type==="long") return; const pv=paramDisplay(p,c.parameters.find(x=>x.paramId===p.id));if(pv) lines.push(`**${p.name}:** ${pv}`);}); const ab=c.abilities.map(a=>{const ap=data.abilityParams.find(x=>x.id===a.paramId);return ap?`${ap.name}: ${a.value}`:null;}).filter(Boolean); if(ab.length) lines.push(`**能力値:** ${ab.join(" / ")}`); if(lines.length) md+=lines.join("  \n")+"\n\n"; data.parameters.forEach(p=>{ if(p.type!=="long") return; const pv=paramDisplay(p,c.parameters.find(x=>x.paramId===p.id)); if(pv) md+=`#### ${p.name}\n\n${pv}\n\n`; }); if(c.notes) md+=`${c.notes}\n\n`; }); }
    if(data.groups.length){ md+=`---\n\n## 集団\n\n`; data.groups.forEach(g=>{ md+=`### ${g.name||"（無名）"}\n\n`; if(g.description) md+=`${g.description}\n\n`; const m=g.relatedCharacters.map(id=>{const ch=data.characters.find(c=>c.id===id);return ch?charName(ch):null;}).filter(Boolean); if(m.length) md+=`**メンバー:** ${m.join("、")}\n\n`; if(g.notes) md+=`${g.notes}\n\n`; }); }
    if(data.locations.length){ md+=`---\n\n## 場所\n\n`; data.locations.forEach(l=>{ md+=`### ${l.name||"（無名）"}\n\n`; if(l.description) md+=`${l.description}\n\n`; if(l.notes) md+=`${l.notes}\n\n`; }); }
    if(data.terms.length){ md+=`---\n\n## 用語集\n\n`; data.terms.forEach(t=>{ md+=`### ${t.name||"（無名）"}\n\n`; if(t.description) md+=`${t.description}\n\n`; }); }
    if(data.chapters.length){ md+=`---\n\n## 章構成\n\n`; data.chapters.forEach((ch,idx)=>{ md+=`### ${ch.title||`第${idx+1}章`}\n\n`; const sc=ch.relatedScenes.map(id=>data.scenes.find(s=>s.id===id)).filter(Boolean); if(sc.length) md+=`**シーン:** ${sc.map(s=>s.title||"（無題）").join("、")}\n\n`; if(ch.notes) md+=`${ch.notes}\n\n`; }); }
    if((data.events||[]).length){ md+=`---\n\n## 出来事\n\n`; [...data.events].sort((a,b)=>(dayIndex(data,a.startDate)??Infinity)-(dayIndex(data,b.startDate)??Infinity)).forEach(e=>{ md+=`### ${e.title||"（無題の出来事）"}\n\n`; const l=[]; if(e.startDate) l.push(`**日付:** ${dateLabel(data,e.startDate)}${e.endDate&&e.endDate!==e.startDate?` 〜 ${dateLabel(data,e.endDate)}`:""}`); const cs=(e.relatedCharacters||[]).map(id=>data.characters.find(c=>c.id===id)).filter(Boolean).map(charName); if(cs.length) l.push(`**関わる人物:** ${cs.join("、")}`); if(l.length) md+=l.join("  \n")+"\n\n"; if(e.notes) md+=`${e.notes}\n\n`; }); }
    if(data.scenes.length){ md+=`---\n\n## シーン\n\n`; data.scenes.forEach(s=>{ md+=`### ${s.title||"（無題）"}\n\n`; const info=[]; if(s.startDate){let d=s.startDate;if(s.endDate&&s.endDate!==s.startDate)d+=` → ${s.endDate}`;info.push(`**日時:** ${d}`);} const chap=data.chapters.find(c=>c.id===s.relatedChapterId);if(chap) info.push(`**章:** ${chap.title||"（無題）"}`); const loc=data.locations.find(l=>l.id===s.relatedLocationId);if(loc) info.push(`**場所:** ${loc.name}`); const chars=s.relatedCharacters.map(id=>{const ch=data.characters.find(c=>c.id===id);return ch?charName(ch):null;}).filter(Boolean); if(chars.length) info.push(`**登場人物:** ${chars.join("、")}`); if(info.length) md+=info.join("  \n")+"\n\n"; if(s.notes) md+=`${s.notes}\n\n`; if(s.script) md+=`\`\`\`\n${s.script}\n\`\`\`\n\n`; }); }
    saveTextFile(`${data.storyTitle||"story"}.md`, md, "text/markdown;charset=utf-8").catch(e=>alertSaveFail(e));
  },[data]);
  const handleImport=useCallback((e)=>{
    const file=e.target.files[0]; if(!file) return;
    const reader=new FileReader();
    reader.onload=(ev)=>{
      try {
        const imported=norm(JSON.parse(ev.target.result));
        setConfirmBox({ title:"バックアップから復元", body:`この作品の中身を、選んだファイルの内容で上書きします。\n今の内容は元に戻せません。\n\n読み込むデータ：人物 ${imported.characters.length} / シーン ${imported.scenes.length} / 章 ${imported.chapters.length}`, okLabel:"復元する", run:()=>setData(imported) });
      } catch {
        setConfirmBox({ title:"読み込めませんでした", body:"JSONの形式が正しくないようです。このアプリで書き出したファイルか確認してください。", okLabel:"閉じる", safe:true, alone:true });
      }
    };
    reader.readAsText(file); e.target.value="";
  },[setData]);

  const saveChar=useCallback(ch=>{ upd(p=>{ const chars=[...p.characters]; const i=chars.findIndex(c=>c.id===ch.id); if(i>=0) chars[i]=ch; else chars.push(ch); const rev=d=>d==="to"?"from":d==="from"?"to":"both"; const syncedChars=chars.map(other=>{ if(other.id===ch.id) return other; const a=ch.relatedCharacters.find(r=>r.charId===other.id); const b=other.relatedCharacters.find(r=>r.charId===ch.id); if(a){ const recip={charId:ch.id,callName:a.calledName||"",calledName:a.callName||"",relTypeId:b?(b.relTypeId||""):"",direction:"both"}; if(b) return{...other,relatedCharacters:other.relatedCharacters.map(r=>r.charId===ch.id?recip:r)}; return{...other,relatedCharacters:[...other.relatedCharacters,recip]}; } else { if(b) return{...other,relatedCharacters:other.relatedCharacters.filter(r=>r.charId!==ch.id)}; return other; } }); const groups=p.groups.map(g=>{const linked=ch.relatedGroups.some(r=>r.groupId===g.id),has=g.relatedCharacters.includes(ch.id);if(linked&&!has) return{...g,relatedCharacters:[...g.relatedCharacters,ch.id]};if(!linked&&has) return{...g,relatedCharacters:g.relatedCharacters.filter(id=>id!==ch.id)};return g;}); return{...p,characters:syncedChars,groups}; }); setModal(null); },[upd]);
  const saveGroup=useCallback(g=>{upd(p=>{const groups=[...p.groups];const i=groups.findIndex(x=>x.id===g.id);if(i>=0)groups[i]=g;else groups.push(g);const characters=p.characters.map(ch=>{const inGroup=g.relatedCharacters.includes(ch.id),hasGroup=ch.relatedGroups.some(r=>r.groupId===g.id);if(inGroup&&!hasGroup) return{...ch,relatedGroups:[...ch.relatedGroups,{groupId:g.id,position:(g.memberNotes||{})[ch.id]||""}]};if(!inGroup&&hasGroup) return{...ch,relatedGroups:ch.relatedGroups.filter(r=>r.groupId!==g.id)};return ch;});return{...p,groups,characters};});setModal(null);},[upd]);
  const applyAbilityToAllSilent=useCallback((paramId)=>{ upd(p=>({...p,characters:p.characters.map(ch=>{ const stages=(ch.abilityStages&&ch.abilityStages.length?ch.abilityStages:[{id:uid(),name:"現在",abilities:ch.abilities||[]}]).map(st=>{ if(st.abilities.some(a=>a.paramId===paramId)) return st; return {...st,abilities:[...st.abilities,{paramId,value:50}]}; }); return {...ch,abilityStages:stages}; })})); },[upd]);
  const saveRelationPair=useCallback((aId,bId,ra,rb)=>{ upd(p=>({...p,characters:p.characters.map(ch=>{
    if(ch.id===aId) return {...ch,relatedCharacters:[...ch.relatedCharacters.filter(r=>r.charId!==bId),ra]};
    if(ch.id===bId) return {...ch,relatedCharacters:[...ch.relatedCharacters.filter(r=>r.charId!==aId),rb]};
    return ch; })})); },[upd]);
  const removeRelationPair=useCallback((aId,bId)=>{ upd(p=>({...p,characters:p.characters.map(ch=>{
    if(ch.id===aId) return {...ch,relatedCharacters:ch.relatedCharacters.filter(r=>r.charId!==bId)};
    if(ch.id===bId) return {...ch,relatedCharacters:ch.relatedCharacters.filter(r=>r.charId!==aId)};
    return ch; })})); },[upd]);
  const [saveOpen,setSaveOpen]=useState(false);
  const SaveMark = () => (
    saveStatus==="demo"
      ? <span style={{ fontSize:10.5,color:C.hint,flexShrink:0 }}>保存されません</span>
    : saveStatus==="error"
      ? <button onClick={()=>setSaveOpen(true)} style={{ display:"flex",alignItems:"center",gap:4,border:`0.5px solid ${C.danger}`,background:C.danger+"12",borderRadius:20,padding:"3px 10px",cursor:"pointer",fontFamily:"inherit",flexShrink:0 }}>
          <Ico n="info" s={12} c={C.danger}/><span style={{ fontSize:10.5,color:C.danger }}>保存できていません</span>
        </button>
    : saveStatus==="local"
      ? <span style={{ fontSize:10.5,color:C.sub,flexShrink:0 }}>端末に保存</span>
      : <span style={{ fontSize:10.5,color:C.hint,opacity:saveStatus==="saving"?1:0.6,minWidth:44,textAlign:"right",flexShrink:0 }}>{saveStatus==="saving"?"保存中":"✓ 保存"}</span>
  );
  const saveDialog = saveOpen&&(
    <Modal compact title="保存できていません" onClose={()=>setSaveOpen(false)} footer={<><Btn onClick={()=>setSaveOpen(false)}>閉じる</Btn><div style={{ flex:1 }}/><Btn variant="primary" onClick={()=>{ onRetrySave&&onRetrySave(); setSaveOpen(false); }}>もう一度保存する</Btn></>}>
      <div style={{ fontSize:13,color:C.text,lineHeight:1.95,marginBottom:12 }}>
        書いた内容は<b>この端末には保存されています</b>が、まだサーバーに送れていません。つながり次第、自動で送ります。
      </div>
      <div style={{ fontSize:12,color:C.danger,lineHeight:1.8,background:C.danger+"10",border:`0.5px solid ${C.danger}`,borderRadius:10,padding:"10px 12px",marginBottom:12,wordBreak:"break-word" }}>{saveError||"原因が分かりませんでした。"}</div>
      <div style={{ fontSize:11.5,color:C.hint,lineHeight:1.9 }}>
        すぐに送りたいときは「もう一度保存する」を押してください。何度やってもうまくいかないときは、その他 → 作品の設定 →「JSONでバックアップ」で手元に控えておくと安全です。
      </div>
    </Modal>
  );
  const offlineBar = online===false&&(
    <div style={{ background:C.tag,borderBottom:`0.5px solid ${C.border}`,padding:"7px 14px",fontSize:11.5,color:C.sub,textAlign:"center",flexShrink:0 }}>
      オフラインです。書いた内容はこの端末に保存され、つながったら自動で同期されます。
    </div>
  );
  const [imgMig,setImgMig]=useState(null);
  const embeddedCount = data.characters.filter(c=>isEmbedded(c.image)).length;
  const migrateImages=useCallback(async()=>{
    const targets=data.characters.filter(c=>isEmbedded(c.image));
    if(targets.length===0){ setConfirmBox({title:"移す画像はありません",body:"この作品の画像は、すべて軽い形式で保存されています。",okLabel:"閉じる",safe:true,alone:true}); return; }
    setImgMig({total:targets.length,done:0,failed:0});
    const map={}; let failed=0;
    for(let i=0;i<targets.length;i++){
      try { const blob=await (await fetch(targets[i].image)).blob(); map[targets[i].id]=await uploadImage(blob); }
      catch(e){ failed++; }
      setImgMig({total:targets.length,done:i+1,failed});
    }
    if(Object.keys(map).length) upd(p=>({...p,characters:p.characters.map(c=>map[c.id]?{...c,image:map[c.id]}:c)}));
    setImgMig(null);
    setConfirmBox({ title:"画像を軽くしました",
      body:`${Object.keys(map).length}件の画像を別の場所へ移しました。${failed?`\n${failed}件は移せませんでした。もう一度お試しください。`:""}\n\nこの作品を開くときの通信量が大きく減ります。`,
      okLabel:"閉じる", safe:true, alone:true });
  },[data,upd]);
  const moveNodes=useCallback((patch)=>upd(p=>({...p,graphPositions:{...(p.graphPositions||{}),...patch}})),[upd]);
  const resetNodes=useCallback(()=>upd(p=>({...p,graphPositions:{}})),[upd]);
  const saveScene=useCallback(sc=>{upd(p=>{const scenes=[...p.scenes];const i=scenes.findIndex(s=>s.id===sc.id);if(i>=0)scenes[i]=sc;else scenes.push(sc);const chapters=p.chapters.map(ch=>{const linked=sc.relatedChapterId===ch.id,has=ch.relatedScenes.includes(sc.id);if(linked&&!has) return{...ch,relatedScenes:[...ch.relatedScenes,sc.id]};if(!linked&&has) return{...ch,relatedScenes:ch.relatedScenes.filter(id=>id!==sc.id)};return ch;});return{...p,scenes,chapters};});setModal(null);},[upd]);
  const saveChapter=useCallback(ch=>{upd(p=>{const chapters=[...p.chapters];const i=chapters.findIndex(c=>c.id===ch.id);if(i>=0)chapters[i]=ch;else chapters.push(ch);const scenes=p.scenes.map(sc=>{const inChap=ch.relatedScenes.includes(sc.id);if(inChap&&sc.relatedChapterId!==ch.id) return{...sc,relatedChapterId:ch.id};if(!inChap&&sc.relatedChapterId===ch.id) return{...sc,relatedChapterId:""};return sc;});return{...p,chapters,scenes};});setModal(null);},[upd]);

  // ---------- one registry, used by both phone tabs and desktop sidebar ----------
  const SECTIONS = {
    chapters:    { label:"章",         icon:"book",   color:"#9B7DD4" },
    scenes:      { label:"シーン",     icon:"scene",  color:"#5B9BD5" },
    count:       { label:"文字数",     icon:"chart" },
    characters:  { label:"人物",       icon:"person", color:"#E8916E" },
    groups:      { label:"集団",       icon:"group",  color:"#D9618A" },
    locations:   { label:"場所",       icon:"pin",    color:"#4CAF82" },
    terms:       { label:"用語",       icon:"term",   color:"#C0392B" },
    graph:       { label:"相関図",     icon:"share" },
    family:      { label:"家系図",     icon:"tree" },
    pairs:       { label:"ネタさがし", icon:"bulb" },
    timeline:    { label:"年表",       icon:"calendar" },
    storySettings:{label:"作品の設定", icon:"settings" },
    calendar:    { label:"暦と元号",   icon:"calendar" },
    genders:     { label:"性別",       icon:"gender", color:"#D9618A" },
    parameters:  { label:"自由項目",   icon:"param",  color:"#7B8DA6" },
    abilityParams:{label:"能力の軸",   icon:"radar",  color:"#F59E0B" },
    relationTypes:{label:"関係の種類", icon:"link",   color:"#5B9BD5" },
  };
  const TABS = [
    { key:"write", label:"執筆",   icon:"pencil", subs:["chapters","scenes"] },
    { key:"cast",  label:"人物",   icon:"person", view:"characters" },
    { key:"world", label:"世界観", icon:"world",  subs:["groups","locations","terms"] },
    { key:"link",  label:"関係",   icon:"share",  subs:["graph","family"] },
    { key:"time",  label:"年表",   icon:"calendar", view:"timeline" },
  ];
  const MORE = ["pairs","count","calendar","genders","parameters","abilityParams","relationTypes","storySettings"];
  // 画面を切り替えてもスクロール位置が残るよう、タブの中身は常に生かしておく
  const LIVE_KEYS = ["chapters","scenes","characters","groups","locations","terms","graph","family","timeline"];

  const layoutToggle=(
    <div style={{ display:"flex",background:C.bg,borderRadius:9,padding:2 }}>
      {[["list","list"],["face","person"]].map(([k,ic])=>(
        <button key={k} onClick={()=>setLayout(k)} style={{ width:32,height:27,borderRadius:7,border:"none",background:charLayout===k?C.surface:"transparent",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",boxShadow:charLayout===k?"0 1px 2px rgba(0,0,0,0.08)":"none" }}><Ico n={ic} s={14} c={charLayout===k?C.text:C.hint}/></button>
      ))}
    </div>
  );
  // 並び替え：数字が入っていれば数として、そうでなければ五十音で。未入力は常に最後
  const firstNum=(v)=>{ const m=String(v==null?"":v).match(/-?\d+(\.\d+)?/); return m?parseFloat(m[0]):null; };
  const sortedChars=(()=>{
    const cs=[...data.characters];
    if(charSort.key==="manual") return cs;
    const dir=charSort.asc?1:-1;
    const val=(c)=>{
      if(charSort.key==="name") return charFuri(c)||charName(c);
      if(charSort.key==="birth") return dayIndex(data,c.birthday);
      if(charSort.key.startsWith("p:")){ const pid=charSort.key.slice(2); const def=data.parameters.find(x=>x.id===pid); const e=c.parameters.find(x=>x.paramId===pid); return def?paramDisplay(def,e):""; }
      return "";
    };
    cs.sort((a,b)=>{
      const va=val(a), vb=val(b);
      const ea=(va===null||va===undefined||va===""), eb=(vb===null||vb===undefined||vb==="");
      if(ea&&eb) return 0; if(ea) return 1; if(eb) return -1;
      if(typeof va==="number"&&typeof vb==="number") return (va-vb)*dir;
      const na=firstNum(va), nb=firstNum(vb);
      if(na!==null&&nb!==null&&na!==nb) return (na-nb)*dir;
      return String(va).localeCompare(String(vb),"ja")*dir;
    });
    return cs;
  })();
  const manualOrder = charSort.key==="manual";

  // 章に出てくる人物：章 → その章のシーン → 各シーンの登場人物、を集めて重複を除く
  const charIdsInChapter=(chapterId)=>{
    const ch=data.chapters.find(c=>c.id===chapterId);
    if(!ch) return null;
    const sceneIds=new Set(ch.relatedScenes||[]);
    data.scenes.forEach(s=>{ if(s.relatedChapterId===chapterId) sceneIds.add(s.id); });
    const ids=new Set();
    data.scenes.forEach(s=>{ if(sceneIds.has(s.id)) (s.relatedCharacters||[]).forEach(id=>ids.add(id)); });
    return ids;
  };
  const filterByChapter = charFilter.chapterId ? charIdsInChapter(charFilter.chapterId) : null;
  const filterByGroup = (()=>{ if(!charFilter.groupId) return null; const g=data.groups.find(x=>x.id===charFilter.groupId); return new Set(g?(g.relatedCharacters||[]):[]); })();
  const selectParams = data.parameters.filter(p=>paramIsSelect(p)&&paramOpts(p).length>0);
  const paramFilters = Object.entries(charFilter.params||{}).filter(([pid,oid])=>oid&&selectParams.some(p=>p.id===pid));
  const charFilterActive = !!(filterByChapter||filterByGroup||paramFilters.length);
  const matchParams = c => paramFilters.every(([pid,oid])=>paramValueIds(c.parameters.find(x=>x.paramId===pid)).includes(oid));
  const shownChars = sortedChars.filter(c=>(!filterByChapter||filterByChapter.has(c.id))&&(!filterByGroup||filterByGroup.has(c.id))&&matchParams(c));
  const canReorder = manualOrder && !charFilterActive;
  const chapterLabel=(id)=>{ const c=data.chapters.find(x=>x.id===id); return c?(c.title||"（無題）"):""; };
  const groupLabel=(id)=>{ const g=data.groups.find(x=>x.id===id); return g?(g.name||"（無名）"):""; };
  const optionLabel=(pid,oid)=>{ const p=data.parameters.find(x=>x.id===pid); const o=p?paramOpts(p).find(x=>x.id===oid):null; return o?o.label:""; };
  const setParamFilter=(pid,oid)=>setCharFilter(v=>({...v,params:{...(v.params||{}),[pid]:oid}}));
  const clearCharFilter=()=>setCharFilter({chapterId:"",groupId:"",params:{}});

  const charSortBar=(
    <div style={{ display:"flex",flexDirection:"column",gap:8 }}>
      <div style={{ display:"flex",gap:6,alignItems:"center" }}>
        <span style={{ fontSize:10.5,color:C.hint,flexShrink:0,letterSpacing:"0.05em" }}>並び</span>
        <select value={charSort.key} onChange={e=>setCharSort(v=>({...v,key:e.target.value}))} style={{ ...IS(),flex:1,minWidth:0,padding:"7px 9px",cursor:"pointer" }}>
          <option value="manual">登録順（自分で並べ替え）</option>
          <option value="name">名前（ふりがな）</option>
          <option value="birth">生まれた順</option>
          {data.parameters.map(p=><option key={p.id} value={"p:"+p.id}>{p.name||"（無名）"}</option>)}
        </select>
        <button onClick={()=>setCharSort(v=>({...v,asc:!v.asc}))} disabled={manualOrder} style={{ flexShrink:0,padding:"0 12px",minHeight:38,borderRadius:10,border:`0.5px solid ${C.border}`,background:"transparent",color:manualOrder?C.hint:C.sub,opacity:manualOrder?0.35:1,cursor:manualOrder?"default":"pointer",fontFamily:"inherit",fontSize:11.5 }}>{charSort.asc?"小さい順":"大きい順"}</button>
        <button onClick={()=>setCharFilterOpen(o=>!o)} style={{ flexShrink:0,display:"flex",alignItems:"center",gap:5,padding:"0 11px",minHeight:38,borderRadius:10,border:`0.5px solid ${charFilterActive?"transparent":C.border}`,background:charFilterActive?SECTIONS.characters.color:"transparent",cursor:"pointer",fontFamily:"inherit",fontSize:11.5,color:charFilterActive?"#fff":C.sub }}>
          <Ico n="filter" s={13} c={charFilterActive?"#fff":C.sub}/>絞り込み
        </button>
      </div>

      {charFilterOpen&&(
        <div style={{ background:C.bg,borderRadius:11,padding:"11px 11px 12px",display:"flex",flexDirection:"column",gap:9 }}>
          <div style={{ display:"flex",gap:7,alignItems:"center" }}>
            <span style={{ fontSize:10.5,color:C.hint,flexShrink:0,width:24 }}>章</span>
            <select value={charFilter.chapterId} onChange={e=>setCharFilter(v=>({...v,chapterId:e.target.value}))} style={{ ...IS(),flex:1,minWidth:0,padding:"7px 9px",cursor:"pointer",background:C.surface }}>
              <option value="">すべての章</option>
              {data.chapters.map(c=><option key={c.id} value={c.id}>{c.title||"（無題）"}</option>)}
            </select>
          </div>
          <div style={{ display:"flex",gap:7,alignItems:"center" }}>
            <span style={{ fontSize:10.5,color:C.hint,flexShrink:0,width:24 }}>集団</span>
            <select value={charFilter.groupId} onChange={e=>setCharFilter(v=>({...v,groupId:e.target.value}))} style={{ ...IS(),flex:1,minWidth:0,padding:"7px 9px",cursor:"pointer",background:C.surface }}>
              <option value="">すべての集団</option>
              {data.groups.map(g=><option key={g.id} value={g.id}>{g.name||"（無名）"}</option>)}
            </select>
          </div>
          {selectParams.map(p=>(
            <div key={p.id} style={{ display:"flex",gap:7,alignItems:"center" }}>
              <span style={{ fontSize:10.5,color:C.hint,flexShrink:0,width:52,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap" }}>{p.name}</span>
              <select value={(charFilter.params||{})[p.id]||""} onChange={e=>setParamFilter(p.id,e.target.value)} style={{ ...IS(),flex:1,minWidth:0,padding:"7px 9px",cursor:"pointer",background:C.surface }}>
                <option value="">すべて</option>
                {paramOpts(p).map(o=><option key={o.id} value={o.id}>{o.label}</option>)}
              </select>
            </div>))}
          <div style={{ fontSize:10.5,color:C.hint,lineHeight:1.8 }}>章を選ぶと、その章のシーンに登場する人物だけが表示されます。</div>
          <div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",gap:8 }}>
            <span style={{ fontSize:11.5,color:C.sub }}>{charFilterActive?`${shownChars.length}名を表示中`:`全${data.characters.length}名`}</span>
            <button onClick={clearCharFilter} disabled={!charFilterActive} style={{ padding:"6px 13px",borderRadius:9,border:`0.5px solid ${C.border}`,background:"transparent",color:charFilterActive?C.sub:C.hint,opacity:charFilterActive?1:0.4,cursor:charFilterActive?"pointer":"default",fontFamily:"inherit",fontSize:11.5 }}>解除</button>
          </div>
        </div>
      )}

      {!charFilterOpen&&charFilterActive&&(
        <div style={{ display:"flex",gap:5,flexWrap:"wrap",alignItems:"center" }}>
          {charFilter.chapterId&&<Tag label={`章：${chapterLabel(charFilter.chapterId)}`} onRemove={()=>setCharFilter(v=>({...v,chapterId:""}))}/>}
          {charFilter.groupId&&<Tag label={`集団：${groupLabel(charFilter.groupId)}`} onRemove={()=>setCharFilter(v=>({...v,groupId:""}))}/>}
          {paramFilters.map(([pid,oid])=>{ const p=data.parameters.find(x=>x.id===pid); return <Tag key={pid} label={`${p?p.name:""}：${optionLabel(pid,oid)}`} onRemove={()=>setParamFilter(pid,"")}/>; })}
        </div>
      )}
    </div>
  );

  const charFilterEmpty=(
    <div style={{ padding:"46px 26px",textAlign:"center" }}>
      <div style={{ fontSize:13,color:C.sub,marginBottom:6 }}>この条件に当てはまる人物がいません</div>
      <div style={{ fontSize:11.5,color:C.hint,lineHeight:1.9,marginBottom:16 }}>章で絞った場合、その章のシーンに登場人物が紐付いていないと表示されません。</div>
      <Btn small onClick={clearCharFilter}>絞り込みを解除</Btn>
    </div>
  );

  const charListEl = <EntityList title="人物" icon="person" iconColor={SECTIONS.characters.color} items={shownChars} onAdd={()=>setModal({type:"character"})} onEdit={it=>openChar(it.id)} onDelete={id=>del("characters",id)} renderName={charName} renderImage={c=>c.image||null} renderSubtitle={c=>{const g=data.genders.find(x=>x.id===c.genderId);return[g?g.name:null,ageText(data,c),c.birthday?`${dateLabel(data,c.birthday)}生`:null].filter(Boolean).join(" · ")||null;}} renderTags={c=>c.relatedGroups.slice(0,2).map(r=>{const g=data.groups.find(x=>x.id===r.groupId);return g?{label:r.position?`${g.name}（${r.position}）`:g.name}:null;}).filter(Boolean)} onMoveUp={canReorder?(i=>moveEntity("characters",i,-1)):undefined} onMoveDown={canReorder?(i=>moveEntity("characters",i,1)):undefined} headerExtra={layoutToggle} subHeader={charSortBar} emptyEl={charFilterActive?charFilterEmpty:undefined} body={charLayout==="face"?<FaceGrid chars={shownChars} onOpen={c=>openChar(c.id)}/>:undefined}/>;

  const simpleList=(key,extra)=>{ const sc=SECTIONS[key]; return <EntityList title={sc.label} icon={sc.icon} iconColor={sc.color} items={data[key]} onAdd={()=>setModal({type:extra.modal})} onEdit={it=>setModal({type:extra.modal,item:it})} onDelete={extra.onDelete||(id=>del(key,id))} renderName={extra.renderName} renderSubtitle={extra.renderSubtitle} onMoveUp={i=>moveEntity(key,i,-1)} onMoveDown={i=>moveEntity(key,i,1)} headerExtra={extra.headerExtra}/>; };

  const viewEl=(key)=>{
    switch(key){
      case "chapters": return <ChapterBoard data={data} onOpenChapter={ch=>setModal({type:"chapter",item:ch})} onOpenScene={sc=>setModal({type:"scene",item:sc})} onAddChapter={()=>setModal({type:"chapter"})} onAddScene={cid=>setModal({type:"scene",preset:{relatedChapterId:cid}})} onMoveChapter={(i,d)=>moveEntity("chapters",i,d)}/>;
      case "count": return <div style={{ flex:1,display:"flex",flexDirection:"column",overflow:"hidden",paddingTop:12 }}><WordCountView data={data}/></div>;
      case "characters": return charListEl;
      case "graph": return <RelationGraph data={data} onOpenChar={ch=>openChar(ch.id)} onEditRel={(a,b)=>setModal({type:"relation",item:{charId:a,otherId:b}})} onMoveNodes={moveNodes} onResetNodes={resetNodes}/>;
      case "pairs": return <NetaFinder data={data} onSaveIdea={onSaveIdea} onOpenChar={id=>openChar(id)}/>;
      case "family": return <FamilyTreeView data={data} isPremium={true} onOpenChar={id=>openChar(id)} setFamily={setFamily}/>;
      case "timeline": return <TimelineView data={data} onEditScene={sc=>setModal({type:"scene",item:sc})} onEditEvent={ev=>setModal({type:"event",item:ev})} onAddEvent={()=>setModal({type:"event"})} onOpenChar={id=>openChar(id)}/>;
      case "scenes": return simpleList("scenes",{modal:"scene",renderName:s=>s.title||"（無題）",renderSubtitle:s=>{const ch=data.chapters.find(c=>c.id===s.relatedChapterId);return[dateLabel(data,s.startDate),ch?ch.title:null,s.script?`${countChars(s.script)}字`:null].filter(Boolean).join(" · ")||null;}});
      case "groups": return simpleList("groups",{modal:"group",renderName:g=>g.name||"（無名）",renderSubtitle:g=>`${g.relatedCharacters.length}名が所属`});
      case "locations": return simpleList("locations",{modal:"location",renderName:l=>l.name||"（無名）",renderSubtitle:l=>l.description?l.description.slice(0,36):null});
      case "terms": return simpleList("terms",{modal:"term",renderName:t=>t.name||"（無名）",renderSubtitle:t=>t.description?t.description.slice(0,36):null});
      case "genders": return simpleList("genders",{modal:"gender",renderName:g=>g.name||"（無名）",renderSubtitle:g=>g.color});
      case "parameters": return simpleList("parameters",{modal:"parameter",headerExtra:<ParamTemplateButton data={data} onAdd={list=>upd(p=>({...p,parameters:[...p.parameters,...list]}))}/>,renderName:p=>p.name||"（無名）",renderSubtitle:p=>{ const t=p.type==="long"?"長文（メモ）":p.type==="select"?`選択式・${paramOpts(p).length}個の選択肢`:p.type==="multi"?`選択式（複数）・${paramOpts(p).length}個の選択肢`:"自由入力"; return p.description?`${t} · ${p.description.slice(0,24)}`:t; }});
      case "abilityParams": return simpleList("abilityParams",{modal:"abilityParam",renderName:p=>p.name||"（無名）",renderSubtitle:()=>"能力値チャートの軸",onDelete:id=>{const p=data.abilityParams.find(x=>x.id===id);setConfirmBox({title:"能力の軸を削除",body:`「${p?p.name:""}」を削除します。全人物のこの項目の値も消えます。`,run:()=>del("abilityParams",id)});}});
      case "relationTypes": return simpleList("relationTypes",{modal:"relationType",renderName:t=>t.name||"（無名）",renderSubtitle:()=>"つながりの線につく名前と色",onDelete:id=>{const t=data.relationTypes.find(x=>x.id===id);setConfirmBox({title:"関係の種類を削除",body:`「${t?t.name:""}」を削除します。`,run:()=>del("relationTypes",id)});}});
      case "calendar": return <CalendarSettings data={data} upd={upd}/>;
      case "storySettings": return (<div style={{ flex:1,overflowY:"auto",padding:16 }}><div style={{ maxWidth:620,margin:"0 auto" }}><Inp label="作品タイトル" value={data.storyTitle} onChange={v=>upd(p=>({...p,storyTitle:v}))} placeholder="タイトルを入力..."/><Inp label="あらすじ" value={data.storySynopsis} onChange={v=>upd(p=>({...p,storySynopsis:v}))} rows={5} placeholder="作品の概要..."/>
<Divider/>
<DateInp cal={data.calendar} around={data.nowDate} label="作中の「現在」" value={data.nowDate} onChange={v=>upd(p=>({...p,nowDate:v}))}/>
<div style={{ fontSize:11,color:C.hint,lineHeight:1.9,marginTop:-6 }}>人物一覧や人物ページに出る年齢は、この日を基準に計算されます。物語がいま何年何月なのかを入れてください。空のままだと、独自の暦を使っている作品では年齢が出ません（現実の暦のままなら今日の日付が使われます）。</div>
<Divider/><Field label="バックアップ"><div style={{ display:"flex",flexDirection:"column",gap:8 }}><Btn icon="download" onClick={exportData}>JSONでバックアップ</Btn><div><Btn icon="upload" onClick={()=>importRef.current.click()}>JSONを復元</Btn><input ref={importRef} type="file" accept=".json" style={{ display:"none" }} onChange={handleImport}/></div></div></Field><Divider/><Field label="画像の保存形式">
  {embeddedCount>0?(<>
    <div style={{ fontSize:12,color:C.text,lineHeight:1.9,marginBottom:10 }}>
      この作品には、データの中に直接埋め込まれた画像が<b>{embeddedCount}件</b>あります。<br/>
      そのままでも使えますが、作品を開くたび・保存するたびに画像ごと通信するため、動作が重くなります。
    </div>
    <Btn icon="upload" onClick={migrateImages}>{imgMig?`移動中... ${imgMig.done} / ${imgMig.total}`:"画像を軽くする"}</Btn>
    <div style={{ fontSize:11,color:C.hint,lineHeight:1.8,marginTop:8 }}>画像は別の保管場所へ移り、作品データには住所だけが残ります。見た目は何も変わりません。途中で失敗した画像は元のまま残るので、何度実行しても安全です。</div>
  </>):(
    <div style={{ fontSize:12,color:C.sub,lineHeight:1.9 }}>この作品の画像は、すべて軽い形式で保存されています。</div>
  )}
</Field><Divider/><Field label="書き出し"><div style={{ display:"flex",flexDirection:"column",gap:8 }}><Btn icon="download" onClick={exportMarkdown}>Markdownで書き出し（.md）</Btn><div style={{ fontSize:11,color:C.hint,lineHeight:1.7 }}>登場人物・シーン・章・用語など全情報を書き出します。</div></div></Field></div></div>);
      default: return null;
    }
  };

  const renderModal=()=>{
    if(!modal) return null; const {type,item,preset}=modal;
    const km={character:"characters",scene:"scenes",chapter:"chapters",group:"groups",location:"locations",term:"terms",gender:"genders",parameter:"parameters",abilityParam:"abilityParams",relationType:"relationTypes",event:"events"};
    const D=(item&&km[type])?()=>del(km[type],item.id):null;
    if(type==="relation") return <RelationEdit charId={item.charId} otherId={item.otherId} data={data} onSave={(a,b,ra,rb)=>{ saveRelationPair(a,b,ra,rb); setModal(null); }} onRemove={()=>{ removeRelationPair(item.charId,item.otherId); setModal(null); }} onClose={()=>setModal(null)}/>;
    if(type==="character") return <CharacterEdit char={item} data={data} onSave={saveChar} onClose={()=>setModal(null)} onDelete={D}/>;
    if(type==="scene") return <SceneEdit scene={item} preset={preset} data={data} onSave={saveScene} onClose={()=>setModal(null)} onDelete={D}/>;
    if(type==="common") return <CommonFinder data={data} char={data.characters.find(c=>c.id===item.id)||item} onClose={()=>setModal(null)} onSaveIdea={onSaveIdea}/>;
    if(type==="event") return <EventEdit ev={item} data={data} onSave={e=>{upsert("events",e);setModal(null);}} onClose={()=>setModal(null)} onDelete={D}/>;
    if(type==="chapter") return <ChapterEdit chapter={item} data={data} onSave={saveChapter} onClose={()=>setModal(null)} onDelete={D}/>;
    if(type==="group") return <GroupEdit group={item} data={data} onSave={saveGroup} onClose={()=>setModal(null)} onDelete={D}/>;
    if(type==="location") return <SimpleEdit item={item} entityName="場所" data={data} onSave={l=>{upsert("locations",l);setModal(null);}} onClose={()=>setModal(null)} onDelete={D} fields={[{key:"name",label:"場所名",type:"text",placeholder:"例：王都カルナ"},{key:"description",label:"説明",type:"textarea",placeholder:"説明..."},{key:"notes",label:"備考",type:"textarea",placeholder:"メモ..."}]}/>;
    if(type==="term") return <SimpleEdit item={item} entityName="用語" data={data} onSave={t=>{upsert("terms",t);setModal(null);}} onClose={()=>setModal(null)} onDelete={D} fields={[{key:"name",label:"用語名",type:"text",placeholder:"例：魔導石"},{key:"description",label:"説明",type:"textarea",placeholder:"説明..."},{key:"relatedCharacters",label:"関連人物",type:"links",dataKey:"characters",getLabel:charName,getColor:c=>c.imageColor},{key:"notes",label:"備考",type:"textarea",placeholder:"メモ..."}]}/>;
    if(type==="gender") return <SimpleEdit item={item} entityName="性別" data={data} onSave={g=>{upsert("genders",g);setModal(null);}} onClose={()=>setModal(null)} onDelete={D} fields={[{key:"name",label:"性別名",type:"text",placeholder:"例：男性 / 女性..."},{key:"color",label:"カラー",type:"color"}]}/>;
    if(type==="parameter") return <ParameterEdit param={item} onSave={p=>{upsert("parameters",p);setModal(null);}} onClose={()=>setModal(null)} onDelete={D}/>;
    if(type==="abilityParam") return <AbilityParamEdit param={item} onSave={p=>{ upsert("abilityParams",p); if(p.applyAll) applyAbilityToAllSilent(p.id); setModal(null); }} onClose={()=>setModal(null)} onDelete={D}/>;
    if(type==="relationType") return <SimpleEdit item={item} entityName="関係の種類" data={data} onSave={t=>{upsert("relationTypes",t);setModal(null);}} onClose={()=>setModal(null)} onDelete={D} fields={[{key:"name",label:"関係の名前",type:"text",placeholder:"例：親子、師弟、宿敵..."},{key:"color",label:"線の色",type:"color"}]}/>;
    return null;
  };

  const viewedChar = charViewId ? data.characters.find(c=>c.id===charViewId) : null;
  const confirmEl = confirmBox && (
    <Modal compact title={confirmBox.title} onClose={()=>setConfirmBox(null)} footer={<>{!confirmBox.alone&&<Btn onClick={()=>setConfirmBox(null)}>キャンセル</Btn>}<div style={{ flex:1 }}/><Btn variant={confirmBox.safe?"primary":"danger"} icon={confirmBox.safe?undefined:"trash"} onClick={()=>{ confirmBox.run&&confirmBox.run(); setConfirmBox(null); }}>{confirmBox.okLabel||"削除する"}</Btn></>}>
      <div style={{ fontSize:13,color:C.text,lineHeight:1.9,whiteSpace:"pre-line" }}>{confirmBox.body}</div>
    </Modal>
  );

  // ---------------- desktop ----------------
  // 描き直すたびに中身が作り直されるとスクロール位置が飛ぶので、部品ではなく関数として書く
  const sideLabel=(text)=><div key={"lb_"+text} style={{ fontSize:10,fontWeight:600,color:C.hint,letterSpacing:"0.12em",padding:"16px 10px 5px" }}>{text}</div>;
  const sideItem=(k)=>{ const sc=SECTIONS[k]; const active=deskView===k; const n=(k!=="family"&&data[k])?data[k].length:undefined; return (
    <button key={k} onClick={()=>goSection(k)} style={{ display:"flex",alignItems:"center",gap:10,width:"100%",padding:"7px 10px",borderRadius:8,border:"none",background:active?C.accent+"12":"transparent",borderLeft:active?`2px solid ${C.accent}`:"2px solid transparent",cursor:"pointer",fontFamily:"inherit",textAlign:"left" }}>
      <Ico n={sc.icon} s={15} c={active?C.accent:C.hint}/>
      <span style={{ fontSize:13,color:active?C.text:C.sub,flex:1,minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap" }}>{sc.label}</span>
      {n!==undefined&&<span style={{ fontSize:10.5,color:C.hint }}>{n}</span>}
    </button>
  ); };
  const paneWrap=(node,max)=>(<div style={{ flex:1,display:"flex",flexDirection:"column",overflow:"hidden",maxWidth:max||860,width:"100%",margin:"0 auto" }}>{node}</div>);
  const deskMax=(k)=>k==="graph"?640:k==="pairs"?640:k==="family"?1200:(k==="timeline"||k==="count")?780:900;
  const renderDesktopMain=()=>(<>
    {!deskView&&(
      <div style={{ flex:1,overflowY:"auto",padding:"34px 28px" }}>
        <div style={{ maxWidth:760,margin:"0 auto" }}>
          <div style={{ fontSize:10.5,fontWeight:600,color:C.hint,letterSpacing:"0.14em",marginBottom:8 }}>作品</div>
          <div style={{ fontFamily:C.display,fontSize:28,color:C.text,marginBottom:12,wordBreak:"break-word",lineHeight:1.25 }}>{data.storyTitle||"作品"}</div>
          <div style={{ fontSize:13,color:data.storySynopsis?C.sub:C.hint,lineHeight:1.95,whiteSpace:"pre-wrap",marginBottom:26 }}>{data.storySynopsis||"あらすじはまだ書かれていません。左の「作品の設定」から書き始められます。"}</div>
          <div style={{ display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(122px,1fr))",gap:10 }}>
            {["characters","groups","locations","scenes","terms"].map(k=>(
              <button key={k} onClick={()=>goSection(k)} style={{ textAlign:"left",background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:12,padding:"13px 14px 12px",cursor:"pointer",fontFamily:"inherit" }}>
                <div style={{ display:"flex",alignItems:"center",gap:6,marginBottom:5 }}><Ico n={SECTIONS[k].icon} s={13} c={C.hint}/><span style={{ fontSize:11,color:C.hint }}>{SECTIONS[k].label}</span></div>
                <div style={{ fontFamily:C.display,fontSize:22,color:C.text,lineHeight:1 }}>{data[k].length}</div>
              </button>
            ))}
            <div style={{ background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:12,padding:"13px 14px 12px" }}>
              <div style={{ fontSize:11,color:C.hint,marginBottom:5 }}>総文字数</div>
              <div style={{ fontFamily:C.display,fontSize:22,color:C.text,lineHeight:1 }}>{storyChars(data).toLocaleString()}</div>
            </div>
          </div>
        </div>
      </div>
    )}
    {LIVE_KEYS.map(k=>{
      const on=deskView===k;
      // display:none にするとブラウザがスクロール位置を捨てるので、見えなくするだけにする
      const box = on
        ? { display:"flex",flex:1,minWidth:0,overflow:"hidden",position:"relative" }
        : { display:"flex",position:"absolute",inset:0,visibility:"hidden",pointerEvents:"none",overflow:"hidden" };
      if(k==="characters") return (
        <div key={k} style={box}>
          <div style={{ display:viewedChar?"none":"flex",flex:1,flexDirection:"column",overflow:"hidden",maxWidth:900,width:"100%",margin:"0 auto" }}>{charListEl}</div>
          {viewedChar&&<CharacterView key={viewedChar.id} embedded char={viewedChar} data={data} onFindCommon={()=>setModal({type:"common",item:viewedChar})} onClose={()=>goSection("characters",null)} onEdit={()=>setModal({type:"character",item:viewedChar})} onJump={id=>openChar(id)} onEditRel={(a,b)=>setModal({type:"relation",item:{charId:a,otherId:b}})}/>}
        </div>
      );
      return <div key={k} style={box}>{paneWrap(viewEl(k),deskMax(k))}</div>;
    })}
    {deskView&&MORE.includes(deskView)&&<div style={{ display:"flex",flex:1,minWidth:0,overflow:"hidden" }}>{paneWrap(viewEl(deskView),deskMax(deskView))}</div>}
  </>);

  if(isDesktop) return (
    <div style={{ height:"100%",display:"flex",background:C.bg }}>
      <div style={{ width:238,flexShrink:0,background:C.surface,borderRight:`0.5px solid ${C.border}`,display:"flex",flexDirection:"column",overflow:"hidden" }}>
        <div style={{ padding:"14px 14px 12px",borderBottom:`0.5px solid ${C.border}`,flexShrink:0 }}>
          <button onClick={onBack} style={{ display:"flex",alignItems:"center",gap:5,background:"none",border:"none",cursor:"pointer",padding:0,marginBottom:9,fontFamily:"inherit" }}><Ico n="back" s={14} c={C.sub}/><span style={{ fontSize:11.5,color:C.sub }}>ライブラリ</span></button>
          <div style={{ display:"flex",alignItems:"center",gap:10 }}>
            <div style={{ width:3,height:32,borderRadius:2,background:C.accent,flexShrink:0 }}/>
            <div onClick={()=>goSection(null)} style={{ minWidth:0,cursor:"pointer" }}>
              <div style={{ fontSize:10.5,color:C.hint,letterSpacing:"0.08em" }}>現在の作品</div>
              <div style={{ fontFamily:C.display,fontSize:15.5,color:C.text,lineHeight:1.3,wordBreak:"break-word" }}>{data.storyTitle||"作品"}</div>
            </div>
          </div>
        </div>
        <div style={{ flex:1,overflowY:"auto",padding:"2px 8px 24px" }}>
          {sideLabel("執筆")}
          {["chapters","scenes"].map(k=>sideItem(k))}
          {sideLabel("登場人物")}
          {sideItem("characters")}
          {sideLabel("世界観")}
          {["groups","locations","terms"].map(k=>sideItem(k))}
          {sideLabel("見取り図")}
          {["graph","family","timeline"].map(k=>sideItem(k))}
          {sideLabel("その他")}
          {MORE.map(k=>sideItem(k))}
        </div>
      </div>
      <div style={{ flex:1,minWidth:0,display:"flex",flexDirection:"column",overflow:"hidden" }}>
        <div style={{ display:"flex",alignItems:"center",gap:10,padding:"9px 16px",background:C.surface,borderBottom:`0.5px solid ${C.border}`,flexShrink:0 }}>
          <span style={{ fontSize:11,color:C.hint }}>{data.storyTitle||"作品"}{deskView?` / ${SECTIONS[deskView].label}`:""}</span>
          <div style={{ flex:1 }}/>
          <button onClick={()=>setSearchOpen(true)} style={{ display:"flex",alignItems:"center",gap:6,padding:"6px 12px",borderRadius:8,border:`0.5px solid ${C.border}`,background:C.bg,color:C.hint,cursor:"pointer",fontFamily:"inherit",fontSize:12.5 }}><Ico n="search" s={14} c={C.hint}/>作品全体を検索</button>
          <SaveMark/>
        </div>
        {offlineBar}
        <div style={{ flex:1,overflow:"hidden",display:"flex",minWidth:0,position:"relative" }}>{renderDesktopMain()}</div>
      </div>
      {renderModal()}
      {confirmEl}
      {saveDialog}
      {searchOpen&&<SearchScreen data={data} onClose={()=>setSearchOpen(false)} onOpenItem={(r)=>{ setSearchOpen(false); if(r.type==="character"){ openChar(r.id); } else setModal({type:r.type,item:r.item}); }}/>}
    </div>
  );

  // ---------------- phone ----------------
  const tab=TABS.find(t=>t.key===activeTab)||TABS[0];
  const currentKey = defView || (tab.subs ? (sub[tab.key]||tab.subs[0]) : tab.view);
  return (
    <div style={{ height:"100%",display:"flex",flexDirection:"column" }}>
      <div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",padding:"10px 10px",background:C.surface,borderBottom:`0.5px solid ${C.border}`,flexShrink:0 }}>
        {defView
          ? <button onClick={()=>{ goSection(tabSection(activeTab)); setDefOpen(true); }} style={{ background:"none",border:"none",cursor:"pointer",padding:"6px 8px",display:"flex",alignItems:"center",gap:3 }}><Ico n="back" s={16} c={C.accent}/><span style={{ fontSize:12,color:C.accent }}>その他</span></button>
          : <button onClick={onBack} style={{ background:"none",border:"none",cursor:"pointer",padding:"6px 8px",display:"flex",alignItems:"center",gap:3 }}><Ico n="back" s={16} c={C.accent}/><span style={{ fontSize:12,color:C.accent }}>ライブラリ</span></button>}
        <div style={{ fontFamily:C.display,fontSize:15,color:C.text,maxWidth:160,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap" }}>{data.storyTitle||"作品"}</div>
        <div style={{ display:"flex",alignItems:"center",gap:0,flexShrink:0 }}>
          <button onClick={()=>setSearchOpen(true)} style={{ background:"none",border:"none",cursor:"pointer",padding:"6px 6px",display:"flex" }}><Ico n="search" s={18} c={C.sub}/></button>
          <button onClick={()=>setDefOpen(true)} style={{ display:"flex",alignItems:"center",gap:4,background:"none",border:"none",cursor:"pointer",padding:"6px 4px 6px 6px" }}><Ico n="settings" s={17} c={C.sub}/><span style={{ fontSize:11,color:C.sub }}>その他</span></button>
        </div>
      </div>
      {saveStatus==="error"&&<div style={{ padding:"7px 12px",background:C.surface,borderBottom:`0.5px solid ${C.border}`,flexShrink:0,display:"flex",justifyContent:"center" }}><SaveMark/></div>}
      {offlineBar}
      {!defView&&<div style={{ padding:"4px 12px 0",fontSize:10.5,color:C.hint,letterSpacing:"0.06em",flexShrink:0 }}>{tab.label} / {SECTIONS[currentKey].label}</div>}
      {!defView&&tab.subs&&<div style={{ padding:"8px 12px 0",flexShrink:0 }}><Tabs tabs={tab.subs.map(k=>({key:k,label:SECTIONS[k].label}))} active={currentKey} onChange={k=>goSection(k)}/></div>}
      <div style={{ flex:1,overflow:"hidden",display:"flex",flexDirection:"column",minHeight:0,position:"relative" }}>
        {defView
          ? viewEl(defView)
          : LIVE_KEYS.map(k=>(
              <div key={k} style={currentKey===k
                ? { flex:1,display:"flex",flexDirection:"column",overflow:"hidden",minHeight:0,position:"relative" }
                : { display:"flex",flexDirection:"column",position:"absolute",inset:0,visibility:"hidden",pointerEvents:"none",overflow:"hidden" }}>{viewEl(k)}</div>
            ))}
      </div>
      {!defView&&(
        <div style={{ display:"flex",borderTop:`0.5px solid ${C.border}`,background:C.surface,flexShrink:0,paddingBottom:"env(safe-area-inset-bottom, 0px)" }}>
          {TABS.map(t=>{const active=activeTab===t.key;return <button key={t.key} onClick={()=>goSection(tabSection(t.key))} style={{ flex:1,padding:"9px 2px 7px",display:"flex",flexDirection:"column",alignItems:"center",gap:3,background:"none",border:"none",cursor:"pointer",fontFamily:"inherit" }}><Ico n={t.icon} s={20} c={active?C.accent:C.hint} sw={active?1.9:1.4}/><span style={{ fontSize:9.5,color:active?C.accent:C.hint }}>{t.label}</span></button>;})}
        </div>
      )}
      {viewedChar&&<CharacterView key={viewedChar.id} char={viewedChar} data={data} onFindCommon={()=>setModal({type:"common",item:viewedChar})} onClose={()=>goSection("characters",null)} onEdit={()=>setModal({type:"character",item:viewedChar})} onJump={id=>openChar(id)} onEditRel={(a,b)=>setModal({type:"relation",item:{charId:a,otherId:b}})}/>}
      {defOpen&&(
        <div style={{ position:"fixed",inset:0,paddingTop:"env(safe-area-inset-top, 0px)",zIndex:1400,background:C.bg,maxWidth:480,margin:"0 auto",display:"flex",flexDirection:"column" }}>
          <div style={{ display:"flex",alignItems:"center",gap:8,padding:"11px 12px",background:C.surface,borderBottom:`0.5px solid ${C.border}`,flexShrink:0 }}>
            <button onClick={()=>setDefOpen(false)} style={{ background:"none",border:"none",cursor:"pointer",padding:"6px 8px",display:"flex",alignItems:"center",gap:3 }}><Ico n="x" s={18} c={C.accent}/><span style={{ fontSize:12,color:C.accent }}>閉じる</span></button>
            <span style={{ fontFamily:C.display,fontSize:16,color:C.text }}>その他</span>
          </div>
          <div style={{ flex:1,overflowY:"auto" }}>
            <div style={{ fontSize:11,color:C.hint,lineHeight:1.8,padding:"14px 16px 6px" }}>ネタさがしと、人物ページに出る項目の定義、作品全体の設定はここにあります。</div>
            {MORE.map(k=>(
              <button key={k} onClick={()=>{ goSection(k); setDefOpen(false); }} style={{ width:"100%",padding:"15px 16px",display:"flex",alignItems:"center",gap:12,background:C.surface,border:"none",borderBottom:`0.5px solid ${C.borderL}`,cursor:"pointer",fontFamily:"inherit",textAlign:"left" }}>
                <Ico n={SECTIONS[k].icon} s={17} c={C.hint}/>
                <span style={{ fontSize:14,color:C.text,flex:1 }}>{SECTIONS[k].label}</span>
                {data[k]&&<span style={{ fontSize:11,color:C.hint }}>{data[k].length}</span>}
                <Ico n="chevR" s={14} c={C.hint}/>
              </button>
            ))}
          </div>
        </div>
      )}
      {renderModal()}
      {confirmEl}
      {saveDialog}
      {searchOpen&&<SearchScreen data={data} onClose={()=>setSearchOpen(false)} onOpenItem={(r)=>{ setSearchOpen(false); if(r.type==="character") openChar(r.id); else setModal({type:r.type,item:r.item}); }}/>}
    </div>
  );
}

// ===================== STORY LIST (HOME) =====================
function ImportStoryButton({ onImport }) {
  const ref=useRef(null);
  const [err,setErr]=useState("");
  const pick=async(e)=>{
    const f=e.target.files&&e.target.files[0]; e.target.value="";
    if(!f) return;
    try {
      const obj=JSON.parse(await f.text());
      if(!looksLikeStory(obj)){ setErr("Tsuzu Loom の作品ファイル（JSON）ではないようです。"); return; }
      onImport&&onImport(obj);
    } catch(x){ setErr("ファイルを読み込めませんでした。Tsuzu Loom で書き出したJSONファイルを選んでください。"); }
  };
  return (
    <>
      <input ref={ref} type="file" accept=".json,application/json" onChange={pick} style={{ display:"none" }}/>
      <Btn icon="download" onClick={()=>ref.current&&ref.current.click()} title="ファイルから読み込む">読み込む</Btn>
      {err&&(<Modal compact title="読み込めませんでした" onClose={()=>setErr("")} footer={<><div style={{ flex:1 }}/><Btn variant="primary" onClick={()=>setErr("")}>OK</Btn></>}><div style={{ fontSize:13,color:C.text,lineHeight:1.9 }}>{err}</div></Modal>)}
    </>
  );
}

// ===================== はじめての案内 =====================
const INTRO_KEY = "tl_intro_v1";
const IntroArt = ({ kind }) => {
  const box={ width:220,height:132,margin:"0 auto",position:"relative" };
  const av=(x,y,col,t,s=34)=>(<div style={{ position:"absolute",left:x,top:y,width:s,height:s,borderRadius:"50%",background:col,color:"#fff",display:"flex",alignItems:"center",justifyContent:"center",fontSize:s*0.42,fontWeight:600,boxShadow:`0 0 0 3px ${C.surface}` }}>{t}</div>);
  if(kind==="welcome") return (<div style={{ ...box,display:"flex",alignItems:"center",justifyContent:"center" }}><img src="./icon-512.png" alt="" style={{ width:108,height:108,borderRadius:26,boxShadow:"0 8px 26px rgba(0,0,0,0.18)" }}/></div>);
  if(kind==="people") return (<div style={box}>
    <svg width="220" height="132" style={{ position:"absolute",inset:0 }}>
      <path d="M57 40 L163 40" stroke={C.accent} strokeWidth="1.6" strokeDasharray="0" fill="none"/>
      <path d="M57 43 L163 43" stroke={C.accent} strokeWidth="1.6" fill="none"/>
      <path d="M110 42 V82 M60 82 H160 M60 82 V98 M160 82 V98" stroke={C.sub} strokeWidth="1.4" fill="none"/>
    </svg>
    {av(23,24,"#7B8DA6","透")}{av(163,24,"#B8A2D9","雪")}{av(43,98,"#3B5BA8","澪")}{av(143,98,"#8A6D3B","縁")}
  </div>);
  if(kind==="time") return (<div style={{ ...box,display:"flex",flexDirection:"column",gap:7,justifyContent:"center",width:230 }}>
    {[["512年","動乱期のはじまり","#7B8DA6",true],["518年","白霧の村の大火","#C0392B",true],["531年","旅立ちの朝　縁 19歳",C.accent,false]].map(([y,t,col,ev])=>(
      <div key={y} style={{ display:"flex",alignItems:"center",gap:9 }}>
        <span style={{ fontSize:10.5,color:C.hint,width:38,textAlign:"right",flexShrink:0 }}>{y}</span>
        {ev?<div style={{ width:8,height:8,transform:"rotate(45deg)",background:col,borderRadius:2,flexShrink:0 }}/>:<div style={{ width:8,height:8,borderRadius:"50%",background:col,flexShrink:0 }}/>}
        <div style={{ flex:1,background:C.surface,border:`0.5px solid ${C.border}`,borderLeft:`3px solid ${col}`,borderRadius:8,padding:"6px 9px",fontSize:11.5,color:C.text,textAlign:"left",whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis" }}>{t}</div>
      </div>
    ))}
  </div>);
  if(kind==="plan") return (<div style={{ ...box,height:96,display:"flex",alignItems:"center",justifyContent:"center" }}>
    <div style={{ width:76,height:76,borderRadius:24,background:C.accent+"18",display:"flex",alignItems:"center",justifyContent:"center" }}><Ico n="sparkle" s={38} c={C.accent} sw={1.3}/></div>
  </div>);
  if(kind==="safe") return (<div style={{ ...box,display:"flex",alignItems:"center",justifyContent:"center" }}>
    <div style={{ width:92,height:92,borderRadius:28,background:C.accent+"18",display:"flex",alignItems:"center",justifyContent:"center" }}><Ico n="shield" s={46} c={C.accent} sw={1.3}/></div>
  </div>);
  return null;
};
const INTRO_PAGES = [
  { art:"welcome", title:"Tsuzu Loom へようこそ", body:"増えていくキャラと設定を、作品ごとにひとつの部屋にまとめる創作アプリです。\n思いついたところから、少しずつ書き足していけます。" },
  { art:"people", title:"人物とつながり", body:"人物ごとに、プロフィール・誕生日・能力値などをまとめられます。\n相関図と家系図は、登録したつながりから自動で描かれます。" },
  { art:"time", title:"年表と、独自の暦", body:"シーンや出来事を時間の順に並べて、その時の年齢まで自動で表示します。\n作品だけの暦や元号を作ることもできます。" },
  { art:"safe", title:"安心して書けるように", list:["書いた内容は自動で保存。電波がなくても書けます","消した作品は、ゴミ箱から30日間もとに戻せます","パソコンのWeb版でも、同じ作品を開いて続きを書けます"] },
];
// 課金が始まったら、案内の最後に料金の考え方を添える
const INTRO_PLAN_PAGE = { art:"plan", title:"無料プランでできること", sections:[
  ["", `作品は${PLAN.maxStories}作、画像は${PLAN.maxImages}枚まで、無料で保存できます。\nそれより多く保存したいときは、プレミアムプランをご検討ください。`],
  ["プレミアムプランについて", "Tsuzu Loom は、「創作の設定をもっと楽に整理したい」「整理しながら、ネタも広げていきたい」という思いから、個人で作りはじめたアプリです。\n同じように創作をしている方の「不便だな」も解消できたらと思い、アプリとしてお届けすることにしました。\nいただいた料金は、作品を安全に保管するためのサーバーの運営や保守にあて、アプリを長く続けていくための支えにさせていただきます。\nこれからも皆さまの創作を支えられるよう努めてまいりますので、ご理解いただけるとうれしいです。"],
] };
function WelcomeIntro({ onClose, onOpenSample, hasSample }) {
  const [i,setI]=useState(0);
  const PAGES=PLAN.enabled?[...INTRO_PAGES,INTRO_PLAN_PAGE]:INTRO_PAGES;
  const pg=PAGES[i]; const last=i===PAGES.length-1;
  const done=(fn)=>{ try { localStorage.setItem(INTRO_KEY,"1"); } catch(e){} fn&&fn(); onClose(); };
  return (
    <div style={{ position:"fixed",inset:0,zIndex:2500,background:"rgba(0,0,0,0.42)",display:"flex",alignItems:"center",justifyContent:"center",padding:"calc(16px + env(safe-area-inset-top,0px)) 16px calc(16px + env(safe-area-inset-bottom,0px))" }}>
      <div style={{ background:C.bg,borderRadius:22,width:"100%",maxWidth:400,boxShadow:"0 20px 60px rgba(0,0,0,0.3)",overflow:"hidden",display:"flex",flexDirection:"column",maxHeight:"100%" }}>
        <div style={{ display:"flex",justifyContent:"flex-end",padding:"10px 10px 0" }}>
          {!last&&<button onClick={()=>done()} style={{ background:"none",border:"none",color:C.hint,fontSize:12.5,cursor:"pointer",padding:"6px 8px",fontFamily:"inherit" }}>スキップ</button>}
          {last&&<div style={{ height:31 }}/>}
        </div>
        <div style={{ padding:"6px 26px 4px",textAlign:"center",overflowY:"auto" }}>
          <IntroArt kind={pg.art}/>
          <div style={{ fontFamily:C.display,fontSize:19,color:C.text,margin:"18px 0 10px" }}>{pg.title}</div>
          {pg.body&&<div style={{ fontSize:13,color:C.sub,lineHeight:1.95,whiteSpace:"pre-line" }}>{pg.body}</div>}
          {pg.sections&&<div style={{ textAlign:"left",marginTop:2 }}>{pg.sections.map(([h,t],k)=>(
            <div key={k} style={{ marginBottom:12 }}>{h&&<div style={{ fontSize:12.5,fontWeight:600,color:C.text,marginBottom:4 }}>{h}</div>}<div style={{ fontSize:12.5,color:C.sub,lineHeight:1.9,whiteSpace:"pre-line" }}>{t}</div></div>
          ))}</div>}
          {pg.list&&<div style={{ display:"flex",flexDirection:"column",gap:9,textAlign:"left",marginTop:2 }}>{pg.list.map(t=>(
            <div key={t} style={{ display:"flex",gap:9,alignItems:"flex-start" }}><div style={{ marginTop:3,flexShrink:0 }}><Ico n="check" s={14} c={C.accent}/></div><span style={{ fontSize:12.5,color:C.sub,lineHeight:1.75 }}>{t}</span></div>
          ))}</div>}
        </div>
        <div style={{ display:"flex",justifyContent:"center",gap:6,padding:"18px 0 14px" }}>
          {PAGES.map((_,k)=><button key={k} onClick={()=>setI(k)} aria-label={`${k+1}ページ目`} style={{ width:k===i?18:7,height:7,borderRadius:4,border:"none",padding:0,background:k===i?C.accent:C.border,cursor:"pointer",transition:"width 0.2s" }}/>)}
        </div>
        <div style={{ padding:"0 18px 18px",display:"flex",flexDirection:"column",gap:8 }}>
          {!last&&<div style={{ display:"flex",gap:8 }}>
            {i>0&&<Btn onClick={()=>setI(i-1)}>戻る</Btn>}
            <div style={{ flex:1 }}><Btn variant="primary" full onClick={()=>setI(i+1)}>次へ</Btn></div>
          </div>}
          {last&&<>
            {hasSample&&<Btn variant="primary" full icon="book" onClick={()=>done(onOpenSample)}>見本の作品を開いてみる</Btn>}
            <Btn full variant={hasSample?"default":"primary"} onClick={()=>done()}>はじめる</Btn>
          </>}
        </div>
      </div>
    </div>
  );
}

function StoryList({ stories, onOpen, onCreate, onImport, onDuplicate, onDelete, onRename, onMove, onOpenSettings, onOpenIdeas }) {
  const isDesktop=useIsDesktop();
  const [menuFor,setMenuFor]=useState(null);
  const [renameFor,setRenameFor]=useState(null);
  const [renameVal,setRenameVal]=useState("");
  const [delFor,setDelFor]=useState(null);
  const [delErr,setDelErr]=useState("");
  const [deleting,setDeleting]=useState(false);
  const runDelete=async()=>{ if(!delFor) return; setDeleting(true); setDelErr(""); const err=await onDelete(delFor.id); setDeleting(false); if(err) setDelErr(err); else setDelFor(null); };
  const [q,setQ]=useState("");
  const filtered=stories.filter(s=>(s.title||"").includes(q));
  return (
    <div style={{ height:"100%",display:"flex",flexDirection:"column" }}>
      <div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",padding:"14px 16px 12px",background:C.surface,borderBottom:`0.5px solid ${C.border}`,flexShrink:0 }}>
        <span style={{ fontFamily:C.display,fontSize:18,color:C.text }}>作品一覧</span>
        <div style={{ display:"flex",gap:4 }}>
          <button onClick={onOpenIdeas} style={{ background:"none",border:"none",cursor:"pointer",padding:8,display:"flex" }}><Ico n="bulb" s={19} c={C.sub}/></button>
          <button onClick={onOpenSettings} style={{ background:"none",border:"none",cursor:"pointer",padding:8,display:"flex" }}><Ico n="settings" s={19} c={C.sub}/></button>
        </div>
      </div>
      {stories.length>3&&<div style={{ padding:"10px 16px 4px",background:C.surface }}><input value={q} onChange={e=>setQ(e.target.value)} placeholder="作品を検索..." style={{ ...IS(),padding:"9px 12px",background:C.bg }}/></div>}
      <div style={{ flex:1,overflowY:"auto",padding:"12px 12px 90px" }}>
        <div style={{ maxWidth:isDesktop?960:"none",margin:"0 auto",display:isDesktop&&stories.length>0?"grid":"block",gridTemplateColumns:isDesktop?"repeat(auto-fill,minmax(276px,1fr))":undefined,gap:isDesktop?12:undefined,alignItems:"start" }}>
        {stories.length===0?(
          <div style={{ textAlign:"center",padding:"56px 26px",color:C.hint }}>
            <div style={{ width:74,height:74,borderRadius:24,background:C.tag,display:"flex",alignItems:"center",justifyContent:"center",margin:"0 auto 14px" }}><Ico n="book" s={32} c={C.hint} sw={1.3}/></div>
            <div style={{ fontSize:14.5,fontWeight:700,color:C.text,marginBottom:6 }}>作品はまだありません</div>
            <div style={{ fontSize:12,lineHeight:1.8 }}>タイトルは仮でかまいません。<br/>下の「新しい作品」から始められます。</div>
          </div>
        ):
        filtered.map((st,i)=>{ const sm=st.summary; return (
          <div key={st.id} style={{ background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:14,padding:"14px 14px 12px",marginBottom:10,position:"relative",zIndex:menuFor===st.id?40:undefined }}>
            <div onClick={()=>onOpen(st.id)} style={{ cursor:"pointer" }}>
              <div style={{ fontFamily:C.display,fontSize:16.5,color:C.text,marginBottom:5,paddingRight:28,lineHeight:1.3 }}>{st.title||"（無題）"}</div>
              {sm&&sm.synopsis&&<div style={{ fontSize:12,color:C.sub,lineHeight:1.5,marginBottom:8,display:"-webkit-box",WebkitLineClamp:2,WebkitBoxOrient:"vertical",overflow:"hidden" }}>{sm.synopsis}</div>}
              <div style={{ display:"flex",gap:10,flexWrap:"wrap" }}>
                {sm&&<><span style={{ fontSize:11,color:C.hint }}>人物 {sm.chars}</span><span style={{ fontSize:11,color:C.hint }}>シーン {sm.scenes}</span><span style={{ fontSize:11,color:C.hint }}>{(sm.words||0).toLocaleString()}字</span></>}
                {st.updated_at&&<span style={{ fontSize:11,color:C.hint,marginLeft:"auto" }}>{new Date(st.updated_at).toLocaleDateString("ja-JP",{month:"numeric",day:"numeric"})}</span>}
              </div>
            </div>
            <button onClick={()=>setMenuFor(menuFor===st.id?null:st.id)} style={{ position:"absolute",top:10,right:8,background:"none",border:"none",cursor:"pointer",padding:6,display:"flex" }}><Ico n="dots" s={16} c={C.hint}/></button>
            {!q&&<div style={{ position:"absolute",top:12,right:34,display:"flex",flexDirection:"column",gap:0 }}><button onClick={()=>onMove(i,-1)} disabled={i===0} style={{ border:"none",background:"transparent",cursor:i===0?"default":"pointer",padding:"1px 2px",opacity:i===0?0.15:0.4 }}><Ico n="chevU" s={12} c={C.text}/></button><button onClick={()=>onMove(i,1)} disabled={i===filtered.length-1} style={{ border:"none",background:"transparent",cursor:i===filtered.length-1?"default":"pointer",padding:"1px 2px",opacity:i===filtered.length-1?0.15:0.4 }}><Ico n="chevD" s={12} c={C.text}/></button></div>}
            {menuFor===st.id&&<div onClick={()=>setMenuFor(null)} style={{ position:"fixed",inset:0,zIndex:10 }}/>}
            {menuFor===st.id&&(<div style={{ position:"absolute",top:36,right:8,background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:10,boxShadow:"0 4px 16px rgba(0,0,0,0.12)",zIndex:20,overflow:"hidden",minWidth:150 }}>
              <button onClick={()=>{setRenameFor(st.id);setRenameVal(st.title);setMenuFor(null);}} style={{ display:"flex",alignItems:"center",gap:8,width:"100%",padding:"11px 14px",background:"none",border:"none",cursor:"pointer",fontFamily:"inherit",fontSize:13,color:C.text }}><Ico n="edit" s={14} c={C.sub}/>名前変更</button>
              <button onClick={()=>{onDuplicate(st.id);setMenuFor(null);}} style={{ display:"flex",alignItems:"center",gap:8,width:"100%",padding:"11px 14px",background:"none",border:"none",cursor:"pointer",fontFamily:"inherit",fontSize:13,color:C.text,borderTop:`0.5px solid ${C.borderL}` }}><Ico n="copy" s={14} c={C.sub}/>複製</button>
              <button onClick={()=>{setDelFor(st);setDelErr("");setMenuFor(null);}} style={{ display:"flex",alignItems:"center",gap:8,width:"100%",padding:"11px 14px",background:"none",border:"none",cursor:"pointer",fontFamily:"inherit",fontSize:13,color:C.danger,borderTop:`0.5px solid ${C.borderL}` }}><Ico n="trash" s={14} c={C.danger}/>削除</button>
            </div>)}
          </div>
        );})}
        </div>
      </div>
      <div style={{ position:"absolute",bottom:0,left:0,right:0,padding:"12px 16px calc(16px + env(safe-area-inset-bottom,0px))",background:C.surface,borderTop:`0.5px solid ${C.border}`,maxWidth:isDesktop?"none":480,margin:"0 auto" }}>
        <div style={{ maxWidth:isDesktop?960:"none",margin:"0 auto",display:"flex",gap:8 }}>
          <div style={{ flex:1 }}><Btn variant="primary" icon="plus" full onClick={onCreate}>新しい作品</Btn></div>
          <ImportStoryButton onImport={onImport}/>
        </div>
      </div>
      {delFor&&(<Modal compact title="作品を削除" onClose={()=>setDelFor(null)} footer={<><Btn onClick={()=>setDelFor(null)}>キャンセル</Btn><div style={{ flex:1 }}/><Btn variant="danger" icon="trash" onClick={runDelete}>{deleting?"移動中...":"ゴミ箱に移す"}</Btn></>}>
        <div style={{ fontSize:14,fontWeight:600,color:C.text,marginBottom:8,wordBreak:"break-word" }}>「{delFor.title||"（無題）"}」</div>
        <div style={{ fontSize:12.5,color:C.sub,lineHeight:1.8 }}>この作品をゴミ箱に移します。<br/>{TRASH_DAYS}日以内なら、設定 →「ゴミ箱」から元に戻せます。{TRASH_DAYS}日たつと完全に削除されます。</div>
        {delErr&&<div style={{ marginTop:14,padding:"11px 12px",borderRadius:10,background:C.danger+"14",border:`0.5px solid ${C.danger}`,color:C.danger,fontSize:12,lineHeight:1.7,whiteSpace:"pre-wrap" }}>{delErr}</div>}
      </Modal>)}
      {renameFor&&(<Modal compact title="作品名の変更" onClose={()=>setRenameFor(null)} footer={<><div style={{ flex:1 }}/><Btn variant="primary" onClick={()=>{onRename(renameFor,renameVal);setRenameFor(null);}}>変更</Btn></>}><Inp label="作品名" value={renameVal} onChange={setRenameVal} placeholder="作品名..."/></Modal>)}
    </div>
  );
}

// ===================== TRASH =====================
const TRASH_DAYS = 30;
const daysLeft = (deletedAt) => Math.max(0, TRASH_DAYS - Math.floor((Date.now() - new Date(deletedAt).getTime())/864e5));
function TrashScreen({ onBack, userId, onRestored }) {
  const [items,setItems]=useState(null);
  const [err,setErr]=useState("");
  const [busyId,setBusyId]=useState(null);
  const [confirm,setConfirm]=useState(null); // {mode:"one",item} | {mode:"all"}
  const load=useCallback(async()=>{
    setErr("");
    const { data, error } = await db.from("stories").select("id,title,sort_order,updated_at,summary,deleted_at").eq("user_id",userId).not("deleted_at","is",null).order("deleted_at",{ascending:false});
    if(error){ setErr("ゴミ箱を読み込めませんでした。\n"+error.message); setItems([]); return; }
    setItems(data||[]);
  },[userId]);
  useEffect(()=>{ load(); },[load]);
  const restore=async(it)=>{
    setBusyId(it.id); setErr("");
    const { data, error } = await db.from("stories").update({ deleted_at:null }).eq("id",it.id).select("id,title,sort_order,updated_at,summary");
    setBusyId(null);
    if(isStoryLimitError(error)){ setErr(`無料プランで保存できる作品は${PLAN.maxStories}作までなので、元に戻せませんでした。\n今ある作品をどれかゴミ箱に移すと、元に戻せるようになります（プレミアムプランなら作品数の上限はありません）。`); return; }
    if(error||!data||!data.length){ setErr("元に戻せませんでした。"+(error?"\n"+error.message:"")); return; }
    setItems(items.filter(x=>x.id!==it.id));
    onRestored&&onRestored(data[0]);
  };
  const purge=async()=>{
    const c=confirm; setConfirm(null); setErr("");
    const ids = c.mode==="all" ? items.map(x=>x.id) : [c.item.id];
    if(!ids.length) return;
    setBusyId(c.mode==="all"?"all":c.item.id);
    const { data, error } = await db.from("stories").delete().in("id",ids).not("deleted_at","is",null).select("id");
    setBusyId(null);
    if(error){ setErr("削除できませんでした。\n"+error.message); return; }
    const gone=new Set((data||[]).map(x=>x.id));
    setItems(items.filter(x=>!gone.has(x.id)));
  };
  return (
    <div style={{ height:"100%",display:"flex",flexDirection:"column" }}>
      <div style={{ display:"flex",alignItems:"center",gap:8,padding:"11px 12px",background:C.surface,borderBottom:`0.5px solid ${C.border}`,flexShrink:0 }}>
        <button onClick={onBack} style={{ background:"none",border:"none",cursor:"pointer",padding:"6px 8px",display:"flex",alignItems:"center",gap:3 }}><Ico n="chevL" s={18} c={C.accent}/><span style={{ fontSize:12,color:C.accent }}>戻る</span></button>
        <span style={{ fontFamily:C.display,fontSize:16,color:C.text }}>ゴミ箱</span>
        <div style={{ flex:1 }}/>
        {items&&items.length>0&&<Btn small variant="ghost" onClick={()=>setConfirm({mode:"all"})}>空にする</Btn>}
      </div>
      <div style={{ flex:1,overflowY:"auto",padding:"14px 16px calc(24px + env(safe-area-inset-bottom,0px))" }}>
        <div style={{ maxWidth:620,margin:"0 auto" }}>
          <div style={{ fontSize:11.5,color:C.hint,lineHeight:1.8,padding:"0 4px 12px" }}>削除した作品は、ここに{TRASH_DAYS}日間残ります。{TRASH_DAYS}日たつと完全に削除されます。</div>
          {err&&<div style={{ marginBottom:12,padding:"11px 12px",borderRadius:10,background:C.danger+"14",border:`0.5px solid ${C.danger}`,color:C.danger,fontSize:12,lineHeight:1.7,whiteSpace:"pre-wrap" }}>{err}</div>}
          {items===null
            ? <div style={{ textAlign:"center",fontSize:13,color:C.hint,padding:"30px 0" }}>読み込み中...</div>
            : items.length===0
              ? <div style={{ textAlign:"center",fontSize:13,color:C.hint,padding:"40px 0" }}>ゴミ箱は空です</div>
              : <div style={{ background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:14,overflow:"hidden" }}>
                  {items.map((it,i)=>(
                    <div key={it.id} style={{ display:"flex",alignItems:"center",gap:10,padding:"12px 14px",borderBottom:i===items.length-1?"none":`0.5px solid ${C.borderL}` }}>
                      <div style={{ flex:1,minWidth:0 }}>
                        <div style={{ fontFamily:C.display,fontSize:14,color:C.text,wordBreak:"break-word" }}>{it.title||"（無題）"}</div>
                        <div style={{ fontSize:11,color:C.hint,marginTop:2 }}>あと{daysLeft(it.deleted_at)}日で完全に削除</div>
                      </div>
                      <Btn small variant="primary" onClick={()=>busyId?null:restore(it)}>{busyId===it.id?"...":"元に戻す"}</Btn>
                      <button onClick={()=>busyId?null:setConfirm({mode:"one",item:it})} title="完全に削除" style={{ background:"none",border:"none",cursor:"pointer",padding:6,display:"flex",opacity:0.6 }}><Ico n="trash" s={16} c={C.danger}/></button>
                    </div>
                  ))}
                </div>}
        </div>
      </div>
      {confirm&&(<Modal compact title={confirm.mode==="all"?"ゴミ箱を空にする":"完全に削除"} onClose={()=>setConfirm(null)} footer={<><Btn onClick={()=>setConfirm(null)}>キャンセル</Btn><div style={{ flex:1 }}/><Btn variant="danger" icon="trash" onClick={purge}>完全に削除する</Btn></>}>
        <div style={{ fontSize:12.5,color:C.sub,lineHeight:1.85 }}>{confirm.mode==="all"?`ゴミ箱の${items.length}件の作品を`:`「${confirm.item.title||"（無題）"}」を`}完全に削除します。<b style={{ color:C.text }}>元には戻せません。</b></div>
      </Modal>)}
    </div>
  );
}

// ===================== FAMILY TREE =====================
// 家系図のつながりは data.family に {id,type,a,b} で持つ。
//   parent：a が b の親 ／ spouse：a と b が夫婦 ／ sibling：a と b がきょうだい（親が未登録のとき用）
// きょうだいの並びは data.familySort（{人物ID: 数}）。なければ誕生日 → 登録順
const famLinks = (data) => {
  const ids=new Set(data.characters.map(c=>c.id)); const seen=new Set();
  return (data.family||[]).filter(l=>{
    if(!l||!ids.has(l.a)||!ids.has(l.b)||l.a===l.b) return false;
    const k=l.type==="parent"?`p|${l.a}|${l.b}`:`${l.type}|${[l.a,l.b].sort().join("|")}`;
    if(seen.has(k)) return false; seen.add(k); return true;
  });
};
const famMaps = (links) => {
  const parents={}, children={}, spouses={}, sibs={};
  const add=(m,k,v)=>{ (m[k]=m[k]||[]); if(!m[k].includes(v)) m[k].push(v); };
  links.forEach(l=>{
    if(l.type==="parent"){ add(parents,l.b,l.a); add(children,l.a,l.b); }
    else if(l.type==="spouse"){ add(spouses,l.a,l.b); add(spouses,l.b,l.a); }
    else if(l.type==="sibling"){ add(sibs,l.a,l.b); add(sibs,l.b,l.a); }
  });
  return { parents, children, spouses, sibs };
};
// 同じ親を持つ人＋明示したきょうだい
const famSiblingsOf = (m,id) => {
  const out=new Set(m.sibs[id]||[]);
  (m.parents[id]||[]).forEach(p=>(m.children[p]||[]).forEach(c=>{ if(c!==id) out.add(c); }));
  return [...out];
};
const famIsAncestor = (m,anc,id) => { // anc は id の祖先か
  const st=[id], seen=new Set();
  while(st.length){ const x=st.pop(); if(seen.has(x)) continue; seen.add(x); for(const p of (m.parents[x]||[])){ if(p===anc) return true; st.push(p); } }
  return false;
};
const famSortFn = (data) => {
  const reg={}; data.characters.forEach((c,i)=>reg[c.id]=i);
  const fs=data.familySort||{};
  const bd={}; data.characters.forEach(c=>{ bd[c.id]=dayIndex(data,c.birthday); });
  return (a,b)=>{
    const fa=fs[a], fb=fs[b];
    if(fa!=null&&fb!=null&&fa!==fb) return fa-fb;
    const ba=bd[a], bb=bd[b];
    if(ba!=null&&bb!=null&&ba!==bb) return ba-bb;
    if(ba!=null&&bb==null) return -1; if(bb!=null&&ba==null) return 1;
    return (reg[a]||0)-(reg[b]||0);
  };
};

const FT = { W:92, H:86, GAP:14, UNIT:34, ROW:150, PAD:28 };
// 世代の並びが成り立つか（親が子より上、夫婦・きょうだいが同じ段に置けるか）
const famConsistent = (data,family) => {
  const L=famLayout({ ...data, family });
  return L.links.every(l=>l.type!=="parent"||(L.gen[l.b]>L.gen[l.a]));
};
const famLayout = (data) => {
  const links=famLinks(data);
  const m=famMaps(links);
  const ids=[...new Set(links.flatMap(l=>[l.a,l.b]))];
  if(!ids.length) return { ids, nodes:{}, links, m, width:0, height:0, rows:[] };
  const cmp=famSortFn(data);
  // --- 世代：親より1つ下、夫婦・きょうだいは同じ段 ---
  const gen={}; ids.forEach(i=>gen[i]=0);
  const N=ids.length;
  for(let it=0; it<N*4+10; it++){
    let ch=false;
    links.forEach(l=>{
      if(l.type==="parent"){ if(gen[l.b]<gen[l.a]+1&&gen[l.a]+1<=N){ gen[l.b]=gen[l.a]+1; ch=true; } }
      else { const mx=Math.max(gen[l.a],gen[l.b]); if(gen[l.a]!==mx||gen[l.b]!==mx){ gen[l.a]=gen[l.b]=mx; ch=true; } }
    });
    // 親が登録されていない人は、子どものすぐ上の段まで下ろす
    ids.forEach(i=>{ if((m.parents[i]||[]).length) return; const cs=m.children[i]||[]; if(!cs.length) return; const want=Math.min(...cs.map(c=>gen[c]))-1; if(want>gen[i]){ gen[i]=want; ch=true; } });
    if(!ch) break;
  }
  const g0=Math.min(...ids.map(i=>gen[i])); ids.forEach(i=>gen[i]-=g0);
  const maxG=Math.max(...ids.map(i=>gen[i]));
  // つながりのかたまり（家ごと）の番号：横の並びで同じ家をまとめるため
  const comp={}; let ci=0;
  const nb=(i)=>[...(m.parents[i]||[]),...(m.children[i]||[]),...(m.spouses[i]||[]),...(m.sibs[i]||[])];
  [...ids].sort(cmp).forEach(s=>{ if(comp[s]!=null) return; const st=[s]; while(st.length){ const x=st.pop(); if(comp[x]!=null) continue; comp[x]=ci; nb(x).forEach(y=>{ if(comp[y]==null) st.push(y); }); } ci++; });
  // 明示きょうだいのまとまり
  const sibComp={}; ids.forEach(s=>{ if(sibComp[s]!=null||!(m.sibs[s]||[]).length) return; const st=[s]; while(st.length){ const x=st.pop(); if(sibComp[x]!=null) continue; sibComp[x]=s; (m.sibs[x]||[]).forEach(y=>st.push(y)); } });

  // --- 段ごとに「まとまり（ユニット）」を作る ---
  const rows=[];
  for(let g=0; g<=maxG; g++){
    const members=ids.filter(i=>gen[i]===g).sort(cmp);
    const pkey=(i)=>{ const ps=(m.parents[i]||[]).filter(p=>gen[p]<g); return ps.length?"p:"+[...ps].sort().join(","):sibComp[i]!=null?"s:"+sibComp[i]:null; };
    const groups=new Map(); const loose=[];
    members.forEach(i=>{ const k=pkey(i); if(k){ if(!groups.has(k)) groups.set(k,[]); groups.get(k).push(i); } else loose.push(i); });
    const attached=new Set(); const attachTo={};
    // 親のいない配偶者は、相手の隣に並べる
    loose.forEach(i=>{ const sp=(m.spouses[i]||[]).filter(s=>gen[s]===g&&!loose.includes(s)); if(sp.length){ const host=sp.sort(cmp)[0]; (attachTo[host]=attachTo[host]||[]).push(i); attached.add(i); } });
    const units=[];
    groups.forEach((list,k)=>{
      const seq=[]; list.sort(cmp).forEach(i=>{ const at=(attachTo[i]||[]).sort(cmp); if(at.length>=2){ seq.push(at[0],i,...at.slice(1)); } else { seq.push(i,...at); } });
      units.push({ key:k, ids:seq, parents:k.startsWith("p:")?k.slice(2).split(","):[] });
    });
    // 残り：親のいない人同士の夫婦はひとまとめ
    const rest=loose.filter(i=>!attached.has(i)); const used=new Set();
    rest.forEach(i=>{ if(used.has(i)) return; const grp=[]; const st=[i]; while(st.length){ const x=st.shift(); if(used.has(x)) continue; used.add(x); grp.push(x); (m.spouses[x]||[]).filter(s=>rest.includes(s)&&!used.has(s)).sort(cmp).forEach(s=>st.push(s)); }
      // 配偶者が2人以上いる人は、その間に置く
      let seq=grp;
      if(grp.length>=3){ const sc=(x)=>(m.spouses[x]||[]).filter(y=>grp.includes(y)).length; const hub=[...grp].sort((a,b)=>sc(b)-sc(a)||cmp(a,b))[0]; const sp=(m.spouses[hub]||[]).filter(y=>grp.includes(y)).sort(cmp); if(sp.length>=2){ seq=[sp[0],hub,...sp.slice(1)]; grp.forEach(y=>{ if(!seq.includes(y)) seq.push(y); }); } }
      units.push({ key:"i:"+i, ids:seq, parents:[] }); });
    rows.push(units);
  }
  // --- 横位置 ---
  const x={};
  const unitW=(u)=>u.ids.length*FT.W+(u.ids.length-1)*FT.GAP;
  const anchorOf=(u)=>{
    const ps=u.parents.filter(p=>x[p]!=null);
    if(ps.length) return ps.reduce((s,p)=>s+x[p]+FT.W/2,0)/ps.length;
    // 親がいなければ、配偶者の親や同じ家の人の位置に寄せる
    const near=[]; u.ids.forEach(i=>(m.spouses[i]||[]).forEach(s=>{ if(x[s]!=null) near.push(x[s]+FT.W/2); }));
    if(near.length) return near.reduce((a,b)=>a+b,0)/near.length;
    return null;
  };
  const place=(g,keepPrev)=>{
    const units=rows[g];
    units.forEach(u=>{ u.anchor=anchorOf(u); });
    const c0=(u)=>comp[u.ids[0]];
    units.sort((a,b)=>{ const ca=c0(a), cb=c0(b); if(ca!==cb) return ca-cb; const aa=a.anchor==null?Infinity:a.anchor, ab=b.anchor==null?Infinity:b.anchor; if(aa!==ab) return aa-ab; return cmp(a.ids[0],b.ids[0]); });
    let cursor=0; let lastComp=null;
    units.forEach(u=>{
      if(lastComp!=null&&c0(u)!==lastComp) cursor+=FT.UNIT;
      const w=unitW(u);
      let st=u.anchor!=null?u.anchor-w/2:cursor;
      if(keepPrev&&u.prev!=null) st=Math.max(st,u.prev);
      st=Math.max(st,cursor);
      u.ids.forEach((i,k)=>{ x[i]=st+k*(FT.W+FT.GAP); });
      u.prev=st; cursor=st+w+FT.UNIT; lastComp=c0(u);
    });
  };
  for(let g=0; g<=maxG; g++) place(g,false);
  // 親を子どもの真ん中の上に寄せる（右にずらすだけ）
  for(let g=maxG-1; g>=0; g--){
    let shift=0;
    rows[g].forEach(u=>{
      u.ids.forEach(i=>{ x[i]+=shift; }); u.prev=x[u.ids[0]];
      const kids=[...new Set(u.ids.flatMap(i=>(m.children[i]||[])))].filter(c=>gen[c]===g+1);
      if(!kids.length) return;
      const want=kids.reduce((s,c)=>s+x[c]+FT.W/2,0)/kids.length;
      const parentsIn=u.ids.filter(i=>(m.children[i]||[]).length);
      const have=parentsIn.reduce((s,i)=>s+x[i]+FT.W/2,0)/parentsIn.length;
      if(want>have){ const d=want-have; u.ids.forEach(i=>{ x[i]+=d; }); u.prev=x[u.ids[0]]; shift+=d; }
    });
  }
  for(let g=1; g<=maxG; g++) place(g,true);
  const minX=Math.min(...ids.map(i=>x[i]));
  const nodes={};
  ids.forEach(i=>{ nodes[i]={ x:x[i]-minX+FT.PAD, y:gen[i]*FT.ROW+FT.PAD+14, gen:gen[i] }; });
  const width=Math.max(...ids.map(i=>nodes[i].x))+FT.W+FT.PAD;
  const height=(maxG+1)*FT.ROW-(FT.ROW-FT.H)+FT.PAD*2+14;
  return { ids, nodes, links, m, width, height, rows, gen };
};

// 関係（相関図）の名前から、家族のつながりを推しはかる
const famGuessFromRelations = (data) => {
  const links=famLinks(data);
  const has=(type,a,b)=>links.some(l=>l.type===type&&((l.a===a&&l.b===b)||(type!=="parent"&&l.a===b&&l.b===a)||(type==="parent"&&l.a===b&&l.b===a)));
  const kind=(name)=>{
    if(!name) return null;
    if(/弟子|師|兄弟子|姉弟子|義兄弟/.test(name)) return null;
    if(/夫婦|配偶|夫|妻|嫁|婿|結婚|伴侶/.test(name)) return "spouse";
    if(/兄弟|姉妹|兄妹|姉弟|きょうだい|双子|兄|姉|弟|妹/.test(name)) return "sibling";
    if(/親子|父|母|親|息子|娘/.test(name)) return "parent";
    return null;
  };
  const out=[]; const seen=new Set();
  data.characters.forEach(c=>c.relatedCharacters.forEach(r=>{
    const other=data.characters.find(x=>x.id===r.charId); if(!other) return;
    const key=[c.id,other.id].sort().join("|"); if(seen.has(key)) return;
    const back=other.relatedCharacters.find(x=>x.charId===c.id);
    const tA=data.relationTypes.find(t=>t.id===r.relTypeId), tB=data.relationTypes.find(t=>t.id===(back&&back.relTypeId));
    const k=kind(tA&&tA.name)||kind(tB&&tB.name); if(!k) return;
    seen.add(key);
    let a=c.id, b=other.id, unsure=false;
    if(k==="parent"){
      const da=dayIndex(data,c.birthday), db=dayIndex(data,other.birthday);
      if(da!=null&&db!=null&&da!==db){ if(db<da){ a=other.id; b=c.id; } }
      else unsure=true;
    }
    if(has(k,a,b)) return;
    out.push({ id:uid(), type:k, a, b, unsure, on:true, label:(tA&&tA.name)||(tB&&tB.name) });
  }));
  return out;
};

const FamAvatar = ({ ch, size=40 }) => ch.image
  ? <SImg src={ch.image} style={{ width:size,height:size,borderRadius:"50%",objectFit:"cover",display:"block",flexShrink:0 }}/>
  : <div style={{ width:size,height:size,borderRadius:"50%",background:ch.imageColor||"#8EA3C3",color:"#fff",display:"flex",alignItems:"center",justifyContent:"center",fontSize:size*0.42,fontWeight:600,flexShrink:0 }}>{((ch.firstName||ch.lastName||"?").trim()||"?").slice(0,1)}</div>;

function FamilyPersonSheet({ data, id, onClose, onOpenChar, setFamily }) {
  const ch=data.characters.find(c=>c.id===id);
  const links=famLinks(data); const m=famMaps(links);
  const cmp=famSortFn(data);
  const [err,setErr]=useState("");
  const [addKind,setAddKind]=useState(null);   // parent | spouse | child | sibling
  const [pick,setPick]=useState("");
  const [partner,setPartner]=useState("");
  if(!ch) return null;
  const name=(i)=>charName(data.characters.find(c=>c.id===i));
  const parents=(m.parents[id]||[]).slice().sort(cmp);
  const spouses=(m.spouses[id]||[]).slice().sort(cmp);
  const kids=(m.children[id]||[]).slice().sort(cmp);
  const explicitSibs=(m.sibs[id]||[]);
  const sibsAll=famSiblingsOf(m,id).sort(cmp);
  const remove=(pred)=>setFamily(fam=>fam.filter(l=>!pred(l)));
  // 親と子の向きを入れ替える（読み込みや登録で逆になったとき用）
  const swapParent=(parent,child)=>{
    const next=(data.family||[]).map(l=>l.type==="parent"&&l.a===parent&&l.b===child?{...l,a:child,b:parent}:l);
    if(!famConsistent(data,next)){ setErr(`入れ替えると、${name(child)}が親で${name(parent)}が子になりますが、ほかの家族のつながり（夫婦やきょうだいなど）と世代が合わなくなります。先にそちらを見直してください。`); setAddKind(null); return; }
    setErr(""); setFamily(()=>next);
  };
  const swapBtn=(parent,child)=>(<button onClick={()=>swapParent(parent,child)} title="親と子を入れ替える" aria-label="親と子を入れ替える" style={{ display:"flex",alignItems:"center",gap:3,background:"none",border:`0.5px solid ${C.border}`,borderRadius:8,cursor:"pointer",padding:"3px 7px",fontSize:10.5,color:C.sub,fontFamily:"inherit",flexShrink:0 }}>⇅ 逆にする</button>);
  const startAdd=(k)=>{ setErr(""); setPick(""); setAddKind(k); setPartner(k==="child"&&spouses.length===1?spouses[0]:""); };
  const candidates=data.characters.filter(c=>{
    if(c.id===id) return false;
    if(addKind==="parent") return !parents.includes(c.id);
    if(addKind==="spouse") return !spouses.includes(c.id);
    if(addKind==="child") return !kids.includes(c.id);
    if(addKind==="sibling") return !sibsAll.includes(c.id);
    return false;
  });
  const commit=()=>{
    if(!pick) return;
    if(addKind==="parent"){
      if(famIsAncestor(m,id,pick)||pick===id){ setErr(`${name(pick)}は${ch?charName(ch):""}の子孫なので、親にはできません。`); return; }
      const add={ id:uid(),type:"parent",a:pick,b:id };
      if(!famConsistent(data,[...(data.family||[]),add])){ setErr(`${name(pick)}を親にすると、ほかの家族のつながりと世代が合わなくなります。`); return; }
      setFamily(fam=>[...fam,add]);
    } else if(addKind==="child"){
      if(famIsAncestor(m,pick,id)){ setErr(`${name(pick)}は${charName(ch)}の祖先なので、子にはできません。`); return; }
      const add=[{ id:uid(),type:"parent",a:id,b:pick }];
      if(partner&&!(m.parents[pick]||[]).includes(partner)) add.push({ id:uid(),type:"parent",a:partner,b:pick });
      if(!famConsistent(data,[...(data.family||[]),...add])){ setErr(`${name(pick)}を子にすると、ほかの家族のつながりと世代が合わなくなります。`); return; }
      setFamily(fam=>[...fam,...add]);
    } else if(addKind==="spouse"){
      setFamily(fam=>[...fam,{ id:uid(),type:"spouse",a:id,b:pick }]);
    } else if(addKind==="sibling"){
      // 自分に親がいれば、相手にも同じ親をつける（同じ親の子として並ぶように）
      if(parents.length){ setFamily(fam=>[...fam,...parents.filter(p=>!(m.parents[pick]||[]).includes(p)&&!famIsAncestor(m,pick,p)).map(p=>({ id:uid(),type:"parent",a:p,b:pick }))]); }
      else setFamily(fam=>[...fam,{ id:uid(),type:"sibling",a:id,b:pick }]);
    }
    setAddKind(null); setPick("");
  };
  const moveKid=(i,dir)=>{
    const list=kids.slice(); const j=i+dir; if(j<0||j>=list.length) return;
    [list[i],list[j]]=[list[j],list[i]];
    setFamily(null,(fs)=>{ const n={...fs}; list.forEach((k,idx)=>{ n[k]=idx; }); return n; });
  };
  const Row=({ pid, onRemove, extra })=>{ const p=data.characters.find(c=>c.id===pid); if(!p) return null; return (
    <div style={{ display:"flex",alignItems:"center",gap:9,padding:"7px 0",borderBottom:`0.5px solid ${C.borderL}` }}>
      <FamAvatar ch={p} size={28}/>
      <button onClick={()=>onOpenChar(pid)} style={{ flex:1,minWidth:0,textAlign:"left",background:"none",border:"none",padding:0,cursor:"pointer",fontFamily:"inherit",fontSize:13,color:C.text,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap" }}>{charName(p)}</button>
      {extra}
      {onRemove&&<button onClick={onRemove} aria-label="外す" style={{ background:"none",border:"none",cursor:"pointer",padding:6,display:"flex" }}><Ico n="x" s={14} c={C.hint}/></button>}
    </div>
  ); };
  const Sec=({ title, kind, children, empty })=>(
    <div style={{ marginBottom:16 }}>
      <div style={{ display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:2 }}>
        <span style={{ fontSize:11.5,fontWeight:600,color:C.sub }}>{title}</span>
        <button onClick={()=>startAdd(kind)} style={{ display:"flex",alignItems:"center",gap:3,background:"none",border:"none",cursor:"pointer",padding:"4px 2px",fontFamily:"inherit",fontSize:12,color:C.accent }}><Ico n="plus" s={13} c={C.accent}/>追加</button>
      </div>
      {children}
      {empty&&<div style={{ fontSize:11.5,color:C.hint,padding:"6px 0" }}>{empty}</div>}
      {addKind===kind&&(
        <div style={{ background:C.bg,borderRadius:10,padding:10,marginTop:6 }}>
          <select value={pick} onChange={e=>{ setPick(e.target.value); setErr(""); }} style={{ ...IS(),cursor:"pointer",marginBottom:8 }}>
            <option value="">人物を選ぶ</option>
            {candidates.map(c=><option key={c.id} value={c.id}>{charName(c)}</option>)}
          </select>
          {kind==="child"&&spouses.length>0&&(
            <select value={partner} onChange={e=>setPartner(e.target.value)} style={{ ...IS(),cursor:"pointer",marginBottom:8 }}>
              <option value="">もう一人の親：なし</option>
              {spouses.map(s=><option key={s} value={s}>もう一人の親：{name(s)}</option>)}
            </select>
          )}
          {err&&<div style={{ fontSize:11.5,color:C.danger,marginBottom:8,lineHeight:1.7 }}>{err}</div>}
          <div style={{ display:"flex",gap:8,justifyContent:"flex-end" }}>
            <Btn small variant="ghost" onClick={()=>{ setAddKind(null); setErr(""); }}>やめる</Btn>
            <Btn small variant="primary" onClick={commit}>追加する</Btn>
          </div>
        </div>
      )}
    </div>
  );
  return (
    <Modal compact title={charName(ch)} onClose={onClose} footer={<><Btn small onClick={()=>onOpenChar(id)} icon="person">人物ページを開く</Btn><div style={{ flex:1 }}/><Btn small variant="primary" onClick={onClose}>閉じる</Btn></>}>
      {err&&!addKind&&<div style={{ marginBottom:12,padding:"10px 12px",borderRadius:10,background:C.danger+"14",border:`0.5px solid ${C.danger}`,color:C.danger,fontSize:12,lineHeight:1.7 }}>{err}</div>}
      <Sec title="親" kind="parent" empty={parents.length?null:"まだいません"}>
        {parents.map(p=><Row key={p} pid={p} extra={swapBtn(p,id)} onRemove={()=>remove(l=>l.type==="parent"&&l.a===p&&l.b===id)}/>)}
      </Sec>
      <Sec title="配偶者・パートナー" kind="spouse" empty={spouses.length?null:"まだいません"}>
        {spouses.map(p=><Row key={p} pid={p} onRemove={()=>remove(l=>l.type==="spouse"&&((l.a===p&&l.b===id)||(l.a===id&&l.b===p)))}/>)}
      </Sec>
      <Sec title="子" kind="child" empty={kids.length?null:"まだいません"}>
        {kids.map((p,i)=><Row key={p} pid={p} onRemove={()=>remove(l=>l.type==="parent"&&l.a===id&&l.b===p)} extra={<div style={{ display:"flex",alignItems:"center",gap:2 }}>{swapBtn(id,p)}{kids.length>1&&<>
          <button onClick={()=>moveKid(i,-1)} disabled={i===0} aria-label="上へ" style={{ background:"none",border:"none",cursor:i===0?"default":"pointer",padding:5,opacity:i===0?0.25:1,display:"flex" }}><Ico n="chevU" s={14} c={C.sub}/></button>
          <button onClick={()=>moveKid(i,1)} disabled={i===kids.length-1} aria-label="下へ" style={{ background:"none",border:"none",cursor:i===kids.length-1?"default":"pointer",padding:5,opacity:i===kids.length-1?0.25:1,display:"flex" }}><Ico n="chevD" s={14} c={C.sub}/></button>
        </>}</div>}/>)}
        {kids.length>1&&<div style={{ fontSize:10.5,color:C.hint,paddingTop:5 }}>上にいるほど家系図の左に並びます。</div>}
      </Sec>
      <Sec title="きょうだい" kind="sibling" empty={sibsAll.length?null:"まだいません"}>
        {sibsAll.map(p=><Row key={p} pid={p} onRemove={explicitSibs.includes(p)?()=>remove(l=>l.type==="sibling"&&((l.a===p&&l.b===id)||(l.a===id&&l.b===p))):null} extra={!explicitSibs.includes(p)&&<span style={{ fontSize:10.5,color:C.hint,flexShrink:0 }}>同じ親</span>}/>)}
      </Sec>
      <div style={{ fontSize:10.5,color:C.hint,lineHeight:1.8 }}>家系図のつながりは、相関図の線とは別に保存されます。</div>
    </Modal>
  );
}

function FamilyImportDialog({ data, onClose, onAdd }) {
  const [items,setItems]=useState(()=>famGuessFromRelations(data));
  const name=(i)=>charName(data.characters.find(c=>c.id===i));
  const label=(it)=>it.type==="parent"?`${name(it.a)} は ${name(it.b)} の親`:it.type==="spouse"?`${name(it.a)} と ${name(it.b)} は夫婦`:`${name(it.a)} と ${name(it.b)} はきょうだい`;
  const upd=(id,f)=>setItems(l=>l.map(x=>x.id===id?f(x):x));
  const n=items.filter(x=>x.on).length;
  return (
    <Modal compact title="関係から読み込む" onClose={onClose} footer={<><Btn small variant="ghost" onClick={onClose}>やめる</Btn><div style={{ flex:1 }}/>{items.length>0&&<Btn small variant="primary" onClick={()=>{ onAdd(items.filter(x=>x.on).map(({id,type,a,b})=>({id,type,a,b}))); onClose(); }}>{n}件を追加</Btn>}</>}>
      {items.length===0
        ? <div style={{ fontSize:12.5,color:C.sub,lineHeight:1.9 }}>読み込めるつながりが見つかりませんでした。<br/><span style={{ fontSize:11.5,color:C.hint }}>関係の種類の名前に「親子」「夫婦」「兄弟」「姉妹」などが入っているつながりを読み込みます。</span></div>
        : <>
          <div style={{ fontSize:11.5,color:C.hint,lineHeight:1.8,marginBottom:10 }}>相関図の関係から、家族のつながりを見つけました。追加するものにチェックを入れてください。親子の向きは誕生日から決めています。違っていたら「⇅」で入れ替えてください。</div>
          {items.map(it=>(
            <div key={it.id} style={{ display:"flex",alignItems:"center",gap:8,padding:"8px 0",borderBottom:`0.5px solid ${C.borderL}` }}>
              <button onClick={()=>upd(it.id,x=>({...x,on:!x.on}))} aria-label="選ぶ" style={{ width:22,height:22,borderRadius:6,border:`1.5px solid ${it.on?C.accent:C.border}`,background:it.on?C.accent:"transparent",display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",flexShrink:0,padding:0 }}>{it.on&&<Ico n="check" s={13} c={C.accentFg}/>}</button>
              <div style={{ flex:1,minWidth:0 }}>
                <div style={{ fontSize:12.5,color:C.text,lineHeight:1.6 }}>{label(it)}</div>
                <div style={{ fontSize:10.5,color:it.unsure?C.danger:C.hint }}>関係：{it.label}{it.unsure?"　誕生日がないため、向きを確認してください":""}</div>
              </div>
              {it.type==="parent"&&<button onClick={()=>upd(it.id,x=>({...x,a:x.b,b:x.a,unsure:false}))} style={{ border:`0.5px solid ${C.border}`,background:C.bg,borderRadius:8,padding:"5px 9px",cursor:"pointer",fontSize:13,color:C.sub,flexShrink:0 }}>⇅</button>}
            </div>
          ))}
        </>}
    </Modal>
  );
}

function FamilyTreeView({ data, isPremium, onOpenChar, setFamily }) {
  const [sel,setSel]=useState(null);
  const [importOpen,setImportOpen]=useState(false);
  const [addOpen,setAddOpen]=useState(false);
  const [scale,setScale]=useState(null);
  const boxRef=useRef(null);
  const pinch=useRef(null);
  const L=useMemo(()=>famLayout(data),[data.family,data.familySort,data.characters,data.calendar]);
  // 最初は横幅に収まる大きさで表示
  useEffect(()=>{
    if(scale!=null||!L.width||!boxRef.current) return;
    const w=boxRef.current.clientWidth-8;
    setScale(Math.max(0.45,Math.min(1,w/L.width)));
  },[L.width,scale]);
  const sc=scale||1;
  const setSc=(v)=>setScale(Math.max(0.35,Math.min(1.8,Math.round(v*100)/100)));
  // 2本指でつまんで拡大・縮小
  useEffect(()=>{
    const el=boxRef.current; if(!el) return;
    const dist=(t)=>Math.hypot(t[0].clientX-t[1].clientX,t[0].clientY-t[1].clientY);
    const ts=(e)=>{ if(e.touches.length===2){ pinch.current={ d:dist(e.touches), s:sc }; } };
    const tm=(e)=>{ if(e.touches.length===2&&pinch.current){ e.preventDefault(); setSc(pinch.current.s*dist(e.touches)/pinch.current.d); } };
    const te=()=>{ pinch.current=null; };
    const wh=(e)=>{ if(e.ctrlKey){ e.preventDefault(); setSc(sc*(e.deltaY<0?1.08:0.92)); } };
    el.addEventListener("touchstart",ts,{passive:true}); el.addEventListener("touchmove",tm,{passive:false}); el.addEventListener("touchend",te); el.addEventListener("wheel",wh,{passive:false});
    return ()=>{ el.removeEventListener("touchstart",ts); el.removeEventListener("touchmove",tm); el.removeEventListener("touchend",te); el.removeEventListener("wheel",wh); };
  });

  if(!isPremium) return (
    <div style={{ flex:1,overflowY:"auto",padding:"40px 22px",textAlign:"center" }}>
      <div style={{ width:74,height:74,borderRadius:24,background:C.tag,display:"flex",alignItems:"center",justifyContent:"center",margin:"0 auto 14px" }}><Ico n="tree" s={32} c={C.hint} sw={1.3}/></div>
      <div style={{ fontFamily:C.display,fontSize:17,color:C.text,marginBottom:8 }}>家系図</div>
      <div style={{ fontSize:12.5,color:C.sub,lineHeight:1.95,marginBottom:14 }}>親・子・夫婦・きょうだいを登録すると、<br/>世代ごとに並んだ家系図が自動で描かれます。</div>
      <div style={{ display:"inline-flex",alignItems:"center",gap:6,padding:"7px 12px",borderRadius:20,background:C.tag,fontSize:11.5,color:C.tagTxt }}><Ico n="lock" s={12} c={C.tagTxt}/>プレミアム機能（準備中）</div>
    </div>
  );

  const byId={}; data.characters.forEach(c=>byId[c.id]=c);
  const notIn=data.characters.filter(c=>!L.nodes[c.id]);
  const header=(
    <div style={{ display:"flex",alignItems:"center",gap:6,padding:"10px 12px",flexShrink:0,flexWrap:"wrap" }}>
      <span style={{ fontFamily:C.display,fontSize:15,color:C.text,marginRight:"auto" }}>家系図</span>
      <Btn small variant="ghost" icon="download" onClick={()=>setImportOpen(true)}>関係から読み込む</Btn>
      <Btn small variant="primary" icon="plus" onClick={()=>setAddOpen(true)}>人物を追加</Btn>
    </div>
  );
  const addDialog=addOpen&&(
    <Modal compact title="家系図に人物を追加" onClose={()=>setAddOpen(false)} footer={<><div style={{ flex:1 }}/><Btn small onClick={()=>setAddOpen(false)}>閉じる</Btn></>}>
      <div style={{ fontSize:11.5,color:C.hint,lineHeight:1.8,marginBottom:8 }}>人物を選ぶと、その人の親・子・配偶者・きょうだいを登録できます。</div>
      {data.characters.length===0&&<div style={{ fontSize:12.5,color:C.sub }}>まず「人物」で登場人物を登録してください。</div>}
      {[...notIn,...data.characters.filter(c=>L.nodes[c.id])].map(c=>(
        <button key={c.id} onClick={()=>{ setAddOpen(false); setSel(c.id); }} style={{ display:"flex",alignItems:"center",gap:9,width:"100%",padding:"8px 2px",background:"none",border:"none",borderBottom:`0.5px solid ${C.borderL}`,cursor:"pointer",fontFamily:"inherit",textAlign:"left" }}>
          <FamAvatar ch={c} size={28}/><span style={{ flex:1,fontSize:13,color:C.text }}>{charName(c)}</span>
          {L.nodes[c.id]&&<span style={{ fontSize:10.5,color:C.hint }}>家系図にいます</span>}
        </button>
      ))}
    </Modal>
  );
  const dialogs=(<>
    {addDialog}
    {importOpen&&<FamilyImportDialog data={data} onClose={()=>setImportOpen(false)} onAdd={list=>setFamily(fam=>[...fam,...list])}/>}
    {sel&&<FamilyPersonSheet data={data} id={sel} onClose={()=>setSel(null)} onOpenChar={id=>{ setSel(null); onOpenChar(id); }} setFamily={setFamily}/>}
  </>);

  if(!L.ids.length) return (
    <div style={{ flex:1,display:"flex",flexDirection:"column",overflow:"hidden" }}>
      {header}
      <div style={{ flex:1,overflowY:"auto",padding:"30px 22px",textAlign:"center" }}>
        <div style={{ width:74,height:74,borderRadius:24,background:C.tag,display:"flex",alignItems:"center",justifyContent:"center",margin:"0 auto 14px" }}><Ico n="tree" s={32} c={C.hint} sw={1.3}/></div>
        <div style={{ fontFamily:C.display,fontSize:16,color:C.text,marginBottom:8 }}>家系図はまだありません</div>
        <div style={{ fontSize:12,color:C.hint,lineHeight:1.9 }}>「人物を追加」から、親・子・夫婦・きょうだいを登録してください。<br/>相関図に「親子」「兄弟」などの関係があれば、<br/>「関係から読み込む」でまとめて取り込めます。</div>
      </div>
      {dialogs}
    </div>
  );

  // --- 線 ---
  const N=L.nodes, W=FT.W, H=FT.H, AV=44;
  const cx=(i)=>N[i].x+W/2;
  const lineC=C.sub, spC=C.accent;
  const paths=[];
  // 夫婦
  L.links.filter(l=>l.type==="spouse").forEach(l=>{
    const a=N[l.a], b=N[l.b]; if(!a||!b) return;
    const [p,q]=a.x<=b.x?[a,b]:[b,a];
    const y=p.y+AV/2+2;
    if(p.gen===q.gen){
      const between=L.ids.some(i=>N[i].gen===p.gen&&N[i].x>p.x&&N[i].x<q.x);
      if(!between){ paths.push(<path key={"s"+l.id} d={`M${p.x+W/2+AV/2+2},${y-2.5}H${q.x+W/2-AV/2-2}M${p.x+W/2+AV/2+2},${y+2.5}H${q.x+W/2-AV/2-2}`} stroke={spC} strokeWidth="1.4" fill="none"/>); }
      else { const top=p.y-12; paths.push(<path key={"s"+l.id} d={`M${p.x+W/2},${p.y}V${top}H${q.x+W/2}V${q.y}`} stroke={spC} strokeWidth="1.3" strokeDasharray="4 3" fill="none"/>); }
    } else paths.push(<line key={"s"+l.id} x1={cx(l.a)} y1={a.y+AV/2} x2={cx(l.b)} y2={b.y+AV/2} stroke={spC} strokeWidth="1.3" strokeDasharray="4 3"/>);
  });
  // 親子：同じ親の組の子どもを1本の横線から枝分かれさせる
  const sets=new Map();
  L.ids.forEach(c=>{ const ps=(L.m.parents[c]||[]).filter(p=>N[p]); if(!ps.length) return; const k=[...ps].sort().join(","); if(!sets.has(k)) sets.set(k,[]); sets.get(k).push(c); });
  const rowCount={};
  sets.forEach((kids,k)=>{
    const ps=k.split(",");
    const childGen=Math.min(...kids.map(c=>N[c].gen));
    const idx=(rowCount[childGen]=(rowCount[childGen]||0)+1)-1;
    const childTop=Math.min(...kids.map(c=>N[c].y));
    const barY=childTop-22-(idx%3)*7;
    let ox, oy;
    const isCouple=ps.length===2&&N[ps[0]].gen===N[ps[1]].gen&&(L.m.spouses[ps[0]]||[]).includes(ps[1])
      &&!L.ids.some(i=>N[i].gen===N[ps[0]].gen&&N[i].x>Math.min(N[ps[0]].x,N[ps[1]].x)&&N[i].x<Math.max(N[ps[0]].x,N[ps[1]].x));
    if(isCouple){ ox=(cx(ps[0])+cx(ps[1]))/2; oy=N[ps[0]].y+AV/2+2; }
    else { ox=ps.reduce((s,p)=>s+cx(p),0)/ps.length; oy=Math.max(...ps.map(p=>N[p].y))+H-4; }
    if(!isCouple&&ps.length>1) ps.forEach(p=>paths.push(<path key={`pp${k}${p}`} d={`M${cx(p)},${N[p].y+H-4}V${oy+6}H${ox}`} stroke={lineC} strokeWidth="1.2" fill="none"/>));
    // 同じ誕生日のきょうだい（双子・三つ子）は、横線の1点から斜めに枝分かれさせる
    const byBd=new Map();
    kids.forEach(c=>{ const bd=(byId[c]&&byId[c].birthday)||""; const key=bd?"b:"+bd:"i:"+c; if(!byBd.has(key)) byBd.set(key,[]); byBd.get(key).push(c); });
    const drops=[...byBd.values()].map(g=>({ g, x:g.reduce((s,c)=>s+cx(c),0)/g.length }));
    const xs=drops.map(dp=>dp.x);
    const x1=Math.min(ox,...xs), x2=Math.max(ox,...xs);
    let d=`M${ox},${oy}V${barY}M${x1},${barY}H${x2}`; const labels=[];
    drops.forEach(dp=>{
      if(dp.g.length===1){ const c=dp.g[0]; d+=`M${cx(c)},${barY}V${N[c].y-2}`; return; }
      dp.g.forEach(c=>{ d+=`M${dp.x},${barY}L${cx(c)},${N[c].y-2}`; });
      const ty=(barY+Math.min(...dp.g.map(c=>N[c].y)))/2+4;
      const lab=["","","双子","三つ子","四つ子","五つ子"][dp.g.length]||`${dp.g.length}つ子`;
      labels.push(<text key={`tw${k}${dp.x}`} x={dp.x} y={ty} textAnchor="middle" fontSize="10" fill={C.sub} style={{ paintOrder:"stroke",stroke:C.surface,strokeWidth:4 }}>{lab}</text>);
    });
    paths.push(<path key={"p"+k} d={d} stroke={lineC} strokeWidth="1.3" fill="none"/>,...labels);
  });
  // 親のいないきょうだい：上をつなぐかぎ線
  const sg=new Map();
  const sibRoot={}; L.ids.forEach(s=>{ if(sibRoot[s]||!(L.m.sibs[s]||[]).length) return; const st=[s]; while(st.length){ const x=st.pop(); if(sibRoot[x]) continue; sibRoot[x]=s; (L.m.sibs[x]||[]).forEach(y=>st.push(y)); } });
  Object.keys(sibRoot).forEach(i=>{ if((L.m.parents[i]||[]).some(p=>N[p])) return; const r=sibRoot[i]; if(!sg.has(r)) sg.set(r,[]); sg.get(r).push(i); });
  sg.forEach((list,r)=>{
    if(list.length<2) return;
    const y=Math.min(...list.map(i=>N[i].y))-14;
    const xs=list.map(cx); let d=`M${Math.min(...xs)},${y}H${Math.max(...xs)}`;
    list.forEach(i=>{ d+=`M${cx(i)},${y}V${N[i].y-2}`; });
    paths.push(<path key={"b"+r} d={d} stroke={lineC} strokeWidth="1.2" strokeDasharray="5 3" fill="none"/>);
  });

  return (
    <div style={{ flex:1,display:"flex",flexDirection:"column",overflow:"hidden",position:"relative" }}>
      {header}
      <div ref={boxRef} style={{ flex:1,overflow:"auto",margin:"0 12px 12px",background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:14,WebkitOverflowScrolling:"touch",touchAction:"pan-x pan-y" }}>
        <div style={{ width:L.width*sc,height:L.height*sc,position:"relative",margin:"0 auto" }}>
          <div style={{ width:L.width,height:L.height,transform:`scale(${sc})`,transformOrigin:"0 0",position:"absolute",left:0,top:0 }}>
            <svg width={L.width} height={L.height} style={{ position:"absolute",left:0,top:0,overflow:"visible" }}>{paths}</svg>
            {L.ids.map(i=>{ const c=byId[i]; const n=N[i]; return (
              <button key={i} onClick={()=>setSel(i)} style={{ position:"absolute",left:n.x,top:n.y,width:W,height:H,display:"flex",flexDirection:"column",alignItems:"center",gap:5,background:"transparent",border:"none",padding:0,cursor:"pointer",fontFamily:"inherit" }}>
                <div style={{ borderRadius:"50%",boxShadow:`0 0 0 2px ${C.surface}, 0 0 0 3px ${c.imageColor||C.border}` }}><FamAvatar ch={c} size={AV}/></div>
                <span style={{ fontSize:11,lineHeight:1.35,color:C.text,background:C.surface,padding:"0 3px",borderRadius:4,maxWidth:W,overflow:"hidden",display:"-webkit-box",WebkitLineClamp:2,WebkitBoxOrient:"vertical",wordBreak:"break-all",textAlign:"center" }}>{charName(c)}</span>
              </button>
            ); })}
          </div>
        </div>
      </div>
      <div style={{ position:"absolute",right:22,bottom:22,display:"flex",flexDirection:"column",gap:6 }}>
        {[["plus",()=>setSc(sc*1.2)],["minus",()=>setSc(sc/1.2)]].map(([ic,fn])=>(
          <button key={ic} onClick={fn} aria-label={ic==="plus"?"拡大":"縮小"} style={{ width:38,height:38,borderRadius:19,border:`0.5px solid ${C.border}`,background:C.surface,boxShadow:"0 2px 8px rgba(0,0,0,0.12)",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center" }}><Ico n={ic} s={17} c={C.sub}/></button>
        ))}
      </div>
      {dialogs}
    </div>
  );
}

// ===================== 共通点さがし =====================
// 2人の設定を比べて、共通点とネタの種を返す。AIは使わず、入っている設定だけから探す
const findCommon = (data, a, b) => {
  const out=[]; if(!a||!b||a.id===b.id) return out;
  const A=charName(a), B=charName(b);
  const add=(kind,label,neta)=>out.push({ key:kind+"|"+label, kind, label, neta });
  const entry=(c,p)=>c.parameters.find(x=>x.paramId===p.id);
  // 自由項目
  data.parameters.forEach(p=>{
    if(p.type==="long") return;
    const ea=entry(a,p), eb=entry(b,p);
    if(paramIsSelect(p)){
      const ia=paramValueIds(ea), ib=paramValueIds(eb);
      ia.filter(x=>ib.includes(x)).forEach(id=>{ const o=paramOpts(p).find(x=>x.id===id); if(!o) return;
        add("param",`どちらも${p.name}が「${o.label}」`,`${A}と${B}は、どちらも${p.name}が「${o.label}」。それがきっかけで、ふたりが言葉を交わす場面は？`); });
      return;
    }
    const va=((ea&&ea.value)||"").trim(), vb=((eb&&eb.value)||"").trim(); if(!va||!vb) return;
    const na=parseFloat(va.replace(/[^\d.\-]/g,"")), nb=parseFloat(vb.replace(/[^\d.\-]/g,""));
    if(va===vb){ add("param",`どちらも${p.name}が「${va}」`,`${A}と${B}は、どちらも${p.name}が「${va}」。同じだと気づく瞬間は？`); return; }
    if(Number.isFinite(na)&&Number.isFinite(nb)&&/\d/.test(va)&&/\d/.test(vb)){
      const diff=Math.abs(na-nb), base=Math.max(Math.abs(na),Math.abs(nb))||1;
      if(diff/base<=0.02) add("param",`${p.name}がほぼ同じ（${va}・${vb}）`,`${A}と${B}は${p.name}がほぼ同じ。並んだときに周りがどう反応する？`);
      return;
    }
    const words=(s)=>s.split(/[、,，・／/\s。]+/).map(x=>x.trim()).filter(x=>x.length>=1&&x.length<=20);
    const wa=words(va), wb=words(vb); wa.filter(x=>wb.includes(x)).slice(0,3).forEach(w=>add("param",`どちらも${p.name}に「${w}」`,`${A}と${B}は、どちらも${p.name}に「${w}」がある。ふたりでそれを話題にするなら？`));
  });
  // 誕生日・年齢
  const pa=parseYMD(a.birthday), pb=parseYMD(b.birthday);
  if(pa&&pb){
    const cal=data.calendar; const md=(cal&&cal.enabled)?`${((cal.months||[])[pa.m-1]||{}).name||pa.m+"月"}${pa.d}日`:`${pa.m}月${pa.d}日`;
    const sameDay=pa.y===pb.y&&pa.m===pb.m&&pa.d===pb.d;
    if(sameDay) add("birth","生年月日がまったく同じ",`${A}と${B}は同じ日に生まれた。毎年その日をどう過ごす？`);
    else if(pa.m===pb.m&&pa.d===pb.d) add("birth",`誕生日が同じ（${md}）`,`${A}と${B}は誕生日が同じ。その日をどう過ごす？`);
    else if(pa.m===pb.m) add("birth","誕生月が同じ",`${A}と${B}は誕生月が同じ。合同でお祝いする小話は？`);
    const di=dayIndex(data,a.birthday), dj=dayIndex(data,b.birthday);
    if(di!=null&&dj!=null){ const older=di<=dj?a:b, younger=di<=dj?b:a; const gap=ageBetween(data,older.birthday,younger.birthday);
      if(gap===0&&!sameDay) add("age","同い年",`${A}と${B}は同い年。同じ年に、それぞれ何をしていた？`);
      else if(gap!=null&&gap>0&&gap%10===0&&gap<=50) add("age",`ちょうど${gap}歳差`,`${charName(older)}が${gap}歳のとき、${charName(younger)}が生まれた。そのとき${charName(older)}は何をしていた？`); }
  }
  // 所属
  a.relatedGroups.forEach(r=>{ if(!b.relatedGroups.some(x=>x.groupId===r.groupId)) return; const g=data.groups.find(x=>x.id===r.groupId); if(g) add("group",`どちらも「${g.name||"（無名）"}」の一員`,`${A}と${B}は、どちらも「${g.name||"（無名）"}」の一員。その中でのふたりの距離感は？`); });
  (a.relatedTerms||[]).forEach(id=>{ if(!(b.relatedTerms||[]).includes(id)) return; const t=data.terms.find(x=>x.id===id); if(t) add("term",`どちらも「${t.name||"（無名）"}」に関わる`,`${A}と${B}は、どちらも「${t.name||"（無名）"}」に関わっている。そのことでぶつかる場面は？`); });
  // 共通の知り合い
  const rel=(c)=>new Set([...c.relatedCharacters.map(r=>r.charId),...data.characters.filter(o=>o.relatedCharacters.some(r=>r.charId===c.id)).map(o=>o.id)]);
  const ra=rel(a), rb=rel(b);
  [...ra].filter(x=>rb.has(x)&&x!==a.id&&x!==b.id).slice(0,4).forEach(id=>{ const o=data.characters.find(c=>c.id===id); if(o) add("friend",`どちらも${charName(o)}と関係がある`,`${A}と${B}は、どちらも${charName(o)}とつながっている。${charName(o)}を介して出会うとしたら？`); });
  // 能力値（いちばん新しい段階どうし）
  const last=(c)=>c.abilityStages&&c.abilityStages.length?c.abilityStages[c.abilityStages.length-1]:null;
  const sa=last(a), sb=last(b);
  if(sa&&sb) data.abilityParams.forEach(ap=>{ const x=(sa.abilities||[]).find(v=>v.paramId===ap.id), y=(sb.abilities||[]).find(v=>v.paramId===ap.id); if(!x||!y) return;
    if(x.value>=70&&y.value>=70) add("ability",`どちらも${ap.name}が高い`,`${A}と${B}は、どちらも${ap.name}が得意。張り合うとしたら？`);
    else if(x.value<=30&&y.value<=30) add("ability",`どちらも${ap.name}が苦手`,`${A}と${B}は、どちらも${ap.name}が苦手。ふたりで困る場面は？`); });
  // 登場シーン・場所
  const sc=data.scenes.filter(s=>s.relatedCharacters.includes(a.id)&&s.relatedCharacters.includes(b.id));
  const locA=new Set(data.scenes.filter(s=>s.relatedCharacters.includes(a.id)&&s.relatedLocationId).map(s=>s.relatedLocationId));
  data.scenes.filter(s=>s.relatedCharacters.includes(b.id)&&s.relatedLocationId&&locA.has(s.relatedLocationId)).map(s=>s.relatedLocationId).filter((v,i,arr)=>arr.indexOf(v)===i).slice(0,3).forEach(id=>{ const l=data.locations.find(x=>x.id===id); if(l) add("place",`どちらも「${l.name||"（無名）"}」に登場`,`${A}と${B}は、どちらも「${l.name||"（無名）"}」に来たことがある。すれ違っていたとしたら？`); });
  if(sc.length) add("scene",`${sc.length}つのシーンで一緒`,null);
  else if(data.scenes.some(s=>s.relatedCharacters.includes(a.id))&&data.scenes.some(s=>s.relatedCharacters.includes(b.id))) add("scene","まだ一度も同じシーンにいない",`${A}と${B}は、まだ同じ場面にいたことがない。ふたりが初めて顔を合わせる場面は？`);
  return out;
};
const hasRelation=(data,a,b)=>a.relatedCharacters.some(r=>r.charId===b.id)||b.relatedCharacters.some(r=>r.charId===a.id)||(data.family||[]).some(l=>(l.a===a.id&&l.b===b.id)||(l.a===b.id&&l.b===a.id));
const sharedScenes=(data,a,b)=>data.scenes.filter(s=>s.relatedCharacters.includes(a.id)&&s.relatedCharacters.includes(b.id)).length;

const CommonList = ({ data, a, b, onSaveIdea, saved, setSaved, only }) => {
  const list=findCommon(data,a,b).filter(x=>!only||only(x));
  const nonNeta=list.filter(x=>!x.neta), neta=list.filter(x=>x.neta);
  if(!list.length) return <div style={{ fontSize:12.5,color:C.hint,lineHeight:1.9,padding:"14px 2px" }}>共通点が見つかりませんでした。<br/>自由項目・誕生日・所属・能力値などを入れていくと、見つかるようになります。</div>;
  return (<div>
    {!hasRelation(data,a,b)&&<div style={{ fontSize:11.5,color:C.accent,background:C.accent+"12",borderRadius:10,padding:"8px 11px",marginBottom:10 }}>この2人には、まだ関係がありません</div>}
    {nonNeta.map(x=><div key={x.key} style={{ fontSize:12,color:C.sub,padding:"4px 2px" }}>・{x.label}</div>)}
    {neta.map(x=>{ const sk=a.id+b.id+x.key; const done=saved[sk]; return (
      <div key={x.key} style={{ padding:"10px 0",borderBottom:`0.5px solid ${C.borderL}` }}>
        <div style={{ fontSize:13,color:C.text,fontWeight:600,marginBottom:3 }}>{x.label}</div>
        <div style={{ display:"flex",gap:8,alignItems:"flex-start" }}>
          <div style={{ flex:1,fontSize:12,color:C.sub,lineHeight:1.75 }}>{x.neta}</div>
          <button onClick={()=>{ if(done) return; onSaveIdea(x.neta,[a.id,b.id]); setSaved(s=>({...s,[sk]:true})); }} style={{ flexShrink:0,display:"flex",alignItems:"center",gap:4,padding:"6px 10px",borderRadius:16,border:`0.5px solid ${done?C.border:C.accent}`,background:done?"transparent":C.accent+"12",color:done?C.hint:C.accent,fontSize:11.5,cursor:done?"default":"pointer",fontFamily:"inherit",whiteSpace:"nowrap" }}><Ico n={done?"check":"bulb"} s={12} c={done?C.hint:C.accent}/>{done?"保存しました":"ネタにする"}</button>
        </div>
      </div>
    ); })}
  </div>);
};

// ひとりの設定から出すネタ（AIは使わず、入っている設定から）
const HOLIDAYS = {
  "1-1":["元日","誕生日が元日。お正月とお祝いがいっしょくたにされがちな話は？"],
  "2-3":["節分","誕生日が節分。豆まきの日に生まれた話は？"],
  "2-14":["バレンタインデー","誕生日がバレンタインデー。チョコと誕生日プレゼント、どっちをもらう？"],
  "2-29":["2月29日","誕生日が2月29日。4年に1度しか来ない誕生日の話は？"],
  "3-3":["ひなまつり","誕生日がひなまつり。小さいころのお祝いの思い出は？"],
  "3-14":["ホワイトデー","誕生日がホワイトデー。お返しと誕生日祝いが重なる話は？"],
  "4-1":["エイプリルフール","誕生日がエイプリルフール。本当の誕生日だと信じてもらえない話は？"],
  "5-5":["こどもの日","誕生日がこどもの日。大人になってもこども扱いされる話は？"],
  "7-7":["七夕","誕生日が七夕。短冊に書く願いごとは？"],
  "8-15":["お盆","誕生日がお盆。帰省先で祝われる話は？"],
  "10-31":["ハロウィン","誕生日がハロウィン。仮装と誕生日会が重なる話は？"],
  "12-24":["クリスマスイブ","誕生日がクリスマスイブ。誕生日とクリスマスのどちらを優先する？"],
  "12-25":["クリスマス","誕生日がクリスマス。プレゼントがまとめられがちな子どものころの話は？"],
  "12-31":["大晦日","誕生日が大晦日。年越しと誕生日をいっしょに祝う話は？"],
};
const AGE_MARKS = { 7:"七五三の年", 10:"10歳", 13:"13歳", 15:"15歳", 17:"17歳", 18:"成人", 20:"20歳", 30:"30歳", 40:"40歳", 50:"50歳", 60:"還暦", 77:"喜寿", 88:"米寿", 100:"100歳" };
const findSolo = (data, c) => {
  const out=[]; if(!c) return out;
  const N=charName(c); const nm=(o)=>charName(o);
  const add=(kind,label,neta)=>out.push({ key:kind+"|"+label, kind, label, neta });
  const cal=data.calendar; const custom=!!(cal&&cal.enabled);
  const b=parseYMD(c.birthday); const now=parseYMD(data.nowDate);
  const dI=(s)=>s?dayIndex(data,s):null;
  const alive=(at)=>!c.deathDate||dI(c.deathDate)==null||dI(at)==null||dI(at)<=dI(c.deathDate);
  // 誕生日と行事（現実の暦のとき）
  if(b&&!custom){ const h=HOLIDAYS[`${b.m}-${b.d}`]; if(h) add("holiday",`誕生日が${h[0]}`,h[1]); }
  // 誕生日が近い・年齢の節目（作中の現在から）
  if(b&&now&&alive(data.nowDate)){
    let next=`${now.y}-${b.m}-${b.d}`; if(dI(next)!=null&&dI(next)<dI(data.nowDate)) next=`${now.y+1}-${b.m}-${b.d}`;
    const left=dI(next)!=null?dI(next)-dI(data.nowDate):null;
    if(left===0) add("bday","作中の「現在」が誕生日",`${N}は今日が誕生日。誰がいちばんに気づく？`);
    else if(left!=null&&left<=14) add("bday",`あと${left}日で誕生日`,`${N}は、あと${left}日で誕生日。お祝いしてくれそうなひとは？`);
    const age=ageBetween(data,c.birthday,data.nowDate);
    if(age!=null&&AGE_MARKS[age]) add("age",`作中の「現在」で${age}歳（${AGE_MARKS[age]}）`,`${N}は${age}歳。${age===18||age===20?"大人になったと感じる瞬間は？":`${AGE_MARKS[age]}を迎える${N}の、節目の一日は？`}`);
  }
  // 自由項目
  data.parameters.forEach(p=>{
    const e=c.parameters.find(x=>x.paramId===p.id);
    if(p.type==="long"){ if(!(e&&(e.value||"").trim())) add("blank",`「${p.name}」がまだ空いている`,/生い立ち|過去|経歴/.test(p.name)?`${N}の子どものころの話は？`:/家庭|家族/.test(p.name)?`${N}の家族が出てくる話は？`:/性格/.test(p.name)?`${N}の性格がいちばん出る場面は？`:`${N}の「${p.name}」がわかるエピソードは？`); return; }
    const vals=paramIsSelect(p)?paramValueIds(e).map(id=>(paramOpts(p).find(o=>o.id===id)||{}).label).filter(Boolean):(((e&&e.value)||"").trim()?[(e.value||"").trim()]:[]);
    vals.filter(v=>v.length<=20).slice(0,3).forEach(v=>{
      if(/好き|好物|趣味/.test(p.name)) add("param",`${p.name}が「${v}」`,`「${v}」が好きな${N}。それを我慢しなきゃいけない話や、誰かと分け合う話は？`);
      else if(/苦手|嫌い|弱点|怖/.test(p.name)) add("param",`${p.name}が「${v}」`,`「${v}」が苦手な${N}。それと向き合わなきゃいけない話は？`);
      else if(!/身長|体重|年齢|血液/.test(p.name)) add("param",`${p.name}が「${v}」`,`${N}の${p.name}「${v}」にまつわるエピソードは？`);
    });
  });
  // 能力値
  const st=(c.abilityStages||[]).filter(s=>s&&s.abilities&&s.abilities.length);
  const val=(s,id)=>{ const a=s.abilities.find(x=>x.paramId===id); return a?a.value:null; };
  if(st.length&&data.abilityParams.length){
    const last=st[st.length-1]; const vs=data.abilityParams.map(ap=>({ ap, v:val(last,ap.id) })).filter(x=>x.v!=null);
    if(vs.length){ const lo=vs.reduce((m,x)=>x.v<m.v?x:m), hi=vs.reduce((m,x)=>x.v>m.v?x:m);
      if(lo.v<=40) add("ability",`いちばん苦手なのは「${lo.ap.name}」（${lo.v}）`,`${N}が苦手な「${lo.ap.name}」を克服しようとする話は？`);
      if(hi.v>=70) add("ability",`いちばん得意なのは「${hi.ap.name}」（${hi.v}）`,`得意な「${hi.ap.name}」で、${N}があえて失敗する話は？`); }
    if(st.length>=2){ let best=null;
      for(let i=1;i<st.length;i++) data.abilityParams.forEach(ap=>{ const x=val(st[i-1],ap.id), y=val(st[i],ap.id); if(x==null||y==null) return; const d=y-x; if(!best||Math.abs(d)>Math.abs(best.d)) best={ d, ap, from:st[i-1].name, to:st[i].name }; });
      if(best&&Math.abs(best.d)>=10) add("ability",`「${best.from}」→「${best.to}」で「${best.ap.name}」が${Math.abs(best.d)}${best.d>0?"上がった":"下がった"}`,`${N}の「${best.ap.name}」が${best.d>0?"伸びた":"落ちた"}のは、何がきっかけ？`); }
  }
  // 関係
  data.characters.forEach(o=>{ if(o.id===c.id) return;
    const mine=c.relatedCharacters.find(r=>r.charId===o.id), theirs=o.relatedCharacters.find(r=>r.charId===c.id);
    const on=(r)=>!!(r&&(r.relTypeId||r.text||r.arrowOut));
    const tName=(r)=>{ const t=r&&data.relationTypes.find(x=>x.id===r.relTypeId); return t?t.name:""; };
    if(on(mine)&&!on(theirs)) add("rel",`${nm(o)}への${tName(mine)||"想い"}は一方通行`,`${N}から${nm(o)}への想いは一方通行。想いを伝える（伝えない）話は？`);
    else if(on(theirs)&&!on(mine)) add("rel",`${nm(o)}から一方的に想われている`,`${nm(o)}の想いに、${N}が気づく瞬間は？`);
    if((on(mine)||on(theirs))&&o.deathDate&&(!now||dI(o.deathDate)==null||dI(o.deathDate)<=dI(data.nowDate))) add("rel",`亡くなった${nm(o)}とつながりがある`,`${N}と、亡くなった${nm(o)}との思い出の話は？`);
  });
  const fm=famMaps(famLinks(data));
  famSiblingsOf(fm,c.id).slice(0,2).forEach(id=>{ const o=data.characters.find(x=>x.id===id); if(o) add("family",`きょうだいに${nm(o)}がいる`,`${N}と${nm(o)}の、子どものころの話は？`); });
  (fm.parents[c.id]||[]).forEach(id=>{ const o=data.characters.find(x=>x.id===id); if(o&&o.deathDate) add("family",`親の${nm(o)}は亡くなっている`,`${N}が${nm(o)}を思い出す場面は？`); });
  // 所属・用語・場所
  c.relatedGroups.slice(0,3).forEach(r=>{ const g=data.groups.find(x=>x.id===r.groupId); if(!g) return; if(r.position) add("group",`「${g.name||"（無名）"}」の${r.position}`,`${N}が「${g.name||"（無名）"}」の${r.position}になるまでの話は？`); else add("group",`「${g.name||"（無名）"}」に所属`,`${N}が「${g.name||"（無名）"}」に入ったきっかけは？`); });
  (c.relatedTerms||[]).slice(0,3).forEach(id=>{ const t=data.terms.find(x=>x.id===id); if(t) add("term",`「${t.name||"（無名）"}」に関わる`,`${N}と「${t.name||"（無名）"}」の関わりが始まったきっかけは？`); });
  const my=data.scenes.filter(s=>s.relatedCharacters.includes(c.id));
  const locCount={}; my.forEach(s=>{ if(s.relatedLocationId) locCount[s.relatedLocationId]=(locCount[s.relatedLocationId]||0)+1; });
  const topLoc=Object.entries(locCount).sort((x,y)=>y[1]-x[1])[0];
  if(topLoc&&topLoc[1]>=2){ const l=data.locations.find(x=>x.id===topLoc[0]); if(l) add("place",`よく「${l.name||"（無名）"}」に出てくる`,`「${l.name||"（無名）"}」での、${N}の何気ない日常の話は？`); }
  // 登場
  if(data.scenes.length&&!my.length) add("scene","まだ一度もシーンに出ていない",`${N}の初登場の場面は？`);
  else if(my.length>=2){
    // 登場と登場のあいだが大きく空いているところ（大きい順に2つまで）
    const yl=custom?calYearDays(cal):365, ml=yl/(custom?(cal.months.length||12):12);
    const span=(g)=>g>=yl?`約${Math.round(g/yl)}年`:`約${Math.max(1,Math.round(g/ml))}か月`;
    const dated=my.filter(s=>s.startDate&&dI(s.startDate)!=null).sort((x,y)=>dI(x.startDate)-dI(y.startDate));
    const gaps=[]; for(let i=1;i<dated.length;i++){ const g=dI(dated[i].startDate)-dI(dated[i-1].startDate); if(g>=yl/4) gaps.push({ g, a:dated[i-1], b:dated[i] }); }
    gaps.sort((x,y)=>y.g-x.g).slice(0,2).forEach(({g,a,b})=>{ const ta=a.title||"無題のシーン", tb=b.title||"無題のシーン";
      add("scene",`「${ta}」と「${tb}」のあいだが${span(g)}`,`「${ta}」から「${tb}」までの${span(g)}、${N}は何をしていた？`); });
  }
  if(c.deathDate) add("death","亡くなっている",`${N}が亡くなる前の日の話は？`);
  return out;
};

// 人物ページから：この人と誰かを比べる
const CommonFinder = ({ data, char, onClose, onSaveIdea, initialOther }) => {
  const others=data.characters.filter(c=>c.id!==char.id);
  const ranked=others.map(o=>({ o, n:findCommon(data,char,o).length })).sort((x,y)=>y.n-x.n);
  const [otherId,setOtherId]=useState(initialOther||(ranked[0]&&ranked[0].o.id)||"");
  const [saved,setSaved]=useState({});
  const [tab,setTab]=useState(initialOther?"pair":"solo");
  const other=data.characters.find(c=>c.id===otherId);
  const solo=findSolo(data,char);
  return (
    <Modal title="ネタをさがす" onClose={onClose} footer={<><div style={{ flex:1 }}/><Btn variant="primary" onClick={onClose}>閉じる</Btn></>}>
      <div style={{ display:"flex",alignItems:"center",gap:10,marginBottom:12 }}>
        <FamAvatar ch={char} size={34}/><span style={{ fontSize:14,color:C.text,fontFamily:C.display }}>{charName(char)}</span>
      </div>
      <div style={{ display:"flex",background:C.tag,borderRadius:10,padding:3,marginBottom:14 }}>
        {[["solo","この人のネタ"],["pair","誰かとの共通点"]].map(([k,l])=><button key={k} onClick={()=>{ setTab(k); setSaved({}); }} style={{ flex:1,padding:"8px 4px",borderRadius:8,border:"none",background:tab===k?C.surface:"transparent",color:tab===k?C.text:C.sub,fontSize:12.5,fontWeight:tab===k?600:400,cursor:"pointer",fontFamily:"inherit",boxShadow:tab===k?"0 1px 3px rgba(0,0,0,0.08)":"none" }}>{l}</button>)}
      </div>
      {tab==="solo"&&(solo.length===0
        ? <div style={{ fontSize:12.5,color:C.hint,lineHeight:1.9,padding:"10px 2px" }}>ネタが見つかりませんでした。<br/>誕生日・自由項目・関係・能力値などを入れていくと、ネタが出てくるようになります。</div>
        : solo.map(x=>{ const done=saved[x.key]; return (
          <div key={x.key} style={{ padding:"10px 0",borderBottom:`0.5px solid ${C.borderL}` }}>
            <div style={{ fontSize:13,color:C.text,fontWeight:600,marginBottom:3 }}>{x.label}</div>
            <div style={{ display:"flex",gap:8,alignItems:"flex-start" }}>
              <div style={{ flex:1,fontSize:12,color:C.sub,lineHeight:1.75 }}>{x.neta}</div>
              <button onClick={()=>{ if(done) return; onSaveIdea(x.neta,[char.id]); setSaved(s=>({...s,[x.key]:true})); }} style={{ flexShrink:0,display:"flex",alignItems:"center",gap:4,padding:"6px 10px",borderRadius:16,border:`0.5px solid ${done?C.border:C.accent}`,background:done?"transparent":C.accent+"12",color:done?C.hint:C.accent,fontSize:11.5,cursor:done?"default":"pointer",fontFamily:"inherit",whiteSpace:"nowrap" }}><Ico n={done?"check":"bulb"} s={12} c={done?C.hint:C.accent}/>{done?"保存しました":"ネタにする"}</button>
            </div>
          </div>
        ); }))}
      {tab==="pair"&&<>
      <Sel label="比べる相手（共通点の多い順）" value={otherId} onChange={v=>{ setOtherId(v); setSaved({}); }} options={ranked.map(({o,n})=>({ value:o.id, label:`${charName(o)}（${n}）` }))}/>
      {other&&<CommonList data={data} a={char} b={other} onSaveIdea={onSaveIdea} saved={saved} setSaved={setSaved}/>}
      </>}
      <div style={{ fontSize:10.5,color:C.hint,lineHeight:1.8,marginTop:12 }}>「ネタにする」を押すと、アイデアボックス（作品一覧の電球マーク）に保存されます。</div>
    </Modal>
  );
};

// ネタさがし：作品全体から、人物ごと・2人の組み合わせごとにネタを一覧する
const NETA_CATS = [
  ["all","すべて",null],
  ["birth","誕生日・年齢",["holiday","bday","age","birth"]],
  ["param","自由項目",["param","blank"]],
  ["ability","能力値",["ability"]],
  ["rel","関係・家族",["rel","family","friend"]],
  ["world","所属・場所・用語",["group","term","place"]],
  ["scene","登場",["scene","death"]],
];
const netaIn=(cat)=>{ const c=NETA_CATS.find(x=>x[0]===cat); return (x)=>!c||!c[2]||c[2].includes(x.kind); };
const NetaItem = ({ x, done, onSave }) => (
  <div style={{ padding:"10px 0",borderBottom:`0.5px solid ${C.borderL}` }}>
    <div style={{ fontSize:13,color:C.text,fontWeight:600,marginBottom:3 }}>{x.label}</div>
    <div style={{ display:"flex",gap:8,alignItems:"flex-start" }}>
      <div style={{ flex:1,fontSize:12,color:C.sub,lineHeight:1.75 }}>{x.neta}</div>
      <button onClick={()=>{ if(!done) onSave(); }} style={{ flexShrink:0,display:"flex",alignItems:"center",gap:4,padding:"6px 10px",borderRadius:16,border:`0.5px solid ${done?C.border:C.accent}`,background:done?"transparent":C.accent+"12",color:done?C.hint:C.accent,fontSize:11.5,cursor:done?"default":"pointer",fontFamily:"inherit",whiteSpace:"nowrap" }}><Ico n={done?"check":"bulb"} s={12} c={done?C.hint:C.accent}/>{done?"保存しました":"ネタにする"}</button>
    </div>
  </div>
);
const NetaFinder = ({ data, onSaveIdea, onOpenChar }) => {
  const [tab,setTab]=useState("solo");
  const [cat,setCat]=useState("all");
  const [who,setWho]=useState("");
  const [sort,setSort]=useState("many");
  const [includeRel,setIncludeRel]=useState(false);
  const [open,setOpen]=useState(null);
  const [saved,setSaved]=useState({});
  const cs=data.characters;
  const only=netaIn(cat);
  const solos=useMemo(()=>{
    const out=cs.filter(c=>!who||c.id===who).map((c,i)=>({ c, i, list:findSolo(data,c).filter(x=>x.neta&&only(x)) })).filter(x=>x.list.length);
    return sort==="many"?out.sort((x,y)=>y.list.length-x.list.length||x.i-y.i):out;
  },[data,who,cat,sort]);
  const pairs=useMemo(()=>{ if(tab!=="pair") return []; const out=[]; for(let i=0;i<cs.length;i++) for(let j=i+1;j<cs.length;j++){ const a=cs[i], b=cs[j];
      if(who&&a.id!==who&&b.id!==who) continue;
      const rel=hasRelation(data,a,b), sh=sharedScenes(data,a,b);
      if(!includeRel&&(rel||sh)) continue;
      const list=findCommon(data,a,b).filter(x=>x.kind!=="scene"&&x.neta&&only(x)); if(!list.length) continue;
      out.push({ a,b,list,rel,sh,o:i*1000+j }); }
    return (sort==="many"?out.sort((x,y)=>y.list.length-x.list.length||x.o-y.o):out).slice(0,80); },[data,includeRel,who,cat,sort,tab]);
  const save=(key,text,ids)=>{ onSaveIdea(text,ids); setSaved(s=>({...s,[key]:true})); };
  const chip=(on)=>({ flexShrink:0,padding:"6px 11px",borderRadius:16,border:`0.5px solid ${on?"transparent":C.border}`,background:on?C.accent:"transparent",color:on?"#fff":C.sub,fontSize:11.5,cursor:"pointer",fontFamily:"inherit",whiteSpace:"nowrap" });
  const selStyle={ ...IS(),cursor:"pointer",padding:"7px 10px",fontSize:12.5,minHeight:36 };
  const card=(k,head,sub,count,body)=>{ const isOpen=open===k; return (
    <div key={k} style={{ background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:12,marginBottom:8,overflow:"hidden" }}>
      <button onClick={()=>setOpen(isOpen?null:k)} style={{ display:"flex",alignItems:"center",gap:10,width:"100%",padding:"11px 12px",background:"none",border:"none",cursor:"pointer",fontFamily:"inherit",textAlign:"left" }}>
        {head}
        <div style={{ flex:1,minWidth:0 }}>{sub}</div>
        <span style={{ fontSize:11,color:C.accent,background:C.accent+"14",borderRadius:10,padding:"2px 8px",flexShrink:0 }}>{count}</span>
        <Ico n={isOpen?"chevU":"chevD"} s={14} c={C.hint}/>
      </button>
      {isOpen&&<div style={{ padding:"0 12px 10px" }}>{body}</div>}
    </div>); };
  const line=(t,s2)=><><div style={{ fontSize:13,color:C.text,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis" }}>{t}</div><div style={{ fontSize:11,color:C.hint,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis" }}>{s2}</div></>;
  return (
    <div style={{ flex:1,overflowY:"auto",padding:12 }}>
      <div style={{ fontFamily:C.display,fontSize:15,color:C.text,marginBottom:4 }}>ネタさがし</div>
      <div style={{ fontSize:11.5,color:C.hint,lineHeight:1.8,marginBottom:10 }}>入っている設定から、小話や番外編の種になりそうなことを集めています。</div>
      <div style={{ display:"flex",background:C.tag,borderRadius:10,padding:3,marginBottom:10 }}>
        {[["solo","人物ごと"],["pair","2人の組み合わせ"]].map(([k,l])=><button key={k} onClick={()=>{ setTab(k); setOpen(null); }} style={{ flex:1,padding:"8px 4px",borderRadius:8,border:"none",background:tab===k?C.surface:"transparent",color:tab===k?C.text:C.sub,fontSize:12.5,fontWeight:tab===k?600:400,cursor:"pointer",fontFamily:"inherit",boxShadow:tab===k?"0 1px 3px rgba(0,0,0,0.08)":"none" }}>{l}</button>)}
      </div>
      <div style={{ display:"flex",gap:6,overflowX:"auto",paddingBottom:8,marginBottom:4 }}>
        {NETA_CATS.map(([k,l])=><button key={k} onClick={()=>{ setCat(k); setOpen(null); }} style={chip(cat===k)}>{l}</button>)}
      </div>
      <div style={{ display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr)",gap:8,marginBottom:8 }}>
        <select value={who} onChange={e=>{ setWho(e.target.value); setOpen(null); }} style={selStyle}><option value="">人物：全員</option>{cs.map(c=><option key={c.id} value={c.id}>{charName(c)}</option>)}</select>
        <select value={sort} onChange={e=>setSort(e.target.value)} style={selStyle}><option value="many">ネタの多い順</option><option value="order">登録順</option></select>
      </div>
      {tab==="pair"&&<button onClick={()=>setIncludeRel(v=>!v)} style={{ display:"flex",alignItems:"center",gap:6,background:"none",border:"none",cursor:"pointer",fontFamily:"inherit",fontSize:12,color:C.sub,padding:"2px 0 10px" }}><Toggle on={includeRel}/>関係がある2人も含める</button>}
      {tab==="pair"&&<div style={{ fontSize:11.5,color:C.hint,lineHeight:1.8,marginBottom:10 }}>{includeRel?"共通点のある2人です。":"関係も一緒のシーンもないのに、共通点がある2人です。"}</div>}
      {cs.length===0?<div style={{ textAlign:"center",padding:"40px 20px",color:C.hint,fontSize:13 }}>人物を登録すると使えます</div>
      :tab==="solo"?(solos.length===0
        ?<div style={{ textAlign:"center",padding:"40px 20px",color:C.hint,fontSize:13,lineHeight:1.9 }}>見つかりませんでした。<br/>誕生日・自由項目・関係・能力値などを入れていくと、ネタが出てくるようになります。</div>
        :solos.map(({c,list})=>card("s"+c.id,<FamAvatar ch={c} size={30}/>,line(charName(c),list.slice(0,2).map(x=>x.label).join("・")),list.length,<>
          {list.map(x=>{ const k=c.id+"|"+x.key; return <NetaItem key={k} x={x} done={saved[k]} onSave={()=>save(k,x.neta,[c.id])}/>; })}
          {onOpenChar&&<button onClick={()=>onOpenChar(c.id)} style={{ marginTop:8,background:"none",border:"none",cursor:"pointer",fontFamily:"inherit",fontSize:12,color:C.accent,padding:"4px 0" }}>人物ページを開く</button>}
        </>)))
      :cs.length<2?<div style={{ textAlign:"center",padding:"40px 20px",color:C.hint,fontSize:13 }}>人物を2人以上登録すると使えます</div>
      :pairs.length===0?<div style={{ textAlign:"center",padding:"40px 20px",color:C.hint,fontSize:13,lineHeight:1.9 }}>見つかりませんでした。<br/>自由項目・誕生日・所属などを入れていくと、共通点が見つかるようになります。</div>
      :pairs.map(p=>card("p"+p.a.id+p.b.id,
        <div style={{ display:"flex" }}><FamAvatar ch={p.a} size={30}/><div style={{ marginLeft:-8,borderRadius:"50%",boxShadow:`0 0 0 2px ${C.surface}` }}><FamAvatar ch={p.b} size={30}/></div></div>,
        line(`${charName(p.a)} × ${charName(p.b)}`,p.list.slice(0,2).map(x=>x.label).join("・")),p.list.length,
        <CommonList data={data} a={p.a} b={p.b} onSaveIdea={onSaveIdea} saved={saved} setSaved={setSaved} only={only}/>))}
      <div style={{ fontSize:10.5,color:C.hint,lineHeight:1.8,marginTop:12 }}>「ネタにする」を押すと、アイデアボックス（作品一覧の電球マーク）に保存されます。</div>
    </div>
  );
};

// ===================== PREMIUM（プレミアムプラン）=====================
const MANAGE_SUBS_URL = "https://apps.apple.com/account/subscriptions";
function PremiumScreen({ isPremium, userId, onClose, onSync }) {
  const buyable=canPurchase();
  const [plans,setPlans]=useState(null);      // null=読み込み中 / [] = 読めなかった
  const [pick,setPick]=useState(0);
  const [busy,setBusy]=useState(false);
  const [msg,setMsg]=useState("");
  const [done,setDone]=useState(false);
  useEffect(()=>{ if(!buyable||isPremium) return; let alive=true;
    startPurchases(userId).then(()=>loadPlans()).then(p=>{ if(alive) setPlans(p); }).catch(()=>{ if(alive) setPlans([]); });
    return ()=>{ alive=false; }; },[buyable,isPremium,userId]);
  // 購入・復元のあと、サーバーへの反映を確かめる（少し遅れることがあるので1回だけ待って再確認）
  const confirm=async()=>{ let prem=await onSync(); if(prem!==true){ await new Promise(r=>setTimeout(r,3000)); prem=await onSync(); } return prem===true; };
  const buy=async()=>{ const pkg=plans&&plans[pick]; if(!pkg||busy) return; setBusy(true); setMsg("");
    const r=await buyPlan(pkg);
    if(r.ok){ const ok=await confirm(); setDone(true); setMsg(ok?"":"反映に少し時間がかかっています。しばらくしてから、アプリを開き直してください。"); }
    else if(r.error) setMsg(r.error);
    setBusy(false); };
  const restore=async()=>{ if(busy) return; setBusy(true); setMsg("");
    const r=await restorePlans();
    if(r.error) setMsg(r.error);
    else if(!r.premium) setMsg("復元できる購入が見つかりませんでした。");
    else { const ok=await confirm(); setDone(true); setMsg(ok?"":"反映に少し時間がかかっています。しばらくしてから、アプリを開き直してください。"); }
    setBusy(false); };
  const perMonth=(pkg)=>{ const pr=pkg.product; if(pkg.packageType!=="ANNUAL"||!pr||!pr.price) return ""; try { return "月あたり "+new Intl.NumberFormat("ja-JP",{ style:"currency",currency:pr.currencyCode||"JPY",maximumFractionDigits:0 }).format(Math.floor(pr.price/12)); } catch(e){ return ""; } };
  const link=(label,url)=><button onClick={()=>openExternal(url)} style={{ background:"none",border:"none",padding:"6px 4px",cursor:"pointer",fontFamily:"inherit",fontSize:12,color:C.accent }}>{label}</button>;
  const legalLinks=<div style={{ display:"flex",justifyContent:"center",flexWrap:"wrap",gap:4,marginTop:6 }}>{buyable&&!isPremium&&!done&&<button onClick={restore} disabled={busy} style={{ background:"none",border:"none",padding:"6px 4px",cursor:"pointer",fontFamily:"inherit",fontSize:12,color:C.accent }}>購入を復元</button>}{link("利用規約",DOCS_URL+"terms.html")}{link("プライバシーポリシー",DOCS_URL+"privacy.html")}</div>;
  const perk=(t)=><div style={{ display:"flex",gap:9,alignItems:"flex-start",padding:"7px 0" }}><span style={{ width:20,height:20,borderRadius:10,background:C.accent+"18",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,marginTop:1 }}><Ico n="check" s={12} c={C.accent}/></span><span style={{ fontSize:13.5,color:C.text,lineHeight:1.7 }}>{t}</span></div>;
  const small={ fontSize:11.5,color:C.hint,lineHeight:1.9 };
  const active=isPremium||done;
  return (
    <Modal title="プレミアムプラン" onClose={onClose}>
      <div style={{ maxWidth:460,margin:"0 auto",padding:"8px 4px 24px" }}>
        {active?(<>
          <div style={{ textAlign:"center",padding:"18px 0 8px" }}>
            <div style={{ width:52,height:52,borderRadius:26,background:C.accent+"18",display:"inline-flex",alignItems:"center",justifyContent:"center",marginBottom:10 }}><Ico n="sparkle" s={24} c={C.accent}/></div>
            <div style={{ fontFamily:C.display,fontSize:17,color:C.text,marginBottom:6 }}>{done&&!isPremium?"お申し込みありがとうございます":"プレミアムプランをご利用中です"}</div>
            <div style={{ fontSize:12.5,color:C.sub,lineHeight:1.9 }}>作品と画像の上限なしで保存でき、テーマ・書体・アプリアイコンの着せ替えも使えます。</div>
          </div>
          {msg&&<div style={{ fontSize:12.5,color:C.danger,lineHeight:1.8,textAlign:"center",margin:"8px 0" }}>{msg}</div>}
          {buyable&&<div style={{ marginTop:14 }}><Btn full onClick={()=>openExternal(MANAGE_SUBS_URL)}>サブスクリプションを管理</Btn></div>}
          <div style={{ ...small,marginTop:12,textAlign:"center" }}>登録内容の確認や解約は、iPhoneの「設定」→ 自分の名前 →「サブスクリプション」からもできます。</div>
          {legalLinks}
        </>):(<>
          <div style={{ padding:"6px 2px 4px" }}>
            {perk("作品の数と画像の枚数の上限がなくなります")}
            {perk("テーマ・書体・アプリアイコンを着せ替えられます")}
          </div>
          {buyable?(<>
            <div style={{ display:"flex",flexDirection:"column",gap:8,margin:"14px 0 12px" }}>
              {plans===null&&<div style={{ ...small,textAlign:"center",padding:"18px 0" }}>読み込み中…</div>}
              {plans&&plans.length===0&&<div style={{ fontSize:12.5,color:C.sub,lineHeight:1.9,textAlign:"center",padding:"12px 0" }}>プランを読み込めませんでした。通信状態を確かめて、開き直してください。</div>}
              {plans&&plans.map((pkg,i)=>{ const on=pick===i; const annual=pkg.packageType==="ANNUAL"; return (
                <button key={pkg.identifier} onClick={()=>setPick(i)} style={{ display:"flex",alignItems:"center",gap:12,padding:"14px",borderRadius:14,border:`1.5px solid ${on?C.accent:C.border}`,background:on?C.accent+"0f":C.surface,cursor:"pointer",fontFamily:"inherit",textAlign:"left",minHeight:60 }}>
                  <span style={{ width:20,height:20,borderRadius:10,border:`1.5px solid ${on?C.accent:C.hint}`,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0 }}>{on&&<span style={{ width:10,height:10,borderRadius:5,background:C.accent }}/>}</span>
                  <span style={{ flex:1,minWidth:0 }}>
                    <span style={{ display:"block",fontSize:14,color:C.text,fontWeight:600 }}>{annual?"年額":"月額"}</span>
                    {annual&&perMonth(pkg)&&<span style={{ display:"block",fontSize:11.5,color:C.sub,marginTop:2 }}>{perMonth(pkg)}</span>}
                  </span>
                  <span style={{ fontSize:15,color:C.text,fontWeight:600 }}>{pkg.product.priceString}<span style={{ fontSize:11.5,color:C.sub,fontWeight:400 }}> / {annual?"年":"月"}</span></span>
                </button>); })}
            </div>
            <button onClick={buy} disabled={busy||!plans||!plans.length} style={{ width:"100%",padding:"14px",borderRadius:12,border:"none",background:C.accent,color:C.accentFg,fontSize:14.5,fontWeight:600,fontFamily:"inherit",cursor:busy?"default":"pointer",opacity:(busy||!plans||!plans.length)?0.55:1,minHeight:50 }}>{busy?"手続き中…":"申し込む"}</button>
            {msg&&<div style={{ fontSize:12.5,color:C.danger,lineHeight:1.8,textAlign:"center",marginTop:10 }}>{msg}</div>}
          </>):(
            <div style={{ fontSize:13,color:C.text,lineHeight:1.95,background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:12,padding:"14px",margin:"14px 0" }}>プレミアムプランは、iPhoneアプリから申し込めます。申し込むと、Web版でもそのまま使えます。</div>
          )}
          <div style={{ fontSize:12,color:C.sub,lineHeight:1.95,marginTop:16 }}>いただいた料金は、作品を安全に保管するサーバーの運営と、アプリを続けていくために使わせていただきます。</div>
          {buyable&&<div style={{ ...small,marginTop:10 }}>お支払いはApple IDに請求されます。期間が終わる24時間前までに解約しない限り、自動で更新されます。解約は、iPhoneの「設定」→ 自分の名前 →「サブスクリプション」からできます。</div>}
          {legalLinks}
        </>)}
      </div>
    </Modal>
  );
}

// ===================== SETTINGS =====================
const SITE_URL = "https://tsuzuloom.github.io/";
const DOCS_URL = SITE_URL + "docs/";
const CONTACT_EMAIL = "tsuzuloom.app@gmail.com";
const DISCORD_URL = "https://discord.gg/gmTCxMj3G";
// 支援ページ。App Store の決まりで、iPhoneアプリには出さない（Web版だけ）
const SUPPORT_URL = "https://ofuse.me/082586cd"; // OFUSE
const isNativeApp = () => { try { return !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()); } catch(e){ return false; } };
const openExternal = (url) => { if(url.startsWith("mailto:")) { window.location.href = url; return; } window.open(url, "_blank", "noopener"); };

// アカウント削除：画像 → DB（RPC：stories / user_meta / auth.users）の順に消す
const deleteMyAccount = async () => {
  const { data:{ user } } = await db.auth.getUser();
  if(!user) throw new Error("ログインが切れています。もう一度ログインしてからお試しください。");
  const paths = new Set();
  try {
    const { data:rows } = await db.from("stories").select("data").eq("user_id",user.id);
    const re = new RegExp(IMG_BUCKET + "/(" + user.id + "/[^\"?#\\s]+)", "g");
    (rows||[]).forEach(r=>{ const txt=JSON.stringify(r.data||{}); let m; while((m=re.exec(txt))) paths.add(decodeURIComponent(m[1])); });
  } catch(e){}
  try {
    const { data:list } = await db.storage.from(IMG_BUCKET).list(user.id, { limit:1000 });
    (list||[]).forEach(f=>{ if(f && f.name) paths.add(user.id + "/" + f.name); });
  } catch(e){}
  const all=[...paths];
  for(let i=0;i<all.length;i+=100){ try { await db.storage.from(IMG_BUCKET).remove(all.slice(i,i+100)); } catch(e){} }
  const { error } = await db.rpc("delete_my_account");
  if(error) throw new Error("アカウントを削除できませんでした。時間をおいてもう一度お試しください。\n（" + error.message + "）");
  try { await localClearUser(user.id); } catch(e){}
  try { await db.auth.signOut(); } catch(e){}
};

function ChangeEmailDialog({ current, onClose }) {
  const [email,setEmail]=useState("");
  const [busy,setBusy]=useState(false);
  const [msg,setMsg]=useState(null); // {ok:bool,text}
  const valid=/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) && email.trim().toLowerCase()!==(current||"").toLowerCase();
  const run=async()=>{
    if(busy) return;
    if(!valid){ setMsg({ ok:false, text: email.trim().toLowerCase()===(current||"").toLowerCase() ? "今と同じメールアドレスです。" : "メールアドレスの形式を確認してください。" }); return; }
    setBusy(true); setMsg(null);
    const { error } = await db.auth.updateUser({ email: email.trim() }, { emailRedirectTo: SITE_URL });
    setBusy(false);
    if(error){
      const rate=/rate|limit|seconds/i.test(error.message);
      setMsg({ ok:false, text: rate ? "短い時間に何度も送信されたため、受け付けられませんでした。しばらく時間をおいてからお試しください。" : "変更できませんでした。\n（"+error.message+"）" });
      return;
    }
    setMsg({ ok:true, text:"今のアドレスと新しいアドレスの両方に、確認メールを送りました。\n両方のメールのリンクを開くと、変更が完了します。届かないときは迷惑メールフォルダもご確認ください。" });
  };
  return (
    <div style={{ position:"fixed",inset:0,zIndex:3000,background:"rgba(0,0,0,0.4)",display:"flex",alignItems:"center",justifyContent:"center",padding:20 }} onClick={e=>{ if(e.target===e.currentTarget&&!busy) onClose(); }}>
      <div style={{ background:C.surface,borderRadius:16,padding:20,width:"100%",maxWidth:380,boxShadow:"0 8px 30px rgba(0,0,0,0.25)" }}>
        <div style={{ fontFamily:C.display,fontSize:17,color:C.text,marginBottom:10 }}>メールアドレスを変更</div>
        <div style={{ fontSize:11.5,color:C.hint,lineHeight:1.8,marginBottom:10 }}>今のアドレス：{current}</div>
        {!(msg&&msg.ok)&&<input type="email" value={email} onChange={e=>setEmail(e.target.value)} placeholder="新しいメールアドレス" disabled={busy} autoCapitalize="off" autoCorrect="off" style={{ width:"100%",padding:"11px 12px",borderRadius:10,border:`0.5px solid ${C.border}`,background:C.bg,color:C.text,marginBottom:12 }}/>}
        {msg&&<div style={{ fontSize:12,color:msg.ok?C.sub:C.danger,lineHeight:1.8,marginBottom:12,whiteSpace:"pre-wrap" }}>{msg.text}</div>}
        <div style={{ display:"flex",gap:8,justifyContent:"flex-end" }}>
          <Btn variant="ghost" onClick={()=>{ if(!busy) onClose(); }}>{msg&&msg.ok?"閉じる":"キャンセル"}</Btn>
          {!(msg&&msg.ok)&&<Btn variant="primary" onClick={run}>{busy?"送信中...":"確認メールを送る"}</Btn>}
        </div>
      </div>
    </div>
  );
}

function DeleteAccountDialog({ onClose }) {
  const [text,setText]=useState("");
  const [busy,setBusy]=useState(false);
  const [err,setErr]=useState("");
  const ok = text.trim()==="削除";
  const run=async()=>{ if(!ok||busy) return; setBusy(true); setErr(""); try { await deleteMyAccount(); } catch(e){ setErr(e.message||String(e)); setBusy(false); } };
  return (
    <div style={{ position:"fixed",inset:0,zIndex:3000,background:"rgba(0,0,0,0.4)",display:"flex",alignItems:"center",justifyContent:"center",padding:20 }} onClick={e=>{ if(e.target===e.currentTarget&&!busy) onClose(); }}>
      <div style={{ background:C.surface,borderRadius:16,padding:20,width:"100%",maxWidth:380,boxShadow:"0 8px 30px rgba(0,0,0,0.25)" }}>
        <div style={{ fontFamily:C.display,fontSize:17,color:C.danger,marginBottom:10 }}>アカウントを削除</div>
        <div style={{ fontSize:12.5,color:C.sub,lineHeight:1.9,marginBottom:14 }}>アカウントと、すべての作品・人物・画像が完全に削除されます。<b style={{ color:C.text }}>元には戻せません。</b><br/>よろしければ、下の欄に「削除」と入力してください。</div>
        <input value={text} onChange={e=>setText(e.target.value)} placeholder="削除" disabled={busy} style={{ width:"100%",padding:"11px 12px",borderRadius:10,border:`0.5px solid ${C.border}`,background:C.bg,color:C.text,marginBottom:12 }}/>
        {err&&<div style={{ fontSize:11.5,color:C.danger,lineHeight:1.7,marginBottom:12,whiteSpace:"pre-wrap" }}>{err}</div>}
        <div style={{ display:"flex",gap:8,justifyContent:"flex-end" }}>
          <Btn variant="ghost" onClick={()=>{ if(!busy) onClose(); }}>キャンセル</Btn>
          <button onClick={run} disabled={!ok||busy} style={{ padding:"11px 16px",borderRadius:10,border:"none",background:ok?C.danger:C.border,color:"#fff",fontSize:13,fontWeight:600,cursor:ok&&!busy?"pointer":"default",fontFamily:"inherit",minHeight:44 }}>{busy?"削除中...":"完全に削除する"}</button>
        </div>
      </div>
    </div>
  );
}

const SetGroup = ({ title, children }) => (
  <div style={{ marginBottom:22 }}>
    {title&&<div style={{ fontSize:11,fontWeight:600,color:C.hint,letterSpacing:"0.5px",padding:"0 4px 7px" }}>{title}</div>}
    <div style={{ background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:14,overflow:"hidden" }}>{children}</div>
  </div>
);
const SetRow = ({ icon, label, sub, onClick, right, danger, last }) => (
  <button onClick={onClick} style={{ display:"flex",alignItems:"center",gap:12,width:"100%",padding:"13px 14px",background:"transparent",border:"none",borderBottom:last?"none":`0.5px solid ${C.borderL}`,cursor:onClick?"pointer":"default",fontFamily:"inherit",textAlign:"left",minHeight:50 }}>
    {icon&&<Ico n={icon} s={18} c={danger?C.danger:C.sub}/>}
    <div style={{ flex:1,minWidth:0 }}>
      <div style={{ fontSize:13.5,color:danger?C.danger:C.text }}>{label}</div>
      {sub&&<div style={{ fontSize:11,color:C.hint,marginTop:2 }}>{sub}</div>}
    </div>
    {right!==undefined?right:(onClick&&<Ico n="chevR" s={15} c={C.hint}/>)}
  </button>
);
const Toggle = ({ on }) => (
  <div style={{ width:42,height:24,borderRadius:12,background:on?C.accent:C.border,position:"relative",transition:"background 0.2s",flexShrink:0 }}>
    <div style={{ position:"absolute",top:2,left:on?20:2,width:20,height:20,borderRadius:"50%",background:"#fff",transition:"left 0.2s",boxShadow:"0 1px 3px rgba(0,0,0,0.2)" }}/>
  </div>
);

function SettingsScreen({ usage, onShowIntro, page, onPage, onBack, theme, dark, serifHeads, fontKey, isPremium, onTheme, onDark, onSerif, onFont, email, userId, onLogout, onOpenTrash }) {
  const [delOpen,setDelOpen]=useState(false);
  const [mailOpen,setMailOpen]=useState(false);
  const [iconName,setIconName]=useState(null);
  useEffect(()=>{ if(!isNativeApp()) return; AppIcon.getName().then(r=>setIconName((r&&r.value)||null)).catch(()=>{}); },[]);
  const ICONS=[{ key:null,label:"標準",img:"Default" },{ key:"AppIconSakura",label:"桜",img:"Sakura" },{ key:"AppIconWakakusa",label:"若草",img:"Wakakusa" },{ key:"AppIconYozora",label:"夜空",img:"Yozora" },{ key:"AppIconWashi",label:"和紙",img:"Washi" }];
  const pickIcon=async(k)=>{
    if(k&&!isPremium){ openPremium(); return; }
    try {
      if(k) await AppIcon.change({ name:k, suppressNotification:false });
      else await AppIcon.reset({ suppressNotification:false, disable:ICONS.filter(x=>x.key).map(x=>x.key) });
      setIconName(k);
    } catch(e){ console.warn(e); }
  };
  const [filesOn,setFilesOn]=useState(()=>{ try { return localStorage.getItem("tl_files")==="1"; } catch(e){ return false; } });
  const [filesMsg,setFilesMsg]=useState("");
  const toggleFiles=()=>{ const v=!filesOn; setFilesOn(v); try { localStorage.setItem("tl_files",v?"1":"0"); } catch(e){} if(v) saveAllToFiles(); };
  const saveAllToFiles=async()=>{
    setFilesMsg("保存中...");
    const { data, error } = await db.from("stories").select("id,title,data").eq("user_id",userId).is("deleted_at",null);
    if(error||!data){ setFilesMsg("作品を読み込めませんでした。電波の届く場所でもう一度お試しください。"); return; }
    const titles=data.map(r=>(r.data&&r.data.storyTitle)||r.title);
    data.forEach(r=>writeStoryFile(userId,r.id,r.data,titles));
    setTimeout(()=>setFilesMsg(`${data.length}件の作品を「ファイル」に保存しました。`),1600);
  };
  const native=isNativeApp();
  const showPrem=SHOW_PREMIUM||isPremium;   // 買えるようになるまでは、持っている人にだけ見せる
  const PAGES={ account:"アカウント", display:"表示", icon:"アプリのアイコン", data:"データ", support:"ヘルプとサポート", about:"このアプリについて" };
  // アイコンはiPhoneアプリだけ。Web版でURLから来たときはトップに戻す
  const cur = (page&&PAGES[page]&&(page!=="icon"||(native&&showPrem))) ? page : null;
  const go = (k)=>onPage(k);
  const themeLabel = (THEMES[theme]&&!(THEMES[theme].premium&&!isPremium)) ? THEMES[theme].label : THEMES.mono.label;
  const fontLabel  = (FONTS[fontKey]&&!(FONTS[fontKey].premium&&!isPremium)) ? FONTS[fontKey].label : FONTS.sans.label;
  const iconLabel  = ((ICONS.find(x=>x.key===(iconName||null))||ICONS[0]).label);
  const darkRow = (last)=> <SetRow icon={dark?"moon":"sun"} label="ダークモード" onClick={()=>onDark(!dark)} right={<Toggle on={dark}/>} last={last}/>;
  const note = (t)=> <div style={{ fontSize:11,color:C.hint,lineHeight:1.85,padding:"0 4px",margin:"-14px 0 22px" }}>{t}</div>;

  const top = (<>
    <SetGroup>
      <SetRow icon="person" label="アカウント" sub={email} onClick={()=>go("account")} last/>
    </SetGroup>
    <SetGroup>
      <SetRow icon="palette" label="表示" sub={`${themeLabel}・${fontLabel}`} onClick={()=>go("display")}/>
      {darkRow(!(native&&showPrem))}
      {native&&showPrem&&<SetRow icon="grid" label="アプリのアイコン" sub={iconLabel} onClick={()=>go("icon")} last/>}
    </SetGroup>
    <SetGroup>
      <SetRow icon="save" label="データ" sub="ゴミ箱・ファイルへの保存" onClick={()=>go("data")} last/>
    </SetGroup>
    <SetGroup>
      <SetRow icon="help" label="ヘルプとサポート" sub="使い方・質問・ご要望" onClick={()=>go("support")}/>
      <SetRow icon="info" label="このアプリについて" sub="規約・プライバシー・アップデート情報" onClick={()=>go("about")} last/>
    </SetGroup>
    <div style={{ textAlign:"center",marginTop:8,opacity:0.55 }}>
      <div style={{ fontSize:12,fontWeight:600,color:C.sub,letterSpacing:"-0.2px" }}>Tsuzu Loom</div>
      <div style={{ fontSize:10,color:C.hint,marginTop:2 }}>version {APP_VERSION}</div>
    </div>
  </>);

  const account = (<>
    <SetGroup>
      <SetRow icon="person" label={email} sub="ログイン中のアカウント" last={!showPrem}/>
      {showPrem&&<SetRow icon="sparkle" label="プラン" onClick={()=>openPremium()} right={<span style={{ fontSize:12.5,color:isPremium?C.accent:C.sub,fontWeight:isPremium?600:400 }}>{isPremium?"プレミアム":"無料"}</span>} last={!(PLAN.enabled&&!isPremium&&usage)}/>}
      {PLAN.enabled&&!isPremium&&usage&&<>
        <SetRow icon="book" label="作品" right={<span style={{ fontSize:12.5,color:usage.stories>=PLAN.maxStories?C.danger:C.sub }}>{usage.stories} / {PLAN.maxStories}</span>}/>
        <SetRow icon="camera" label="画像" right={<span style={{ fontSize:12.5,color:usage.images>=PLAN.maxImages?C.danger:C.sub }}>{usage.images} / {PLAN.maxImages}</span>} last/>
      </>}
    </SetGroup>
    <SetGroup>
      <SetRow icon="mail" label="メールアドレスを変更" onClick={()=>setMailOpen(true)}/>
      <SetRow icon="logout" label="ログアウト" onClick={onLogout} right={null} last/>
    </SetGroup>
    {note("作品は暗号化された通信で保存され、あなたのアカウントからだけ開けます。")}
    <SetGroup>
      <SetRow icon="trash" label="アカウントを削除" danger onClick={()=>setDelOpen(true)} right={null} last/>
    </SetGroup>
    {note("アカウントと、すべての作品・人物・画像が完全に削除されます。元には戻せません。")}
  </>);

  const display = (<>
    <SetGroup title="テーマ">
      <div style={{ padding:"14px" }}>
        <div style={{ display:"grid",gridTemplateColumns:"1fr 1fr",gap:8 }}>
          {Object.entries(THEMES).filter(([,t])=>showPrem||!t.premium).map(([key,t])=>{ const locked=t.premium&&!isPremium; const on=theme===key&&!locked; return (
            <button key={key} onClick={()=>locked?openPremium():onTheme(key)} style={{ display:"flex",alignItems:"center",gap:8,padding:"11px",borderRadius:12,border:`1.5px solid ${on?C.accent:C.border}`,background:on?C.accent+"12":C.bg,cursor:"pointer",fontFamily:"inherit",opacity:locked?0.6:1,minHeight:44 }}>
              <div style={{ width:20,height:20,borderRadius:6,background:t.accentColor,flexShrink:0,border:`0.5px solid ${C.border}` }}/>
              <span style={{ fontSize:12.5,fontWeight:on?600:400,color:C.text }}>{t.label}</span>
              <div style={{ marginLeft:"auto",display:"flex" }}>{locked?<Ico n="lock" s={13} c={C.hint}/>:on?<Ico n="check" s={14} c={C.accent}/>:null}</div>
            </button>
          ); })}
        </div>
      </div>
    </SetGroup>
    <SetGroup title="本文の書体">
      <div style={{ padding:"14px" }}>
        <div style={{ display:"grid",gridTemplateColumns:"1fr 1fr",gap:8 }}>
          {Object.entries(FONTS).filter(([,f])=>showPrem||!f.premium).map(([key,f])=>{ const locked=f.premium&&!isPremium; const on=fontKey===key&&!locked; return (
            <button key={key} onClick={()=>{ if(locked){ openPremium(); return; } ensureFont(key); onFont(key); }} onMouseEnter={()=>ensureFont(key)} style={{ display:"flex",flexDirection:"column",alignItems:"flex-start",gap:3,padding:"10px 11px",borderRadius:12,border:`1.5px solid ${on?C.accent:C.border}`,background:on?C.accent+"12":C.bg,cursor:"pointer",fontFamily:"inherit",opacity:locked?0.6:1,minHeight:44,position:"relative",textAlign:"left" }}>
              <span style={{ fontSize:15,color:C.text,fontFamily:f.stack }}>物語を綴る</span>
              <span style={{ fontSize:10.5,color:C.sub }}>{f.label}</span>
              <div style={{ position:"absolute",top:9,right:10,display:"flex" }}>{locked?<Ico n="lock" s={13} c={C.hint}/>:on?<Ico n="check" s={14} c={C.accent}/>:null}</div>
            </button>
          ); })}
        </div>
      </div>
    </SetGroup>
    <SetGroup>
      {darkRow(false)}
      <SetRow icon="edit" label="見出しを明朝体にする" sub="作品名や人物名など、見出しにあたる文字の書体" onClick={()=>onSerif(!serifHeads)} right={<Toggle on={serifHeads}/>} last/>
    </SetGroup>
    {!isPremium&&SHOW_PREMIUM&&note("鍵のついたテーマと書体は、プレミアムプランで使えるようになります。")}
  </>);

  const icon = (<>
    <SetGroup>
      <div style={{ padding:"16px 14px",display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(64px,1fr))",gap:14 }}>
        {ICONS.map(ic=>{ const locked=ic.key&&!isPremium; const on=(iconName||null)===ic.key; return (
          <button key={ic.label} onClick={()=>pickIcon(ic.key)} style={{ display:"flex",flexDirection:"column",alignItems:"center",gap:5,background:"none",border:"none",cursor:"pointer",fontFamily:"inherit",padding:0 }}>
            <div style={{ position:"relative" }}>
              <img src={`./icons/${ic.img}.png`} alt={ic.label} style={{ width:60,height:60,borderRadius:14,border:`2px solid ${on?C.accent:C.border}`,opacity:locked?0.55:1,display:"block" }}/>
              {locked&&<div style={{ position:"absolute",right:-4,bottom:-4,background:C.surface,borderRadius:10,padding:3,display:"flex",border:`0.5px solid ${C.border}` }}><Ico n="lock" s={11} c={C.hint}/></div>}
            </div>
            <span style={{ fontSize:10.5,color:on?C.accent:C.sub }}>{ic.label}</span>
          </button>
        ); })}
      </div>
    </SetGroup>
    {note("アイコンを変えると、iPhoneから確認のお知らせが出ます。")}
  </>);

  const data = (<>
    <SetGroup>
      <SetRow icon="trash" label="ゴミ箱" sub={`削除した作品は${TRASH_DAYS}日間、元に戻せます`} onClick={onOpenTrash} last/>
    </SetGroup>
    {native&&<SetGroup title="「ファイル」アプリ">
      <SetRow icon="doc" label="iPhoneの「ファイル」にも保存" sub="ファイル › このiPhone内 › Tsuzu Loom に、作品ごとのファイルを自動で保存します" onClick={toggleFiles} right={<Toggle on={filesOn}/>} last={!filesOn}/>
      {filesOn&&<SetRow icon="download" label="すべての作品を今すぐ保存" sub={filesMsg||undefined} onClick={saveAllToFiles} last/>}
    </SetGroup>}
    {note("作品ごとのバックアップ（JSON・Markdownの書き出し）は、各作品の「作品の設定」からできます。バックアップした作品の読み込みは、作品一覧からできます。")}
  </>);

  const support = (<>
    <SetGroup>
      <SetRow icon="book" label="使い方ガイド" onClick={()=>openExternal(DOCS_URL+"guide.html")}/>
      <SetRow icon="search" label="よくある質問" onClick={()=>openExternal(DOCS_URL+"faq.html")}/>
      <SetRow icon="sparkle" label="はじめての案内をもう一度見る" onClick={onShowIntro} last/>
    </SetGroup>
    <SetGroup>
      <SetRow icon="mail" label="改善・ご要望を送る" sub={CONTACT_EMAIL} onClick={()=>openExternal("mailto:"+CONTACT_EMAIL+"?subject="+encodeURIComponent("Tsuzu Loom へのご意見（v"+APP_VERSION+"）"))}/>
      <SetRow icon="chat" label="Discordコミュニティ" onClick={()=>openExternal(DISCORD_URL)} last={!native}/>
      {native&&<SetRow icon="monitor" label="Webサイト版を開く" sub="パソコンからも同じデータを使えます" onClick={()=>openExternal(SITE_URL)} last/>}
    </SetGroup>
    {!native&&SUPPORT_URL&&<SetGroup title="開発を応援する">
      <SetRow icon="sparkle" label="OFUSEで応援する" sub="ファンレターや応援を送れます" onClick={()=>openExternal(SUPPORT_URL)} last/>
    </SetGroup>}
  </>);

  const about = (<>
    <SetGroup>
      <SetRow icon="info" label="このアプリについて" sub="個人開発・データの扱い・料金について" onClick={()=>openExternal(DOCS_URL+"about.html")}/>
      <SetRow icon="timeline" label="アップデート情報" onClick={()=>openExternal(DOCS_URL+"changelog.html")}/>
      <SetRow icon="pin" label="今後の予定と不具合情報" onClick={()=>openExternal(DOCS_URL+"roadmap.html")} last/>
    </SetGroup>
    <SetGroup>
      <SetRow icon="doc" label="利用規約" onClick={()=>openExternal(DOCS_URL+"terms.html")}/>
      <SetRow icon="shield" label="プライバシーポリシー" onClick={()=>openExternal(DOCS_URL+"privacy.html")}/>
      <SetRow icon="link" label="ライセンス" onClick={()=>openExternal(DOCS_URL+"licenses.html")} last/>
    </SetGroup>
    <SetGroup>
      <SetRow icon="sparkle" label="バージョン" right={<span style={{ fontSize:12.5,color:C.sub }}>{APP_VERSION}</span>} last/>
    </SetGroup>
  </>);

  const body = { account, display, icon, data, support, about }[cur] || top;
  return (
    <div style={{ height:"100%",display:"flex",flexDirection:"column" }}>
      <div style={{ display:"flex",alignItems:"center",gap:8,padding:"11px 12px",background:C.surface,borderBottom:`0.5px solid ${C.border}`,flexShrink:0 }}>
        <button onClick={()=>cur?go(null):onBack()} style={{ background:"none",border:"none",cursor:"pointer",padding:"6px 8px",display:"flex",alignItems:"center",gap:3 }}><Ico n="chevL" s={18} c={C.accent}/><span style={{ fontSize:12,color:C.accent }}>{cur?"設定":"戻る"}</span></button>
        <span style={{ fontFamily:C.display,fontSize:16,color:C.text }}>{cur?PAGES[cur]:"設定"}</span>
      </div>
      <div key={cur||"top"} style={{ flex:1,overflowY:"auto",padding:"16px 16px calc(24px + env(safe-area-inset-bottom,0px))" }}>
        <div style={{ maxWidth:620,margin:"0 auto" }}>{body}</div>
      </div>
      {delOpen&&<DeleteAccountDialog onClose={()=>setDelOpen(false)}/>}
      {mailOpen&&<ChangeEmailDialog current={email} onClose={()=>setMailOpen(false)}/>}
    </div>
  );
}

// ===================== IDEAS BOX =====================
function IdeasScreen({ onBack, ideas, onAdd, onDelete }) {
  const [text,setText]=useState("");
  return (
    <div style={{ height:"100%",display:"flex",flexDirection:"column" }}>
      <div style={{ display:"flex",alignItems:"center",gap:8,padding:"11px 12px",background:C.surface,borderBottom:`0.5px solid ${C.border}`,flexShrink:0 }}>
        <button onClick={onBack} style={{ background:"none",border:"none",cursor:"pointer",padding:"6px 8px",display:"flex",alignItems:"center",gap:3 }}><Ico n="chevL" s={18} c={C.accent}/><span style={{ fontSize:12,color:C.accent }}>戻る</span></button>
        <span style={{ fontFamily:C.display,fontSize:16,color:C.text }}>アイデアボックス</span>
      </div>
      <div style={{ padding:"12px 16px",background:C.surface,borderBottom:`0.5px solid ${C.borderL}`,display:"flex",gap:8 }}>
        <input value={text} onChange={e=>setText(e.target.value)} placeholder="思いついたことを書き留める..." style={{ ...IS(),background:C.bg }} onKeyDown={e=>{if(e.key==="Enter"&&text.trim()){onAdd(text.trim());setText("");}}}/>
        <button onClick={()=>{if(text.trim()){onAdd(text.trim());setText("");}}} style={{ flexShrink:0,width:44,borderRadius:10,border:"none",background:C.accent,color:C.accentFg,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center" }}><Ico n="plus" s={18} c={C.accentFg}/></button>
      </div>
      <div style={{ flex:1,overflowY:"auto",padding:"12px 12px 20px" }}>
        {ideas.length===0?<div style={{ textAlign:"center",padding:"50px 20px",color:C.hint }}><div style={{ width:74,height:74,borderRadius:24,background:C.tag,display:"flex",alignItems:"center",justifyContent:"center",margin:"0 auto 14px" }}><Ico n="bulb" s={32} c={C.hint} sw={1.3}/></div><div style={{ fontSize:14.5,fontWeight:700,color:C.text,marginBottom:6 }}>アイデアはまだありません</div><div style={{ fontSize:12,lineHeight:1.8 }}>全作品共通のメモ帳です。<br/>上の欄に書いて Enter で残せます。</div></div>:
        [...ideas].reverse().map(idea=>(
          <div key={idea.id} style={{ background:C.surface,border:`0.5px solid ${C.border}`,borderRadius:12,padding:"12px 14px",marginBottom:8,display:"flex",gap:10,alignItems:"flex-start" }}>
            <div style={{ flex:1,fontSize:13,color:C.text,lineHeight:1.6,whiteSpace:"pre-wrap" }}>{(idea.storyTitle||(idea.charNames&&idea.charNames.length))&&<div style={{ display:"flex",flexWrap:"wrap",gap:4,marginBottom:6 }}>{idea.storyTitle&&<Tag label={idea.storyTitle}/>}{(idea.charNames||[]).map(n=><Tag key={n} label={n}/>)}</div>}{idea.text}<div style={{ fontSize:10,color:C.hint,marginTop:5 }}>{new Date(idea.createdAt).toLocaleString("ja-JP",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})}</div></div>
            <button onClick={()=>onDelete(idea.id)} style={{ border:"none",background:"transparent",cursor:"pointer",padding:4,opacity:0.35,flexShrink:0 }}><Ico n="trash" s={14} c={C.text}/></button>
          </div>
        ))}
      </div>
    </div>
  );
}

// ===================== ROOT APP =====================
function App() {
  const isDesktop=useIsDesktop();
  const [session,setSession]=useState(null);
  const [recovery,setRecovery]=useState(false);
  const [demo,setDemo]=useState(false);
  const [demoData,setDemoData]=useState(null);
  const [confirmBox,setConfirmBox]=useState(null);
  const [authLoading,setAuthLoading]=useState(true);
  const [stories,setStories]=useState(null);
  const [openId,setOpenId]=useState(null);
  const [openData,setOpenData]=useState(null);
  const [saveStatus,setSaveStatus]=useState("saved");   // saved | saving | error
  const [saveError,setSaveError]=useState("");
  const [loadError,setLoadError]=useState("");
  const [online,setOnline]=useState(typeof navigator==="undefined"||navigator.onLine!==false);
  const [syncNotice,setSyncNotice]=useState(null);   // 同期で控えを作ったときのお知らせ
  const baseAtRef=useRef({});      // 作品ID -> 最後に確認したサーバー側の updated_at
  const skipSaveRef=useRef(false); // 読み込み直後の setOpenData では保存しない
  const pendingRef=useRef(null);   // まだサーバーに送っていない編集 {id,payload}
  const openIdRef=useRef(null);    // いま開いている作品（同期処理から参照）
  const openDataRef=useRef(null);  // いま表示している作品データ（読み込み中に書き始めたかの判定用）
  openDataRef.current=openData;
  const [screen,setScreen]=useState("list");
  const [section,setSection]=useState(null);      // 作品の中のどの画面か
  const [charRoute,setCharRoute]=useState(null);  // 人物ページを開いているか
  const [ideas,setIdeas]=useState([]);
  const [theme,setTheme]=useState(localStorage.getItem("sc_theme")||"mono");
  const [dark,setDark]=useState(localStorage.getItem("sc_dark")==="1");
  const [serifHeads,setSerifHeads]=useState(localStorage.getItem("tl_serif")!=="0");
  const [fontKey,setFontKey]=useState(localStorage.getItem("tl_font")||"sans");
  const [isPremium,setIsPremium]=useState(localStorage.getItem("tl_prem")==="1");
  const metaSettingsRef=useRef({});
  const [limitBox,setLimitBox]=useState(null);   // "stories" | "images"
  const [premOpen,setPremOpen]=useState(false);
  openPremium=()=>setPremOpen(true);
  // entitlements の行から、いまプレミアムかどうかを決めて覚える
  const applyEntitlement=(ent)=>{ const prem=!!(ent&&ent.premium&&(!ent.expires_at||Date.parse(ent.expires_at)>Date.now())); setIsPremium(prem); localStorage.setItem("tl_prem",prem?"1":"0"); return prem; };
  // App Store の購読状態をサーバーに反映してもらい、結果を読み直す
  const syncPremium=async(uid)=>{
    try { await db.functions.invoke("revenuecat-sync",{ body:{} }); } catch(e){ console.warn("sync",e); }
    const r=await db.from("entitlements").select("premium,expires_at,source").eq("user_id",uid).maybeSingle();
    return r.error?null:applyEntitlement(r.data);
  };
  // アップデートのお知らせ：前に開いたバージョンと違い、お知らせが用意されていれば1回だけ出す
  const [newsOpen,setNewsOpen]=useState(()=>{ try {
    const seen=localStorage.getItem(SEEN_KEY);
    if(!seen){ localStorage.setItem(SEEN_KEY,APP_VERSION); return false; }   // はじめて使う人には出さない（はじめての案内があるため）
    return !!(WHATS_NEW&&WHATS_NEW.version===APP_VERSION&&seen!==APP_VERSION);
  } catch(e){ return false; } });
  const closeNews=()=>{ try { localStorage.setItem(SEEN_KEY,APP_VERSION); } catch(e){} setNewsOpen(false); };
  useEffect(()=>{ if(!newsOpen){ try { localStorage.setItem(SEEN_KEY,APP_VERSION); } catch(e){} } },[newsOpen]);
  const [introOpen,setIntroOpen]=useState(()=>{ try { return localStorage.getItem(INTRO_KEY)!=="1"; } catch(e){ return false; } });
  const [, forceRender]=useState(0);

  // プレミアムでなければ、プレミアムのテーマ・書体は標準に戻して表示する
  const effTheme = (THEMES[theme]&&THEMES[theme].premium&&!isPremium) ? "mono" : theme;
  const effFont  = (FONTS[fontKey]&&FONTS[fontKey].premium&&!isPremium) ? "sans" : fontKey;
  applyTheme(effTheme,dark,serifHeads,effFont);

  useEffect(()=>{
    if(/type=recovery/.test(window.location.hash)||/type=recovery/.test(window.location.search)) setRecovery(true);
    db.auth.getSession().then(({data:{session}})=>{ setSession(session); setAuthLoading(false); });
    const {data:{subscription}}=db.auth.onAuthStateChange((e,s)=>{ if(e==="PASSWORD_RECOVERY") setRecovery(true); setSession(s); });
    return ()=>subscription.unsubscribe();
  },[]);

  useEffect(()=>{
    if(!session){ setStories(null); setOpenId(null); setOpenData(null); setIdeas([]); stopPurchases(); return; }
    (async()=>{
      // 端末に控えてある一覧があれば、通信を待たずにまず出す
      try { const cached=await localDB.get("kv", `${session.user.id}:list`); if(cached&&Array.isArray(cached)) setStories(prev=>prev||cached); } catch(e){}
      try {
        // 設定・プラン・作品一覧は、順番待ちせずに同時に取りにいく
        const [metaR, entR, rowsR] = await Promise.all([
          db.from("user_meta").select("*").eq("user_id",session.user.id).maybeSingle(),
          db.from("entitlements").select("premium,expires_at,source").eq("user_id",session.user.id).maybeSingle(),
          db.from("stories").select("id,title,sort_order,updated_at,summary").eq("user_id",session.user.id).is("deleted_at",null).order("sort_order",{ascending:true}),
        ]);
        if(metaR.error) throw metaR.error;
        if(rowsR.error) throw rowsR.error;
        let meta = metaR.data;
        if(!meta){ await db.from("user_meta").insert({user_id:session.user.id,ideas:[],settings:{}}); meta={ideas:[],settings:{}}; }
        setIdeas(meta.ideas||[]);
        metaSettingsRef.current = meta.settings||{};
        if(!entR.error){
          const prem=applyEntitlement(entR.data);
          // iPhone アプリでは App Store 側の状態と食い違っていないか確かめ、違えばサーバーに反映し直す（待たない）
          if(canPurchase()) (async()=>{ try {
            await startPurchases(session.user.id);
            const sp=await storePremium();
            const fromStore=!entR.data||entR.data.source!=="owner";
            if(sp===true&&!prem || sp===false&&prem&&fromStore) await syncPremium(session.user.id);
          } catch(e){ console.warn("purchases",e); } })();
        }
        if(meta.settings&&meta.settings.fontKey&&FONTS[meta.settings.fontKey]){ setFontKey(meta.settings.fontKey); localStorage.setItem("tl_font",meta.settings.fontKey); }
        if(meta.settings){ if(meta.settings.theme){ setTheme(meta.settings.theme); localStorage.setItem("sc_theme",meta.settings.theme);} if(typeof meta.settings.darkMode==="boolean"){ setDark(meta.settings.darkMode); localStorage.setItem("sc_dark",meta.settings.darkMode?"1":"0"); } if(typeof meta.settings.serifHeads==="boolean"){ setSerifHeads(meta.settings.serifHeads); localStorage.setItem("tl_serif",meta.settings.serifHeads?"1":"0"); } }
        // ゴミ箱で30日たった作品は、サーバー側が毎日まとめて削除する（ここでは待たない）
        let rows = rowsR.data;
        // 一度も作品がなく、見本もまだ入れていない人にだけ見本を1つ用意する
        if((!rows||rows.length===0) && !(meta.settings&&meta.settings.sampleDone)){
          try {
            const sd=buildSample();
            const { data:ins } = await db.from("stories").insert({user_id:session.user.id,title:sd.storyTitle,data:sd,sort_order:0,summary:mkSummary(sd)}).select("id,title,sort_order,updated_at,summary").single();
            if(ins) rows=[ins];
          } catch(e){ console.error(e); }
          await db.from("user_meta").update({ settings:{...(meta.settings||{}),sampleDone:true} }).eq("user_id",session.user.id);
        }
        setStories((rows||[]).map(r=>({ id:r.id,title:r.title,sort_order:r.sort_order,updated_at:r.updated_at,summary:r.summary||null })));
        syncAllDirty(session.user.id, openIdRef.current);
      } catch(e){
        console.error(e);
        // 電波がないときは、この端末に残っている一覧を出す
        const cached = await localDB.get("kv", `${session.user.id}:list`);
        if(cached&&Array.isArray(cached)){ setStories(cached); setLoadError(""); }
        else { setLoadError(navigator.onLine===false ? "インターネットに接続していません。電波の届く場所でもう一度お試しください。" : (e&&e.message?e.message:"データを読み込めませんでした。")); setStories([]); }
      }
    })();
  },[session?.user?.id]);

  // 作品一覧をこの端末にも控えておく（オフラインで開いたとき用）
  useEffect(()=>{ if(session&&stories) localDB.set("kv", `${session.user.id}:list`, stories); },[session,stories]);

  // 控えをゴミ箱に入れる（同期で内容がぶつかったとき、消える側を残しておく）
  const backupToTrash=useCallback(async(uid,title,data,label)=>{
    const d=new Date(); const stamp=`${d.getMonth()+1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2,"0")}`;
    try { await db.from("stories").insert({ user_id:uid, title:`${title||"無題"}（${label}の控え ${stamp}）`, data, sort_order:0, summary:mkSummary(norm(data||{})), deleted_at:new Date().toISOString() }); return true; }
    catch(e){ console.error(e); return false; }
  },[]);

  // 端末にだけ残っている編集を、サーバーへ送る（開いていない作品の分）
  const syncAllDirty=useCallback(async(uid, exceptId)=>{
    if(navigator.onLine===false) return;
    const ids=await localDirtyIds(uid);
    for(const id of ids){
      if(id===exceptId||id===openIdRef.current) continue;
      const local=await localGetStory(uid,id); if(!local||!local.dirty) continue;
      const { data:row, error } = await db.from("stories").select("title,data,updated_at,deleted_at").eq("id",id).maybeSingle();
      if(error) continue;
      if(!row||row.deleted_at){ await localDelStory(uid,id); continue; }
      const serverAt=Date.parse(row.updated_at), baseAt=local.baseServerAt?Date.parse(local.baseServerAt):null;
      const serverChanged = baseAt!==null && serverAt!==baseAt;
      if(serverChanged && serverAt>local.localAt){
        // サーバー側（別の端末）の方が新しい：端末の分を控えに
        await backupToTrash(uid,local.title,local.data,"この端末");
        await localPutStory(uid,id,{ data:row.data,title:row.title,localAt:Date.now(),baseServerAt:row.updated_at,dirty:false });
        setSyncNotice("オフライン中に書いた内容より、別の端末で保存された内容の方が新しかったため、そちらを残しました。オフライン中の内容は「ゴミ箱」に控えとして入っています。");
        continue;
      }
      if(serverChanged) { await backupToTrash(uid,row.title,row.data,"別の端末"); setSyncNotice("別の端末で保存された内容と重なりました。新しい方（オフライン中に書いた内容）を残し、別の端末の内容は「ゴミ箱」に控えとして入れました。"); }
      const summary=mkSummary(norm(local.data));
      const { data:upd, error:e2 } = await db.from("stories").update({ data:local.data, title:local.data.storyTitle||"新しいストーリー", summary, updated_at:new Date().toISOString() }).eq("id",id).select("updated_at,title");
      if(e2||!upd||!upd.length) continue;
      await localPutStory(uid,id,{ ...local, baseServerAt:upd[0].updated_at, dirty:false });
      setStories(prev=>prev?prev.map(x=>x.id===id?{...x,title:upd[0].title,summary,updated_at:upd[0].updated_at}:x):prev);
    }
  },[backupToTrash]);

  useEffect(()=>{
    const on=()=>setOnline(true), off=()=>setOnline(false);
    window.addEventListener("online",on); window.addEventListener("offline",off);
    return ()=>{ window.removeEventListener("online",on); window.removeEventListener("offline",off); };
  },[]);

  // ---- URLと画面の同期（リロードしても同じ場所に戻る／ブラウザの戻るが効く）----
  const restored=useRef(false);
  const bootRoute=useRef(parseHash());   // 起動時のURLを最初に控える（後で上書きされても残る）
  // ブラウザ任せのスクロール復元を切る（画面が勝手に飛ぶのを防ぐ）
  useEffect(()=>{ if(window.history.scrollRestoration) window.history.scrollRestoration="manual"; },[]);
  useEffect(()=>{
    if(demo||recovery||!session||!restored.current) return;
    const want=buildHash({screen,storyId:openId,section,charId:charRoute});
    if((window.location.hash||"#/")===want) return;
    // location.hash に代入するとブラウザが先頭へスクロールしてしまうので pushState を使う
    window.history.pushState(null,"",want);
  },[screen,openId,section,charRoute,demo,recovery,session]);
  useEffect(()=>{
    const on=()=>{
      const r=parseHash();
      if(r.screen==="editor"&&r.storyId){
        if(r.storyId!==openId) openStory(r.storyId,r.section,r.charId);
        else { setScreen("editor"); setSection(r.section||null); setCharRoute(r.charId); }
      } else {
        setScreen(r.screen); setOpenId(null); setOpenData(null); setSection(r.screen==="settings"||r.screen==="trash"?r.section:null); setCharRoute(null);
      }
    };
    // pushState を使うので、戻る/進むは popstate で受ける
    window.addEventListener("popstate",on);
    return ()=>window.removeEventListener("popstate",on);
  },[openId]);
  // 読み込み直後、URLが作品を指していればその作品を開き直す
  useEffect(()=>{
    if(restored.current||recovery||!session||stories===null) return;
    restored.current=true;
    const r=bootRoute.current;
    if(r.screen==="editor"&&r.storyId&&stories.some(x=>x.id===r.storyId)) openStory(r.storyId,r.section,r.charId);
    else if(r.screen==="settings"||r.screen==="ideas"||r.screen==="trash"){ setScreen(r.screen); if(r.screen==="settings") setSection(r.section); }
    else if((window.location.hash||"#/")!=="#/") window.history.replaceState(null,"","#/");
  },[session,stories,recovery]);

  // 保存は1件ずつ順番に送る（前の保存が終わる前に次を送ると、自分の保存同士がぶつかって見えるため）
  const saveChainRef=useRef(Promise.resolve());
  const pushSave = useCallback((payload,id)=>{
    saveChainRef.current = saveChainRef.current.then(()=>doPush(payload,id)).catch(e=>console.error(e));
    return saveChainRef.current;
  },[session,backupToTrash]);
  const doPush = async(payload,id)=>{
    if(!session) return;
    const uid=session.user.id;
    if(navigator.onLine===false){ setSaveStatus("local"); setSaveError(""); return; }
    setSaveStatus("saving"); setSaveError("");
    const startedAt=Date.now();
    const summary=mkSummary(payload);
    const fields={ data:payload, title:payload.storyTitle||"新しいストーリー", summary, updated_at:new Date().toISOString() };
    try {
      const base=baseAtRef.current[id];
      let q=db.from("stories").update(fields).eq("id",id).is("deleted_at",null);
      if(base) q=q.eq("updated_at",base);
      let { data:upd, error } = await q.select("updated_at");
      if(error) throw error;
      if(!upd||upd.length===0){
        // 別の端末で先に保存されていた（または削除された）
        const { data:row, error:e3 } = await db.from("stories").select("title,data,updated_at,deleted_at").eq("id",id).maybeSingle();
        if(e3) throw e3;
        if(!row||row.deleted_at){ setSaveStatus("error"); setSaveError("この作品はゴミ箱に移されたか、削除されています。書いた内容はこの端末に残っています。必要なら「JSONでバックアップ」で控えてください。"); return; }
        await backupToTrash(uid,row.title,row.data,"別の端末");
        setSyncNotice("別の端末で保存された内容と重なりました。いま書いている内容を残し、別の端末の内容は「ゴミ箱」に控えとして入れました。");
        const r2 = await db.from("stories").update(fields).eq("id",id).select("updated_at");
        if(r2.error) throw r2.error;
        upd=r2.data;
      }
      const serverAt=upd&&upd[0]?upd[0].updated_at:null;
      baseAtRef.current[id]=serverAt;
      const rec=await localGetStory(uid,id);
      if(rec&&rec.localAt>startedAt) await localPutStory(uid,id,{ ...rec, baseServerAt:serverAt });
      else await localPutStory(uid,id,{ data:payload,title:payload.storyTitle,localAt:startedAt,baseServerAt:serverAt,dirty:false });
      if(pendingRef.current&&pendingRef.current.id===id&&pendingRef.current.payload===payload) pendingRef.current=null;
      setStories(prev=>prev?prev.map(s=>s.id===id?{...s,title:payload.storyTitle,summary,updated_at:serverAt||s.updated_at}:s):prev);
      setSaveStatus("saved");
    } catch(e){
      if(navigator.onLine===false){ setSaveStatus("local"); setSaveError(""); return; }
      setSaveStatus("error");
      setSaveError(e&&e.message?e.message:"原因が分かりませんでした。");
    }
  };

  useEffect(()=>{
    if(!openData||!openId||!session||openId==="demo") return;
    if(skipSaveRef.current){ skipSaveRef.current=false; return; }
    const uid=session.user.id, id=openId, payload=openData;
    pendingRef.current={ id, payload };
    // まずこの端末に保存（電波がなくても消えない）
    localPutStory(uid,id,{ data:payload,title:payload.storyTitle,localAt:Date.now(),baseServerAt:baseAtRef.current[id]??null,dirty:true });
    writeStoryFile(uid,id,payload,(stories||[]).map(x=>x.id===id?payload.storyTitle:x.title));
    if(navigator.onLine===false){ setSaveStatus("local"); return; }
    const t=setTimeout(()=>pushSave(payload,id),1500);
    return ()=>clearTimeout(t);
  },[openData]);

  // 電波が戻ったら、たまっている分を送る
  useEffect(()=>{
    if(!online||!session) return;
    const p=pendingRef.current;
    if(p&&p.id===openId) pushSave(p.payload,p.id);
    syncAllDirty(session.user.id, openIdRef.current);
  },[online]);
  useEffect(()=>{ openIdRef.current=openId; },[openId]);

  const saveMeta=useCallback(async(patch)=>{ if(!session) return; await db.from("user_meta").update({...patch,updated_at:new Date().toISOString()}).eq("user_id",session.user.id); },[session]);

  // 設定はサーバーの settings を上書きせず、変えた項目だけ混ぜて保存する
  const saveSettings=(patch)=>{ metaSettingsRef.current={ ...metaSettingsRef.current, theme, darkMode:dark, serifHeads, fontKey, ...patch }; saveMeta({settings:metaSettingsRef.current}); };
  const changeTheme=(k)=>{ setTheme(k); localStorage.setItem("sc_theme",k); forceRender(x=>x+1); saveSettings({theme:k}); };
  const changeDark=(v)=>{ setDark(v); localStorage.setItem("sc_dark",v?"1":"0"); forceRender(x=>x+1); saveSettings({darkMode:v}); };
  const changeSerif=(v)=>{ setSerifHeads(v); localStorage.setItem("tl_serif",v?"1":"0"); forceRender(x=>x+1); saveSettings({serifHeads:v}); };
  const changeFont=(k)=>{ setFontKey(k); localStorage.setItem("tl_font",k); forceRender(x=>x+1); saveSettings({fontKey:k}); };

  const openStory=async(id,sec,chId)=>{
    setScreen("editor"); setOpenId(id); openIdRef.current=id; setOpenData(null); setLoadError("");
    setSection(sec||null); setCharRoute(chId||null);
    const uid=session.user.id;
    const local=await localGetStory(uid,id);
    if(openIdRef.current!==id) return;
    // 端末に控えがあれば、通信を待たずにまずそれを開く
    let shown=null;
    if(local){
      baseAtRef.current[id]=local.baseServerAt||null; skipSaveRef.current=true;
      shown=norm(local.data); openDataRef.current=shown; setOpenData(shown); setSaveStatus(local.dirty?"local":"saved");
    }
    let row=null;
    try {
      const { data, error } = await db.from("stories").select("title,data,updated_at").eq("id",id).is("deleted_at",null).single();
      if(error) throw error;
      row=data;
    } catch(e){
      if(openIdRef.current!==id) return;
      if(local) return;   // 控えを開いたまま
      setLoadError(navigator.onLine===false ? "インターネットに接続していません。この作品はまだこの端末に保存されていないため、電波の届く場所で一度開いてください。" : (e&&e.message?e.message:"作品を読み込めませんでした。"));
      return;
    }
    if(openIdRef.current!==id) return;
    const untouched = ()=>openDataRef.current===shown;   // 控えを開いてから、まだ何も書いていない
    if(local&&local.dirty){
      const serverAt=Date.parse(row.updated_at), baseAt=local.baseServerAt?Date.parse(local.baseServerAt):null;
      const serverChanged = baseAt!==null && serverAt!==baseAt;
      if(serverChanged && serverAt>local.localAt && untouched()){
        await backupToTrash(uid,local.title,local.data,"この端末");
        setSyncNotice("オフライン中に書いた内容より、別の端末で保存された内容の方が新しかったため、そちらを開きました。オフライン中の内容は「ゴミ箱」に控えとして入っています。");
      } else {
        if(serverChanged){ await backupToTrash(uid,row.title,row.data,"別の端末"); setSyncNotice("別の端末で保存された内容と重なりました。新しい方（この端末で書いた内容）を残し、別の端末の内容は「ゴミ箱」に控えとして入れました。"); }
        baseAtRef.current[id]=row.updated_at;
        // 端末の内容をそのままサーバーへ送る
        if(untouched()) pushSave(local.data,id);
        return;
      }
    }
    // 控えがサーバーと同じなら、そのまま
    if(local&&!local.dirty&&local.baseServerAt===row.updated_at) return;
    // サーバーの方が新しい：まだ書き始めていなければ差し替える（書き始めていたら、保存のときに控えを作って調整される）
    if(shown&&!untouched()) return;
    baseAtRef.current[id]=row.updated_at;
    await localPutStory(uid,id,{ data:row.data,title:row.title,localAt:Date.now(),baseServerAt:row.updated_at,dirty:false });
    writeStoryFile(uid,id,row.data,(stories||[]).map(x=>x.title));
    if(openIdRef.current!==id||(shown&&!untouched())) return;
    skipSaveRef.current=true;
    setSaveStatus("saved");
    const fresh=norm(row?row.data:{}); openDataRef.current=fresh; setOpenData(fresh);
  };
  const backToList=()=>{ const p=pendingRef.current; if(p&&session) pushSave(p.payload,p.id); setScreen("list"); setOpenId(null); setOpenData(null); setSection(null); setCharRoute(null); };

  // ---- デモモード：通信は一切せず、この端末の中だけで動く ----
  const startDemo=()=>{ const d=buildSample(); setDemoData(d); setOpenData(d); setDemo(true); setOpenId("demo"); setScreen("editor"); };
  const exitDemo=()=>{
    if(!demoData){ setDemo(false); return; }
    setConfirmBox({ title:"デモを終了しますか",
      body:"デモで書いた内容は保存されません。続きを残したい場合は、先に「JSONでバックアップ」を取っておいてください。\n\nアカウントを作れば、そのファイルを読み込んで続きから書けます。",
      okLabel:"終了する", run:()=>{ setDemo(false); setDemoData(null); setOpenData(null); setOpenId(null); setScreen("list"); } });
  };

  // 新しい作品を作る（from があればその内容で。ファイルからの読み込みにも使う）
  // 無料プランの上限（PLAN.enabled のときだけ）
  const limited=()=>PLAN.enabled&&!isPremium&&!demo;
  const storyCount=()=>(stories||[]).length;
  const imageTotal=()=>(stories||[]).reduce((n,x)=>n+(x.id===openId&&openData?countImages(openData):((x.summary&&x.summary.images)||0)),0);
  imageGuard = async(replacing)=>{ if(!limited()||replacing) return true; if(imageTotal()>=PLAN.maxImages){ setLimitBox("images"); return false; } return true; };
  const createStory=async(from)=>{
    if(limited()&&storyCount()>=PLAN.maxStories){ setLimitBox("stories"); return; }
    if(navigator.onLine===false){ setSyncNotice("オフラインのあいだは新しい作品を作れません。電波の届く場所でもう一度お試しください。"); return; }
    let d;
    if(from&&typeof from==="object"){ d=norm(from); d.storyTitle=from.storyTitle||"読み込んだ作品"; }
    else { d=norm({}); d.storyTitle="新しい作品"; }
    const maxOrder=stories.reduce((m,s)=>Math.max(m,s.sort_order),-1);
    const { data:ins, error } = await db.from("stories").insert({user_id:session.user.id,title:d.storyTitle,data:d,sort_order:maxOrder+1,summary:mkSummary(d)}).select("id,title,sort_order,updated_at,summary").single();
    if(isStoryLimitError(error)){ setLimitBox("stories"); return; }
    if(error||!ins){ setSyncNotice("作品を作れませんでした。時間をおいてもう一度お試しください。"+(error?"\n（"+error.message+"）":"")); return; }
    baseAtRef.current[ins.id]=ins.updated_at;
    setStories([...stories,{id:ins.id,title:ins.title,sort_order:ins.sort_order,updated_at:ins.updated_at,summary:ins.summary}]); setScreen("editor"); setOpenId(ins.id); setOpenData(d); setSection(null); setCharRoute(null);
  };
  const duplicateStory=async(id)=>{
    if(limited()&&storyCount()>=PLAN.maxStories){ setLimitBox("stories"); return; }
    const { data:src } = await db.from("stories").select("data,title").eq("id",id).single();
    if(!src) return;
    const d={...norm(src.data),storyTitle:`${src.title}のコピー`};
    const maxOrder=stories.reduce((m,s)=>Math.max(m,s.sort_order),-1);
    const { data:ins, error } = await db.from("stories").insert({user_id:session.user.id,title:d.storyTitle,data:d,sort_order:maxOrder+1,summary:mkSummary(d)}).select("id,title,sort_order,updated_at,summary").single();
    if(isStoryLimitError(error)){ setLimitBox("stories"); return; }
    if(ins) setStories([...stories,{id:ins.id,title:ins.title,sort_order:ins.sort_order,updated_at:ins.updated_at,summary:ins.summary}]);
  };
  const deleteStory=async(id)=>{
    let removed=null, error=null;
    try { const r = await db.from("stories").update({ deleted_at:new Date().toISOString() }).eq("id",id).select("id"); removed=r.data; error=r.error; }
    catch(e){ return "通信に失敗しました。\n"+(e&&e.message?e.message:String(e)); }
    if(error) return "削除できませんでした。\n"+error.message;
    if(!removed||removed.length===0) return "ゴミ箱に移せませんでした。\nこの作品を削除する権限がありません。別のアカウントで作られた作品か、ログインの有効期限が切れている可能性があります。一度ログアウトして入り直してください。";
    setStories(stories.filter(s=>s.id!==id));
    localDelStory(session.user.id,id);
    deleteStoryFile(session.user.id,id);
    if(openId===id){ backToList(); }
    return null;
  };
  const renameStory=async(id,title)=>{ const t=title.trim()||"（無題）"; await db.from("stories").update({title:t}).eq("id",id); setStories(stories.map(s=>s.id===id?{...s,title:t}:s)); };
  const moveStory=async(idx,dir)=>{
    const arr=[...stories]; const ni=idx+dir; if(ni<0||ni>=arr.length) return;
    [arr[idx],arr[ni]]=[arr[ni],arr[idx]];
    const reordered=arr.map((s,i)=>({...s,sort_order:i}));
    setStories(reordered);
    for(const s of reordered){ await db.from("stories").update({sort_order:s.sort_order}).eq("id",s.id); }
  };

  const addIdea=async(text,link)=>{ const next=[...ideas,{id:uid(),text,tags:[],createdAt:new Date().toISOString(),linkedStoryId:null,...(link||{})}]; setIdeas(next); await saveMeta({ideas:next}); };
  // 作品の中から「ネタにする」で保存するとき：作品名と人物名も一緒に残す
  const saveIdeaFromStory=(text,charIds)=>{ const d=openData||{}; const names=(charIds||[]).map(id=>{ const c=(d.characters||[]).find(x=>x.id===id); return c?charName(c):null; }).filter(Boolean); addIdea(text,{ linkedStoryId:demo?null:openId, storyTitle:d.storyTitle||"", charIds:charIds||[], charNames:names }); };
  const deleteIdea=async(id)=>{ const next=ideas.filter(i=>i.id!==id); setIdeas(next); await saveMeta({ideas:next}); };

  if(authLoading) return <div style={{ height:"100%",display:"flex",alignItems:"center",justifyContent:"center",background:C.bg }}><div style={{ fontSize:13,color:C.hint }}>読み込み中...</div></div>;
  if(demo) return (
    <div style={{ height:"100%",maxWidth:isDesktop?"none":480,margin:"0 auto",background:C.bg,position:"relative",overflow:"hidden",display:"flex",flexDirection:"column" }}>
      <div style={{ display:"flex",alignItems:"center",gap:8,padding:"7px 12px",background:C.accent+"14",borderBottom:`0.5px solid ${C.accent}`,flexShrink:0 }}>
        <Ico n="bulb" s={14} c={C.accent}/>
        <span style={{ fontSize:11,color:C.accent,flex:1,minWidth:0 }}>デモモード・保存されません</span>
        <button onClick={exitDemo} style={{ border:`0.5px solid ${C.accent}`,background:"transparent",color:C.accent,borderRadius:20,padding:"3px 11px",fontSize:11,cursor:"pointer",fontFamily:"inherit",flexShrink:0 }}>終了して登録</button>
      </div>
      <div style={{ flex:1,minHeight:0 }}>
        {openData
          ? <StoryEditor onSaveIdea={saveIdeaFromStory} data={openData} setData={d=>{ setOpenData(d); setDemoData(d); }} onBack={exitDemo} saveStatus="demo" online={true}/>
          : <div style={{ height:"100%",display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,color:C.hint }}>読み込み中...</div>}
      </div>
      {confirmBox&&(
        <Modal compact title={confirmBox.title} onClose={()=>setConfirmBox(null)} footer={<><Btn onClick={()=>setConfirmBox(null)}>キャンセル</Btn><div style={{ flex:1 }}/><Btn variant="primary" onClick={()=>{ confirmBox.run&&confirmBox.run(); setConfirmBox(null); }}>{confirmBox.okLabel}</Btn></>}>
          <div style={{ fontSize:13,color:C.text,lineHeight:1.95,whiteSpace:"pre-line" }}>{confirmBox.body}</div>
        </Modal>
      )}
    </div>
  );

  if(recovery&&session) return <div style={{ height:"100%",maxWidth:480,margin:"0 auto",background:C.bg }}><NewPasswordScreen onDone={()=>{ setRecovery(false); history.replaceState(null,"",window.location.pathname); }}/></div>;
  if(!session) return <div style={{ height:"100%",maxWidth:480,margin:"0 auto",background:C.bg }}><LoginScreen onDemo={startDemo}/></div>;
  if(stories===null) return <div style={{ height:"100%",display:"flex",alignItems:"center",justifyContent:"center",background:C.bg }}><div style={{ fontSize:13,color:C.hint }}>データを読み込み中...</div></div>;

  const ErrorPane = ({ text, onRetry, onBack }) => (
    <div style={{ height:"100%",display:"flex",alignItems:"center",justifyContent:"center",background:C.bg,padding:26 }}>
      <div style={{ maxWidth:340,textAlign:"center" }}>
        <div style={{ fontFamily:C.display,fontSize:17,color:C.text,marginBottom:10 }}>読み込めませんでした</div>
        <div style={{ fontSize:12.5,color:C.sub,lineHeight:1.95,marginBottom:18,wordBreak:"break-word" }}>{text}</div>
        <div style={{ display:"flex",gap:8,justifyContent:"center" }}>
          {onBack&&<Btn onClick={onBack}>作品一覧へ</Btn>}
          {onRetry&&<Btn variant="primary" onClick={onRetry}>もう一度試す</Btn>}
        </div>
      </div>
    </div>
  );

  return (
    <div style={{ height:"100%",maxWidth:isDesktop?"none":480,margin:"0 auto",background:C.bg,position:"relative",overflow:"hidden" }}>
      {screen==="list"&&loadError&&stories.length===0&&<ErrorPane text={loadError} onRetry={()=>window.location.reload()}/>}
      {premOpen&&session&&<PremiumScreen isPremium={isPremium} userId={session.user.id} onClose={()=>setPremOpen(false)} onSync={()=>syncPremium(session.user.id)}/>}
      {limitBox&&<Modal compact title="無料プランでは、ここまで使えます" onClose={()=>setLimitBox(null)} footer={<><div style={{ flex:1 }}/><Btn onClick={()=>setLimitBox(null)}>閉じる</Btn><Btn variant="primary" onClick={()=>{ setLimitBox(null); setPremOpen(true); }}>プレミアムプランを見る</Btn></>}>
        <div style={{ fontSize:13,color:C.text,lineHeight:1.95 }}>作品は{PLAN.maxStories}作、画像は{PLAN.maxImages}枚まで、無料で保存できます。<br/>今ある作品や画像は、これまでどおり見たり書き足したりできるので、安心してくださいね。</div>
        <div style={{ fontSize:12.5,color:C.sub,lineHeight:1.95,marginTop:10 }}>これより多く{limitBox==="images"?"画像を":"作品を"}保存したいときは、プレミアムプランをご検討ください。いただいた料金は、作品を安全に保管するサーバーの運営に使い、アプリを長く続けていくための支えにさせていただきます。</div>
      </Modal>}
      {newsOpen&&!introOpen&&WHATS_NEW&&<Modal compact title={WHATS_NEW.title} onClose={closeNews} footer={<><Btn small variant="ghost" onClick={()=>{ openExternal(DOCS_URL+"changelog.html"); }}>くわしく見る</Btn><div style={{ flex:1 }}/><Btn variant="primary" onClick={closeNews}>OK</Btn></>}>
        <div style={{ display:"flex",flexDirection:"column",gap:10 }}>{WHATS_NEW.items.map((t,i)=>(
          <div key={i} style={{ display:"flex",gap:9,alignItems:"flex-start" }}><div style={{ marginTop:3,flexShrink:0 }}><Ico n="check" s={14} c={C.accent}/></div><span style={{ fontSize:13,color:C.text,lineHeight:1.8 }}>{t}</span></div>
        ))}</div>
      </Modal>}
      {screen==="list"&&introOpen&&stories&&<WelcomeIntro onClose={()=>setIntroOpen(false)} hasSample={stories.some(x=>/^見本/.test(x.title||""))} onOpenSample={()=>{ const sm=stories.find(x=>/^見本/.test(x.title||"")); if(sm) openStory(sm.id); }}/>}
      {screen==="list"&&!(loadError&&stories.length===0)&&<StoryList stories={stories} onOpen={openStory} onCreate={()=>createStory()} onImport={obj=>createStory(obj)} onDuplicate={duplicateStory} onDelete={deleteStory} onRename={renameStory} onMove={moveStory} onOpenSettings={()=>{ setSection(null); setScreen("settings"); }} onOpenIdeas={()=>setScreen("ideas")}/>}
      {screen==="editor"&&(openData
        ? <StoryEditor onSaveIdea={saveIdeaFromStory} data={openData} setData={setOpenData} onBack={backToList} saveStatus={saveStatus} saveError={saveError} online={online} onRetrySave={()=>pushSave(openData,openId)} route={{section,charId:charRoute}} onNavigate={(sec,chId)=>{ setSection(sec); setCharRoute(chId); }} isPremium={isPremium}/>
        : loadError
          ? <ErrorPane text={loadError} onBack={backToList} onRetry={()=>openStory(openId)}/>
          : <div style={{ height:"100%",display:"flex",alignItems:"center",justifyContent:"center" }}><div style={{ fontSize:13,color:C.hint }}>作品を読み込み中...</div></div>)}
      {screen==="settings"&&<SettingsScreen usage={{ stories:(stories||[]).length, images:(stories||[]).reduce((n,x)=>n+((x.summary&&x.summary.images)||0),0) }} onShowIntro={()=>{ setIntroOpen(true); setSection(null); setScreen("list"); }} page={section} onPage={setSection} onBack={()=>{ setSection(null); setScreen("list"); }} theme={theme} dark={dark} serifHeads={serifHeads} fontKey={fontKey} isPremium={isPremium} onTheme={changeTheme} onDark={changeDark} onSerif={changeSerif} onFont={changeFont} email={session.user.email} userId={session.user.id} onLogout={()=>db.auth.signOut()} onOpenTrash={()=>{ setSection("data"); setScreen("trash"); }}/>}
      {screen==="trash"&&<TrashScreen onBack={()=>{ setSection("data"); setScreen("settings"); }} userId={session.user.id} onRestored={r=>setStories(prev=>[...(prev||[]),{ id:r.id,title:r.title,sort_order:r.sort_order,updated_at:r.updated_at,summary:r.summary||null }].sort((a,b)=>a.sort_order-b.sort_order))}/>}
      {screen==="ideas"&&<IdeasScreen onBack={()=>setScreen("list")} ideas={ideas} onAdd={addIdea} onDelete={deleteIdea}/>}
      {syncNotice&&(
        <Modal compact title="お知らせ" onClose={()=>setSyncNotice(null)} footer={<><div style={{ flex:1 }}/><Btn variant="primary" onClick={()=>setSyncNotice(null)}>OK</Btn></>}>
          <div style={{ fontSize:13,color:C.text,lineHeight:1.95,whiteSpace:"pre-line" }}>{syncNotice}</div>
        </Modal>
      )}
    </div>
  );
}

export default App;
