import assert from "node:assert/strict";
import { chromium } from "playwright";

const base=process.env.FIGHT_TEST_URL??"http://localhost:3001";
const browser=await chromium.launch({headless:true});
const sessions=[];
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const solve=expression=>{
 const match=expression.match(/^\s*(\d+)\s*([+−-])\s*(\d+)\s*$/);
 assert(match,"Questão do quinto ano inesperada: "+expression);
 return String(match[2]==="+"?Number(match[1])+Number(match[3]):Number(match[1])-Number(match[3]));
};
const errors=[];
async function login(name){
 const context=await browser.newContext({viewport:{width:1280,height:900}});
 const page=await context.newPage();
 page.on("pageerror",error=>errors.push(name+": "+error.message));
 sessions.push({context,page,name});
 await page.goto(base);
 await page.getByLabel("Nome de jogador").fill(name);
 await page.getByRole("button",{name:"Entrar no portal"}).click();
 await page.waitForURL("**/lobby");
 await page.goto(base+"/game/math-fight");
 await page.getByRole("button",{name:"Jogar online / Campeonato"}).click();
 await page.getByRole("button",{name:"Criar sala",exact:true}).waitFor();
 return {context,page,name};
}
const lastRead=new WeakMap();
async function roomState(page,code){
 const previous=lastRead.get(page)??0;
 const remaining=1000-(Date.now()-previous);
 if(remaining>0)await delay(remaining);
 lastRead.set(page,Date.now());
 return page.evaluate(async code=>{
  const auth=JSON.parse(sessionStorage.getItem("jogos-matematicos-session"));
  const response=await fetch("/api/fight/action",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action:"state",code,sessionId:auth.sessionId,reconnectToken:auth.reconnectToken})});
  const data=await response.json();if(!data.ok)throw Error(data.error);
  return data.room;
 },code);
}
async function until(check,limit=20000){
 const end=Date.now()+limit;
 while(Date.now()<end){const value=await check();if(value)return value;await delay(700);}
 throw Error("Tempo limite aguardando o estado esperado");
}
async function create(host,count){
 await host.page.getByLabel("Tipo de sala").selectOption(String(count));
 await host.page.getByLabel("Tempo por questão").selectOption("20");
 await host.page.getByLabel("PIN opcional").fill("321");
 await host.page.getByRole("button",{name:"Criar sala",exact:true}).click();
 const locator=host.page.locator("strong").filter({hasText:/^Sala \d{6}$/});
 await locator.waitFor({timeout:15000});
 return (await locator.textContent()).match(/\d{6}/)[0];
}
async function join(player,code,checkBadPin=false){
 await player.page.getByRole("button",{name:"Atualizar salas"}).click();
 await player.page.getByRole("button",{name:"Selecionar "+code}).waitFor();
 await player.page.getByRole("button",{name:"Selecionar "+code}).click();
 if(checkBadPin){
  await player.page.getByLabel("PIN da sala").fill("000");
  await player.page.getByRole("button",{name:"Entrar",exact:true}).click();
  await player.page.getByRole("alert").filter({hasText:"PIN incorreto"}).waitFor();
 }
 await player.page.getByLabel("PIN da sala").fill("321");
 await player.page.getByRole("button",{name:"Entrar",exact:true}).click();
 await player.page.locator("strong").filter({hasText:"Sala "+code}).waitFor();
}
async function finish(players,code){
 const host=players[0],deadline=Date.now()+180000;
 while(Date.now()<deadline){
  const state=await roomState(host.page,code);
  if(state.status==="finished")return state;
  assert.equal(state.status,"playing",state.message);
  const pairs=state.matches.filter(m=>!m.done);
  if(!pairs.length){await delay(700);continue;}
  await Promise.all(pairs.map(async pair=>{
   const a=players.find(p=>p.name===pair.a),b=players.find(p=>p.name===pair.b);
   const ready=await until(async()=>{
    const [one,two]=await Promise.all([roomState(a.page,code),roomState(b.page,code)]);
    const x=one.fight,y=two.fight;
    if(x?.id!==pair.id||y?.id!==pair.id||x.done||y.done)return {skip:true};
    if(!x.expression||!y.expression)return null;
    assert.equal(x.expression,y.expression);assert.equal(x.deadline,y.deadline);
    assert.equal(x.round,y.round);
    assert(!JSON.stringify(x).includes("correctAnswer"));
    return {x};
   });
   if(ready.skip)return;
   const {x}=ready;
   const winner=a.name.localeCompare(b.name)<0?a:b,loser=winner===a?b:a;
   for(const player of [winner,loser]){
    const expression=player.page.locator(".math-expression");
    await expression.waitFor({timeout:12000});
    await player.page.waitForFunction(({round,expression})=>document.querySelector(".fight-math")?.textContent?.includes("Rodada "+round+" ·")&&document.querySelector(".math-expression")?.textContent?.includes(expression),{round:x.round,expression:x.expression});
    await player.page.getByLabel("Resposta matemática").fill(player===winner?solve(x.expression):"-999999");
    await player.page.getByRole("button",{name:"Confirmar",exact:true}).click();
   }
   await until(async()=>{const next=(await roomState(a.page,code)).fight;return !next||next.id!==pair.id||next.done||next.round>x.round;});
  }));
 }
 throw Error("Partida não terminou");
}
async function ranking(){
 const r=await fetch(base+"/api/leaderboards");assert(r.ok);return (await r.json()).rankings["math-fight"];
}
try{
 const a=await login("FightQA1"),b=await login("FightQA2");
 const duel=await create(a,2);await join(b,duel,true);
 await b.page.reload();
 await b.page.locator("strong").filter({hasText:"Sala "+duel}).waitFor({timeout:15000});
 await a.page.getByRole("button",{name:"Iniciar duelo"}).click();
 await a.page.getByText("Prepare-se!",{exact:false}).waitFor();
 const result=await finish([a,b],duel);
 assert.equal(result.champion,a.name);assert.equal(result.awarded,false);assert.deepEqual(await ranking(),[]);
 console.log("Duelo completo, PIN e reload: OK");
 await Promise.all([a,b].map(p=>p.page.getByRole("button",{name:"Nova sala"}).click()));
 const c=await login("FightQA3"),d=await login("FightQA4");
 const tournament=await create(a,4);
 for(const p of [b,c,d])await join(p,tournament);
 await a.page.getByRole("button",{name:"Iniciar campeonato"}).click();
 const final=await finish([a,b,c,d],tournament);
 assert.equal(final.champion,a.name);assert.equal(final.awarded,true);assert.equal(final.matches.length,3);
 console.log("Campeonato completo: OK");
 for(const p of [a,b,c,d])await p.page.getByText("1 troféu concedido ao campeão",{exact:false}).waitFor({timeout:15000});
 const board=await ranking();assert.equal(board.length,1);assert.equal(board[0].nickname,a.name);assert.equal(board[0].score,1);
 await a.page.goto(base);
 await a.page.locator(".ranking-card").filter({hasText:"Luta Matemática"}).getByText(a.name).waitFor();
 assert.deepEqual(errors,[]);
 console.log("E2E OK: 4 navegadores isolados; descoberta, PIN, reconexão, duelo sem troféu, campeonato, ranking e interface sem erros.");
}finally{await browser.close();}
