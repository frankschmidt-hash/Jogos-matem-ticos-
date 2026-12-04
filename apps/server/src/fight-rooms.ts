import { randomInt, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { generateQuestion, validateAnswer, type MathQuestion } from "@jogos/math-engine";
import { leaderboardFilePath, isAutomatedSmokeNickname, type RankEntry } from "./leaderboard";
import { validateNickname, type PlayerSession, type GradeSelection } from "./session-manager";

export const FIGHT_STYLES=["Boxe","Muay Thai","Capoeira","Karatê","Jiu-jítsu","Luta de rua"] as const;
export const FIGHT_COLORS=["#514bc8","#138a81","#c25840","#9946a7"] as const;
export type FightAppearance={style:typeof FIGHT_STYLES[number];color:typeof FIGHT_COLORS[number]};
const DEFAULT_APPEARANCE:FightAppearance={style:"Boxe",color:"#514bc8"};
type Member={id:string;name:string;lastSeen:number;left:boolean;appearance:FightAppearance};
type Answer={correct:boolean;elapsed:number};
type Match={id:string;a:string;b:string;hp:[number,number];correct:[number,number];attempts:[number,number];time:[number,number];round:number;question:MathQuestion;openedAt:number;announced:boolean;deadline:number;answers:Map<string,Answer>;winner:string|null;done:boolean;lastHit:string|null};
type Room={code:string;pin:string;host:string;capacity:number;grade:GradeSelection;duration:number;members:Member[];status:"waiting"|"playing"|"finished"|"cancelled";stage:number;matches:Match[];history:Match[];byes:string[];champion:string|null;id:string;updated:number;awarded:boolean;pendingAward:boolean;nextAwardRetry:number;message:string};
const GRACE=45_000;
const MAX_AGE=30*60_000;
export const ROUND_READY_MS=2500;
export const MAX_FIGHT_ROUNDS=16;
const fail=(message:string):never=>{throw new Error(message);};

export class TrophyStore {
  private wins:Record<string,RankEntry>={};
  private awarded=new Set<string>();
  private loadFailure=false;
  get available(){return !this.loadFailure;}
  constructor(private file:string|null=leaderboardFilePath()+".fight-trophies"){
    if(!file)return;
    try{
      const data=JSON.parse(readFileSync(file,"utf8")) as {wins:RankEntry[];awarded:string[]};
      if(!Array.isArray(data.wins)||!Array.isArray(data.awarded))throw new Error("Ranking de troféus inválido");
      for(const row of data.wins){
        const n=validateNickname(row.nickname);
        if(n.ok&&Number.isSafeInteger(row.score)&&row.score>0&&!isAutomatedSmokeNickname(row.nickname))
          this.wins["n:"+n.normalized]={...row,secondary:0};
      }
      this.awarded=new Set(data.awarded);
    }catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT"){this.loadFailure=true;this.wins={};this.awarded.clear();console.error("Ranking de troféus indisponível; arquivo original preservado",e);}}
  }
  award(id:string,nickname:string,now=Date.now()):boolean{
    if(this.loadFailure)throw new Error("Arquivo de troféus indisponível. Nenhum dado existente será sobrescrito.");
    const n=validateNickname(nickname);
    if(!n.ok||isAutomatedSmokeNickname(nickname)||this.awarded.has(id))return false;
    const next={...this.wins,["n:"+n.normalized]:{nickname:n.clean,score:(this.wins["n:"+n.normalized]?.score??0)+1,secondary:0,achievedAt:now}};
    const ids=[...this.awarded,id];
    if(this.file){
      mkdirSync(dirname(this.file),{recursive:true});
      const temp=this.file+"."+process.pid+".tmp";
      writeFileSync(temp,JSON.stringify({wins:Object.values(next),awarded:ids}),"utf8");
      renameSync(temp,this.file);
    }
    this.wins=next;this.awarded.add(id);return true;
  }
  snapshot():RankEntry[]{
    return Object.values(this.wins).sort((a,b)=>b.score-a.score||a.achievedAt-b.achievedAt||a.nickname.localeCompare(b.nickname,"pt-BR")).slice(0,10).map(r=>({...r}));
  }
}

export class FightRooms {
  private rooms=new Map<string,Room>();
  constructor(private trophies:TrophyStore,private notify:(code:string)=>void=()=>{}){}
  private memberRoom(id:string){return [...this.rooms.values()].find(r=>r.members.some(m=>m.id===id&&!m.left)&&r.status!=="finished"&&r.status!=="cancelled");}
  private room(code:string,id:string){const r=this.rooms.get(code);if(!r||!r.members.some(m=>m.id===id&&!m.left))return fail("Sala não encontrada ou acesso negado.");return r;}
  private member(s:PlayerSession,now:number,appearance:FightAppearance=DEFAULT_APPEARANCE):Member{return {id:s.sessionId,name:s.nickname,lastSeen:now,left:false,appearance:{...appearance}};}
  recover(s:PlayerSession,now=Date.now()){
    this.tick(now);const r=this.memberRoom(s.sessionId);return r?this.state(s,r.code,now):null;
  }
  list(now=Date.now()){
    this.tick(now);
    return [...this.rooms.values()].filter(r=>r.status==="waiting"&&r.members.length<r.capacity).map(r=>({code:r.code,host:r.members.find(m=>m.id===r.host)?.name??"Jogador",capacity:r.capacity,players:r.members.length,grade:r.grade,duration:r.duration,private:!!r.pin}));
  }
  create(s:PlayerSession,capacity:number,pin:string,duration:number,now=Date.now(),appearance:FightAppearance=DEFAULT_APPEARANCE){
    this.tick(now);
    if(this.memberRoom(s.sessionId))return fail("Saia da sala anterior primeiro.");
    if(this.rooms.size>=150)return fail("Limite de salas atingido.");
    if(![2,4,5,6,7,8].includes(capacity)||![20,30,40,60].includes(duration)||!/^([0-9]{3,6})?$/.test(pin))return fail("Configuração inválida.");
    let code:string;do{code=randomInt(100000,1000000).toString();}while(this.rooms.has(code));
    const r:Room={code,pin,host:s.sessionId,capacity,grade:s.gradeLevel,duration,members:[this.member(s,now,appearance)],status:"waiting",stage:0,matches:[],history:[],byes:[],champion:null,id:randomUUID(),updated:now,awarded:false,pendingAward:false,nextAwardRetry:0,message:""};
    this.rooms.set(code,r);this.notify(code);return this.snapshot(r,s.sessionId,now);
  }
  join(s:PlayerSession,code:string,pin:string,now=Date.now(),appearance:FightAppearance=DEFAULT_APPEARANCE){
    this.tick(now);
    const r=this.rooms.get(code);
    if(!r||r.status!=="waiting"||r.members.length>=r.capacity)return fail("Sala indisponível ou cheia.");
    if(r.pin!==pin)return fail("PIN incorreto.");
    if(s.gradeLevel!==r.grade)return fail("Escolha uma sala do mesmo nível de contas.");
    if(this.memberRoom(s.sessionId))return fail("Saia da sala anterior primeiro.");
    r.members.push(this.member(s,now,appearance));r.updated=now;this.notify(code);return this.snapshot(r,s.sessionId,now);
  }
  state(s:PlayerSession,code:string,now=Date.now()){
    this.tick(now);const r=this.room(code,s.sessionId);
    r.members.find(m=>m.id===s.sessionId)!.lastSeen=now;
    return this.snapshot(r,s.sessionId,now);
  }
  start(s:PlayerSession,code:string,now=Date.now()){
    this.tick(now);const r=this.room(code,s.sessionId);
    if(r.host!==s.sessionId||r.status!=="waiting"||r.members.length!==r.capacity)return fail("Somente o anfitrião pode iniciar quando a sala estiver cheia.");
    const ids=r.members.map(m=>m.id);
    for(let i=ids.length-1;i>0;i--){const j=randomInt(i+1);[ids[i],ids[j]]=[ids[j]!,ids[i]!];}
    r.status="playing";this.openStage(r,ids,now);return this.snapshot(r,s.sessionId,now);
  }
  private newQuestion(r:Room){return generateQuestion(r.grade,{difficulty:1,seed:randomUUID(),sequenceKey:"fight:"+r.id});}
  private openStage(r:Room,ids:string[],now:number){
    r.stage++;r.updated=now;
    const size=2**Math.ceil(Math.log2(ids.length));
    r.byes=ids.slice(0,size-ids.length);
    const remaining=ids.slice(r.byes.length);r.matches=[];
    for(let i=0;i<remaining.length;i+=2){
      r.matches.push({id:randomUUID(),a:remaining[i]!,b:remaining[i+1]!,hp:[100,100],correct:[0,0],attempts:[0,0],time:[0,0],round:1,question:this.newQuestion(r),openedAt:now+ROUND_READY_MS,announced:false,deadline:now+ROUND_READY_MS+r.duration*1000,answers:new Map(),winner:null,done:false,lastHit:null});
    }
    this.notify(r.code);
  }
  answer(s:PlayerSession,code:string,matchId:string,round:number,raw:string,now=Date.now()){
    this.tick(now);const r=this.room(code,s.sessionId);
    const m=r.matches.find(m=>m.id===matchId&&(m.a===s.sessionId||m.b===s.sessionId));
    if(r.status!=="playing"||!m||m.done||m.round!==round||m.deadline<=now||now<m.openedAt||m.answers.has(s.sessionId))return fail("Resposta já registrada ou rodada encerrada.");
    const member=r.members.find(p=>p.id===s.sessionId)!;member.lastSeen=now;
    m.attempts[m.a===s.sessionId?0:1]++;
    m.answers.set(s.sessionId,{correct:validateAnswer(m.question,raw),elapsed:Math.max(0,now-m.openedAt)});
    if(m.answers.size===2)this.resolve(r,m,now);
    this.advance(r,now);
    return this.snapshot(r,s.sessionId,now);
  }
  leave(s:PlayerSession,code:string,now=Date.now()){
    const r=this.room(code,s.sessionId);
    if(r.status==="waiting"){
      r.members=r.members.filter(m=>m.id!==s.sessionId);
      if(!r.members.length)this.rooms.delete(code);else if(r.host===s.sessionId)r.host=r.members[0]!.id;
    }else if(r.status==="playing"){r.members.find(m=>m.id===s.sessionId)!.left=true;this.tick(now);}
    this.notify(code);
  }
  private resolve(r:Room,m:Match,now:number){
    const a=m.answers.get(m.a),b=m.answers.get(m.b);
    for(const [i,x] of [a,b].entries()){if(x?.correct){const k=i as 0|1;m.correct[k]++;m.time[k]+=x.elapsed;}}
    const win=a?.correct&&(!b?.correct||a.elapsed<b.elapsed)?0:b?.correct&&(!a?.correct||b.elapsed<a.elapsed)?1:null;
    m.lastHit=win===null?null:win===0?m.a:m.b;
    if(win!==null){const other=win===0?1:0;m.hp[other]=Math.max(0,m.hp[other]-25);}
    if(m.hp[0]===0||m.hp[1]===0||m.round>=12){
      const diff=m.hp[0]-m.hp[1]||m.correct[0]-m.correct[1]||m.time[1]-m.time[0];
      if(diff!==0||m.round>=MAX_FIGHT_ROUNDS){m.winner=diff>0?m.a:diff<0?m.b:null;m.done=true;this.notify(r.code);return;}
    }
    m.round++;m.answers.clear();m.question=this.newQuestion(r);m.openedAt=now+ROUND_READY_MS;m.announced=false;m.deadline=m.openedAt+r.duration*1000;this.notify(r.code);
  }
  private advance(r:Room,now:number){
    if(r.status!=="playing"||!r.matches.every(m=>m.done))return;
    const winners=[...r.byes,...r.matches.flatMap(m=>m.winner?[m.winner]:[])].filter(id=>{const p=r.members.find(m=>m.id===id)!;return !p.left&&now-p.lastSeen<=GRACE;});
    r.history.push(...r.matches);
    if(winners.length===0){r.status="cancelled";r.message="Nenhum participante apto a avançar. Encerrado sem troféu.";r.updated=now;this.notify(r.code);return;}
    if(winners.length===1){
      r.champion=winners[0]!;r.status="finished";r.updated=now;
      const final=r.matches.find(m=>m.winner===r.champion);
      // A final deve ter participação matemática real dos dois competidores.
      if(r.capacity>=4&&r.matches.length===1&&r.byes.length===0&&final&&final.correct[final.a===r.champion?0:1]>0&&final.attempts.every(n=>n>0)){
        r.pendingAward=true;this.persistAward(r,now);
      }
      if(r.capacity>=4&&!r.awarded&&!r.message)r.message="Final sem participação matemática suficiente dos dois jogadores; nenhum troféu concedido.";
      this.notify(r.code);return;
    }
    this.openStage(r,winners,now);
  }
  private persistAward(r:Room,now:number){
    if(!r.pendingAward||!r.champion||now<r.nextAwardRetry)return;
    try{
      r.awarded=this.trophies.award(r.id,r.members.find(m=>m.id===r.champion)!.name,now);
      r.pendingAward=false;r.message=r.awarded?"":"Resultado não elegível para o ranking.";this.notify(r.code);
    }catch(error){
      r.nextAwardRetry=now+30_000;r.message="Troféu pendente de gravação. O servidor tentará novamente.";console.error("Falha de gravação do troféu",r.id,error);this.notify(r.code);
    }
  }
  tick(now=Date.now()){
    for(const r of this.rooms.values()){
      if(r.status==="waiting"){
        const before=r.members.length;
        r.members=r.members.filter(m=>!m.left&&now-m.lastSeen<=GRACE);
        if(before!==r.members.length)this.notify(r.code);
        if(!r.members.length){this.rooms.delete(r.code);continue;}
        if(!r.members.some(m=>m.id===r.host))r.host=r.members[0]!.id;
      }else if(r.status==="playing"){
        for(const m of r.matches){
          if(m.done)continue;
          const absent=(id:string)=>{const p=r.members.find(p=>p.id===id)!;return p.left||now-p.lastSeen>GRACE;};
          const a=absent(m.a),b=absent(m.b);
          if(a||b){m.done=true;m.winner=a===b?null:a?m.b:m.a;this.notify(r.code);}
          else if(now>=m.deadline)this.resolve(r,m,now);
          else if(!m.announced&&now>=m.openedAt){m.announced=true;this.notify(r.code);}
        }
        this.advance(r,now);
      }else if(r.pendingAward&&now-r.updated<=MAX_AGE){this.persistAward(r,now);}
      else if(now-r.updated>MAX_AGE){
        if(r.pendingAward)console.error("Troféu não persistido após janela de recuperação",r.id,r.champion);
        this.rooms.delete(r.code);
      }
    }
  }
  private snapshot(r:Room,id:string,now:number){
    const name=(key:string|null)=>r.members.find(m=>m.id===key)?.name??null;
    const mine=r.matches.find(m=>m.a===id||m.b===id);
    const myIndex=mine?.a===id?0:1;
    return {code:r.code,capacity:r.capacity,grade:r.grade,duration:r.duration,status:r.status,stage:r.stage,host:r.host===id,serverNow:now,
      members:r.members.map(m=>({name:m.name,connected:!m.left&&now-m.lastSeen<=GRACE})),champion:name(r.champion),awarded:r.awarded,pendingAward:r.pendingAward,message:r.message,
      byes:r.byes.map(name),matches:[...r.history,...(r.status==="finished"||r.status==="cancelled"?[]:r.matches)].map(m=>({id:m.id,a:name(m.a),b:name(m.b),winner:name(m.winner),done:m.done})),
      fight:mine?{id:mine.id,opponent:name(myIndex===0?mine.b:mine.a),opponentAppearance:r.members.find(m=>m.id===(myIndex===0?mine.b:mine.a))?.appearance??DEFAULT_APPEARANCE,hp:mine.hp[myIndex],opponentHp:mine.hp[myIndex===0?1:0],round:mine.round,openedAt:mine.openedAt,deadline:mine.deadline,done:mine.done,winner:name(mine.winner),hit:mine.lastHit===null?null:mine.lastHit===id?"player":"opponent",answered:mine.answers.has(id),expression:mine.done||now<mine.openedAt?null:mine.question.expression}:null};
  }
}
