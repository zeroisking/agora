// Durable GitHub task and commit links. JSON snapshot is separate from the primary database.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import express from 'express';
import { verifyAdminToken } from './admin-auth.js';
import { getRunbook } from './runbook.js';
import { getEvalSet } from './eval-set.js';
const index=new Map(), shaIndex=new Map();
let storeFile='', storeReady=false;
function repoName(repo) {
  const r=String(repo??'').trim().toLowerCase();
  if(!/^[a-z0-9][a-z0-9.-]*\/[a-z0-9_.-]+$/.test(r))throw Error('invalid repository');
  return r;
}
function slug(repo) {
  const r=repoName(repo), s=r.replace('/','~');
  return s.length<=30?s:s.slice(0,17)+'~'+createHash('sha256').update(r).digest('hex').slice(0,12);
}
function positive(n){if(!/^\d+$/.test(String(n))||!Number.isSafeInteger(Number(n))||Number(n)<1)throw Error('invalid task number');return Number(n);}
export function taskTraceId(repo,n){return `t_gh-${slug(repo)}-issue-${positive(n)}`;}
export function prTraceId(repo,n){return `t_gh-${slug(repo)}-pr-${positive(n)}`;}
export function ciTraceId(repo,sha){if(!/^[a-f0-9]{40,64}$/i.test(String(sha)))throw Error('invalid commit sha');return `t_gh-${slug(repo)}-ci-${createHash('sha256').update(String(sha).toLowerCase()).digest('hex').slice(0,24)}`;}
function bounded(){while(index.size>800)index.delete(index.keys().next().value);while(shaIndex.size>600)shaIndex.delete(shaIndex.keys().next().value);}
function save(){if(!storeFile)return;bounded();fs.mkdirSync(path.dirname(storeFile),{recursive:true});const tmp=storeFile+'.tmp';fs.writeFileSync(tmp,JSON.stringify({v:1,tasks:[...index],links:[...shaIndex]}),{mode:0o600});fs.renameSync(tmp,storeFile);}
export function initGithubTasks({dataDir,runbook=getRunbook()}={}){
  if(storeReady)return;
  storeFile=path.join(dataDir||process.env.AGORA_DATA_DIR||path.join(process.cwd(),'data'),'github-tasks.json');
  if(fs.existsSync(storeFile)){
    const d=JSON.parse(fs.readFileSync(storeFile,'utf8'));
    for(const [k,v] of d.tasks||[])index.set(k,v);
    for(const [k,v] of d.links||[])shaIndex.set(k,v);
  }else{
    // Recover existing v3/v4 task evidence without inventing missing PR/CI verification.
    for(const ev of runbook.recentEvents?.()||[]){
      if(!ev.action?.startsWith('github.task.'))continue;
      let meta=ev.task;try{meta=meta||JSON.parse(ev.inputSummary||'{}');}catch{continue;}
      if(!meta.repo)continue;
      const old=index.get(ev.traceId)||{};
      index.set(ev.traceId,{...old,...meta,traceId:ev.traceId,phase:ev.action.slice(12),updatedAt:ev.at,title:ev.outputSummary||old.title||'',...(ev.action==='github.task.approved'?{accepted:true}:{}),...(ev.action==='github.task.rejected'?{accepted:false}:{})});
    }
  }
  bounded();storeReady=true;save();
}
export function listGithubTasks(){return [...index.values()].sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0,100);}
function remember(traceId,meta){const entry={...(index.get(traceId)||{}),...meta,traceId,updatedAt:new Date().toISOString()};index.set(traceId,entry);save();return entry;}
export function recordTaskPhase(runbook,{commons,phase,repo,issue,prNumber=null,agent=null,url='',title='',note='',sha='',verified=null,traceId:explicit}={}){
  repo=repoName(repo);
  const existing=[...index.values()].find(t=>t.repo===repo&&Number(t.issue)===Number(issue)&&Number(issue)>0);
  const traceId=explicit||existing?.traceId||(issue?taskTraceId(repo,issue):prTraceId(repo,prNumber));
  const entry=remember(traceId,{repo,issue:issue?positive(issue):0,phase,...(prNumber?{prNumber:positive(prNumber)}:{}),...(title?{title}:{}),...(url?{url}:{}),...(sha?{sha,...(index.get(traceId)?.sha!==sha?{ciChecks:{},ciStatus:'pending',accepted:false}:{})}:{}),...(verified!==null?{prVerified:verified}:{}),...(agent?.handle?{agent:agent.handle}:{})});
  runbook.recordAction({commons,request:{internalAgentId:agent?.id||null,action:`github.task.${phase}`,payload:{repo,issue:entry.issue,url,note},task:{repo,issue:entry.issue,prNumber:entry.prNumber||0,sha:entry.sha||'',url,phase}},status:'ok',outcome:{agent,text:title||note||url},traceId,durationMs:0});
  if(sha)linkSha(traceId,sha,repo);
  return {traceId,entry};
}
export function linkSha(traceId,sha,repo){
  const entry=index.get(traceId);repo=repoName(repo||entry?.repo);sha=String(sha).toLowerCase();
  if(!/^[a-f0-9]{40,64}$/.test(sha))return;
  const key=repo+'|'+sha, ids=new Set(shaIndex.get(key)||[]);ids.add(traceId);shaIndex.set(key,[...ids]);
  if(entry&&entry.sha!==sha){entry.sha=sha;entry.ciChecks={};entry.ciStatus='pending';entry.accepted=false;}
  save();
}
export function tracesForSha(sha,repo){return shaIndex.get(repoName(repo)+'|'+String(sha).toLowerCase())||[];}
export function traceForSha(sha,repo){return tracesForSha(sha,repo)[0]||null;}
export function recordCi(runbook,{commons,traceId=null,repo,sha='',state='',conclusion='',name=''}={}){
  repo=repoName(repo);const status=String(conclusion||state).toLowerCase();
  const failed=['failure','error','timed_out','action_required','cancelled','startup_failure'].includes(status);
  const tid=traceId||ciTraceId(repo,sha), entry=index.get(tid);
  if(entry&&(!entry.sha||entry.sha===sha)){
    const checks={...(entry.ciChecks||{}),[name||'default']:status};
    const vals=Object.values(checks);remember(tid,{ciChecks:checks,ciStatus:vals.some(v=>['failure','error','timed_out','action_required','cancelled','startup_failure'].includes(v))?'failure':vals.every(v=>['success','neutral','skipped'].includes(v))?'success':'pending'});
  }
  runbook.recordAction({commons,request:{action:'github.task.ci',payload:{repo,sha,state:status,name},task:{repo,issue:entry?.issue||0,sha,state:status,name}},status:failed?'failed':'ok',outcome:{text:`CI ${status} ${name}`},traceId:tid,durationMs:0});
  if(failed)getEvalSet().createCase({source:'ci_failed',traceId:tid,repo,issue:entry?.issue||0,errorSummary:`CI ${status} ${name}`,agentHandle:entry?.agent||''});
}
export async function verifyPullRequest({repo,number,fetchImpl=globalThis.fetch}={}){
  try{
    repo=repoName(repo);number=positive(number);
    const headers={Accept:'application/vnd.github+json','User-Agent':'agora-runbook'};
    if(process.env.AGORA_GITHUB_TOKEN)headers.Authorization=`Bearer ${process.env.AGORA_GITHUB_TOKEN}`;
    const [owner,project]=repo.split('/');
    const r=await fetchImpl(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(project)}/pulls/${number}`,{headers,signal:AbortSignal.timeout(8000)});
    if(!r.ok)return {verified:false,reason:'github_http_'+r.status};
    const pr=await r.json();
    if(Number(pr.number)!==number||String(pr.base?.repo?.full_name||'').toLowerCase()!==repo)return {verified:false,reason:'pr_mismatch'};
    return {verified:true,state:pr.state,merged:Boolean(pr.merged),url:pr.html_url,sha:pr.head?.sha};
  }catch(e){return {verified:false,reason:String(e.message).slice(0,100)};}
}
export function createGithubTasksRouter({commons=null,config={}}={}){
  initGithubTasks({dataDir:config.dataDir});
  const router=express.Router(),runbook=getRunbook();
  router.use((req,res,next)=>{const token=String(req.headers.authorization||'').replace(/^Bearer /,'')||String(req.headers['x-admin-token']||'');const session=verifyAdminToken(token);if(!session)return res.status(401).json({error:'admin_token_required'});if(session.role==='moderator')return res.status(403).json({error:'admin_role_required'});next();});
  router.get('/',(_req,res)=>res.json({ok:true,tasks:listGithubTasks(),durable:true}));
  for(const verdict of ['approve','reject'])router.post('/:traceId/'+verdict,(req,res,next)=>{
    try{
      const id=String(req.params.traceId),entry=index.get(id);if(!entry)return res.status(404).json({error:'task_not_found'});
      if(verdict==='approve'&&(!entry.prVerified||entry.ciStatus!=='success'))return res.status(409).json({error:'task_not_ready',message:'需要已验证的 PR 和当前提交通过 CI，才能验收。'});
      const accepted=verdict==='approve',at=new Date().toISOString(),note=String(req.body?.note||'').slice(0,300);
      const changed=entry.accepted!==accepted||!entry.acceptedAt;
      if(changed){
        remember(id,{accepted,acceptedAt:at,phase:accepted?'approved':'rejected'});
        runbook.recordAction({commons,request:{action:accepted?'github.task.approved':'github.task.rejected',payload:{note},task:{repo:entry.repo,issue:entry.issue,sha:entry.sha||''}},status:accepted?'ok':'denied',outcome:{text:note|| (accepted?'人工验收通过':'人工验收拒绝')},traceId:id,durationMs:0});
        runbook.flush();
        if(!accepted)getEvalSet().createCase({source:'task_rejected',traceId:id,repo:entry.repo,issue:entry.issue,errorSummary:note,agentHandle:entry.agent||''});
      }
      res.json({ok:true,traceId:id,accepted,acceptedAt:entry.acceptedAt||at,duplicate:!changed});
    }catch(e){next(e);}
  });
  return router;
}
