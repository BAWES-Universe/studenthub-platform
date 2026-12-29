import assert from"node:assert/strict";import{test}from"node:test";import{createNotificationsHttp}from"../src/notifications-http.js";
test("SHU188_FEED http resolves caller and returns 404 for another opaque item",async()=>{const seen:string[]=[];const http=createNotificationsHttp({async profile(){return{status:200,body:{personId:"owner",role:"self"}}}} as never,{async list(){return{items:[],unreadCount:0,page:1}},async count(){return 0},async markRead(recipient:string,id:string){seen.push(recipient,id);return false},async markAllRead(){}} as never);assert.deepEqual(await http.read("session","0b05b5db-6ff0-4894-bb7d-1957c939e001"),{status:404});assert.deepEqual(seen,["owner","0b05b5db-6ff0-4894-bb7d-1957c939e001"])});
test("SHU188_FEED malformed item ids return not_found without reaching uuid storage",async()=>{let reads=0;const http=createNotificationsHttp({async profile(){return{status:200,body:{personId:"owner",role:"self"}}}} as never,{async markRead(){reads++;return true}} as never);assert.deepEqual(await http.read("session","not-a-uuid"),{status:404});assert.equal(reads,0)});
test("COMMS_FEED_TYPES http refuses an unregistered type before reading and passes a valid filter through",async()=>{const {NOTIFICATION_REGISTRY}=await import("../../../packages/notifications/src/notifications.js");const seen:unknown[]=[];const http=createNotificationsHttp({async profile(){return{status:200,body:{personId:"owner",role:"self"}}}} as never,{registry:NOTIFICATION_REGISTRY,async list(_p:string,page:number,types:readonly string[]){seen.push(types);return{items:[],unreadCount:0,page}},async count(){return 0}} as never);assert.deepEqual(await http.open("session",1,["nope"]),{status:400,body:{error:"invalid_types"}});assert.deepEqual(seen,[]);assert.equal((await http.open("session",1,["staff.message"])).status,200);assert.deepEqual(seen,[["staff.message"]])});
test("COMMS_FEED_ARABIC http reads the person's own language once and passes it to the feed; a failed or missing read is English",async()=>{
 const asked:unknown[]=[];const service={async list(_p:string,_page:number,_types:readonly string[],language:string){asked.push(language);return{items:[],unreadCount:0,page:1}},async count(){return 0},registry:{types:(t:readonly string[])=>t}} as never;
 const login={async profile(){return{status:200,body:{personId:"p1",role:"self"}}}} as never;
 const looked:string[]=[];
 const ar=await createNotificationsHttp(login,service,async(id)=>{looked.push(id);return"ar"}).open("s",1);
 assert.equal(ar.status,200);assert.equal((ar as {language:string}).language,"ar");assert.deepEqual(looked,["p1"],"the reader's own id, once");
 const failed=await createNotificationsHttp(login,service,async()=>{throw new Error("profile store down")}).open("s",1);
 assert.equal((failed as {language:string}).language,"en","an unreadable preference falls back to English");
 const none=await createNotificationsHttp(login,service).open("s",1);
 assert.equal((none as {language:string}).language,"en");
 assert.deepEqual(asked,["ar","en","en"]);
});
