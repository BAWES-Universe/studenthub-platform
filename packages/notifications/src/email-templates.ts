/**
 * Email classes (contract C-2). `required` marks a transactional class: it is always sent and
 * nobody can switch it off. The database class table (`email_classes.transactional`, migration
 * 0354) says the same for every class; a db test compares the two.
 */
import{MORNING_SUMMARY_COUNTERS,MORNING_SUMMARY_HIDDEN_AT_ZERO,MORNING_SUMMARY_KEYS,type MorningSummaryCounts}from"../../reports/src/morning-summary-counters.js";
export const EMAIL_CLASSES=["account.notice","civil_id.result","staff.morning_summary","staff.firing_spike","recruit.invitation","person.birthday","person.civil_id_expired","person.civil_id_expiring","person.bank_details_missing","person.warning"] as const;
export type EmailClass=typeof EMAIL_CLASSES[number];
export interface EmailTemplateParameters {
  readonly "account.notice":{readonly heading:string;readonly message:string};
  readonly "civil_id.result":{readonly decision:"confirmed"}|{readonly decision:"rejected";readonly reason:string};
  readonly "staff.morning_summary":{readonly day:string;readonly counters:MorningSummaryCounts};
  /** One company's month passed its 12-month average (warning) or twice it (danger); counts are placements ended. */
  readonly "staff.firing_spike":{readonly company:string;readonly month:string;readonly level:"warning"|"danger";readonly total:number;readonly twelveMonthTotal:number};
  /** The person was invited to apply for a request's position (legacy `candidate/job-invitation`). */
  readonly "recruit.invitation":{readonly position:string;readonly company:string};
  /** Legacy `birthday`: on the person's birthday. `name` is their first name, or empty when there is none. */
  readonly "person.birthday":{readonly name:string};
  /** Legacy `civil-expired`: a placed person's civil ID expires today. */
  readonly "person.civil_id_expired":{readonly name:string};
  /** Legacy `candidate/civil-id-expiring` (the 15th and 28th): a placed person's civil ID expires within 25 days, or already has. */
  readonly "person.civil_id_expiring":{readonly name:string;readonly expiry:string;readonly status:"expiring"|"expired"};
  /** Legacy `candidate/request-bank-information` (the 15th and 28th): a placed person has no bank details on file. */
  readonly "person.bank_details_missing":{readonly name:string};
  /** Legacy `CandidateWarning::sendWarningEmail`: a staff warning, subject its title and body its message. Queued and sent only for a verified current address. */
  readonly "person.warning":{readonly title:string;readonly message:string};
}
export interface RenderedEmail{readonly subject:string;readonly body:string}
export interface EmailTemplate<C extends EmailClass=EmailClass>{readonly required:boolean;render(parameters:EmailTemplateParameters[C]):RenderedEmail}
const exact=(value:unknown,keys:readonly string[]):value is Record<string,string>=>{if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).sort().join("\0")!==[...keys].sort().join("\0"))return false;return keys.every(key=>typeof (value as Record<string,unknown>)[key]==="string")};
/** Same rule as the staff decision (`civil_id_review_decisions`): 1 to 300 characters, no control characters. */
const reasonOk=(reason:string)=>{const n=[...reason].length;return n>=1&&n<=300&&!/[\u0000-\u001f\u007f-\u009f]/.test(reason)};
function civilIdResult(value:unknown):value is EmailTemplateParameters["civil_id.result"]{
  if(exact(value,["decision"]))return value.decision==="confirmed";
  return exact(value,["decision","reason"])&&value.decision==="rejected"&&reasonOk(value.reason);
}
const realDay=(day:unknown):day is string=>typeof day==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(day)&&new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
/** The day and every counter, each a whole number from 0 up or null ("not available"); nothing else. */
function morningSummary(value:unknown):value is EmailTemplateParameters["staff.morning_summary"]{
  if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).sort().join("\0")!=="counters\0day")return false;
  const{day,counters}=value as{day:unknown;counters:unknown};
  if(!realDay(day)||!counters||typeof counters!=="object"||Array.isArray(counters)||Object.keys(counters).sort().join("\0")!==[...MORNING_SUMMARY_KEYS].sort().join("\0"))return false;
  return Object.values(counters).every(n=>n===null||(Number.isSafeInteger(n)&&(n as number)>=0));
}
const longDay=(day:string)=>new Intl.DateTimeFormat("en-US",{timeZone:"UTC",month:"long",day:"numeric",year:"numeric"}).format(new Date(`${day}T00:00:00Z`));
function renderMorningSummary(p:EmailTemplateParameters["staff.morning_summary"]):RenderedEmail{
  const lines=MORNING_SUMMARY_COUNTERS.filter(c=>!(MORNING_SUMMARY_HIDDEN_AT_ZERO.includes(c.key)&&p.counters[c.key]===0)).map(c=>`${c.label}: ${p.counters[c.key]===null?"not available":p.counters[c.key]}`);
  return{subject:`Morning Report for ${longDay(p.day)}`,body:`Good morning. This is StudentHub on ${longDay(p.day)} (Kuwait time).\n\n${lines.join("\n")}\n\n"Not available" means the data behind that number is not in StudentHub yet. The same numbers, always current, are on the morning summary page in the staff workspace.`};
}
/** The company name (1 to 200 characters, no control characters), a real month, a level and the counts that make it that level. */
/** One line of 1 to 255 characters with no control characters, as a position title or company name is shown. */
const lineOk=(text:string)=>{const n=[...text].length;return n>=1&&n<=255&&!/[\u0000-\u001f\u007f-\u009f]/.test(text)};
const recruitInvitation=(value:unknown):value is EmailTemplateParameters["recruit.invitation"]=>exact(value,["position","company"])&&lineOk(value.position)&&lineOk(value.company);
/** A first name: up to 255 characters, no control characters; empty when the person has none. */
const nameOk=(name:string)=>[...name].length<=255&&!/[\u0000-\u001f\u007f-\u009f]/.test(name);
const personName=(value:unknown):value is {name:string}=>exact(value,["name"])&&nameOk(value.name);
function civilIdExpiring(value:unknown):value is EmailTemplateParameters["person.civil_id_expiring"]{
  return exact(value,["name","expiry","status"])&&nameOk(value.name)&&realDay(value.expiry)&&(value.status==="expiring"||value.status==="expired");
}
/** As person_warnings: a one-line title of 1 to 100 characters, and a message of 1 to 5000 characters where only line breaks and tabs may be control characters. */
const personWarning=(value:unknown):value is EmailTemplateParameters["person.warning"]=>exact(value,["title","message"])
  &&value.title.trim()!==""&&[...value.title].length<=100&&!/[\u0000-\u001f\u007f-\u009f]/.test(value.title)
  &&value.message.trim()!==""&&[...value.message].length<=5000&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value.message);
const dear=(name:string)=>name?`Dear ${name},`:"Hello,";
function firingSpike(value:unknown):value is EmailTemplateParameters["staff.firing_spike"]{
  if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).sort().join("\0")!=="company\0level\0month\0total\0twelveMonthTotal")return false;
  const{company,month,level,total,twelveMonthTotal}=value as Record<string,unknown>;
  if(typeof company!=="string"||[...company].length<1||[...company].length>200||/[\u0000-\u001f\u007f-\u009f]/.test(company))return false;
  if(typeof month!=="string"||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||(level!=="warning"&&level!=="danger"))return false;
  if(!Number.isSafeInteger(total)||!Number.isSafeInteger(twelveMonthTotal)||(total as number)<1||(twelveMonthTotal as number)<(total as number))return false;
  // The level must be the one the counts give: above twice the average is danger, above it is warning.
  const t=(total as number)*12,sum=twelveMonthTotal as number;
  return level===(t>2*sum?"danger":t>sum?"warning":null);
}
const longMonth=(month:string)=>new Intl.DateTimeFormat("en-US",{timeZone:"UTC",month:"long",year:"numeric"}).format(new Date(`${month}-01T00:00:00Z`));
function renderFiringSpike(p:EmailTemplateParameters["staff.firing_spike"]):RenderedEmail{
  const average=Math.round(p.twelveMonthTotal*100/12)/100;
  return{subject:`Firing spike for ${p.company}`,body:`${p.company}: ${p.total} ${p.total===1?"placement":"placements"} ended in ${longMonth(p.month)} so far, ${p.level==="danger"?"more than twice":"more than"} its 12-month average of ${average} a month.\n\nThe hit map in the staff workspace (Statistics, placements ended per company) shows every company's last 12 months. You get one email per company and month.`};
}
export function validateTemplateParameters<C extends EmailClass>(emailClass:C,value:unknown):EmailTemplateParameters[C]{
  if(emailClass==="account.notice"&&exact(value,["heading","message"]))return value as EmailTemplateParameters[C];
  if(emailClass==="civil_id.result"&&civilIdResult(value))return value as EmailTemplateParameters[C];
  if(emailClass==="staff.morning_summary"&&morningSummary(value))return value as EmailTemplateParameters[C];
  if(emailClass==="staff.firing_spike"&&firingSpike(value))return value as EmailTemplateParameters[C];
  if(emailClass==="recruit.invitation"&&recruitInvitation(value))return value as EmailTemplateParameters[C];
  if((emailClass==="person.birthday"||emailClass==="person.civil_id_expired"||emailClass==="person.bank_details_missing")&&personName(value))return value as EmailTemplateParameters[C];
  if(emailClass==="person.civil_id_expiring"&&civilIdExpiring(value))return value as EmailTemplateParameters[C];
  if(emailClass==="person.warning"&&personWarning(value))return value as EmailTemplateParameters[C];
  throw new TypeError("invalid closed email template parameters");
}
export const EMAIL_TEMPLATES:{readonly [C in EmailClass]:EmailTemplate<C>}={
  "account.notice":{required:false,render:p=>({subject:p.heading,body:p.message})},
  "civil_id.result":{required:true,render:p=>p.decision==="confirmed"
    ?{subject:"Your civil ID is confirmed",body:"StudentHub staff checked your civil ID and confirmed it. You do not need to do anything."}
    :{subject:"We could not confirm your civil ID",body:`StudentHub staff checked your civil ID and could not confirm it.\n\nReason: ${p.reason}\n\nUpload new photos of the front and back of your civil ID from your profile, and staff will check it again.`}},
  "staff.morning_summary":{required:false,render:renderMorningSummary},
  "staff.firing_spike":{required:false,render:renderFiringSpike},
  "recruit.invitation":{required:false,render:p=>({subject:"You’re invited to apply for a job opening",body:`You're invited to apply for ${p.position} at ${p.company}.\n\nOpen Invitations in your StudentHub account to accept or decline it.`})},
  "person.birthday":{required:false,render:p=>({subject:"Happy Birthday from StudentHub",body:`Happy Birthday${p.name?`, ${p.name}`:""}!\n\nFrom all of us at StudentHub, we wish you the happiest birthday. New dreams, new hopes, new experiences and new joys, we wish you all the best!`})},
  "person.civil_id_expired":{required:false,render:p=>({subject:"Please update your civil ID",body:`${dear(p.name)}\n\nThe civil ID on file in your StudentHub account expired today. Please add your new civil ID from your profile to keep your account up to date.`})},
  "person.civil_id_expiring":{required:false,render:p=>({subject:"Civil ID is expiring",body:`${dear(p.name)}\n\nThe civil ID on file in your StudentHub account ${p.status==="expired"?"expired on":"expires on"} ${longDay(p.expiry)}. Please add your new civil ID from your profile to keep your account up to date.`})},
  "person.bank_details_missing":{required:false,render:p=>({subject:"Bank information is missing",body:`${dear(p.name)}\n\nYour StudentHub account has no bank details on file. Please add your bank details from your profile so your pay can reach you.`})},
  "person.warning":{required:false,render:p=>({subject:p.title,body:p.message})},
};
