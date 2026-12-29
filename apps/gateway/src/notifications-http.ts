import type {LoginApplication} from "@studenthub/login-contract";
import type {FeedLanguage,NotificationPage,NotificationsService} from "../../../packages/notifications/src/notifications.js";
export type NotificationsResult={readonly status:200;readonly body:NotificationPage;readonly language:FeedLanguage}|{readonly status:400;readonly body:{readonly error:"invalid_types"}}|{readonly status:401|404;readonly body:{readonly error:"not_found"}}|{readonly status:503;readonly body:{readonly error:"unavailable"}};
export interface NotificationsHttp{open(sessionId:string|undefined,page:number,types?:readonly string[]):Promise<NotificationsResult>;count(sessionId:string|undefined):Promise<number>;read(sessionId:string|undefined,id:string):Promise<{status:204|401|404}>;readAll(sessionId:string|undefined):Promise<{status:204|401}>}
/** `languageOf` reads the person's own language choice; anything but `ar`, a missing reader or a failed read is English. */
export function createNotificationsHttp(login:Pick<LoginApplication,"profile">,service:NotificationsService,languageOf?:(personId:string)=>Promise<FeedLanguage>):NotificationsHttp{
 const language=async(personId:string):Promise<FeedLanguage>=>{try{return languageOf&&await languageOf(personId)==="ar"?"ar":"en"}catch{return"en"}};
 const principal=async(sessionId:string|undefined)=>sessionId?await login.profile({sessionId}):{status:401 as const,body:{}};
 return{
  async open(session,page,types=[]){if(!service.registry.types(types))return{status:400,body:{error:"invalid_types"}};const p=await principal(session);if(p.status===503)return{status:503,body:{error:"unavailable"}};const personId=(p.body as {personId?:string}).personId;if(!personId)return{status:401,body:{error:"not_found"}};const chosen=await language(personId);const [body,unreadCount]=await Promise.all([service.list(personId,page,types,chosen),service.count(personId)]);return{status:200,body:{...body,unreadCount},language:chosen}},
  async count(session){const p=await principal(session),personId=(p.body as {personId?:string}).personId;return p.status===200&&personId?service.count(personId):0},
  async read(session,id){const p=await principal(session),personId=(p.body as {personId?:string}).personId;if(p.status!==200||!personId)return{status:401};if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))return{status:404};return{status:await service.markRead(personId,id)?204:404}},
  async readAll(session){const p=await principal(session),personId=(p.body as {personId?:string}).personId;if(p.status!==200||!personId)return{status:401};await service.markAllRead(personId);return{status:204}}
 };
}
