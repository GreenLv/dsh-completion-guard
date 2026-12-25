import {describe,it,expect} from 'vitest'
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import * as bash from '@deepseek-ai/dsh-tool-bash'
import * as pwsh from '@deepseek-ai/dsh-tool-pwsh'
import {createToolResultMessage,createUserMessage} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import {projectSessionCoreV2} from '../src/core-v2/session.js'
import {createCheckpointTool} from '../src/tools/checkpoint.js'
import audit from '../manifests/rc030-rc5-byte-audit.json' with {type:'json'}
// Read the current digest directly from the audited rc.5 registry bytes.
// The 0.2.1 rc.2 row remains a distinct historical drift control.
import historical from '../manifests/rc021-rc2-byte-audit.json' with {type:'json'}
import {createHostAuditSession} from '../src/domain/host-audit-session.js'
import {auditedForegroundRenderers,auditedDefaultWorkdirHost} from '../src/domain/host-resolver.js'
import {deriveProjection,PROTOCOL_V6_NOTICE} from '../src/domain/derive.js'
import {evaluateHostLock,EXPECTED_HOST_PACKAGES} from '../src/domain/host-lock.js'

import { createTestSession } from './helpers/session-factory.js'

const names=['dsh-tool-bash','dsh-tool-pwsh','dsh-shell','dsh-working-directory','dsh-sandbox-policy','dsh-sandbox','dsh-bash-sandbox','dsh-bash-local','dsh-pwsh-local']
const digest=Object.fromEntries(names.map(name=>[name,audit.packages.find(p=>p.name===`@deepseek-ai/${name}`).modules['lib/index.js']]))
function fixture(version=audit.hostVersion){const root=realpathSync(mkdtempSync(join(tmpdir(),'cg-rc022-renderers-'))),deps={},packages={'.':{url:'..',dependencies:deps}}
 for(const name of names){const packageName=`@deepseek-ai/${name}`,id=`${packageName}@${version}`,dir=join(root,'node_modules',packageName);mkdirSync(join(dir,'lib'),{recursive:true});writeFileSync(join(dir,'package.json'),JSON.stringify({name:packageName,version}));writeFileSync(join(dir,'lib/index.js'),'placeholder');deps[packageName]=id;packages[id]={url:`./${packageName}`,dependencies:{}}}
 writeFileSync(join(root,'node_modules','.package-map.json'),JSON.stringify({packages}));return root}
function audited(changed, replacement='0'.repeat(64)){const session=createHostAuditSession();session.fileDigest=path=>{const name=names.find(n=>path.endsWith(join('@deepseek-ai',n,'lib','index.js')));if(!name)throw Error('unexpected digest path');return changed===name?replacement:digest[name]};return session}
function evidence(name,text,attested=true){const host={...evaluateHostLock(EXPECTED_HOST_PACKAGES,{platform:name==='bash'?'posix':'windows',profileKind:'web'}),auditedForegroundRenderers:attested?[name]:[]};const events=[{seq:0,type:'user/message',data:{source:{kind:'context-guard',plugin:'context-guard',form:'notice'},content:[{type:'text',text:PROTOCOL_V6_NOTICE}]}},{seq:1,type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'Run npm test.'}]}},{seq:2,type:'tool/call',data:{callId:'run',name,arguments:'{"command":"npm test","workdir":"/work"}'}},{seq:3,type:'tool/result',data:{message:createToolResultMessage({callId:'run',content:[{type:'text',text}],isError:false})}}];return [...deriveProjection(events,{activation:'always'},{cwd:'/work'},true,host).projection.evidence.values()][0]?.outcome}
async function checkpoint(name,text,attested){const id=SessionId('renderer-proof'),session=createTestSession(id,undefined,{version:4,id,isSeeded:false,createdAt:1,cwd:'/work'});session.append('user/message',createUserMessage({source:{kind:'context-guard',plugin:'context-guard',form:'notice'},content:[{type:'text',text:PROTOCOL_V6_NOTICE}]}),{surfaceOp:'append'});session.append('turn/start',{turn:1});session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'Run npm test in /work.'}]}),{surfaceOp:'append'});session.append('tool/call',{turn:1,step:1,callId:'run',name,arguments:JSON.stringify({command:'npm test',workdir:'/work'})});session.append('tool/result',{turn:1,step:1,message:createToolResultMessage({callId:'run',content:[{type:'text',text}],isError:false})},{surfaceOp:'append'});const events=session.snapshotEvents(),host={...evaluateHostLock(EXPECTED_HOST_PACKAGES,{platform:name==='bash'?'posix':'windows',profileKind:'web'}),auditedForegroundRenderers:attested?[name]:[]},scope={cwd:'/work',sessionHeader:{version:4,id,createdAt:1,seedLength:0,delegationDepth:0}};const projection=deriveProjection(events,{activation:'always'},scope,true,host).projection;projection.durabilityWatermark='confirmed';projection.coreV2=projectSessionCoreV2(events,projection);return createCheckpointTool(()=>projection,()=>{}).execute({bindings:[]},undefined)}
function registeredTool(plugin, shell = {}){let tool;const ctx={shell,shellEnv:{collect:()=>({})},get:()=>undefined,logger:{warn:()=>{}},systemPrompt:{section:()=>{},getSectionOrder:()=>0},tools:{register:value=>{tool=value;return()=>{}}},inject:(names,cb)=>names.includes("execHosts")?undefined:cb({effect:()=>{}})};plugin.apply(ctx,{enableRunInBackground:false});return tool}
function renderer(plugin){const tool=registeredTool(plugin);return value=>tool.output.render({},value)[0].text}

describe('0.3.0-rc.5 renderer and workdir attestation',()=>{
 it.each([['bash',bash],['pwsh',pwsh]])('accepts an omitted %s description only at execution and still checks the terminal result', async (name,plugin) => {
  const requests = []
  const tool = registeredTool(plugin, {
   resolve: request => request,
   execute: request => {
    requests.push(request)
    return { result: () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 1000,
     stdout: { text: 'done', truncated: false }, stderr: { text: '', truncated: false } }) }
   },
  })
  const exec = { signal: new AbortController().signal }
  const args = { command: 'npm test', workdir: '/work' }
  expect(tool.parameters.required).toEqual(['description', 'command'])
  const result = await tool.execute(args, exec)
  expect(result).toMatchObject({ kind: 'foreground', cwd: '/work', exitCode: 0 })
  expect(requests[0]).toMatchObject(args)
  const text = tool.output.render(args, result)[0].text
  expect((await checkpoint(name, text, true)).status).toBe('observed')
  expect((await checkpoint(name, text, false)).status).toBe('incomplete')
  await expect(tool.execute({ ...args, description: ' ' }, exec)).rejects.toThrow(/invalid description/)
  await expect(tool.execute({ ...args, command: ' ' }, exec)).rejects.toThrow(/invalid command/)
  expect(requests).toHaveLength(1)
 })
 it.each(['0.2.2-rc.3','0.2.2-rc.4','0.3.0-rc.2','0.3.0-rc.3','0.3.0-rc.4'])('refuses %s even when all renderer bytes match rc.5',version=>{
  const root=fixture(version)
  try{
   expect(auditedForegroundRenderers(root,root,audited())).toEqual([])
   for(const shell of ['bash','pwsh'])expect(auditedDefaultWorkdirHost(root,root,shell,audited())).toBe(false)
  }finally{rmSync(root,{recursive:true,force:true})}
 })
 it('accepts each registered current byte identity and rejects each drift for its owning lane',()=>{const root=fixture();try{
  expect(auditedForegroundRenderers(root,root,audited())).toEqual(['bash','pwsh'])
  expect(auditedDefaultWorkdirHost(root,root,'bash',audited())).toBe(true);expect(auditedDefaultWorkdirHost(root,root,'pwsh',audited())).toBe(true)
  const bashInputs=['dsh-tool-bash','dsh-shell','dsh-working-directory','dsh-sandbox-policy','dsh-sandbox','dsh-bash-sandbox','dsh-bash-local']
  const pwshInputs=['dsh-tool-pwsh','dsh-shell','dsh-working-directory','dsh-pwsh-local']
  for(const name of names){if(bashInputs.includes(name))expect(auditedDefaultWorkdirHost(root,root,'bash',audited(name)),name).toBe(false);if(pwshInputs.includes(name))expect(auditedDefaultWorkdirHost(root,root,'pwsh',audited(name)),name).toBe(false)}
  // Historical bytes remain archival evidence and cannot impersonate the
  // different bytes audited for the active 0.3.0-rc.5 package identity.
  for(const name of ['dsh-tool-bash','dsh-tool-pwsh','dsh-working-directory','dsh-sandbox-policy','dsh-sandbox']){
   const old=historical.packages.find(p=>p.name===`@deepseek-ai/${name}`).modules['lib/index.js'];expect(old).not.toBe(digest[name])
   if(bashInputs.includes(name))expect(auditedDefaultWorkdirHost(root,root,'bash',audited(name,old)),name).toBe(false)
   if(pwshInputs.includes(name))expect(auditedDefaultWorkdirHost(root,root,'pwsh',audited(name,old)),name).toBe(false)
  }
  expect(auditedForegroundRenderers(root,root,audited('dsh-tool-bash'))).toEqual(['pwsh']);expect(auditedForegroundRenderers(root,root,audited('dsh-tool-pwsh'))).toEqual(['bash']);expect(auditedForegroundRenderers(root,root,audited('dsh-shell'))).toEqual([])
 }finally{rmSync(root,{recursive:true,force:true})}})
 it.each([['bash',bash],['pwsh',pwsh]])('classifies the actual %s published renderer for success and negative outcomes',async(name,plugin)=>{
  const render=renderer(plugin),base={kind:'foreground',cwd:'/work',exitCode:0,signal:null,timedOut:false,aborted:false,timeoutMs:1000,stdout:{text:'done',truncated:false},stderr:{text:'',truncated:false}}
  const success=render(base);expect(evidence(name,success)).toBe('success');expect((await checkpoint(name,success,true)).status).toBe('observed');expect((await checkpoint(name,success,false)).status).toBe('incomplete')
  expect(evidence(name,render({...base,exitCode:7}))).toBe('failure')
  expect(evidence(name,render({...base,signal:'SIGTERM'}))).toBe('failure')
  expect(evidence(name,render({...base,timedOut:true}))).toBe('failure')
  const pending = render({kind:'promoted',cwd:'/work',jobId:'job-1',timeoutMs:1000,output:'done'})
  expect(evidence(name,pending)).toBe('unknown')
  expect((await checkpoint(name,pending,true)).status).toBe('incomplete')
 })
})
