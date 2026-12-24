// Bounded OTLP/HTTP export. An event timestamp denotes completion; duration goes backwards.
import { createHash, randomBytes } from 'node:crypto';
export function otelTraceId(id) { return createHash('sha256').update(String(id ?? '')).digest('hex').slice(0, 32); }
const attr = (key, value) => ({ key, value: { stringValue: String(value ?? '') } });
export function eventToOtlpSpan(ev) {
  const end = BigInt(Date.parse(ev?.at ?? '') || Date.now()) * 1000000n;
  const duration = BigInt(Math.round(Math.max(0, Number(ev?.durationMs) || 0) * 1000000));
  const attributes = [attr('agora.trace_id', ev.traceId), attr('agora.source', ev.source), attr('agora.event_type', ev.type), attr('agora.status', ev.status)];
  for (const [k,v] of Object.entries({ 'agent.handle':ev.agent?.handle, 'agent.model':ev.agent?.model, 'agora.action':ev.action, 'agora.tool':ev.tool, 'agora.repo':ev.task?.repo, 'agora.issue':ev.task?.issue, 'agora.error_code':ev.errorCode })) if (v != null) attributes.push(attr(k,v));
  if (ev.tokens) attributes.push({key:'agora.tokens',value:{intValue:String(Math.max(0,Math.round(ev.tokens)))}});
  if (ev.usd) attributes.push({key:'agora.usd',value:{doubleValue:Number(ev.usd)}});
  return { traceId:otelTraceId(ev.traceId), spanId:randomBytes(8).toString('hex'), name:String(ev.tool || ev.action || ev.type || 'event').slice(0,120), kind:1, startTimeUnixNano:String(end-duration), endTimeUnixNano:String(end), attributes, status:['failed','denied'].includes(ev.status)?{code:2,message:String(ev.errorSummary || ev.status)}:{code:0} };
}
export function initOtelExport({runbook=null, endpoint=process.env.AGORA_OTEL_ENDPOINT || '', fetchImpl=globalThis.fetch, flushMs=5000}={}) {
  if (!runbook || !endpoint) return {enabled:false,reason:'OTLP endpoint not configured'};
  const queue=[]; let timer=null, busy=false, stopped=false;
  const stats={sent:0,dropped:0,failures:0,lastError:''};
  const serviceName=process.env.AGORA_OTEL_SERVICE_NAME || 'agora';
  function schedule() { if(!timer&&!busy&&!stopped&&queue.length) { timer=setTimeout(()=>{timer=null;void flush();},flushMs);timer.unref?.(); } }
  const sink=(ev)=>{if(stopped)return;if(queue.length>=600){stats.dropped++;return;}queue.push({ev,tries:0});schedule();};
  runbook.setEventSink(sink);
  async function flush() {
    if(busy||!queue.length||stopped)return;
    if(timer){clearTimeout(timer);timer=null;} busy=true;
    const batch=queue.splice(0,300);
    try {
      const r=await fetchImpl(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({resourceSpans:[{resource:{attributes:[attr('service.name',serviceName)]},scopeSpans:[{scope:{name:'agora.runbook',version:'v4'},spans:batch.map(x=>eventToOtlpSpan(x.ev))}]}]}),signal:AbortSignal.timeout(8000)});
      if(!r.ok)throw Error('OTLP HTTP '+r.status);
      // OTLP may signal partial rejection in an otherwise successful response.
      const ack=await r.json().catch(()=>({}));
      if(Number(ack.partialSuccess?.rejectedSpans)>0)throw Error('OTLP partial rejection');
      stats.sent+=batch.length;stats.lastError='';
    }catch(e){stats.failures++;stats.lastError=String(e.message).slice(0,160);for(const item of batch){if(++item.tries<3&&queue.length<600)queue.push(item);else stats.dropped++;}}
    finally{busy=false;schedule();}
  }
  return {enabled:true,flush,stats:()=>({...stats,queued:queue.length}),stop:()=>{stopped=true;clearTimeout(timer);runbook.removeEventSink?.(sink);}};
}
