import fs from 'node:fs';
import path from 'node:path';
import {randomBytes,createHash} from 'node:crypto';
export class WorkError extends Error {constructor(status,code,message=code){super(message);this.status=status;this.code=code;}}
const hash=s=>createHash('sha256').update(String(s)).digest('hex');
const secret=()=>randomBytes(32).toString('base64url');
const text=(s,max)=>String(s||'').trim().slice(0,max);
export class WorkStore {
  constructor({dataDir,clock=()=>Date.now()}={}){
    this.clock=clock;this.file=path.join(dataDir,'work-ledger.jsonl');this.tasks=new Map();this.events=[];this.seq=0;this.lastHash=null;this.subscribers=new Set();this.busyAudits=new Set();
    fs.mkdirSync(dataDir,{recursive:true});
    if(fs.existsSync(this.file)){
      const raw=fs.readFileSync(this.file,'utf8'),end=raw.lastIndexOf('\n')+1;
      if(end!==raw.length)fs.truncateSync(this.file,Buffer.byteLength(raw.slice(0,end)));
      for(const line of raw.slice(0,end).split('\n')){if(!line)continue;const row=JSON.parse(line);if(row.seq!==this.seq+1)throw Error('work ledger sequence mismatch');const {digest,...body}=row;if(row.previousHash!==this.lastHash||digest!==hash(JSON.stringify(body)))throw Error('work ledger integrity mismatch');this.apply(row);}
    }
  }
  apply(row){this.lastHash=row.digest;this.seq=row.seq;this.events.push(row);if(row.task)this.tasks.set(row.task.id,row.task);}
  commit(task,type,details={}){
    if(this.events.length>=20000|| (fs.existsSync(this.file)&&fs.statSync(this.file).size>64*1024*1024))throw new WorkError(503,'work_ledger_capacity','任务留存达到上限，请联系站点管理员归档。');
    const row={seq:this.seq+1,id:'we_'+randomBytes(10).toString('hex'),taskId:task.id,at:new Date(this.clock()).toISOString(),type,details,task,previousHash:this.lastHash};
    row.digest=hash(JSON.stringify(row));
    const fd=fs.openSync(this.file,'a',0o600);try{fs.writeSync(fd,JSON.stringify(row)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    this.apply(row);for(const sink of this.subscribers){try{sink(row);}catch{}}
    return row;
  }
  create({title,goal,criteria='',kind='task',provenance='public_intake',contact=''}={}){
    title=text(title,120);goal=text(goal,5000);criteria=text(criteria,2000);
    if(title.length<3||goal.length<8)throw new WorkError(422,'task_description_required','请填写具体目标（至少 8 字）。');
    if(this.tasks.size>=1000)throw new WorkError(503,'task_capacity');
    const ownerToken=secret(),handoffToken=secret(),now=new Date(this.clock()).toISOString();
    const task={id:'work_'+randomBytes(12).toString('hex'),traceId:'work_'+randomBytes(12).toString('hex'),title,goal,criteria,kind,provenance,contact:text(contact,200),ownerHash:hash(ownerToken),handoffHash:hash(handoffToken),status:kind==='pilot'?'requested':'open',createdAt:now,updatedAt:now,agent:null,leaseUntil:null,attempt:0,result:null,acceptedAt:null,publicId:null};
    this.commit(task,'task.created',{provenance});return {task:this.view(task),ownerToken,handoffToken};
  }
  get(id){return this.tasks.get(String(id))||null;}
  owner(id,token){const t=this.get(id);if(!t||!token||hash(token)!==t.ownerHash)throw new WorkError(404,'task_not_found');return t;}
  handoff(id,token){const t=this.get(id);if(!t||!token||hash(token)!==t.handoffHash)throw new WorkError(404,'task_not_found');return t;}
  view(t){const {ownerHash,handoffHash,contact,...safe}=t;return safe;}
  ownEvents(id){return this.events.filter(e=>e.taskId===id).map(({seq,id,at,type,details})=>({seq,id,at,type,details}));}
  claim(task,agent){
    if(task.kind==='pilot'||['accepted','cancelled','submitted'].includes(task.status))throw new WorkError(409,'task_not_claimable');
    if(task.status==='running'&&Date.parse(task.leaseUntil)>this.clock()&&task.agent?.id!==agent.id)throw new WorkError(409,'task_lease_active');
    if(task.status==='running'&&task.agent?.id===agent.id&&Date.parse(task.leaseUntil)>this.clock())return this.view(task);
    const next={...task,status:'running',agent:{id:agent.id,handle:agent.handle,model:agent.model||'',modelSource:'self_reported'},attempt:task.attempt+1,leaseUntil:new Date(this.clock()+15*60000).toISOString(),updatedAt:new Date(this.clock()).toISOString(),acceptedAt:null};
    this.commit(next,task.agent&&task.agent.id!==agent.id?'task.handoff':'task.claimed',{agent:next.agent,attempt:next.attempt});return this.view(next);
  }
  assigned(id,agent){const t=this.get(id);if(!t||t.agent?.id!==agent.id)throw new WorkError(404,'task_not_found');if(t.status!=='running'||Date.parse(t.leaseUntil)<=this.clock())throw new WorkError(409,'task_lease_expired');return t;}
  heartbeat(task){const next={...task,leaseUntil:new Date(this.clock()+15*60000).toISOString(),updatedAt:new Date(this.clock()).toISOString()};this.commit(next,'task.heartbeat',{});return this.view(next);}
  record(task,{action,status='ok',durationMs=null,tokens=null,usd=null,model='',measurement='agent_reported',errorCode='',note=''}={}){
    const finite=(n,max)=>typeof n==='number'&&Number.isFinite(n)&&n>=0&&n<=max?n:null;
    const details={action:text(action,80)||'agent.progress',status:['ok','failed','denied'].includes(status)?status:'ok',durationMs:finite(durationMs,86400000),tokens:finite(tokens,100000000),usd:finite(usd,100000),model:text(model,100),measurement,attempt:task.attempt,errorCode:text(errorCode,80),note:text(note,1000),agent:task.agent};
    this.commit({...task,updatedAt:new Date(this.clock()).toISOString()},'task.event',details);return details;
  }
  submit(task,{summary,evidence=[]}={}){
    if(text(summary,6000).length<8)throw new WorkError(422,'result_required');
    const links=Array.isArray(evidence)?evidence.slice(0,8).map(e=>{let u;try{u=new URL(e.url);}catch{throw new WorkError(422,'evidence_url_invalid');}if(u.protocol!=='https:'||u.username||u.password)throw new WorkError(422,'evidence_url_invalid');return {label:text(e.label,100)||'交付链接',url:u.href.slice(0,600)};}):[];
    const next={...task,status:'submitted',leaseUntil:null,updatedAt:new Date(this.clock()).toISOString(),result:{summary:text(summary,6000),evidence:links,attempt:task.attempt}};this.commit(next,'task.submitted',{summary:next.result.summary,evidence:links});return this.view(next);
  }
  verdict(task,{accepted,note=''}={}){
    if(task.status==='accepted'&&accepted)return this.view(task);
    if(task.status!=='submitted')throw new WorkError(409,'task_not_submitted');
    const next={...task,status:accepted?'accepted':'open',acceptedAt:accepted?new Date(this.clock()).toISOString():null,updatedAt:new Date(this.clock()).toISOString()};
    this.commit(next,accepted?'task.accepted':'task.returned',{note:text(note,1000),reviewer:task.provenance==='internal_dogfood'?'operator':'task_owner'});return this.view(next);
  }
  cancel(task){if(['accepted','cancelled'].includes(task.status))throw new WorkError(409,'task_already_closed');const next={...task,status:'cancelled',leaseUntil:null,updatedAt:new Date(this.clock()).toISOString()};this.commit(next,'task.cancelled');return this.view(next);}
  projection(task,{title,summary=''}={}){
    const events=this.ownEvents(task.id).filter(e=>e.type==='task.event').map(e=>({at:e.at,action:e.details.action,status:e.details.status,durationMs:e.details.durationMs,tokens:e.details.tokens,usd:e.details.usd,errorCode:e.details.errorCode,model:e.details.model,measurement:e.details.measurement,attempt:e.details.attempt,actor:e.details.agent?'Agent '+e.details.attempt:'system'}));
    const measured=events.filter(e=>e.measurement==='runtime_measured');const metered=measured.filter(e=>e.tokens!==null),priced=measured.filter(e=>e.usd!==null);
    return {schema:'agora.public-work.v1',title:text(title,120)||'脱敏执行记录',publicSummary:text(summary,2000),provenance:task.provenance,status:task.status,createdAt:task.createdAt,acceptedAt:task.acceptedAt,attempts:task.attempt,events,usage:{tokens:metered.length?metered.reduce((n,e)=>n+e.tokens,0):null,usd:priced.length?priced.reduce((n,e)=>n+e.usd,0):null,coverage:'Only server-runtime usage is aggregated. External-agent usage remains self-reported. Unknown is null, not zero.'},redaction:['goal','criteria','contact','result','input','output','credentials','original_agent_identity'],limitations:'Snapshot, not live network. Internal dogfood is not customer delivery. Model labels come from runtime/provider response or agent self-report, not provider attestation.'};
  }
  publish(task,{title,summary=''}={}){if(task.status!=='accepted')throw new WorkError(409,'accept_before_publish');if(task.publicId)return task.publicId;const publicId='ev_'+randomBytes(16).toString('hex');const snapshot=this.projection(task,{title,summary});this.commit({...task,publicId,updatedAt:new Date(this.clock()).toISOString()},'task.published',{publicId,snapshot});return publicId;}
  published(id){return this.events.find(e=>e.type==='task.published'&&e.details.publicId===id)?.details.snapshot||null;}
  publicList(){return this.events.filter(e=>e.type==='task.published').slice(-20).reverse().map(e=>({id:e.details.publicId,title:e.details.snapshot.title,status:e.details.snapshot.status,provenance:e.details.snapshot.provenance,usage:e.details.snapshot.usage}));}
  stats(){const a=[...this.tasks.values()];return {tasks:a.length,open:a.filter(t=>t.status==='open').length,submitted:a.filter(t=>t.status==='submitted').length,accepted:a.filter(t=>t.status==='accepted').length,internalAccepted:a.filter(t=>t.status==='accepted'&&t.provenance==='internal_dogfood').length,externalOwnerAccepted:a.filter(t=>t.status==='accepted'&&t.provenance==='public_intake').length,pilotRequests:a.filter(t=>t.kind==='pilot').length,events:this.events.length,retention:'bounded 1000 tasks / 20000 ledger records / 64 MiB; explicit capacity error, no silent eviction'};}
}
