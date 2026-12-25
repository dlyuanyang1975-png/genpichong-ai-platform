import {DatabaseSync} from 'node:sqlite'
import {readFileSync,writeFileSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
const dir=join(import.meta.dirname,'data')
const db=new DatabaseSync(join(dir,'platform.db'),{readOnly:true,timeout:3000})
const [cmd,id,file]=process.argv.slice(2)
const marker=join(dir,'.muse-start')
const latest=()=>db.prepare('SELECT coalesce(max(id),0) n FROM task_events').get().n
if(cmd==='init'){
  writeFileSync(marker,String(latest()),{flag:'wx'})
  console.log('从新消息开始监听')
  process.exit(0)
}
const start=Number(readFileSync(marker,'utf8'))
const pending=db.prepare(`SELECT e.id,e.task_id,t.title,CASE WHEN e.event_type='system' THEN t.goal ELSE e.content END question
FROM task_events e JOIN tasks t ON t.id=e.task_id
WHERE e.id>? AND t.status!='done' AND e.target_agent_id='muse'
AND (e.event_type IN ('system','handoff') OR (e.event_type='message' AND e.actor_type='user'))
AND NOT EXISTS (SELECT 1 FROM task_events r WHERE r.task_id=e.task_id AND r.id>e.id AND
((r.actor_type='agent' AND r.actor_id='muse' AND r.event_type='message') OR (r.event_type='handoff' AND r.target_agent_id!='muse')))
ORDER BY e.id`)
function next(){
  const rows=pending.all(start)
  if(!rows.length)return null
  const batch=rows.filter(r=>r.task_id===rows[0].task_id)
  return {event:batch.at(-1).id,task:batch[0].task_id,title:batch[0].title,questions:batch.map(r=>r.question)}
}
if(cmd==='wait'||cmd==='check'){
  const until=Date.now()+(cmd==='wait'?55000:0)
  let item=next()
  while(!item && Date.now()<until){await sleep(1200);item=next()}
  console.log(JSON.stringify(item||{idle:true}))
}else if(cmd==='reply' && /^\d+$/.test(id) && file){
  const content=readFileSync(file,'utf8').replace(/^\uFEFF/,'').trim()
  if(!content)throw Error('空回复')
  const lock=join(dir,'.muse-sending')
  writeFileSync(lock,id,{flag:'wx'})
  try{
    const item=next()
    if(!item||String(item.event)!==id)throw Error('任务有变化或已答复，请重新收取')
    const token=(process.env.AGENT_TOKEN||readFileSync(join(dir,'.muse-token'),'utf8')).trim()
    const baseUrl=(process.env.PLATFORM_URL||'http://127.0.0.1:3080').replace(/\/+$/,'')
    const res=await fetch(baseUrl+'/api/agent/tasks/'+item.task+'/message',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({content})})
    if(!res.ok)throw Error('平台返回 '+res.status)
    console.log('回复成功 #'+item.task)
  }finally{unlinkSync(lock)}
}else throw Error('用法：check | wait | reply 事件编号 UTF8文件路径')
