'use strict';
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const categories = require('./questions.js');

const index = fs.readFileSync(path.join(__dirname, 'index.html'));
const rooms = new Map();
const ROOM_TTL = 6 * 60 * 60 * 1000;
const codeChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PORT = process.env.PORT || 3000;

function json(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(data));
}
function makeCode() {
  let code;
  do { code = Array.from({length:6}, () => codeChars[crypto.randomInt(codeChars.length)]).join(''); } while(rooms.has(code));
  return code;
}
function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i+1); [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
function validateConfig(input = {}) {
  if(!input || typeof input !== 'object') input = {};
  const names = [0,1].map(i => {
    const n = Array.isArray(input.names) && typeof input.names[i] === 'string' ? input.names[i].trim().slice(0,30) : '';
    return n || ['الفريق الأول','الفريق الثاني'][i];
  });
  return {
    names,
    duration:[30,45,60,90].includes(Number(input.duration)) ? Number(input.duration) : 45,
    rounds:[1,3,5,7].includes(Number(input.rounds)) ? Number(input.rounds) : 3,
    cat:[...Object.keys(categories),'mixed'].includes(input.cat) ? input.cat : 'plurals',
    startTeam:['0','1','random'].includes(String(input.startTeam)) ? String(input.startTeam) : '0'
  };
}
function makeDeck(cat) {
  const keys = cat === 'mixed' ? Object.keys(categories) : [cat];
  return shuffle(keys.flatMap(key => categories[key].items.map(([question,answer]) => ({
    question,answer,category:categories[key].name,prompt:categories[key].prompt
  }))));
}
function createRoom(config) {
  const code = makeCode();
  const secret = crypto.randomBytes(32).toString('hex');
  const r = {
    code,secret,config,phase:'waiting',round:1,wins:[0,0],correct:[0,0],
    time:[config.duration*1000,config.duration*1000],active:0, lastAt:0,
    deck:[],deckIndex:0, questionCount:0, question:null,history:[],winner:null,
    matchWinner:null,reason:'',revision:0,lastSeen:Date.now(),initialTeam:0
  };
  rooms.set(code,r);
  return r;
}
function resetMatch(r) {
  r.phase='waiting'; r.round=1; r.wins=[0,0]; r.correct=[0,0]; r.active=0;
  r.time=[r.config.duration*1000,r.config.duration*1000];r.lastAt=0;
  r.deck=[];r.deckIndex=0;r.question=null;r.history=[];r.winner=null;
  r.matchWinner=null;r.reason='';r.questionCount=0;
}
function draw(r) {
  if (r.deckIndex >= r.deck.length) {r.deck = makeDeck(r.config.cat); r.deckIndex=0;}
  r.question=r.deck[r.deckIndex++]; r.questionCount++;
}
function startRound(r) {
  if(r.round===1) {
    r.initialTeam=r.config.startTeam==='random'?crypto.randomInt(2):Number(r.config.startTeam);
    r.deck=makeDeck(r.config.cat);r.deckIndex=0;
  }
  r.time=[r.config.duration*1000,r.config.duration*1000];r.correct=[0,0];
  r.active=(r.initialTeam+r.round-1)%2;r.winner=null;r.reason='';
  r.phase='playing';r.lastAt=Date.now();r.questionCount=0;draw(r);
}
function endRound(r,winner,reason) {
  if(r.phase!=='playing')return;
  r.phase='roundOver';r.winner=winner;r.reason=reason;r.history.push(winner);r.wins[winner]++;
  if(r.wins[winner]>=Math.floor(r.config.rounds/2)+1||r.round>=r.config.rounds){
    r.phase='matchOver';r.matchWinner=r.wins[0]===r.wins[1]?null:r.wins[0]>r.wins[1]?0:1;
  }
  r.revision++;
}
function advance(r,now=Date.now()){
  if(r.phase!=='playing')return;
  r.time[r.active]=Math.max(0,r.time[r.active]-Math.max(0,now-r.lastAt));
  r.lastAt=now;
  if(r.time[r.active]===0)endRound(r,1-r.active,'انتهى وقت '+r.config.names[r.active]);
}
function isHost(req,r) {
  const token=(req.headers.authorization||'').replace(/^Bearer /i,'');
  if(!/^[a-f0-9]{64}$/.test(token))return false;
  return crypto.timingSafeEqual(Buffer.from(token),Buffer.from(r.secret));
}
function snapshot(r,host=false) {
  advance(r);
  return {
    code:r.code,config:r.config,phase:r.phase,round:r.round,wins:r.wins,correct:r.correct,
    time:r.time.map(t=>Math.ceil(t)),active:r.active,history:r.history,winner:r.winner,
    matchWinner:r.matchWinner,reason:r.reason,questionCount:r.questionCount,revision:r.revision,
    serverNow:Date.now(),
    question:r.question?{question:r.question.question,category:r.question.category,prompt:r.question.prompt,...(host?{answer:r.question.answer}:{})}:null,
    ...(host?{isHost:true}:{})
  };
}
async function readBody(req) {
  let text='';
  for await(const chunk of req){
    text+=chunk;if(text.length>8192)throw Object.assign(new Error('Request too large'),{status:413});
  }
  try{return JSON.parse(text||'{}')}catch{throw Object.assign(new Error('Invalid JSON'),{status:400})}
}
function action(r,body) {
  advance(r);
  if(body.revision!==r.revision)throw Object.assign(new Error('تم تحديث اللعبة، حاولي مرة أخرى.'),{status:409});
  switch(body.action){
    case 'configure':
      if(r.phase!=='waiting')throw Object.assign(new Error('يمكن التعديل قبل بداية المباراة فقط.'),{status:409});
      r.config=validateConfig(body.config);resetMatch(r);break;
    case 'start':
      if(r.phase!=='waiting')throw Object.assign(new Error('بدأت المباراة بالفعل.'),{status:409});
      startRound(r);break;
    case 'correct':
      if(r.phase!=='playing')throw Object.assign(new Error('الجولة غير نشطة.'),{status:409});
      r.correct[r.active]++;r.active=1-r.active;r.lastAt=Date.now();draw(r);break;
    case 'skip':
      if(r.phase!=='playing')throw Object.assign(new Error('الجولة غير نشطة.'),{status:409});
      r.time[r.active]=Math.max(0,r.time[r.active]-3000);
      if(r.time[r.active]===0)endRound(r,1-r.active,'انتهى وقت '+r.config.names[r.active]+' بعد التخطّي');
      else{r.lastAt=Date.now();draw(r)}break;
    case 'pause':
      if(r.phase!=='playing')throw Object.assign(new Error('الجولة غير نشطة.'),{status:409});
      r.phase='paused';break;
    case 'resume':
      if(r.phase!=='paused')throw Object.assign(new Error('اللعبة ليست متوقفة.'),{status:409});
      r.phase='playing';r.lastAt=Date.now();break;
    case 'next':
      if(r.phase!=='roundOver')throw Object.assign(new Error('لا توجد جولة تالية.'),{status:409});
      r.round++;startRound(r);break;
    case 'reset':resetMatch(r);break;
    default:throw Object.assign(new Error('أمر غير معروف.'),{status:400});
  }
  r.revision++;
}
const rate = new Map();
function canCreate(req) {
  const ip=String(req.socket.remoteAddress);
  const now=Date.now();const record=rate.get(ip)||{now,count:0};
  if(now-record.now>60000){record.now=now;record.count=0}
  if(record.count>=20)return false;
  record.count++;rate.set(ip,record);return true;
}
const server=http.createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,'http://localhost');
    if(req.method==='GET'&&(url.pathname==='/'||url.pathname==='/index.html')){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
      return res.end(index);
    }
    if(req.method==='POST'&&url.pathname==='/api/rooms'){
      if(!canCreate(req)||rooms.size>=500)return json(res,429,{error:'حاولي مرة أخرى بعد قليل.'});
      const body=await readBody(req);
      const r=createRoom(validateConfig(body));
      return json(res,201,{code:r.code,token:r.secret,state:snapshot(r,true)});
    }
    const match=url.pathname.match(/^\/api\/rooms\/([A-Z0-9]{6})(\/action)?$/);
    if(match){
      const r=rooms.get(match[1]);
      if(!r)return json(res,404,{error:'الغرفة غير موجودة أو انتهت صلاحيتها.'});
      r.lastSeen=Date.now();
      const host=isHost(req,r);
      if(req.method==='GET'&&!match[2]){
        if(req.headers.authorization&&!host)return json(res,403,{error:'انتهى تصريح المقدم.'});
        return json(res,200,snapshot(r,host));
      }
      if(req.method==='POST'&&match[2]){
        if(!host)return json(res,403,{error:'التحكم متاح للمقدم فقط.'});
        const body=await readBody(req);action(r,body);
        return json(res,200,snapshot(r,true));
      }
    }
    return json(res,404,{error:'الصفحة غير موجودة.'});
  }catch(e){
    return json(res,e.status||500,{error:e.status?e.message:'حدث خطأ في الخادم.'});
  }
});
const ticker=setInterval(()=>{
  const now=Date.now();
  for(const [code,r] of rooms){
    if(now-r.lastSeen>ROOM_TTL){rooms.delete(code);continue}
    advance(r,now);
  }
  for(const [ip,entry] of rate){if(now-entry.now>60000)rate.delete(ip)}
},250);ticker.unref();
if(require.main===module)server.listen(PORT,'0.0.0.0',()=>console.log('Word Race listening on port '+PORT));
module.exports={server,rooms};
