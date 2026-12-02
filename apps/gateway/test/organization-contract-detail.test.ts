import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createSyntheticLoginRig } from "@studenthub/login-contract";
import type { PayContract, PayContractView } from "@studenthub/pay-contracts";
import { createGatewayServer, createLoginApplication } from "../src/index.js";
import { createPayContracts, type PayContractsCreate } from "../src/pay-contracts-http.js";

const ORIGIN="https://studenthub.example.invalid",ORG="org-a",OTHER="org-b",ID="10000000-0000-4000-8000-000000000001",SESSION="a".repeat(43);
const base={id:ID,candidateId:"candidate-secret",companyId:ORG,storeId:"store-secret",startDate:"2026-03-01",currencyId:"kwd",transferCost:"77.777",autoGenerate:false,status:"active",createdAt:"now",updatedAt:"now"} as const;
const contracts:PayContract[]=[
  {...base,terms:{payModel:"hourly",candidateHourlyRate:"candidate-hourly-secret",companyHourlyRate:"20.000"}},
  {...base,id:"20000000-0000-4000-8000-000000000002",endDate:"2026-12-31",status:"inactive",terms:{payModel:"fixed_price",candidateTotal:"candidate-total-secret",companyTotal:"900.000",completionPercentage:40}},
  {...base,id:"30000000-0000-4000-8000-000000000003",terms:{payModel:"monthly_salary",candidateTotal:"candidate-salary-secret",companyTotal:"1200.000",salaryDay:25}},
];
type Options={signedOut?:boolean;denied?:boolean;thrown?:boolean;result503?:boolean;configured?:boolean;web?:boolean;contracts?:readonly PayContract[];view?:PayContractView};
async function fixture(t:TestContext,options:Options={}){
  const rig=createSyntheticLoginRig(createLoginApplication);await rig.sessions.put({id:SESSION,personId:"staff"});
  const calls={access:0,company:0,methods:[] as string[]};
  const store={forCompany(){calls.methods.push("forCompany");throw new Error("write forbidden");},readReceipt:async()=>null,
    readAccess:async(_person:string,orgId:string):Promise<PayContractView|null>=>{calls.access++;if(options.thrown)throw new Error("private stack");return options.denied||orgId!==ORG?null:options.view??"full";},
    isCandidate:async()=>{calls.methods.push("listMine");return false;}};
  const reads={listForCompany:async()=>{calls.company++;return options.contracts??contracts;},listForCandidate:async()=>[]};
  const created=createPayContracts({sessions:rig.sessions,store,contracts:reads});
  const service:PayContractsCreate=options.result503?{...created,listCompany:async()=>({status:503,body:{error:"down"}})}:created;
  const tracked=Object.fromEntries(Object.entries(service).map(([name,fn])=>[name,async(...args:unknown[])=>{calls.methods.push(name);return (fn as (...values:unknown[])=>unknown)(...args);}])) as unknown as PayContractsCreate;
  const login={...rig.app,...(options.configured===false?{}:{payContracts:tracked}),...(options.web===false?{}:{web:{origin:ORIGIN,returnTo:`${ORIGIN}/workspace`}})} as never;
  const server=createGatewayServer(undefined,undefined,undefined,login);await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));t.after(()=>{server.closeAllConnections();server.close();});
  const address=server.address();assert.ok(address&&typeof address!=="string");
  const request=(path:string,init:RequestInit={})=>fetch(`http://127.0.0.1:${address.port}${path}`,{...init,headers:{accept:"text/html",...(options.signedOut?{}:{cookie:`__Host-studenthub_session=${SESSION}`}),...init.headers}});
  return{request,calls};
}

test("ORGCONDET_SHOW detail renders the selected contract and allow-listed JSON",async t=>{
  const unsafe="<b>& unsafe</b>",f=await fixture(t,{contracts:[{...contracts[0]!,startDate:unsafe as PayContract["startDate"]}]});
  const response=await f.request(`/organization/${ORG}/contracts/${ID}`),html=await response.text();
  assert.equal(response.status,200);assert.match(response.headers.get("content-type")!,/^text\/html/);assert.equal(response.headers.get("cache-control"),"no-store");
  assert.ok(html.includes("Active")&&html.includes("Hourly"),"ORGCONDET_SHOW status and pay model text are escaped");
  for(const value of ["&lt;b&gt;&amp; unsafe&lt;/b&gt;","Open-ended","Active","Hourly","20.000 per hour",`href="/organization/${ORG}"`,`href="/organization/${ORG}/contracts"`])assert.ok(html.includes(value),`ORGCONDET_SHOW renders and escapes ${value}`);
  assert.doesNotMatch(html,/<b>|candidate-hourly-secret/);
  const json=await f.request(`/organization/${ORG}/contracts/${ID}`,{headers:{accept:"application/json"}});assert.equal(json.status,200);assert.equal(json.headers.get("content-type"),"application/json");
  assert.deepEqual(await json.json(),{contract:{id:ID,startDate:unsafe,status:"active",terms:{payModel:"hourly",companyHourlyRate:"20.000"}}},"ORGCONDET_SHOW JSON is the explicit company allow-list");
  const unsafeStatus=await fixture(t,{contracts:[{...contracts[0]!,status:"<script>alert(1)</script>" as PayContract["status"]}]});const unsafeHtml=await(await unsafeStatus.request(`/organization/${ORG}/contracts/${ID}`)).text();assert.doesNotMatch(unsafeHtml,/<script>alert\(1\)<\/script>/,"ORGCONDET_SHOW status and pay model text are escaped");
  const second=await fixture(t),fixed=await second.request(`/organization/${ORG}/contracts/${contracts[1]!.id}`);for(const value of ["2026-12-31","Inactive","Fixed price","900.000 (40% complete)"])assert.ok((await fixed.clone().text()).includes(value),`ORGCONDET_SHOW renders ${value}`);
  const company=await fixture(t,{view:"company"}),monthly=await company.request(`/organization/${ORG}/contracts/${contracts[2]!.id}`,{headers:{accept:"application/json"}});assert.deepEqual(await monthly.json(),{contract:{id:contracts[2]!.id,startDate:base.startDate,status:"active",terms:{payModel:"monthly_salary",companyTotal:"1200.000",salaryDay:25}}},"ORGCONDET_SHOW company projection preserves monthly company terms");
  const monthlyHtml=await(await company.request(`/organization/${ORG}/contracts/${contracts[2]!.id}`)).text();for(const value of ["Monthly salary","1200.000 (salary day 25)"])assert.ok(monthlyHtml.includes(value),`ORGCONDET_SHOW renders ${value}`);
  const head=await second.request(`/organization/${ORG}/contracts/${ID}`,{method:"HEAD"});assert.equal(head.status,200);assert.match(head.headers.get("content-type")!,/^text\/html/);assert.equal(head.headers.get("cache-control"),"no-store");assert.equal(await head.text(),"");
});

test("ORGCONDET_READONLY full projections expose no candidate-side field or control",async t=>{
  const f=await fixture(t),html=await(await f.request(`/organization/${ORG}/contracts/${ID}`)).text(),json=await(await f.request(`/organization/${ORG}/contracts/${ID}`,{headers:{accept:"application/json"}})).json() as Record<string,unknown>;
  assert.doesNotMatch(html,/<form|<input|<button|candidate-secret|candidate-hourly-secret|77\.777/,"ORGCONDET_READONLY HTML hides controls and candidate terms");
  assert.deepEqual(Object.keys(json),["contract"]);const contract=json.contract as Record<string,unknown>;assert.deepEqual(Object.keys(contract),["id","startDate","status","terms"],"ORGCONDET_READONLY JSON keys are exactly allow-listed");assert.deepEqual(Object.keys(contract.terms as object),["payModel","companyHourlyRate"],"ORGCONDET_READONLY JSON keys are exactly allow-listed");
  const text=JSON.stringify(json);for(const secret of ["candidate-secret","candidate-hourly-secret","77.777","store-secret"])assert.ok(!text.includes(secret),"ORGCONDET_READONLY candidate and transfer values stay hidden");
  for(const method of ["POST","PUT","DELETE"]){const detail=await f.request(`/organization/${ORG}/contracts/${ID}`,{method}),unknown=await f.request("/not-a-route",{method});assert.equal(detail.status,unknown.status);assert.equal(await detail.text(),await unknown.text());}
});

test("ORGCONDET_INHERITS selects in memory once and hides missing or malformed ids",async t=>{
  const f=await fixture(t),selected=await f.request(`/organization/${ORG}/contracts/${contracts[1]!.id}`),selectedHtml=await selected.text();assert.equal(selected.status,200);assert.match(selectedHtml,/900\.000 \(40% complete\)/,"ORGCONDET_INHERITS selects the requested contract");assert.doesNotMatch(selectedHtml,/20\.000 per hour/);assert.deepEqual(f.calls.methods,["listCompany"],"ORGCONDET_INHERITS only listCompany is called");assert.equal(f.calls.company,1,"ORGCONDET_INHERITS listCompany reads contracts once");
  const list404=await fixture(t,{denied:true}),expected=await(await list404.request(`/organization/${ORG}/contracts`)).text();
  for(const path of [`/organization/${ORG}/contracts/missing`,`/organization/${OTHER}/contracts/${ID}`]){const x=await fixture(t),r=await x.request(path);assert.equal(r.status,404);assert.equal(await r.text(),expected,"ORGCONDET_INHERITS missing details equal the list 404");}
  const malformed=await fixture(t),before=malformed.calls.access,r=await malformed.request(`/organization/${ORG}/contracts/bad%20id`);assert.equal(r.status,404);assert.equal(malformed.calls.access,before,"ORGCONDET_INHERITS malformed ids do not call listCompany");
});

test("ORGCONDET_DENY authentication and query errors equal the list page",async t=>{
  for(const accept of ["text/html","application/json"]){const f=await fixture(t,{signedOut:true}),detail=await f.request(`/organization/${ORG}/contracts/${ID}`,{headers:{accept}}),list=await f.request(`/organization/${ORG}/contracts`,{headers:{accept}});assert.equal(detail.status,401);assert.equal(await detail.text(),await list.text(),"ORGCONDET_DENY signed-out bodies equal the list");}
  const f=await fixture(t),detail=await f.request(`/organization/${ORG}/contracts/${ID}?x=1`),list=await f.request(`/organization/${ORG}/contracts?x=1`);assert.equal(detail.status,400);assert.equal(await detail.text(),await list.text(),"ORGCONDET_DENY query bodies equal the list");
});

test("ORGCONDET_PASSTHROUGH existing and deeper paths retain their handlers",async t=>{
  const f=await fixture(t);for(const path of [`/organization/${ORG}/contracts`,`/pay-contracts/company/${ORG}`,"/pay-contracts/mine",`/organization/${ORG}`,`/organization/${ORG}/stores`,`/organization/${ORG}/contracts/${ID}/x`]){const response=await f.request(path,{headers:{accept:"application/json"}});assert.notEqual(response.headers.get("content-type"),null,`ORGCONDET_PASSTHROUGH ${path} reaches its handler`);}
});

test("ORGCONDET_UNAVAILABLE failures use the list page safe 503",async t=>{
  for(const options of [{thrown:true},{result503:true},{configured:false},{web:false}]){const f=await fixture(t,options),detail=await f.request(`/organization/${ORG}/contracts/${ID}`);assert.equal(detail.status,503,"ORGCONDET_UNAVAILABLE failures are 503");assert.match(await detail.text(),/Contracts are unavailable right now\./);}
  const f=await fixture(t,{thrown:true}),json=await f.request(`/organization/${ORG}/contracts/${ID}`,{headers:{accept:"application/json"}});assert.deepEqual(await json.json(),{error:"safe_write_unavailable"},"ORGCONDET_UNAVAILABLE JSON is safe");
});
