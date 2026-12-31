import {test,before,after} from "node:test";
import assert from "node:assert/strict";
import {randomInt,randomUUID} from "node:crypto";
import pg from "pg";
import {runMigrations} from "@studenthub/db";
import {PostgresPayLinesStore} from "../src/payroll/postgres-pay-lines-store.js";
import {PostgresGenerationStore} from "../src/payroll/postgres-generation-store.js";
import {PostgresLockedGenerationReads} from "../src/payroll/postgres-locked-generation-reads.js";
import {PostgresLateHoursDispositions,type LateHoursDecision} from "../src/payroll/postgres-late-hours.js";
import {validatePayLine} from "../../payroll/src/pay-lines.js";
import {commitGeneration} from "../../payroll/src/generation-transaction.js";
import {lockedStaffRebuild,type LockedStaffBatch,type LockedStaffReads} from "../../payroll/src/locked-staff-rebuild.js";
// F2 locked rebuild on a disposable PostgreSQL: the staff Generate batch is valued from
// Work, contract and claim rows held on the generation store's own transaction.
// Synthetic data only. Same plain-local DATABASE_URL rule as payroll-generation.test.ts.
const connectionString=process.env.DATABASE_URL;
if(!connectionString)throw Error("F2 tests require explicit local disposable DATABASE_URL (no default)");
const databaseUrl=new URL(connectionString);
if(!["postgres:","postgresql:"].includes(databaseUrl.protocol)||
   !["localhost","127.0.0.1","[::1]"].includes(databaseUrl.hostname)||
   databaseUrl.search||databaseUrl.hash||databaseUrl.pathname.length<2||databaseUrl.port==="0"){
 throw Error("F2 tests require a plain local DATABASE_URL with an explicit database name");
}
const pool=new pg.Pool({
 host:databaseUrl.hostname==="[::1]"?"::1":"127.0.0.1",
 port:Number(databaseUrl.port||"5432"),
 user:decodeURIComponent(databaseUrl.username),
 password:decodeURIComponent(databaseUrl.password),
 database:decodeURIComponent(databaseUrl.pathname.slice(1)),
});
before(async()=>{await runMigrations(pool);});
after(()=>pool.end());

const REF="a".repeat(64),NOV={start:"2026-11-01",end:"2026-11-30"};
const reads=(c:pg.PoolClient):LockedStaffReads=>new PostgresLockedGenerationReads(c);
/** The real reads, with a hook that runs inside the commit transaction after Work is locked. */
const hooked=(hook:()=>Promise<void>)=>(c:pg.PoolClient):LockedStaffReads=>{
 const r=new PostgresLockedGenerationReads(c);
 return {transfer:id=>r.transfer(id),payableInputs:(o,p)=>r.payableInputs(o,p),lineage:x=>r.lineage(x),claims:x=>r.claims(x),
  finalizedRoots:(x,p,o)=>r.finalizedRoots(x,p,o),settledRoots:x=>r.settledRoots(x),legacyPayOverlaps:(x,p)=>r.legacyPayOverlaps(x,p),lateHours:x=>r.lateHours(x),contracts:async x=>{await hook();return r.contracts(x);}};
};

async function world(){
 const company=randomUUID(),child=randomUUID(),actor=randomUUID(),store=randomUUID(),childStore=randomUUID();
 await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Synthetic company')",[company]);
 await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES($1,'Synthetic branch',$2)",[child,company]);
 await pool.query("INSERT INTO principals(id) VALUES($1)",[actor]);
 for(const [id,org] of [[store,company],[childStore,child]])await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,'Synthetic store',$3,$3)",[id,org,REF]);
 const currency=async(code:string)=>{const id=randomUUID();await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,code,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency',$2,$3,$4,'active',$5,$5,now(),now())",[id,`Synthetic ${code} ${id}`,`synthetic ${code.toLowerCase()} ${id}`,code,REF]);return id;};
 const kwd=await currency("KWD"),usd=await currency("USD");
 /** A person placed at a store, with an hourly contract unless rates is null. */
 const person=async(rates:{candidate:string;company:string;cost?:string;currency?:string}|null,org=company,storeId=store)=>{
  const id=randomUUID(),assignment=randomUUID(),contract=rates?randomUUID():null;await pool.query("INSERT INTO principals(id) VALUES($1)",[id]);
  if(rates)await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,
    candidate_hourly_rate,company_hourly_rate,created_at,updated_at) VALUES($1,$2,$3,$4,'hourly','2026-10-01',$5,$6,false,'active',$7,$8,now(),now())`,
   [contract,id,org,storeId,rates.currency??kwd,rates.cost??"0",rates.candidate,rates.company]);
  await pool.query("INSERT INTO work_assignments(id,person_principal_id,org_id,store_id,pay_contract_id,contract_resolution,start_date,end_date,source,created_by) VALUES($1,$2,$3,$4,$5,'{}','2026-11-01',NULL,'staff',$6)",[assignment,id,org,storeId,contract,actor]);
  const sessions:string[]=[];
  /** One closed manual session, started at 06:00Z on that day. */
  const work=async(day:string,seconds:number,status="approved")=>{const s=randomUUID();const start=new Date(`${day}T06:00:00Z`);
   await pool.query("INSERT INTO work_sessions(id,assignment_id,person_principal_id,org_id,store_id,work_date,started_at,ended_at,source,status,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'manual',$9,$10)",
    [s,assignment,id,org,storeId,day,start,new Date(start.getTime()+seconds*1000),status,actor]);sessions.push(s);return s;};
  return {id,assignment,contract,sessions,work};
 };
 let allowed=true;const policy=async(_c:pg.PoolClient,a:string,co:string)=>allowed&&a===actor&&co===company;
 const writer=new PostgresPayLinesStore(pool,policy,validatePayLine);
 const transfer=async(period=NOV)=>{const id=randomUUID();await writer.create(actor,{id,companyId:company,periodStart:period.start,periodEnd:period.end,currencyCode:"KWD"});return id;};
 const generation=(open=reads)=>new PostgresGenerationStore(pool,policy,validatePayLine,lockedStaffRebuild(actor,open));
 /** The read-only preview: the same rebuild on its own transaction, rolled back. */
 const preview=async(id:string):Promise<LockedStaffBatch>=>{const c=await pool.connect();try{await c.query("BEGIN");return await lockedStaffRebuild(actor,reads)(c,id);}finally{await c.query("ROLLBACK");c.release();}};
 const command=(id:string,b:LockedStaffBatch)=>({actorId:actor,transferId:id,expectedVersion:0,batchKey:b.key,expectedRevision:b.revision});
 const lines=async(id:string)=>(await pool.query<{person_id:string;candidate_total:string;company_total:string;calculation:Record<string,unknown>}>("SELECT person_id,candidate_total::text,company_total::text,calculation FROM pay_transfer_lines WHERE transfer_id=$1 ORDER BY person_id",[id])).rows;
 const claims=async(personIds:string[])=>Number((await pool.query("SELECT count(*) FROM pay_generation_claims WHERE person_id=ANY($1)",[personIds])).rows[0].count);
 /** draft -> locked through the F-3 lifecycle history the guard requires. */
 const lock=async(id:string)=>{const c=await pool.connect();try{await c.query("BEGIN");const v=(await c.query("SELECT version FROM pay_transfers WHERE id=$1 FOR UPDATE",[id])).rows[0].version;
  await c.query("INSERT INTO pay_transfer_lifecycle_history(transfer_id,actor_id,action,from_status,to_status,deleted,occurred_at,source_version) VALUES($1,$2,'lock','draft','locked',false,now(),$3)",[id,actor,v]);
  await c.query("UPDATE pay_transfers SET status='locked',version=version+1 WHERE id=$1",[id]);await c.query("COMMIT");}finally{c.release();}};
 return {company,child,childStore,actor,store,usd,person,writer,transfer,generation,preview,command,lines,claims,lock,policy,deny:()=>{allowed=false;}};
}
/** The reads' methods as a plain object, so a test can replace one. */
const bind=(r:PostgresLockedGenerationReads):LockedStaffReads=>({transfer:id=>r.transfer(id),payableInputs:(o,p)=>r.payableInputs(o,p),lineage:x=>r.lineage(x),claims:x=>r.claims(x),
 finalizedRoots:(x,p,o)=>r.finalizedRoots(x,p,o),settledRoots:x=>r.settledRoots(x),legacyPayOverlaps:(x,p)=>r.legacyPayOverlaps(x,p),lateHours:x=>r.lateHours(x),contracts:x=>r.contracts(x)});
/**
 * Finance's decide, as its page sends it: the version of the lineage's Work as Finance's list shows it (remembered per
 * root, as an open page would), and an amount for a paid decision unless the test names one.
 */
const decider=(w:{actor:string;company:string},finance:PostgresLateHoursDispositions)=>{
 const seen=new Map<string,string>();
 return async(input:{rootId:string;command:string;version?:string}&({kind:"paid";lineId:string;amount?:string}|{kind:"waived";reason:string})):Promise<LateHoursDecision>=>{
  let version=input.version??seen.get(input.rootId);
  if(!version){version=((await finance.list(w.actor,w.company))??[]).find(l=>l.rootId===input.rootId)?.version??`lhv1:${"0".repeat(32)}`;seen.set(input.rootId,version);}
  return finance.decide(w.actor,w.company,input.kind==="paid"?{...input,version,amount:input.amount??"0.500"}:{...input,version});
 };
};
const reasons=(b:LockedStaffBatch)=>b.blocked.map(x=>x.reason).sort();

test("F2_LOCKED_PG commits the company's approved contracted hours once, from locked rows, and replays the receipt",async()=>{
 const w=await world();
 const a=await w.person({candidate:"1.250",company:"2.000",cost:"0.500"}),b=await w.person({candidate:"1.000",company:"1.500"});
 await a.work("2026-11-03",3*3600);await a.work("2026-11-04",2.5*3600);await a.work("2026-11-05",3600,"rejected");
 await b.work("2026-11-10",4*3600);await b.work("2026-11-11",3600,"rejected");
 const branch=await w.person({candidate:"9.000",company:"9.000"},w.child,w.childStore);await branch.work("2026-11-12",3600);
 await a.work("2026-12-01",3600); // outside the period
 const id=await w.transfer(),shown=await w.preview(id);
 assert.deepEqual(shown.blocked,[]);assert.equal(shown.lines.length,2);
 const r=await commitGeneration(w.generation(),w.command(id,shown));
 assert.equal(r.kind,"committed");assert.equal(r.receipt.resultingVersion,1);
 const rows=await w.lines(id);
 // 5h30m at 1.250 = 6.875; company 5h30m at 2.000 + 0.500 transfer cost = 11.500. Rejected hours are unpaid.
 // (A pending hour holds its person: see the undecided hours tests.)
 const expected=new Map([[a.id,["6.875","11.500",a.contract]],[b.id,["4.000","6.000",b.contract]]]);
 assert.deepEqual(new Map(rows.map(l=>[l.person_id,[l.candidate_total,l.company_total,l.calculation.contractId]])),expected);
 assert.ok(!rows.some(l=>l.person_id===branch.id),"a sub-company's hours stay out of the company's transfer");
 const roots=(await pool.query("SELECT root_id FROM pay_generation_roots WHERE root_id=ANY($1) ORDER BY root_id",[[...a.sessions,...b.sessions]])).rows.map(x=>x.root_id);
 assert.deepEqual(roots,[a.sessions[0],a.sessions[1],b.sessions[0]].sort());
 assert.equal(await w.claims([a.id,b.id]),2);
 const again=await commitGeneration(w.generation(),w.command(id,shown));
 assert.equal(again.kind,"replayed");assert.deepEqual(again.receipt,r.receipt);assert.equal((await w.lines(id)).length,2);
});

test("F2_LOCKED_PG a contract or Work change after the preview refuses the commit and writes nothing",async()=>{
 const w=await world();
 const a=await w.person({candidate:"1.250",company:"2.000"});await a.work("2026-11-03",3*3600);await a.work("2026-11-04",3600);
 const id=await w.transfer();let shown=await w.preview(id);
 // An edit that leaves the amounts alone still changes the rate snapshot the lines record.
 await pool.query("UPDATE pay_contracts SET end_date='2026-12-31',updated_at=now() WHERE id=$1",[a.contract]);
 await assert.rejects(commitGeneration(w.generation(),w.command(id,shown)),/generation_snapshot_changed/);
 const edited=await w.preview(id);assert.deepEqual(edited.lines.map(l=>l.candidateTotal),shown.lines.map(l=>l.candidateTotal));
 shown=edited;
 await pool.query("UPDATE pay_contracts SET candidate_hourly_rate=1.500,updated_at=now() WHERE id=$1",[a.contract]);
 await assert.rejects(commitGeneration(w.generation(),w.command(id,shown)),/generation_snapshot_changed/);
 const second=await w.preview(id);assert.notEqual(second.revision,shown.revision);assert.equal(second.key,shown.key);
 await pool.query("UPDATE work_sessions SET status='rejected' WHERE id=$1",[a.sessions[1]]);
 await assert.rejects(commitGeneration(w.generation(),w.command(id,second)),/generation_snapshot_changed/);
 assert.equal((await w.lines(id)).length,0);assert.equal(await w.claims([a.id]),0);
});

test("F2_LOCKED_PG a manual line committed while the rebuild runs is a claim conflict, not a second payment",async()=>{
 const w=await world();
 const a=await w.person({candidate:"1.250",company:"2.000"});await a.work("2026-11-03",3*3600);
 const id=await w.transfer(),manual=await w.transfer(),shown=await w.preview(id);
 let ran=false;
 const store=w.generation(hooked(async()=>{if(ran)return;ran=true;
  await w.writer.appendLines(w.actor,manual,0,[{id:randomUUID(),personId:a.id,storeId:w.store,currencyCode:"KWD",candidateTotal:"1.000",companyTotal:"2.000",note:"synthetic manual",calculation:{source:"manual"}}]);}));
 await assert.rejects(commitGeneration(store,w.command(id,shown)),/generation_claim_conflict/);
 assert.ok(ran);assert.equal((await w.lines(id)).length,0);assert.equal((await w.lines(manual)).length,1);assert.equal(await w.claims([a.id]),0);
 // The line landed after the commit's rebuild read the claims, so reservation refused it. The fresh preview now names it.
 assert.deepEqual((await w.preview(id)).blocked,[{key:JSON.stringify([a.id,a.contract,NOV.start,NOV.end]),reason:"existing_line_overlaps_period"}]);
});

test("F2_LOCKED_PG a line reservation would refuse holds the preview by the same rule: no contract, an overlapping period, or one added after the preview; the refusal writes nothing and the fresh preview says what to resolve",async()=>{
 const w=await world();
 const manual=(personId:string,contractId?:string)=>({id:randomUUID(),personId,storeId:w.store,currencyCode:"KWD",candidateTotal:"1.000",companyTotal:"2.000",note:"synthetic manual",
  calculation:contractId?{source:"manual",contractId}:{source:"manual"}});
 const nocontract=await w.person({candidate:"1.000",company:"2.000"});await nocontract.work("2026-11-03",3600);
 const overlap=await w.person({candidate:"1.000",company:"2.000"});await overlap.work("2026-11-04",3600);
 const otherContract=await w.person({candidate:"1.000",company:"2.000"});await otherContract.work("2026-11-05",3600);
 const clear=await w.person({candidate:"1.000",company:"2.000"});await clear.work("2026-11-06",3600);
 // A manual line with no contract on a transfer that overlaps November; one for the same contract on a half-month; and
 // one for another contract, which reservation allows.
 const mid=await w.transfer({start:"2026-11-15",end:"2026-12-14"}),half=await w.transfer({start:"2026-11-01",end:"2026-11-15"});
 await w.writer.appendLines(w.actor,mid,0,[manual(nocontract.id),manual(otherContract.id,randomUUID())]);
 await w.writer.appendLines(w.actor,half,0,[manual(overlap.id,overlap.contract!)]);
 const nov=await w.transfer(),shown=await w.preview(nov);
 const key=(p:{id:string;contract:string|null})=>JSON.stringify([p.id,p.contract,NOV.start,NOV.end]);
 assert.deepEqual(shown.blocked.filter(b=>b.reason==="existing_line_overlaps_period").map(b=>b.key).sort(),[key(nocontract),key(overlap)].sort());
 // The lines are still valued and shown (as with undecided hours); the holds name the two that reservation would refuse.
 assert.deepEqual(shown.lines.map(l=>l.personId).sort(),[nocontract.id,overlap.id,otherContract.id,clear.id].sort());
 await assert.rejects(commitGeneration(w.generation(),w.command(nov,shown)),/generation_not_ready/);
 assert.equal((await w.lines(nov)).length,0);assert.equal(await w.claims([nocontract.id,overlap.id,otherContract.id,clear.id]),0);

 // A conflicting line that arrives after a Ready preview: reservation refuses, nothing is written, and the fresh preview
 // shows that person's hold where it read Ready before.
 const v=await world(),late=await v.person({candidate:"1.000",company:"2.000"});await late.work("2026-11-03",3600);
 const id=await v.transfer(),ready=await v.preview(id);
 assert.deepEqual(ready.blocked,[]);
 const elsewhere=await v.transfer({start:"2026-11-20",end:"2026-12-19"});
 await v.writer.appendLines(v.actor,elsewhere,0,[{id:randomUUID(),personId:late.id,storeId:v.store,currencyCode:"KWD",candidateTotal:"1.000",companyTotal:"2.000",note:"synthetic manual",calculation:{source:"manual"}}]);
 // The commit's own rebuild sees the line and its hold, so the batch no longer matches the preview: refused before any write.
 await assert.rejects(commitGeneration(v.generation(),v.command(id,ready)),/generation_snapshot_changed/);
 assert.equal((await v.lines(id)).length,0);assert.equal(await v.claims([late.id]),0);
 const fresh=await v.preview(id);
 assert.deepEqual(fresh.blocked,[{key:JSON.stringify([late.id,late.contract,NOV.start,NOV.end]),reason:"existing_line_overlaps_period"}]);
});

test("F2_LOCKED_PG Work writers wait for the generation's COMMIT on the sessions it pays",async()=>{
 const w=await world();
 const a=await w.person({candidate:"1.000",company:"2.000"});await a.work("2026-11-03",2*3600);
 const id=await w.transfer(),shown=await w.preview(id);
 const other=await pool.connect();other.on("error",()=>{});
 try{
  const pid=(await other.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  let reject:Promise<unknown>|undefined,waited=false;
  const store=w.generation(hooked(async()=>{
   reject=other.query("UPDATE work_sessions SET status='rejected' WHERE id=$1",[a.sessions[0]]);
   for(let i=0;i<200&&!waited;i++){
    waited=(await pool.query("SELECT wait_event_type='Lock' AS waiting FROM pg_stat_activity WHERE pid=$1",[pid])).rows[0]?.waiting===true;
    if(!waited)await new Promise(r=>setTimeout(r,25));
   }
  }));
  const r=await commitGeneration(store,w.command(id,shown));
  assert.equal(r.kind,"committed");assert.ok(waited,"the session update waited on the generation's FOR SHARE lock");
  await reject;
  // The writer went through after COMMIT: the paid hours are now a finalized-lineage matter, never silently repriced.
  assert.equal((await pool.query("SELECT status FROM work_sessions WHERE id=$1",[a.sessions[0]])).rows[0].status,"rejected");
  assert.deepEqual((await w.lines(id)).map(l=>l.candidate_total),["2.000"]);
 }finally{other.release();}
});

test("F2_LOCKED_PG every unsafe case stays blocked or refused and nothing is written",async()=>{
 const w=await world();
 // Contract-less hours need the manual valuation path.
 const manual=await w.person(null);await manual.work("2026-11-03",3600);
 let id=await w.transfer(),shown=await w.preview(id);
 assert.deepEqual(reasons(shown),["explicit_manual_valuation_required"]);
 await assert.rejects(commitGeneration(w.generation(),w.command(id,shown)),/generation_not_ready/);
 assert.equal((await w.lines(id)).length,0);

 // Legacy already paid this person for an overlapping period.
 const w2=await world(),paid=await w2.person({candidate:"1.000",company:"2.000"});await paid.work("2026-11-05",3600);
 const lt=String(randomInt(1,2**47)),ll=String(randomInt(1,2**47));
 await pool.query("INSERT INTO legacy_pay_history_transfers(legacy_ref,legacy_transfer_id,org_id,period_start,period_end,currency_code,legacy_status,candidate_total,company_total,digest) VALUES($1,$2,$3,'2026-11-01','2026-11-15','KWD','complete',1,2,$4)",[`lht:${lt}`,lt,w2.company,"b".repeat(64)]);
 await pool.query("INSERT INTO legacy_pay_history_lines(legacy_ref,legacy_line_id,transfer_ref,person_id,store_id,org_id,currency_code,candidate_total,company_total,contract_type,paid,settled,arithmetic,digest) VALUES($1,$2,$3,$4,$5,$6,'KWD',1,2,'HOURLY',true,true,'formula',$7)",[`lhl:${ll}`,ll,`lht:${lt}`,paid.id,w2.store,w2.company,"c".repeat(64)]);
 id=await w2.transfer();shown=await w2.preview(id);
 assert.deepEqual(shown.blocked,[{key:paid.id,reason:"legacy_pay_overlaps_period"}]);assert.equal(shown.lines.length,1);
 await assert.rejects(commitGeneration(w2.generation(),w2.command(id,shown)),/generation_not_ready/);
 const later=await w2.preview(await w2.transfer({start:"2026-11-16",end:"2026-11-30"}));
 assert.deepEqual(later.blocked,[]);assert.equal(later.lines.length,0,"no hours after the legacy period");

 // Hours already on a locked transfer: the same period again is a claim. Their Work is as the line acknowledged it, so no review.
 const w3=await world(),done=await w3.person({candidate:"1.000",company:"2.000"});await done.work("2026-11-07",3600);
 const first=await w3.transfer();await commitGeneration(w3.generation(),w3.command(first,await w3.preview(first)));await w3.lock(first);
 id=await w3.transfer();shown=await w3.preview(id);
 assert.deepEqual(reasons(shown),["existing_line_including_manual"]);
 await assert.rejects(commitGeneration(w3.generation(),w3.command(id,shown)),/generation_not_ready/);
 // December has new work for the same person and is ready; once the paid November session is rejected, December holds
 // on it for review although that session is in no December input.
 await done.work("2026-12-02",3600);
 const decW3=await w3.transfer({start:"2026-12-01",end:"2026-12-31"});
 assert.deepEqual((await w3.preview(decW3)).blocked,[],"unchanged paid history is not reviewed");
 await pool.query("UPDATE work_sessions SET status='rejected' WHERE id=$1",[done.sessions[0]]);
 const reviewed=await w3.preview(decW3);
 assert.deepEqual(reviewed.blocked,[{key:done.sessions[0],reason:"finalized_lineage_adjustment_review"}]);
 await assert.rejects(commitGeneration(w3.generation(),w3.command(decW3,reviewed)),/generation_not_ready/);
 await pool.query("UPDATE work_sessions SET status='approved' WHERE id=$1",[done.sessions[0]]);
 // ...and a transfer that left draft is never rebuilt.
 await assert.rejects(w3.preview(first),/generation_transfer_not_draft/);
 await assert.rejects(commitGeneration(w3.generation(),{...w3.command(first,shown),batchKey:"other"}),/generation_transfer_not_draft/);
 assert.equal((await w3.lines(id)).length,0);

 // A contract in another currency than the transfer is never relabelled, and one that no longer covers the period is
 // never valued: each holds its own person and contract, with the reason, while everyone else's lines still show; the
 // commit refuses while any hold stands.
 const w4=await world(),usd=await w4.person({candidate:"1.000",company:"2.000",currency:w4.usd});await usd.work("2026-11-09",3600);
 const ended=await w4.person({candidate:"1.000",company:"2.000"});await ended.work("2026-11-10",3600);
 const fine=await w4.person({candidate:"1.000",company:"2.000"});await fine.work("2026-11-11",3600);
 const salaried=await w4.person({candidate:"1.000",company:"2.000"});await salaried.work("2026-11-12",3600);
 await pool.query("UPDATE pay_contracts SET end_date='2026-10-31' WHERE id=$1",[ended.contract]);
 // A salary contract with hours recorded against it isn't valued by Generate either: it is added by hand.
 await pool.query("UPDATE pay_contracts SET pay_model='monthly_salary',candidate_hourly_rate=NULL,company_hourly_rate=NULL,candidate_total='300.000',company_total='350.000',salary_day=25 WHERE id=$1",[salaried.contract]);
 const w4t=await w4.transfer(),held=await w4.preview(w4t);
 assert.deepEqual(held.blocked.filter(b=>b.reason.startsWith("contract_")).sort((a,b)=>a.reason.localeCompare(b.reason)),[
  {key:JSON.stringify([usd.id,usd.contract,NOV.start,NOV.end]),reason:"contract_currency_mismatch"},
  {key:JSON.stringify([ended.id,ended.contract,NOV.start,NOV.end]),reason:"contract_not_applicable"},
  {key:JSON.stringify([salaried.id,salaried.contract,NOV.start,NOV.end]),reason:"contract_not_hourly"}]);
 assert.deepEqual(held.lines.map(l=>l.personId),[fine.id],"the others' lines still show");
 await assert.rejects(commitGeneration(w4.generation(),w4.command(w4t,held)),/generation_not_ready/);assert.equal((await w4.lines(w4t)).length,0);
 // Generate never values a salary contract, and a line Finance adds for it by hand doesn't change that: the hold is
 // recomputed from the approved hours, so this period stays held and is done in the manual workflow as a whole (the
 // page says so). No hold is skipped and no pay rule is assumed for the hand-made line.
 await w4.writer.appendLines(w4.actor,w4t,0,[{id:randomUUID(),personId:salaried.id,storeId:w4.store,currencyCode:"KWD",candidateTotal:"300.000",companyTotal:"350.000",
  note:"synthetic salary, by hand",calculation:{source:"manual",contractId:salaried.contract}}]);
 const after=await w4.preview(w4t);
 assert.ok(after.blocked.some(b=>b.key===JSON.stringify([salaried.id,salaried.contract,NOV.start,NOV.end])&&b.reason==="contract_not_hourly"),"still held after the manual line");
 await assert.rejects(commitGeneration(w4.generation(),w4.command(w4t,after)),/generation_not_ready/);
 assert.deepEqual((await w4.lines(w4t)).map(l=>l.person_id),[salaried.id],"only the hand-made line");

 // Authority stays the store's: a denied actor sees not_found before any rebuild.
 const w5=await world(),p=await w5.person({candidate:"1.000",company:"2.000"});await p.work("2026-11-09",3600);
 id=await w5.transfer();shown=await w5.preview(id);w5.deny();
 await assert.rejects(commitGeneration(w5.generation(),w5.command(id,shown)),/not_found/);assert.equal((await w5.lines(id)).length,0);
});

test("F2_LOCKED_PG a pending session approved while the rebuild runs waits for COMMIT, and its person is held, so no approved hour is left behind a claim",async()=>{
 const w=await world();
 const a=await w.person({candidate:"1.000",company:"2.000"});await a.work("2026-11-03",2*3600);const pending=await a.work("2026-11-04",3600,"pending");
 const b=await w.person({candidate:"1.000",company:"2.000"});await b.work("2026-11-05",3600);
 const id=await w.transfer(),shown=await w.preview(id);
 const key=JSON.stringify([a.id,a.contract,NOV.start,NOV.end]);
 assert.deepEqual(shown.blocked,[{key,reason:"undecided_hours_in_period"}],"the person with a pending hour can't be claimed yet");
 const other=await pool.connect();other.on("error",()=>{});
 try{
  const pid=(await other.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  let approve:Promise<unknown>|undefined,waited=false;
  // The hook runs after the second payable read, inside the commit's transaction.
  const store=w.generation(hooked(async()=>{
   approve=other.query("UPDATE work_sessions SET status='approved' WHERE id=$1",[pending]);
   for(let i=0;i<200&&!waited;i++){
    waited=(await pool.query("SELECT wait_event_type='Lock' AS waiting FROM pg_stat_activity WHERE pid=$1",[pid])).rows[0]?.waiting===true;
    if(!waited)await new Promise(r=>setTimeout(r,25));
   }
  }));
  await assert.rejects(commitGeneration(store,w.command(id,shown)),/generation_not_ready/);
  assert.ok(waited,"the approval waited on the generation's lock on the pending session");
  await approve;
 }finally{other.release();}
 assert.equal((await pool.query("SELECT status FROM work_sessions WHERE id=$1",[pending])).rows[0].status,"approved");
 assert.deepEqual([(await w.lines(id)).length,await w.claims([a.id,b.id])],[0,0],"nothing was claimed or written while an hour was undecided");
 // Now every hour is decided: the next run pays all three of a's hours and b's one.
 const now=await w.preview(id);
 assert.deepEqual(now.blocked,[]);
 assert.equal((await commitGeneration(w.generation(),w.command(id,now))).kind,"committed");
 assert.deepEqual((await w.lines(id)).map(l=>[l.person_id,l.candidate_total]).sort(),[[a.id,"3.000"],[b.id,"1.000"]].sort());
});

test("F2_LOCKED_PG an open session holds its person too; a person with only undecided hours makes no claim and holds nothing",async()=>{
 const w=await world();
 const a=await w.person({candidate:"1.000",company:"2.000"});await a.work("2026-11-03",3600);
 const openId=randomUUID();
 await pool.query("INSERT INTO work_sessions(id,assignment_id,person_principal_id,org_id,store_id,work_date,started_at,ended_at,source,status,created_by,start_latitude,start_longitude) VALUES($1,$2,$3,$4,$5,'2026-11-06','2026-11-06T06:00:00Z',NULL,'timer','pending',$6,29.37,47.98)",
  [openId,a.assignment,a.id,w.company,w.store,w.actor]);
 const c=await w.person({candidate:"1.000",company:"2.000"});await c.work("2026-11-07",3600,"pending");
 const d=await w.person({candidate:"1.000",company:"2.000"});await d.work("2026-11-08",3600);
 const id=await w.transfer(),shown=await w.preview(id);
 assert.deepEqual(shown.blocked,[{key:JSON.stringify([a.id,a.contract,NOV.start,NOV.end]),reason:"undecided_hours_in_period"}]);
 assert.deepEqual(shown.lines.map(l=>l.personId).sort(),[a.id,d.id].sort(),"c has no approved hour, so no line and no hold");
 await assert.rejects(commitGeneration(w.generation(),w.command(id,shown)),/generation_not_ready/);
 assert.equal((await w.lines(id)).length,0);
});

test("F2_LOCKED_PG hours created behind a claim, during the run or after it, are late hours that hold every later run until Finance settles each once; the original line is never duplicated",async()=>{
 const w=await world();
 const a=await w.person({candidate:"1.000",company:"2.000"});await a.work("2026-11-03",2*3600);
 const b=await w.person({candidate:"1.000",company:"2.000"});await b.work("2026-12-03",3600);
 const nov=await w.transfer(),shown=await w.preview(nov);
 assert.deepEqual(shown.blocked,[]);
 // During the run, after its second payable read: a new session for a, in the period being claimed. Nothing
 // locks a row that does not exist yet, so the insert commits at once, before the generation does.
 const during=randomUUID(),other=await pool.connect();
 try{
  const store=w.generation(hooked(async()=>{
   await other.query("INSERT INTO work_sessions(id,assignment_id,person_principal_id,org_id,store_id,work_date,started_at,ended_at,source,status,created_by) VALUES($1,$2,$3,$4,$5,'2026-11-20','2026-11-20T06:00:00Z','2026-11-20T07:30:00Z','manual','approved',$6)",
    [during,a.assignment,a.id,w.company,w.store,w.actor]);
  }));
  assert.equal((await commitGeneration(store,w.command(nov,shown))).kind,"committed");
 }finally{other.release();}
 assert.deepEqual((await w.lines(nov)).map(l=>[l.person_id,l.candidate_total]),[[a.id,"2.000"]],"the claim paid the 2h it read");
 // After the commit: another session in the claimed period, created pending, then approved.
 const after=await a.work("2026-11-21",3600,"pending");
 const finance=new PostgresLateHoursDispositions(pool,w.policy),decide=decider(w,finance);
 assert.deepEqual((await finance.list(w.actor,w.company))!.map(l=>l.rootId),[during],"a pending hour is not late yet");
 await pool.query("UPDATE work_sessions SET status='approved' WHERE id=$1",[after]);
 const late=(await finance.list(w.actor,w.company))!;
 assert.deepEqual(late.map(l=>[l.rootId,l.personId,l.contractId,l.period.start,l.period.end,l.session?.workDate,l.session?.durationSeconds]),
  [[during,a.id,a.contract,NOV.start,NOV.end,"2026-11-20",5400],[after,a.id,a.contract,NOV.start,NOV.end,"2026-11-21",3600]]);
 const key=JSON.stringify([a.id,a.contract,NOV.start,NOV.end]);
 // Every later run of the company holds on them, with their own reason: December's, and November again.
 const dec=await w.transfer({start:"2026-12-01",end:"2026-12-31"});
 const held=await w.preview(dec);
 assert.deepEqual(held.blocked,[{key,reason:"late_hours_after_generation"}]);assert.equal(held.lines.length,1,"b's December hour is ready behind the hold");
 await assert.rejects(commitGeneration(w.generation(),w.command(dec,held)),/generation_not_ready/);
 const again=await w.preview(await w.transfer());
 assert.deepEqual(reasons(again),["existing_line_including_manual","late_hours_after_generation"],"November again: the claim, and the late hours behind it");
 // Finance settles them: one paid by a line it adds on a transfer of its own, the other waived.
 const extra=await w.transfer({start:"2027-01-01",end:"2027-01-31"}),line=randomUUID();
 await w.writer.appendLines(w.actor,extra,0,[{id:line,personId:a.id,storeId:w.store,currencyCode:"KWD",candidateTotal:"1.500",companyTotal:"3.000",note:"synthetic late November hours",calculation:{source:"manual"}}]);
 const generated=(await pool.query("SELECT line_id FROM pay_generation_claims WHERE transfer_id=$1",[nov])).rows[0].line_id;
 assert.deepEqual(await decide({rootId:during,command:randomUUID(),kind:"paid",lineId:generated}),{kind:"refused",code:"invalid_line"},"the generated line can't be said to pay them");
 const paid=randomUUID();
 assert.deepEqual(await decide({rootId:during,command:paid,kind:"paid",lineId:line}),{kind:"decided",rootId:during,disposition:"paid"});
 assert.deepEqual(await decide({rootId:during,command:paid,kind:"paid",lineId:line}),{kind:"decided",rootId:during,disposition:"paid"},"the same command replays");
 assert.deepEqual(await decide({rootId:during,command:randomUUID(),kind:"waived",reason:"twice"}),{kind:"refused",code:"not_late"},"settled once");
 assert.equal((await w.preview(dec)).blocked.length,1,"one late hour is still unsettled");
 assert.deepEqual(await decide({rootId:after,command:randomUUID(),kind:"waived",reason:"entered in error, agreed with the store"}),{kind:"decided",rootId:after,disposition:"waived"});
 assert.deepEqual(await finance.list(w.actor,w.company),[]);
 const clear=await w.preview(dec);
 assert.deepEqual(clear.blocked,[]);
 assert.equal((await commitGeneration(w.generation(),w.command(dec,clear))).kind,"committed");
 // November's line is the one it was: nothing repriced, nothing paid twice by generation.
 assert.deepEqual((await w.lines(nov)).map(l=>l.candidate_total),["2.000"]);
 assert.equal(Number((await pool.query("SELECT count(*) FROM pay_generation_claims WHERE person_id=$1",[a.id])).rows[0].count),1);
 // Only the company's own finance may see or settle them.
 w.deny();
 assert.equal(await finance.list(w.actor,w.company),null);
 assert.deepEqual(await decide({rootId:after,command:randomUUID(),kind:"waived",reason:"x"}),{kind:"refused",code:"not_found"});
});

test("F2_LOCKED_PG a lineage Finance settled is never generated again, its paying line keeps its amounts, and a command id means one decision",async()=>{
 const w=await world();
 const a=await w.person({candidate:"1.000",company:"2.000"});await a.work("2026-11-03",3600);
 const nov=await w.transfer();assert.equal((await commitGeneration(w.generation(),w.command(nov,await w.preview(nov)))).kind,"committed");
 const generated=(await pool.query("SELECT line_id FROM pay_generation_claims WHERE transfer_id=$1",[nov])).rows[0].line_id;
 const [r1,r2,r3]=[await a.work("2026-11-20",3600),await a.work("2026-11-21",1800),await a.work("2026-11-22",900)];
 const jan=await w.transfer({start:"2027-01-01",end:"2027-01-31"}),line=randomUUID(),spare=randomUUID();
 await w.writer.appendLines(w.actor,jan,0,[{id:line,personId:a.id,storeId:w.store,currencyCode:"KWD",candidateTotal:"1.000",companyTotal:"2.000",note:"synthetic late hours",calculation:{source:"manual"}},
  {id:spare,personId:a.id,storeId:w.store,currencyCode:"KWD",candidateTotal:"0.500",companyTotal:"1.000",note:"synthetic other",calculation:{source:"manual"}}]);
 const finance=new PostgresLateHoursDispositions(pool,w.policy),decide=decider(w,finance);
 // The same command with another line or another reason is another decision: a conflict, never the first one's success.
 const cmd=randomUUID();
 assert.deepEqual(await decide({rootId:r1,command:cmd,kind:"paid",lineId:line}),{kind:"decided",rootId:r1,disposition:"paid"});
 assert.deepEqual(await decide({rootId:r1,command:cmd,kind:"paid",lineId:spare}),{kind:"refused",code:"command_conflict"});
 const wcmd=randomUUID();
 assert.deepEqual(await decide({rootId:r2,command:wcmd,kind:"waived",reason:" duplicate "}),{kind:"decided",rootId:r2,disposition:"waived"});
 assert.deepEqual(await decide({rootId:r2,command:wcmd,kind:"waived",reason:"duplicate"}),{kind:"decided",rootId:r2,disposition:"waived"},"the stored reason is trimmed, so this is the same form");
 assert.deepEqual(await decide({rootId:r2,command:wcmd,kind:"waived",reason:"another reason"}),{kind:"refused",code:"command_conflict"});
 // One command id sent for two lineages at the same moment records one decision; the other is a conflict, not an error.
 const r4=await a.work("2026-11-23",600),shared=randomUUID();
 const raced=await Promise.all([r3,r4].map(rootId=>decide({rootId,command:shared,kind:"waived",reason:"raced"})));
 assert.deepEqual(raced.map(r=>r.kind).sort(),["decided","refused"]);
 assert.deepEqual(raced.find(r=>r.kind==="refused"),{kind:"refused",code:"command_conflict"});
 for(const r of [r3,r4])if(!raced.some(x=>x.kind==="decided"&&x.rootId===r))await decide({rootId:r,command:randomUUID(),kind:"waived",reason:"raced"});
 // The line that pays r1 keeps paying it: its amounts can't be edited, its transfer can't be cancelled or deleted.
 await assert.rejects(w.writer.editLine(w.actor,jan,1,{id:line,personId:a.id,storeId:w.store,currencyCode:"KWD",candidateTotal:"0.000",companyTotal:"2.000",note:"synthetic late hours",calculation:{source:"manual"}}),/its amounts are kept/);
 /** A lifecycle change with the history row its guard requires, on one transaction. */
 const change=async(action:"delete"|"cancel")=>{const c=await pool.connect();try{await c.query("BEGIN");const v=(await c.query("SELECT version FROM pay_transfers WHERE id=$1 FOR UPDATE",[jan])).rows[0].version;
  await c.query("INSERT INTO pay_transfer_lifecycle_history(transfer_id,actor_id,action,from_status,to_status,deleted,occurred_at,source_version) VALUES($1,$2,$3,'draft',$4,$5,now(),$6)",[jan,w.actor,action,action==="cancel"?"cancelled":"draft",action==="delete",v]);
  await c.query(action==="cancel"?"UPDATE pay_transfers SET status='cancelled',version=version+1 WHERE id=$1":"UPDATE pay_transfers SET deleted=true,version=version+1 WHERE id=$1",[jan]);await c.query("COMMIT");}
  catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}};
 await assert.rejects(change("delete"),/so it is kept/);
 await assert.rejects(change("cancel"),/so it is kept/);
 assert.equal(await w.writer.editLine(w.actor,jan,1,{id:spare,personId:a.id,storeId:w.store,currencyCode:"KWD",candidateTotal:"0.000",companyTotal:"1.000",note:"synthetic other",calculation:{source:"manual"}}),2,"a line that pays nothing late is edited as before");
 assert.deepEqual(await decide({rootId:randomUUID(),command:randomUUID(),kind:"paid",lineId:spare}),{kind:"refused",code:"not_late"});
 const r5=await a.work("2026-11-24",600);
 assert.deepEqual(await decide({rootId:r5,command:randomUUID(),kind:"paid",lineId:spare}),{kind:"refused",code:"invalid_line"},"a line that pays nothing can't pay late hours");
 await decide({rootId:r5,command:randomUUID(),kind:"waived",reason:"x"});
 // Staff correct r1 into December. December holds on it, since Finance's January line already pays it.
 const moved=randomUUID();
 await pool.query("INSERT INTO work_sessions(id,assignment_id,person_principal_id,org_id,store_id,work_date,started_at,ended_at,source,status,created_by,corrects_session_id) VALUES($1,$2,$3,$4,$5,'2026-12-05','2026-12-05T06:00:00Z','2026-12-05T07:00:00Z','correction','approved',$6,$7)",
  [moved,a.assignment,a.id,w.company,w.store,w.actor,r1]);
 const dec=await w.transfer({start:"2026-12-01",end:"2026-12-31"}),held=await w.preview(dec);
 assert.deepEqual(held.blocked,[{key:r1,reason:"settled_late_hours_changed"}],"its Work changed after it was settled, so it holds as changed");
 assert.equal(held.lines.length,0,"and it is never in December's batch");
 await assert.rejects(commitGeneration(w.generation(),w.command(dec,held)),/generation_not_ready/);
 // Reservation refuses it too, even for a rebuild that didn't see the settlement, and so does the database.
 const blind=(c:pg.PoolClient):LockedStaffReads=>{const r=new PostgresLockedGenerationReads(c);return {...bind(r),settledRoots:async()=>[],lateHours:async()=>[]};};
 const store=w.generation(blind),c=await pool.connect();let b:LockedStaffBatch;
 try{await c.query("BEGIN");b=await lockedStaffRebuild(w.actor,blind)(c,dec);}finally{await c.query("ROLLBACK");c.release();}
 assert.deepEqual([b.blocked,b.lines.length],[[],1]);
 await assert.rejects(commitGeneration(store,w.command(dec,b)),/generation_claim_conflict/);
 assert.equal((await w.lines(dec)).length,0);
 await assert.rejects(pool.query("INSERT INTO pay_generation_roots(root_id,line_id) VALUES($1,$2)",[r1,generated]),/Finance has settled these hours/);
 // Finance looks again: the moved hour is the one January already pays, so it records that at the new version.
 const changed=(await finance.list(w.actor,w.company))!.find(l=>l.rootId===r1)!;
 assert.deepEqual([changed.session?.id,changed.session?.workDate,changed.previous?.kind,changed.previous?.lineId],[moved,"2026-12-05","paid",line]);
 assert.deepEqual(await decide({rootId:r1,version:changed.version,command:randomUUID(),kind:"waived",reason:"moved to December; the January line already pays it"}),{kind:"decided",rootId:r1,disposition:"waived"});
 // December's other hour generates; the moved one is left out, paid already.
 await a.work("2026-12-09",7200);
 const clear=await w.preview(dec);
 assert.deepEqual([clear.blocked,clear.lines.map(l=>l.candidateTotal)],[[],["2.000"]]);
 assert.equal((await commitGeneration(w.generation(),w.command(dec,clear))).kind,"committed");
 assert.ok(!(await w.lines(dec))[0]!.calculation.provenance||!JSON.stringify((await w.lines(dec))[0]!.calculation).includes(r1),"December's line doesn't carry the settled lineage");
});

test("F2_LOCKED_PG a late hours decision binds the Work it reviewed: a stale one is refused, a correction after it (paid or waived) holds again until decided anew, and a line pays no more than it has",async()=>{
 const w=await world();
 const a=await w.person({candidate:"1.000",company:"2.000"});await a.work("2026-11-03",3600);
 const nov=await w.transfer();assert.equal((await commitGeneration(w.generation(),w.command(nov,await w.preview(nov)))).kind,"committed");
 const novLine=(await w.lines(nov))[0]!;
 const [paidRoot,waivedRoot]=[await a.work("2026-11-20",3600),await a.work("2026-11-21",1800)];
 const jan=await w.transfer({start:"2027-01-01",end:"2027-01-31"}),line=randomUUID(),topUp=randomUUID();
 await w.writer.appendLines(w.actor,jan,0,[{id:line,personId:a.id,storeId:w.store,currencyCode:"KWD",candidateTotal:"1.000",companyTotal:"2.000",note:"synthetic late hours",calculation:{source:"manual"}},
  {id:topUp,personId:a.id,storeId:w.store,currencyCode:"KWD",candidateTotal:"1.000",companyTotal:"2.000",note:"synthetic top-up",calculation:{source:"manual"}}]);
 const finance=new PostgresLateHoursDispositions(pool,w.policy);
 const listed=async(root:string)=>(await finance.list(w.actor,w.company))!.find(l=>l.rootId===root);
 const decisions=async()=>Number((await pool.query("SELECT count(*) FROM pay_late_hours_dispositions WHERE root_id=ANY($1)",[[paidRoot,waivedRoot]])).rows[0].count);
 const correct=async(of:string,day:string,minutes:number)=>{const id=randomUUID();
  await pool.query("INSERT INTO work_sessions(id,assignment_id,person_principal_id,org_id,store_id,work_date,started_at,ended_at,source,status,created_by,corrects_session_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'correction','approved',$9,$10)",
   [id,a.assignment,a.id,w.company,w.store,day,new Date(`${day}T06:00:00Z`),new Date(Date.parse(`${day}T06:00:00Z`)+minutes*60000),w.actor,of]);return id;};
 const dec=await w.transfer({start:"2026-12-01",end:"2026-12-31"});await a.work("2026-12-02",3600);
 const holds=async()=>(await w.preview(dec)).blocked;
 // A stale decision: Finance reviewed the 1h, staff corrected it to 1h30 before Finance sent the form.
 const reviewed=(await listed(paidRoot))!;
 const fixed=await correct(paidRoot,"2026-11-20",90);
 const decide=(i:Parameters<PostgresLateHoursDispositions["decide"]>[2])=>finance.decide(w.actor,w.company,i);
 assert.deepEqual(await decide({rootId:paidRoot,version:reviewed.version,command:randomUUID(),kind:"paid",lineId:line,amount:"1.000"}),{kind:"refused",code:"stale"});
 assert.equal(await decisions(),0,"nothing recorded");
 const now=(await listed(paidRoot))!;
 assert.notEqual(now.version,reviewed.version);assert.deepEqual([now.session?.id,now.session?.durationSeconds,now.previous],[fixed,5400,null]);
 // Paid: 1.000 of the January line for the 1h30 as it now stands, the other half hour's 0.500 later.
 const paidCmd=randomUUID();
 assert.deepEqual(await decide({rootId:paidRoot,version:now.version,command:paidCmd,kind:"paid",lineId:line,amount:"1"}),{kind:"decided",rootId:paidRoot,disposition:"paid"});
 assert.deepEqual(await decide({rootId:paidRoot,version:now.version,command:paidCmd,kind:"paid",lineId:line,amount:"1.000"}),{kind:"decided",rootId:paidRoot,disposition:"paid"},"the same form replays");
 assert.deepEqual(await decide({rootId:paidRoot,version:reviewed.version,command:paidCmd,kind:"paid",lineId:line,amount:"1.000"}),{kind:"refused",code:"command_conflict"},"for another version it is another decision");
 assert.deepEqual(await decide({rootId:paidRoot,version:now.version,command:paidCmd,kind:"paid",lineId:line,amount:"0.900"}),{kind:"refused",code:"command_conflict"},"or another amount");
 const waivedSeen=(await listed(waivedRoot))!;
 // One line pays no more than it has: the January line is fully allocated now.
 assert.deepEqual(await decide({rootId:waivedRoot,version:waivedSeen.version,command:randomUUID(),kind:"paid",lineId:line,amount:"0.001"}),{kind:"refused",code:"over_allocated"});
 assert.deepEqual((await finance.payingLines(w.actor,w.company,[a.id]))!.map(l=>[l.lineId,l.unallocated]).sort(),[[line,"0.000"],[topUp,"1.000"]].sort());
 assert.deepEqual(await decide({rootId:waivedRoot,version:waivedSeen.version,command:randomUUID(),kind:"waived",reason:"entered twice"}),{kind:"decided",rootId:waivedRoot,disposition:"waived"});
 assert.deepEqual(await holds(),[],"both decided at the Work they reviewed");
 // Corrected in November after it was paid: listed again beside the paid decision, and every run holds on it as changed.
 const again=await correct(fixed,"2026-11-20",120);
 const paidChanged=(await listed(paidRoot))!;
 assert.deepEqual([paidChanged.session?.id,paidChanged.session?.durationSeconds,paidChanged.previous?.kind,paidChanged.previous?.amount,paidChanged.previous?.version],[again,7200,"paid","1.000",now.version]);
 assert.deepEqual(await holds(),[{key:paidRoot,reason:"settled_late_hours_changed"}]);
 // Corrected in November after it was waived, too.
 await correct(waivedRoot,"2026-11-21",45);
 assert.deepEqual((await listed(waivedRoot))!.previous?.kind,"waived");
 assert.deepEqual((await holds()).map(b=>b.key).sort(),[paidRoot,waivedRoot].sort());
 // The first decisions stand as recorded; Finance decides each again for the Work as it is now.
 assert.equal(await decisions(),2);
 assert.deepEqual(await decide({rootId:paidRoot,version:paidChanged.version,command:randomUUID(),kind:"paid",lineId:topUp,amount:"0.500"}),{kind:"decided",rootId:paidRoot,disposition:"paid"});
 assert.deepEqual(await decide({rootId:waivedRoot,version:(await listed(waivedRoot))!.version,command:randomUUID(),kind:"waived",reason:"still entered twice"}),{kind:"decided",rootId:waivedRoot,disposition:"waived"});
 assert.equal(await decisions(),4);
 // Rejected after it was waived: listed and held once more; a removed session the same.
 const inForce=(await listed(waivedRoot));assert.equal(inForce,undefined);
 const waivedNow=(await pool.query("SELECT id FROM work_sessions WHERE corrects_session_id=$1",[waivedRoot])).rows[0].id;
 await pool.query("UPDATE work_sessions SET status='rejected' WHERE id=$1",[waivedNow]);
 assert.deepEqual([(await listed(waivedRoot))!.session?.status,(await holds()).map(b=>b.reason)],["rejected",["settled_late_hours_changed"]]);
 assert.deepEqual(await decide({rootId:waivedRoot,version:(await listed(waivedRoot))!.version,command:randomUUID(),kind:"waived",reason:"rejected; nothing was paid for it"}),{kind:"decided",rootId:waivedRoot,disposition:"waived"});
 // December now generates its own hour only; November's line is the one it was.
 const clear=await w.preview(dec);
 assert.deepEqual([clear.blocked,clear.lines.map(l=>l.candidateTotal)],[[],["1.000"]]);
 assert.equal((await commitGeneration(w.generation(),w.command(dec,clear))).kind,"committed");
 assert.deepEqual((await w.lines(nov)).map(l=>l.candidate_total),[novLine.candidate_total]);
 // The record is append-only.
 await assert.rejects(pool.query("UPDATE pay_late_hours_dispositions SET reason='x' WHERE root_id=$1",[waivedRoot]),/append-only/);
});

test("F2_LOCKED_PG a late hours decision that waits on its paying line meets what happened meanwhile: allocations, a line edit, a Work change, and a generation whose Work moved",async()=>{
 const w=await world();
 const a=await w.person({candidate:"1.000",company:"2.000"});await a.work("2026-11-03",3600);
 const nov=await w.transfer();assert.equal((await commitGeneration(w.generation(),w.command(nov,await w.preview(nov)))).kind,"committed");
 const claim=(await pool.query("SELECT line_id FROM pay_generation_claims WHERE transfer_id=$1",[nov])).rows[0].line_id as string;
 const [r1,r2,r3,r4]=[await a.work("2026-11-20",3600),await a.work("2026-11-21",3600),await a.work("2026-11-22",3600),await a.work("2026-11-23",3600)];
 const jan=await w.transfer({start:"2027-01-01",end:"2027-01-31"}),line=randomUUID();
 await w.writer.appendLines(w.actor,jan,0,[{id:line,personId:a.id,storeId:w.store,currencyCode:"KWD",candidateTotal:"1.000",companyTotal:"2.000",note:"synthetic late hours",calculation:{source:"manual"}}]);
 const finance=new PostgresLateHoursDispositions(pool,w.policy);
 const version=async(root:string)=>(await finance.list(w.actor,w.company))!.find(l=>l.rootId===root)!.version;
 const decide=async(root:string,amount:string)=>finance.decide(w.actor,w.company,{rootId:root,version:await version(root),command:randomUUID(),kind:"paid",lineId:line,amount});
 /** Resolves once a backend waits on a row lock of the paying transfer or line. */
 const waiting=async()=>{for(let i=0;i<200;i++){if(Number((await pool.query("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ~ 'pay_transfer'")).rows[0].count)>0)return;await new Promise(r=>setTimeout(r,25));}throw Error("no decision waited");};
 const held=async<T>(locks:string[],meanwhile:(c:pg.PoolClient)=>Promise<void>,decision:()=>Promise<T>)=>{
  const c=await pool.connect();try{await c.query("BEGIN");for(const q of locks)await c.query(q,[line,jan]);
   const pending=decision();await waiting();await meanwhile(c);await c.query("COMMIT");return await pending;}
  catch(e){await c.query("ROLLBACK");throw e;}finally{c.release();}
 };
 const lockLine="SELECT 1 FROM pay_transfer_lines WHERE id=$1 AND transfer_id=$2 FOR UPDATE";
 // 1. Another decision on the line commits while this one waits for it: what is left is read after the wait, so this
 //    one is refused as over-allocated, not failed by the insert check.
 assert.deepEqual(await held([lockLine],async c=>{await c.query("INSERT INTO pay_late_hours_dispositions(command_id,root_id,work_version,claim_line_id,kind,paid_line_id,amount,decided_by) VALUES($1,$2,$3,$4,'paid',$5,'0.600',$6)",
  [randomUUID(),r1,await version(r1),claim,line,w.actor]);},()=>decide(r2,"0.600")),{kind:"refused",code:"over_allocated"});
 // 2. A line edit holds the transfer, then takes the line: the decision waits for the transfer before it touches the
 //    line, as the edit does, so neither deadlocks and the decision goes through after the edit commits.
 assert.deepEqual(await held(["SELECT 1 FROM pay_transfers WHERE id=$2 AND $1::text IS NOT NULL FOR UPDATE"],async c=>{
  await c.query("SET LOCAL lock_timeout='5s'");await c.query(lockLine,[line,jan]);},()=>decide(r2,"0.300")),{kind:"decided",rootId:r2,disposition:"paid"});
 // 3. The Work changes while the decision waits on its line: the insert check sees the new Work, and the answer is
 //    stale, with nothing recorded.
 const stale=await held([lockLine],async()=>{await pool.query("UPDATE work_sessions SET status='rejected' WHERE id=$1",[r3]);},()=>decide(r3,"0.001"));
 assert.deepEqual(stale,{kind:"refused",code:"stale"});
 assert.equal(Number((await pool.query("SELECT count(*) FROM pay_late_hours_dispositions WHERE root_id=$1",[r3])).rows[0].count),0);
 // 4. A correction outside the company's period, committed after the rebuild read the Work, puts another session in
 //    force for a lineage the batch values: the basis would describe Work the line didn't price, so it is refused.
 await finance.decide(w.actor,w.company,{rootId:r4,version:await version(r4),command:randomUUID(),kind:"waived",reason:"synthetic: entered twice"});
 const b=await w.person({candidate:"1.000",company:"2.000"});const priced=await b.work("2026-12-05",3600);
 const dec=await w.transfer({start:"2026-12-01",end:"2026-12-31"});
 const moved=w.generation(hooked(async()=>{await pool.query("INSERT INTO work_sessions(id,assignment_id,person_principal_id,org_id,store_id,work_date,started_at,ended_at,source,status,created_by,corrects_session_id) VALUES($1,$2,$3,$4,$5,'2027-01-04',$6,$7,'correction','approved',$8,$9)",
  [randomUUID(),b.assignment,b.id,w.company,w.store,new Date("2027-01-04T06:00:00Z"),new Date("2027-01-04T08:00:00Z"),w.actor,priced]);}));
 await assert.rejects(commitGeneration(moved,w.command(dec,await w.preview(dec))),/generation_work_changed/);
 assert.deepEqual(await w.lines(dec),[]);assert.equal(await w.claims([b.id]),0);
});

test("F2_LOCKED_PG late hours are paid in KWD only: a line or a claim in another currency is never offered or accepted, and the hold and allocations stay",async()=>{
 const w=await world();
 const a=await w.person({candidate:"1.000",company:"2.000"});await a.work("2026-11-03",3600);
 const nov=await w.transfer();assert.equal((await commitGeneration(w.generation(),w.command(nov,await w.preview(nov)))).kind,"committed");
 const claim=(await pool.query("SELECT line_id FROM pay_generation_claims WHERE transfer_id=$1",[nov])).rows[0].line_id as string;
 const late=await a.work("2026-11-20",3600);
 // A standing USD line for the same person and company, on a USD transfer.
 const usdTransfer=randomUUID(),usdLine=randomUUID();
 await w.writer.create(w.actor,{id:usdTransfer,companyId:w.company,periodStart:"2027-01-01",periodEnd:"2027-01-31",currencyCode:"USD"});
 await w.writer.appendLines(w.actor,usdTransfer,0,[{id:usdLine,personId:a.id,storeId:w.store,currencyCode:"USD",candidateTotal:"5.000",companyTotal:"6.000",note:"synthetic USD line",calculation:{source:"manual"}}]);
 const finance=new PostgresLateHoursDispositions(pool,w.policy);
 const entry=(await finance.list(w.actor,w.company))!.find(l=>l.rootId===late)!;
 assert.equal(entry.currencyCode,"KWD");
 assert.deepEqual(await finance.payingLines(w.actor,w.company,[a.id]),[],"the USD line is not offered");
 const dec=await w.transfer({start:"2026-12-01",end:"2026-12-31"});
 const holds=async()=>(await w.preview(dec)).blocked.map(b=>b.reason);
 assert.deepEqual(await holds(),["late_hours_after_generation"]);
 assert.deepEqual(await finance.decide(w.actor,w.company,{rootId:late,version:entry.version,command:randomUUID(),kind:"paid",lineId:usdLine,amount:"1.000"}),{kind:"refused",code:"invalid_line"});
 // The database refuses it too, however it is written.
 await assert.rejects(pool.query("INSERT INTO pay_late_hours_dispositions(command_id,root_id,work_version,claim_line_id,kind,paid_line_id,amount,decided_by) VALUES($1,$2,$3,$4,'paid',$5,'1.000',$6)",
  [randomUUID(),late,entry.version,claim,usdLine,w.actor]),/paid in KWD/);
 assert.equal(Number((await pool.query("SELECT count(*) FROM pay_late_hours_dispositions WHERE root_id=$1 OR paid_line_id=$2",[late,usdLine])).rows[0].count),0,"nothing allocated");
 assert.deepEqual(await holds(),["late_hours_after_generation"],"still held");
 // A late hour behind a USD claim (a company whose November was generated in USD): listed in its currency, never paid
 // from a KWD line, so it holds until Finance waives it.
 const u=await world(),b=await u.person({candidate:"1.000",company:"2.000",currency:u.usd});await b.work("2026-11-04",3600);
 const usdNov=randomUUID();await u.writer.create(u.actor,{id:usdNov,companyId:u.company,periodStart:NOV.start,periodEnd:NOV.end,currencyCode:"USD"});
 assert.equal((await commitGeneration(u.generation(),u.command(usdNov,await u.preview(usdNov)))).kind,"committed");
 const usdClaim=(await pool.query("SELECT line_id FROM pay_generation_claims WHERE transfer_id=$1",[usdNov])).rows[0].line_id as string;
 const usdLate=await b.work("2026-11-21",3600);
 const kwdTransfer=await u.transfer({start:"2027-02-01",end:"2027-02-28"}),kwdLine=randomUUID();
 await u.writer.appendLines(u.actor,kwdTransfer,0,[{id:kwdLine,personId:b.id,storeId:u.store,currencyCode:"KWD",candidateTotal:"5.000",companyTotal:"6.000",note:"synthetic KWD line",calculation:{source:"manual"}}]);
 const usdFinance=new PostgresLateHoursDispositions(pool,u.policy);
 const usdEntry=(await usdFinance.list(u.actor,u.company))!.find(l=>l.rootId===usdLate)!;
 assert.equal(usdEntry.currencyCode,"USD");
 assert.deepEqual(await usdFinance.decide(u.actor,u.company,{rootId:usdLate,version:usdEntry.version,command:randomUUID(),kind:"paid",lineId:kwdLine,amount:"1.000"}),{kind:"refused",code:"invalid_line"});
 await assert.rejects(pool.query("INSERT INTO pay_late_hours_dispositions(command_id,root_id,work_version,claim_line_id,kind,paid_line_id,amount,decided_by) VALUES($1,$2,$3,$4,'paid',$5,'1.000',$6)",
  [randomUUID(),usdLate,usdEntry.version,usdClaim,kwdLine,u.actor]),/paid in KWD/);
 assert.equal(Number((await pool.query("SELECT count(*) FROM pay_late_hours_dispositions WHERE paid_line_id=$1",[kwdLine])).rows[0].count),0);
 const usdDec=randomUUID();await u.writer.create(u.actor,{id:usdDec,companyId:u.company,periodStart:"2026-12-01",periodEnd:"2026-12-31",currencyCode:"USD"});
 assert.deepEqual((await u.preview(usdDec)).blocked.map(x=>x.reason),["late_hours_after_generation"],"still held");
 assert.equal((await usdFinance.decide(u.actor,u.company,{rootId:usdLate,version:usdEntry.version,command:randomUUID(),kind:"waived",reason:"synthetic: paid outside StudentHub"})).kind,"decided");
 assert.deepEqual((await u.preview(usdDec)).blocked,[]);
 // In KWD both ways it goes through.
 const febTransfer=await w.transfer({start:"2027-02-01",end:"2027-02-28"}),kwdOwn=randomUUID();await w.writer.appendLines(w.actor,febTransfer,0,[{id:kwdOwn,personId:a.id,storeId:w.store,currencyCode:"KWD",candidateTotal:"1.000",companyTotal:"2.000",note:"synthetic KWD line",calculation:{source:"manual"}}]);
 assert.deepEqual((await finance.payingLines(w.actor,w.company,[a.id]))!.map(l=>[l.lineId,l.currencyCode]),[[kwdOwn,"KWD"]]);
 const paidCommand=randomUUID();
 assert.equal((await finance.decide(w.actor,w.company,{rootId:late,version:entry.version,command:paidCommand,kind:"paid",lineId:kwdOwn,amount:"1.000"})).kind,"decided");
 assert.deepEqual(((r)=>[r?.amount,r?.currencyCode])(await finance.receipt(w.actor,w.company,paidCommand)),["1.000","KWD"],"the receipt names the currency it was paid in");
 assert.deepEqual(await holds(),[]);
});

test("F2_LOCKED_PG a late hours version is the same whatever the session's time zone, so a decision made under one is settled under another",async()=>{
 const w=await world();
 const a=await w.person({candidate:"1.000",company:"2.000"});await a.work("2026-11-03",3600);
 const nov=await w.transfer();assert.equal((await commitGeneration(w.generation(),w.command(nov,await w.preview(nov)))).kind,"committed");
 const root=await a.work("2026-11-20",3600);
 const jan=await w.transfer({start:"2027-01-01",end:"2027-01-31"}),line=randomUUID();
 await w.writer.appendLines(w.actor,jan,0,[{id:line,personId:a.id,storeId:w.store,currencyCode:"KWD",candidateTotal:"1.000",companyTotal:"2.000",note:"synthetic late hours",calculation:{source:"manual"}}]);
 const zoned=(zone:string)=>new pg.Pool({host:databaseUrl.hostname==="[::1]"?"::1":"127.0.0.1",port:Number(databaseUrl.port||"5432"),user:decodeURIComponent(databaseUrl.username),
  password:decodeURIComponent(databaseUrl.password),database:decodeURIComponent(databaseUrl.pathname.slice(1)),options:`-c TimeZone=${zone}`});
 const [utc,kuwait,pacific]=[zoned("UTC"),zoned("Asia/Kuwait"),zoned("America/Los_Angeles")];
 try{
  const version=async(p:pg.Pool)=>(await p.query<{v:string}>("SELECT pay_late_hours_work_version($1) AS v",[root])).rows[0]!.v;
  // The sessions really differ in how they show a timestamptz; the version doesn't.
  const shown=async(p:pg.Pool)=>(await p.query<{t:string}>("SELECT started_at::text AS t FROM work_sessions WHERE id=$1",[root])).rows[0]!.t;
  assert.notEqual(await shown(utc),await shown(kuwait));
  const versions=[await version(utc),await version(kuwait),await version(pacific)];
  assert.match(versions[0]!,/^lhv1:[0-9a-f]{32}$/u);assert.deepEqual(versions,[versions[0],versions[0],versions[0]]);
  // Finance reviews under UTC and decides under Asia/Kuwait: the decision is current, not stale, and the hold clears.
  const reviewed=(await new PostgresLateHoursDispositions(utc,w.policy).list(w.actor,w.company))!.find(l=>l.rootId===root)!;
  assert.equal(reviewed.version,versions[0]);
  const same={rootId:root,version:reviewed.version,command:randomUUID(),kind:"paid" as const,lineId:line,amount:"1.000"};
  const decided=await new PostgresLateHoursDispositions(kuwait,w.policy).decide(w.actor,w.company,same);
  assert.deepEqual(decided,{kind:"decided",rootId:root,disposition:"paid"});
  // A replay is the same decision only for the claim's own company: Finance that may settle another company too gets a
  // conflict there, never a "decided" whose receipt it can't open. The same replay for the claim's company still is.
  const other=randomUUID();await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Synthetic other company')",[other]);
  const anywhere=new PostgresLateHoursDispositions(utc,async()=>true);
  assert.deepEqual(await anywhere.decide(w.actor,other,same),{kind:"refused",code:"command_conflict"});
  assert.deepEqual(await anywhere.decide(w.actor,w.company,same),{kind:"decided",rootId:root,disposition:"paid"});
  assert.equal((await new PostgresLateHoursDispositions(pacific,w.policy).list(w.actor,w.company))!.some(l=>l.rootId===root),false,"settled under any zone");
 }finally{await Promise.all([utc.end(),kuwait.end(),pacific.end()]);}
});
