import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FightRooms, TrophyStore, ROUND_READY_MS, MAX_FIGHT_ROUNDS } from "./fight-rooms";
import { SessionManager } from "./session-manager";

const setup=(count:number)=>{
 const board=new TrophyStore(null),rooms=new FightRooms(board),sessions=new SessionManager();
 const players=Array.from({length:count},(_,i)=>sessions.claim("Aluno"+i,5,0));
 const host=players[0]!;
 const created=rooms.create(host,count,"123",20,0);
 for(const player of players.slice(1))rooms.join(player,created.code,"123",0);
 return {board,rooms,players,host,code:created.code};
};
function solve(expression:string){
 const match=expression.match(/^\s*(\d+)\s*([+−-])\s*(\d+)\s*$/);
 if(!match)throw new Error("Expressão inesperada: "+expression);
 return String(match[2]==="+"?Number(match[1])+Number(match[3]):Number(match[1])-Number(match[3]));
}
describe("Luta online",()=>{
 for(const count of [2,4,5,6,7,8]){
  it("conclui chave de "+count+" jogadores e premia apenas campeonato",()=>{
   const {board,rooms,players,host,code}=setup(count);
   const started=rooms.start(host,code,0);
   expect(started.byes.length).toBe(2**Math.ceil(Math.log2(count))-count);
   let now=0;
   for(let iteration=0;iteration<50;iteration++){
    now+=ROUND_READY_MS+10;
    for(const player of players)rooms.state(player,code,now);
    const state=rooms.state(host,code,now);
    if(state.status==="finished"){
     expect(state.matches).toHaveLength(count-1);
     expect(state.champion).toBeTruthy();
     expect(state.awarded).toBe(count>2);
     expect(board.snapshot().map(r=>r.score)).toEqual(count>2?[1]:[]);
     rooms.tick(now+100);expect(board.snapshot().map(r=>r.score)).toEqual(count>2?[1]:[]);
     return;
    }
    const pairs=state.matches.filter(m=>!m.done);
    for(const pair of pairs){
     const a=players.find(p=>p.nickname===pair.a)!,b=players.find(p=>p.nickname===pair.b)!;
     const f=rooms.state(a,code,now).fight!;
     expect(f.expression).toBeTruthy();
     const raw=solve(f.expression!);
     expect(JSON.stringify(f)).not.toContain("correctAnswer");
     rooms.answer(a,code,f.id,f.round,raw,now++);
     rooms.answer(b,code,f.id,f.round,raw,now++);
    }
   }
   throw new Error("Campeonato não terminou");
  });
 }
 it("rejeita PIN incorreto, usuário externo, início por convidado e resposta repetida",()=>{
  const board=new TrophyStore(null),rooms=new FightRooms(board),sessions=new SessionManager();
  const a=sessions.claim("Alpha",5,0),b=sessions.claim("Beta",5,0),c=sessions.claim("Gama",5,0);
  const r=rooms.create(a,2,"321",20,0);
  expect(()=>rooms.join(b,r.code,"000",0)).toThrow(/PIN/);
  expect(()=>rooms.state(c,r.code,0)).toThrow(/acesso/);
  rooms.join(b,r.code,"321",0);
  expect(()=>rooms.start(b,r.code,0)).toThrow(/anfitrião/);
  const early=rooms.start(a,r.code,0).fight!;
  expect(early.expression).toBeNull();
  expect(()=>rooms.answer(a,r.code,early.id,early.round,"0",1)).toThrow(/rodada/);
  const started=rooms.state(a,r.code,ROUND_READY_MS).fight!;
  rooms.answer(a,r.code,started.id,started.round,solve(started.expression!),ROUND_READY_MS+1);
  expect(()=>rooms.answer(a,r.code,started.id,started.round,"0",ROUND_READY_MS+2)).toThrow(/registrada/);
  expect(()=>rooms.answer(c,r.code,started.id,started.round,"0",ROUND_READY_MS+2)).toThrow(/acesso/);
  expect(board.snapshot()).toEqual([]);
 });
 it("recupera a sala autenticada e mantém ocultas as questões antes do início",()=>{
  const {rooms,players,host,code}=setup(2);
  expect(rooms.recover(host,1)?.code).toBe(code);
  const a=rooms.start(host,code,2).fight!;
  const b=rooms.state(players[1]!,code,2).fight!;
  expect(a.expression).toBeNull();expect(b.expression).toBeNull();
  expect(a.openedAt).toBe(b.openedAt);expect(a.deadline).toBe(b.deadline);
  const t=2+ROUND_READY_MS;
  expect(rooms.state(host,code,t).fight?.expression).toBe(rooms.state(players[1]!,code,t).fight?.expression);
 });
 it("empate tem prorrogação limitada sem atribuir vitória aleatória",()=>{
  const {rooms,players,host,code,board}=setup(2);
  rooms.start(host,code,0);
  let now=ROUND_READY_MS;
  for(let n=1;n<=MAX_FIGHT_ROUNDS;n++){
    const a=rooms.state(host,code,now).fight!;
    expect(a.round).toBe(n);
    rooms.state(players[1]!,code,now);
    rooms.answer(host,code,a.id,n,"-999999",now);
    rooms.answer(players[1]!,code,a.id,n,"-999999",now);
    if(n===12)expect(rooms.state(host,code,now).status).toBe("playing");
    now+=ROUND_READY_MS;
  }
  expect(rooms.state(host,code,now).status).toBe("cancelled");
  expect(board.snapshot()).toEqual([]);
 });
 it("a desistência dupla não cancela as outras lutas de uma competição",()=>{
  const {rooms,players,host,code,board}=setup(8);
  const started=rooms.start(host,code,0);
  const pair=started.matches[0]!;
  rooms.leave(players.find(p=>p.nickname===pair.a)!,code,10);
  rooms.leave(players.find(p=>p.nickname===pair.b)!,code,11);
  const remaining=players.find(p=>p.nickname!==pair.a&&p.nickname!==pair.b)!;
  const state=rooms.state(remaining,code,12);
  expect(state.status).toBe("playing");
  expect(state.matches.filter(m=>!m.done)).toHaveLength(3);
  expect(board.snapshot()).toEqual([]);
 });
 it("guarda todos os campeões, acumula e impede prêmio duplicado após recarregar",()=>{
  const dir=mkdtempSync(join(tmpdir(),"fight-trophies-"));
  try{
   const path=join(dir,"trophies.json"),first=new TrophyStore(path);
   for(let i=0;i<12;i++)first.award("id"+i,"Aluno"+i,i);
   first.award("second","Aluno11",20);
   const reload=new TrophyStore(path);
   expect(reload.award("second","Aluno11",21)).toBe(false);
   expect(reload.award("third","Aluno11",22)).toBe(true);
   expect(reload.snapshot()[0]?.score).toBe(3);
   expect(reload.snapshot()).toHaveLength(10);
  }finally{rmSync(dir,{recursive:true,force:true});}
 });
 it("isola arquivo de troféus corrompido e não sobrescreve dados",()=>{
  const dir=mkdtempSync(join(tmpdir(),"fight-corrupt-"));
  try{
   const path=join(dir,"trophies.json");
   writeFileSync(path,"{arquivo incompleto","utf8");
   const store=new TrophyStore(path);
   expect(store.available).toBe(false);
   expect(()=>store.award("tournament","Aluno1",1)).toThrow(/indisponível/);
   expect(readFileSync(path,"utf8")).toBe("{arquivo incompleto");
  }finally{rmSync(dir,{recursive:true,force:true});}
 });
 it("não entrega troféu por ausência total dos adversários",()=>{
  const {board,rooms,host,code}=setup(4);
  rooms.start(host,code,0);rooms.tick(46_000);
  expect(board.snapshot()).toEqual([]);
 });
});
