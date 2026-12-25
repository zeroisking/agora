import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
// Explicitly reviewed immutable projection; never read arbitrary traces on a public request.
export function createPublicExampleRouter({publicDir}) {
  const router=express.Router();
  router.get('/first-failure',(_req,res)=>{
    const file=path.join(publicDir,'examples','first-failure.json');
    if(!fs.existsSync(file))return res.status(404).json({error:'example_not_published'});
    const sample=JSON.parse(fs.readFileSync(file,'utf8'));
    res.set('Cache-Control','public, max-age=300');res.json(sample);
  });
  router.get('/first-failure/export',(req,res)=>{
    const sample=JSON.parse(fs.readFileSync(path.join(publicDir,'examples','first-failure.json'),'utf8'));
    if(req.query.format==='csv'){
      const cell=x=>'"'+String(x??'').replace(/"/g,'""')+'"';
      const rows=[['time','actor','action','status','errorCode','durationMs','tokens','usd'],...sample.events.map(e=>[e.at,e.actor,e.action,e.status,e.errorCode,e.durationMs,'not_collected','not_collected'])];
      return res.type('text/csv').attachment('agora-first-failure.csv').send(rows.map(r=>r.map(cell).join(',')).join('\n'));
    }
    res.attachment('agora-first-failure.json').json(sample);
  });return router;
}
