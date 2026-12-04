import { useEffect, useRef, useState, type FormEvent } from "react";
import { io } from "socket.io-client";
import { apiBase, ensureActiveSession, type ClientSession } from "../session";
import { FightHud } from "./FightHud";
import { FightStage } from "./FightStage";
import type { FighterStyle } from "./fighter-styles";
import type { FighterPose } from "./FighterFigure";

type RoomList={code:string;host:string;capacity:number;players:number;grade:ClientSession["gradeLevel"];duration:number;private:boolean};
type Match={id:string;a:string;b:string;winner:string|null;done:boolean};
type Fight={id:string;opponent:string;opponentAppearance:{style:FighterStyle;color:string};hp:number;opponentHp:number;round:number;openedAt:number;deadline:number;done:boolean;winner:string|null;hit:"player"|"opponent"|null;answered:boolean;expression:string|null};
type Room={code:string;capacity:number;grade:ClientSession["gradeLevel"];duration:number;status:"waiting"|"playing"|"finished"|"cancelled";stage:number;host:boolean;serverNow:number;members:{name:string;connected:boolean}[];champion:string|null;awarded:boolean;message:string;byes:string[];matches:Match[];fight:Fight|null};
type Request={action:"create"|"join"|"state"|"start"|"answer"|"leave"|"recover";appearance?:{style:FighterStyle;color:string};code?:string;pin?:string;capacity?:number;duration?:number;matchId?:string;round?:number;answer?:string};
const roomKey=(session:ClientSession)=>"math-fight-room:"+session.sessionId;
const level=(g:ClientSession["gradeLevel"])=>g==="mixed"?"Misto":g+"º ano";

export function OnlineMathFight({session,color,style,onExit,onSessionChange}:{session:ClientSession;color:string;style:FighterStyle;onExit:()=>void;onSessionChange?: (active:ClientSession)=>void}){
 const [rooms,setRooms]=useState<RoomList[]>([]);
 const [room,setRoom]=useState<Room|null>(null);
 const [capacity,setCapacity]=useState(2);
 const [duration,setDuration]=useState(30);
 const [pin,setPin]=useState("");
 const [code,setCode]=useState("");
 const [answer,setAnswer]=useState("");
 const [error,setError]=useState("");
 const [listError,setListError]=useState(false);
 const [busy,setBusy]=useState(false);
 const [recovering,setRecovering]=useState(true);
 const [connectionError,setConnectionError]=useState("");
 const [joinPin,setJoinPin]=useState("");
 const [remaining,setRemaining]=useState(0);
 const active=useRef(session);
 const current=useRef<Room|null>(null);
 const pending=useRef(false);
 const actionPending=useRef(false);
 const disposed=useRef(false);
 const clock=useRef(0);
 const sequence=useRef(0);
 const saved=useRef<string|null>(sessionStorage.getItem(roomKey(session)));
 const update=(next:Room|null)=>{
   current.current=next;setRoom(next);
   if(next){saved.current=next.code;sessionStorage.setItem(roomKey(active.current),next.code);clock.current=next.serverNow-Date.now();}
   else{saved.current=null;sessionStorage.removeItem(roomKey(active.current));}
 };
 useEffect(()=>{if(active.current.sessionId!==session.sessionId){sessionStorage.removeItem(roomKey(active.current));active.current=session;update(null);setError("Sessão renovada. Entre em uma nova sala.");}else active.current=session;},[session.sessionId,session.reconnectToken]);
 async function request(payload:Request){
   const s=active.current;
   const response=await fetch(apiBase+"/api/fight/action",{method:"POST",headers:{"content-type":"application/json"},signal:AbortSignal.timeout(8000),body:JSON.stringify({...payload,sessionId:s.sessionId,reconnectToken:s.reconnectToken})});
   if(response.status===401){
     const renewed=await ensureActiveSession(s);
     if(active.current.sessionId!==s.sessionId)throw new Error("Sessão renovada.");
     if(renewed.sessionId!==s.sessionId){sessionStorage.removeItem(roomKey(s));active.current=renewed;onSessionChange?.(renewed);update(null);throw new Error("Sessão renovada. Entre em uma nova sala.");}
     throw new Error("Reconectando. Tente novamente.");
   }
   const data=await response.json() as {ok:boolean;room:Room|null;error?:string};
   if(!response.ok||!data.ok)throw new Error(data.error??"Não foi possível acessar a sala.");
   return data.room;
 }
 async function fetchRooms(){
   try{
     const response=await fetch(apiBase+"/api/fight/rooms",{cache:"no-store",signal:AbortSignal.timeout(8000)});
     if(!response.ok)throw new Error("Lista indisponível");
     const data=await response.json() as {rooms:RoomList[]};
     if(!disposed.current){setRooms(data.rooms);setListError(false);}
   }catch{if(!disposed.current)setListError(true);}
 }
 async function perform(payload:Request,quiet=false){
   // Polling must never hold up an answer: foreground actions and read-only
   // refreshes have separate lanes, and only the newest response may update UI.
   if(quiet&&(pending.current||actionPending.current))return false;
   if(!quiet&&actionPending.current)return false;
   if(quiet)pending.current=true;
   else{actionPending.current=true;setBusy(true);}
   const serial=++sequence.current;
   const identity=active.current.sessionId;
   try{
     const next=await request(payload);
     if(identity!==active.current.sessionId)return false;
     if(!disposed.current&&serial===sequence.current){
       update(next);setConnectionError("");if(!quiet)setError("");
     }
     return true;
   }catch(e){
     if(!disposed.current&&serial===sequence.current){
       const message=e instanceof Error?e.message:"Falha na conexão.";
       if(quiet)setConnectionError(message);else setError(message);
       if(payload.action==="state"&&/Sala não encontrada|acesso negado/.test(message))update(null);
     }
     return false;
   }finally{
     if(quiet)pending.current=false;
     else{actionPending.current=false;if(!disposed.current)setBusy(false);}
   }
 }
 useEffect(()=>{
   disposed.current=false;
   const refresh=()=>{if(saved.current)void perform({action:"state",code:saved.current},true);};
   void perform(saved.current?{action:"state",code:saved.current}:{action:"recover"},true).finally(()=>{if(!disposed.current)setRecovering(false);});void fetchRooms();
   const stateTimer=window.setInterval(refresh,1200);
   const listTimer=window.setInterval(()=>{if(!current.current){void fetchRooms();if(!saved.current)void perform({action:"recover"},true);}},5000);
   const clockTimer=window.setInterval(()=>setRemaining(Math.max(0,Math.ceil(((current.current?.fight?.deadline??0)-(Date.now()+clock.current))/1000))),100);
   return()=>{disposed.current=true;window.clearInterval(stateTimer);window.clearInterval(listTimer);window.clearInterval(clockTimer);};
 },[]);
 useEffect(()=>{
   if(!room?.code)return;
   const code=room.code;
   const socket=io(apiBase||window.location.origin,{transports:["websocket","polling"],autoConnect:false,forceNew:true});
   const subscribe=()=>{const s=active.current;socket.emit("fight:subscribe",{sessionId:s.sessionId,reconnectToken:s.reconnectToken,code});};
   const changed=(changedCode:string)=>{if(changedCode===saved.current)void perform({action:"state",code:changedCode},true);};
   socket.on("connect",subscribe);socket.on("fight:changed",changed);socket.connect();
   return()=>{socket.off("connect",subscribe);socket.off("fight:changed",changed);socket.disconnect();};
 },[room?.code,session.sessionId]);
 useEffect(()=>{setAnswer("");},[room?.fight?.id,room?.fight?.round]);
 const leave=async()=>{if(room){const ok=await perform({action:"leave",code:room.code});if(!ok)return false;}else update(null);void fetchRooms();return true;};
 const exit=async()=>{if(room?.status==="playing"){setError("Saia da sala antes de voltar. Sair durante a luta significa desistir.");return;}if(await leave())onExit();};
 const submit=(e:FormEvent)=>{e.preventDefault();if(room?.fight?.expression&&!room.fight.answered&&answer.trim())void perform({action:"answer",code:room.code,matchId:room.fight.id,round:room.fight.round,answer:answer.trim()});};
 const f=room?.fight;
 const myPose:FighterPose=f?.done?(f.winner===session.nickname?"victory":"defeat"):f?.hit==="player"?"jab":f?.hit==="opponent"?"hit":"idle";
 const otherPose:FighterPose=f?.done?(f.winner===session.nickname?"defeat":"victory"):f?.hit==="opponent"?"jab":f?.hit==="player"?"hit":"idle";
 return <section className="fight-panel" aria-label="Luta online">
   <div className="fight-result-actions"><button className="button-secondary" disabled={busy||recovering} onClick={()=>void exit()}>Voltar aos modos</button>{room&&<button className="button-secondary" disabled={busy} onClick={()=>void leave()}>Sair da sala</button>}</div>
   <h2>{room?room.capacity===2?"Duelo online":"Campeonato mata-mata":"Luta contra outros jogadores"}</h2>
   {error&&<p role="alert" className="error">{error}</p>}
   {connectionError&&<p role="status" className="muted">Conexão: {connectionError}</p>}
   {recovering&&<p role="status">Recuperando sala anterior…</p>}
   {!room?<div className="fight-setup">
     <div className="fight-panel"><h3>Criar sala</h3>
       <label>Tipo de sala<select value={capacity} onChange={e=>setCapacity(Number(e.target.value))}>{[2,4,5,6,7,8].map(n=><option value={n} key={n}>{n===2?"Duelo — 2 jogadores":"Campeonato — "+n+" jogadores"}</option>)}</select></label>
       <label>Tempo por questão<select value={duration} onChange={e=>setDuration(Number(e.target.value))}>{[20,30,40,60].map(n=><option key={n} value={n}>{n} segundos</option>)}</select></label>
       <label>PIN opcional (3 a 6 números)<input value={pin} inputMode="numeric" maxLength={6} onChange={e=>setPin(e.target.value.replace(/\D/g,""))}/></label>
       <p>Nível: {level(session.gradeLevel)}. Duelo não vale troféus. Campeonato completo: um troféu para o campeão.</p>
       <button disabled={busy||recovering||!!saved.current||(pin.length>0&&pin.length<3)} onClick={()=>void perform({action:"create",capacity,duration,pin,appearance:{style,color}})}>Criar sala</button>
     </div>
     <div className="fight-panel"><h3>Entrar em uma sala</h3>
       <label>Código da sala<input value={code} inputMode="numeric" maxLength={6} onChange={e=>setCode(e.target.value.replace(/\D/g,""))}/></label>
       <label>PIN da sala (se houver)<input value={joinPin} inputMode="numeric" maxLength={6} onChange={e=>setJoinPin(e.target.value.replace(/\D/g,""))}/></label>
       <button disabled={busy||recovering||!!saved.current||code.length!==6} onClick={()=>void perform({action:"join",code,pin:joinPin,appearance:{style,color}})}>Entrar</button>
       <h3>Salas disponíveis</h3>
       {listError?<p role="status">Lista indisponível. Tente atualizar.</p>:rooms.length===0?<p>Nenhuma sala aberta.</p>:<ul>{rooms.map(r=><li key={r.code}><strong>{r.host}</strong> · {r.players}/{r.capacity} · {level(r.grade)} {r.private?"· PIN obrigatório":""} <button className="button-secondary" disabled={busy||r.grade!==session.gradeLevel} onClick={()=>setCode(r.code)}>Selecionar {r.code}</button></li>)}</ul>}
       <button className="button-secondary" onClick={()=>void fetchRooms()}>Atualizar salas</button>
     </div>
   </div>:<>
     <p><strong>Sala {room.code}</strong> · {room.members.length}/{room.capacity} jogadores · {level(room.grade)} · {room.duration}s por pergunta</p>
     <ul>{room.members.map(m=><li key={m.name}>{m.name} — {m.connected?"Conectado":"Ausente"}</li>)}</ul>
     {room.status==="waiting"?<><p role="status">Aguardando todos os participantes.</p>{room.host&&<button disabled={busy||room.members.length!==room.capacity} onClick={()=>void perform({action:"start",code:room.code})}>Iniciar {room.capacity===2?"duelo":"campeonato"}</button>}</>:<>
       {room.capacity>2&&<div><h3>Chave eliminatória — etapa {room.stage}</h3><ol>{room.matches.map(m=><li key={m.id}>{m.a} × {m.b} — {m.done?m.winner?"Vencedor: "+m.winner:"Sem vencedor":"Em combate"}</li>)}</ol>{room.byes.length>0&&<p>Avançam direto nesta etapa: {room.byes.join(", ")}</p>}</div>}
       {f&&room.status==="playing"?<div className="fight-battle">
         <FightHud playerName={session.nickname} opponentName={f.opponent} playerHp={f.hp} cpuHp={f.opponentHp} remaining={remaining} duration={room.duration} turn="attack" active={!f.done} resolving={f.answered||!f.expression}/>
         <div className="fight-arena"><FightStage motion={{player:myPose,cpu:otherPose,caption:"",seq:f.round}} impact={null} color={color} fighterStyle={style} opponentName={f.opponent} opponentStyle={f.opponentAppearance.style} opponentColor={f.opponentAppearance.color}/></div>
         {f.done?<p role="status">{f.winner===session.nickname?"Você venceu! Aguarde a próxima etapa.":"Combate encerrado. Aguarde o resultado da competição."}</p>:!f.expression?<p role="status">Prepare-se! A próxima questão será liberada automaticamente.</p>:<div className="fight-math"><p>Rodada {f.round} · {remaining}s. Responda corretamente antes do rival para acertar o golpe.</p>
         <div className="math-expression">{f.expression} = ?</div>
         <form onSubmit={submit} className="fight-answer"><input aria-label="Resposta matemática" autoComplete="off" inputMode="decimal" value={answer} onChange={e=>setAnswer(e.target.value)} disabled={!f.expression||f.answered||busy||remaining===0}/><button disabled={f.answered||busy||remaining===0||!answer.trim()}>Confirmar</button></form>
         {f.answered&&<p role="status">Resposta registrada. Aguarde a outra resposta ou o prazo.</p>}</div>}
       </div>:room.status==="playing"?<p role="status">Aguarde os combates da etapa. A chave será atualizada automaticamente.</p>:<div className="fight-result"><h3>{room.champion?"Vencedor: "+room.champion:"Competição encerrada"}</h3><p>{room.awarded?"1 troféu concedido ao campeão e registrado no ranking.":room.capacity===2?(room.champion?"Duelo amistoso — nenhum troféu.":room.message):room.message||"Nenhum troféu concedido."}</p><button disabled={busy} onClick={()=>void leave()}>Nova sala</button></div>}
     </>}
   </>}
 </section>;
}
