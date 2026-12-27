import { hostNodeConditions } from './host-node-conditions.js'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync, linkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { MAX_PROBE_EDGES, MAX_PROBE_PACKAGES, probeArchiveKey, probeInstanceId, probePackageName, type HostProbeGraph } from './host-probe-graph.js'

export const HOST_CONTRACT_SCHEMA: 'guard-host-contract/v2' = 'guard-host-contract/v2'
export const HOST_CONTRACT_CONSUMERS = ['@deepseek-ai/cordis', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-data', '@deepseek-ai/dsh-session-data-persisted', '@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-agent-loop', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-commands', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session-persistence', '@deepseek-ai/dsh-session-persistence-jsonl', '@deepseek-ai/dsh-session-projection', '@deepseek-ai/dsh-goal', '@deepseek-ai/dsh-tool-goal'] as const
export interface ProbeArchive { name: string; version?: string; integrity?: string; files: Record<string, Buffer> }
export interface HostContractProbeResult { schema: typeof HOST_CONTRACT_SCHEMA; checks: string[]; failures: string[] }
/** The trusted driver is isolated from downloaded code. No host app, provider,
 * install script, user profile or credential is present in this process. */
const DRIVER = String.raw`
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncBuiltinESMExports, createRequire } from 'node:module';
import dgram from 'node:dgram'; import http2 from 'node:http2';
import net from 'node:net'; import tls from 'node:tls'; import http from 'node:http'; import https from 'node:https'; import dns from 'node:dns';
const dnsPrototypes=[dns.Resolver.prototype,dns.promises.Resolver.prototype];
const deny=()=>{throw new Error('host_contract_probe_network_denied')};
for(const [module,keys] of [[net,['connect','createConnection','createServer']],[tls,['connect','createServer']],[http,['request','get','createServer']],[https,['request','get','createServer']],[dns,['lookup','resolve']]])for(const key of keys)module[key]=deny;
for(const key of Object.keys(dns.promises))if(typeof dns.promises[key]==='function')dns.promises[key]=deny;
net.Socket.prototype.connect=deny;net.Server.prototype.listen=deny;dgram.createSocket=deny;http2.connect=deny;
for(const prototype of dnsPrototypes)for(const key of Object.getOwnPropertyNames(prototype))if(key!=='constructor'&&typeof prototype[key]==='function'&&/^(resolve|reverse)/.test(key))prototype[key]=deny;
globalThis.fetch=deny; globalThis.WebSocket=undefined; syncBuiltinESMExports();
const spec=JSON.parse(readFileSync(join(process.cwd(),'probe.json'),'utf8'));
const checks=[],failures=[];const check=(id,value)=>{if(!value)throw new Error(id);checks.push(id)};
const require=createRequire(import.meta.url);
const load=(name)=>spec.lane==='require'?Promise.resolve(require(name)):import(name);
for(const name of spec.targets){try{const required=realpathSync(require.resolve(name)),imported=realpathSync(fileURLToPath(import.meta.resolve(name)));check('loading.dual_route:'+name,required===imported)}catch{failures.push('host_contract_entry_incompatible:'+name)}}
if(spec.lane==='resolve')checks.push('loading.require.behavior_unavailable');else checks.push('loading.'+spec.lane+'.behavior');

const sessionPackages=['@deepseek-ai/dsh-session','@deepseek-ai/dsh-session-data','@deepseek-ai/dsh-session-data-persisted','@deepseek-ai/dsh-session-store'];
const setupToolPrompt=async ctx=>{
 const {SystemPrompt}=await load('@deepseek-ai/dsh-system-prompt');
 // The SDK config schema builds its own live values on both host generations.
 new SystemPrompt(ctx,SystemPrompt.Config({includeHarnessIdentity:false,includeRuntimeContext:false}));
};
const exerciseSession=async()=>{
 const session=await load('@deepseek-ai/dsh-session');
 const cordis=await load('@deepseek-ai/cordis');
 const data=await load('@deepseek-ai/dsh-session-data'),store=await load('@deepseek-ai/dsh-session-store');
 check('session.api',session.SESSION_FORMAT_VERSION===4&&typeof session.SessionId==='function'&&typeof session.buildSessionHeader==='function'&&typeof session.checkSessionLog==='function'&&typeof session.buildForkSeed==='function'&&typeof session.interruptedTurnClosers==='function'&&typeof session.validateSessionEventData==='function'&&typeof session.adoptSessionEvent==='function'&&typeof session.snapshotSessionEvent==='function'&&typeof session.SessionForkError==='function'&&((typeof store.Session?.fromData==='function'&&typeof store.SessionStore?.prototype.flush==='function'&&typeof data.ArraySessionData==='function'&&typeof data.SessionDataService==='function')));
 const open=[{type:'turn/start',seq:0,time:1,data:{turn:1}},{type:'step/start',seq:1,time:1,data:{turn:1,step:1}},{type:'assistant/message',seq:2,time:1,data:{turn:1,step:1,message:{content:[{type:'tool-call',id:'effect',name:'effect_probe',arguments:{}}]}}},{type:'tool/call',seq:3,time:1,data:{turn:1,step:1,callId:'effect'}}];
 for(const [label,events]of[['restore',session.interruptedTurnClosers(open)],['fork',session.buildForkSeed(open,3)]]){
  const result=events.find(e=>e.type==='tool/result');
  check('session.'+label+'_unknown',result?.data?.message?.isError===true&&result?.data?.error?.name==='ToolOutcomeUnknownError'&&result?.data?.message?.content?.some(c=>typeof c.text==='string'&&c.text.length>0));
  check('session.'+label+'_balanced',events.some(e=>e.type==='step/end')&&events.some(e=>e.type==='turn/end'));
  if(label==='fork')check('session.fork_prefix',open.every((e,i)=>JSON.stringify(events[i])===JSON.stringify(e)));
  check('session.'+label+'_contiguous',events.every((e,i)=>e.seq===(label==='fork'?0:open.length)+i));
 }
 const ctx=new cordis.Context();
 class ProbeSessionDataService extends data.SessionDataService {
  async createData(header,options){return new data.ArraySessionData(session.checkSessionLog(header.id,header,options.seed,options.inheritedEventCount,'snapshot'),this)}
  async open(){throw new Error('probe_session_data_open_unavailable')}
 }
 const dataService=new ProbeSessionDataService(ctx);
 const sessionStore=new store.SessionStore(ctx);
 const liveData=await dataService.create('contract-live',{cwd:process.cwd()});
 const live=sessionStore.prepare(liveData,{mode:'create'});
 sessionStore.enter(live);sessionStore.announce(live);
 check('session.flush_empty',await sessionStore.flush(live)===false);
 let delivery;const offEvent=ctx.on('session/event',(s,e)=>{delivery={s,e,committed:s.eventAt(e.seq)}});
 live.append('user/message',{id:'live-message',role:'user',source:{kind:'user'},content:[{type:'text',text:'live'}]},{surfaceOp:'append'});
 check('session.event_delivery',delivery?.s===live&&delivery?.e===delivery?.committed&&delivery.e.seq===0&&Object.isFrozen(delivery.e));
 offEvent();
 let flushed=false;const off=ctx.on('session/flush',async()=>{await Promise.resolve();flushed=true});
 check('session.flush_awaited',await sessionStore.flush(live)===true&&flushed);off();
 const offFail=ctx.on('session/flush',()=>{throw new Error('fixture_flush_failure')});
 let failed=false;try{await sessionStore.flush(live)}catch{failed=true}
 check('session.flush_failure',failed);offFail();
 const header={version:4,isSeeded:false,id:'contract-session',createdAt:1,cwd:'/probe'};
 const make=(id,hdr,seed,inherited,mode)=>{const log=session.checkSessionLog(id,hdr,seed,inherited,'snapshot');const logData=new data.ArraySessionData(log,dataService);return store.Session.fromData(logData,{mode})};
 const detached=make('contract-session',header,undefined,undefined,'create');
 check('session.empty',detached.seq===0&&Array.isArray(detached.snapshotEvents())&&detached.snapshotEvents().length===0);
 const payload={id:'contract-message',role:'user',source:{kind:'context-guard',plugin:'context-guard',form:'notice'},content:[{type:'text',text:'probe'}]};
 detached.append('user/message',payload,{surfaceOp:'append'});
 const first=detached.snapshotEvents();
 check('session.envelope',first.length===1&&first[0].seq===0&&first[0].type==='user/message'&&detached.eventAt(0)===first[0]);
 check('session.immutable',Object.isFrozen(first)&&Object.isFrozen(first[0])&&Object.isFrozen(first[0].data));
 payload.content[0].text='changed';
 detached.append('user/message',{...payload,id:'contract-message-2',content:[{type:'text',text:'second'}]},{surfaceOp:'append'});
 check('session.stable',first.length===1&&first[0].data.content[0].text==='probe'&&detached.snapshotEvents().length===2&&detached.snapshotEvents()[1].seq===1);
 const seed=JSON.parse(JSON.stringify(first));
 const seeded=make('contract-seeded',{version:4,isSeeded:false,id:'contract-seeded',createdAt:1,cwd:'/probe'},seed,undefined,'create');
 check('session.seed_immutable',Object.isFrozen(seeded.eventAt(0))&&Object.isFrozen(seeded.eventAt(0).data));
 seed[0].data.content[0].text='mutated';
 check('session.seed_detached',seeded.eventAt(0).data.content[0].text==='probe');
 const restored=make('contract-session',header,first,0,'restore');
 check('session.restore_preserved',restored.seq===2&&restored.eventAt(1).type==='session/end-seed'&&restored.eventAt(0).data.content[0].text==='probe');
 let refused=false;try{make('contract-session',header,[{...first[0],seq:2}],0,'restore')}catch{refused=true}
 check('session.restore_gap',refused);
};
const exerciseSessionData=async()=>{
 const session=await load('@deepseek-ai/dsh-session');
 const data=await load('@deepseek-ai/dsh-session-data');
 const cordis=await load('@deepseek-ai/cordis');
 class ProbeDataService extends data.SessionDataService {
  async createData(header,options){return new data.ArraySessionData(session.checkSessionLog(header.id,header,options.seed,options.inheritedEventCount,'snapshot'),this)}
  async open(){throw new Error('probe_session_data_open_unavailable')}
 }
 const ctx=new cordis.Context();
 const service=new ProbeDataService(ctx);
 const created=await service.create('contract-data',{cwd:process.cwd()});
 check('session_data.created',created.header.version===4&&created.header.id==='contract-data'&&created.seq===0&&created.writable===true&&Object.isFrozen(created.snapshotEvents()));
 const view=created.readonlyView();
 check('session_data.readonly_view',view.header.id==='contract-data'&&view.seq===0);
 const header={version:4,isSeeded:false,id:'contract-data-seed',createdAt:1,cwd:'/probe'};
 const log=session.checkSessionLog('contract-data-seed',header,undefined,undefined,'snapshot');
 const array=new data.ArraySessionData(log,service);
 check('session_data.array',array.seq===0&&array.writable===true&&Object.isFrozen(array.snapshotEvents()));
 await created.close();
};
const exerciseSessionDataPersisted=async(mod)=>{
 const session=await load('@deepseek-ai/dsh-session');
 const store=await load('@deepseek-ai/dsh-session-store');
 const cordis=await load('@deepseek-ai/cordis');
 const records=new Map();
 const makeHandle=(record,access)=>{let closed=false;return{
  id:record.header.id,header:record.header,inheritedEventCount:record.inheritedEventCount,access,
  async read(offset=0,length=Infinity){if(closed)throw new Error('probe_handle_closed');return{events:record.events.slice(offset,offset+length),eventState:'shared-frozen'}},
  async append(events){if(closed||access!=='write')throw new Error('probe_read_only');for(const e of events){if(e.seq!==record.events.length)throw new Error('probe_noncontiguous');record.events.push(e)}},
  async flush(){},async close(){closed=true}
 }};
 const ctx=new cordis.Context();
 await ctx.plugin(mod.default??mod.PersistedSessionDataService);
 ctx.provide('sessionPersistence',{
  async create(header,options={}){if(records.has(header.id))throw new Error('probe_exists');const events=options.parentSource?options.parentSource.events.slice():[];const record={header,inheritedEventCount:options.inheritedEventCount??0,events};records.set(header.id,record);return makeHandle(record,'write')},
  async open(id,access){const record=records.get(id);if(!record)throw new Error('probe_not_found');return makeHandle(record,access)},
  async flush(){},async stat(){return undefined},async list(){return []}
 });
 const data=await ctx.sessionData.create('contract-persisted',{cwd:process.cwd()});
 check('session_data_persisted.created',data.header.version===4&&data.header.id==='contract-persisted'&&data.seq===0);
 const sess=store.Session.fromData(data,{mode:'create'});
 sess.append('user/message',{id:'persisted-message',role:'user',source:{kind:'user'},content:[{type:'text',text:'persisted'}]},{surfaceOp:'append'});
 await data.flush();
 const record=records.get('contract-persisted');
 check('session_data_persisted.flush',!!record&&record.events.length===1&&record.events[0].type==='user/message'&&record.events[0].data.content[0].text==='persisted');
 const reader=await ctx.sessionData.open('contract-persisted',{mode:'read'});
 check('session_data_persisted.read',reader.seq===1&&reader.snapshotEvents()[0].type==='user/message');
 await data.close();
};

for(const name of spec.lane==='resolve'?[]:spec.targets){let behavior=false;try{
 // Registry- and patch-specific semantics cannot be inferred from an apply
 // export alone. Changed program bytes require an explicit adapter review.
 if(name==='@deepseek-ai/dsh-tool-registry-ptc'||name==='@deepseek-ai/dsh-fs-patch')throw new Error('host_contract_review_required');
 const m=await load(name);
 const roles={
  '@deepseek-ai/cordis':['Context'],
  '@deepseek-ai/dsh-session':[],
  '@deepseek-ai/dsh-session-data':['ArraySessionData','ReadonlyArraySessionData','SessionDataService','buildForkCreation','appendInheritedSeedMarker'],
  '@deepseek-ai/dsh-session-data-persisted':['PersistedSessionDataService'],
  '@deepseek-ai/dsh-session-store':['Session','SessionStore','SessionPreparation','foldSurface','validateSessionLog'],
  '@deepseek-ai/dsh-agent':['AgentRegistry'],
  '@deepseek-ai/dsh-agent-loop':['AgentLoop'],
  '@deepseek-ai/dsh-tools':['ToolRuntime','defineTool','validateArgs','validateJsonSchemaValue'],
  '@deepseek-ai/dsh-tool-registry-native':['NativeToolRegistry','apply'],
  '@deepseek-ai/dsh-commands':['CommandRuntime'],
  '@deepseek-ai/dsh-llm':['createUserMessage','createToolResultMessage'],
  '@deepseek-ai/dsh-session-persistence':['SessionPersistence','validateStoredEvents'],
  '@deepseek-ai/dsh-session-persistence-jsonl':['apply'],
  '@deepseek-ai/dsh-session-projection':['SessionProjectionRegistry'],
  '@deepseek-ai/dsh-goal':['GoalService','decodeGoalChange'],
  '@deepseek-ai/dsh-tool-goal':['apply'],
 };
 const methods={
  '@deepseek-ai/dsh-session-data':{SessionDataService:['create','register','getState','getStates'],ArraySessionData:['append','snapshotEvents','eventAt','readEvents']},
  '@deepseek-ai/dsh-session-data-persisted':{PersistedSessionDataService:['create','open','getStatesFromCache']},
  '@deepseek-ai/dsh-session-store':{Session:['append','snapshotEvents','eventAt','readEvents','ownEvents','readonlyView'],SessionStore:['prepare','enter','announce','flush','get','list']},
  '@deepseek-ai/dsh-agent':{AgentRegistry:['create','resume','createFromData','enter','announce','setFactory','get','list']},
  '@deepseek-ai/dsh-tools':{ToolRuntime:['register','guard','setRoot','execute','checkGuards']},
  '@deepseek-ai/dsh-tool-registry-native':{NativeToolRegistry:['register','include','get','getAll']},
  '@deepseek-ai/dsh-commands':{CommandRuntime:['register']},
 };
 if(sessionPackages.includes(name)){
  if(name==='@deepseek-ai/dsh-session'){await exerciseSession();continue}
  const required=roles[name];check(name+'.api',required?required.every(k=>typeof m[k]==='function'):typeof m.apply==='function'||typeof m.default==='function');
  for(const [cls,names]of Object.entries(methods[name]??{}))for(const method of names)check(name+'.'+method,typeof m[cls].prototype[method]==='function');
  if(name==='@deepseek-ai/dsh-session-data')await exerciseSessionData();
  else if(name==='@deepseek-ai/dsh-session-data-persisted')await exerciseSessionDataPersisted(m);
  else await exerciseSession();
 }else{
  const required=roles[name];check(name+'.api',required?required.every(k=>typeof m[k]==='function'):typeof m.apply==='function'||typeof m.default==='function');
  for(const [cls,names]of Object.entries(methods[name]??{}))for(const method of names)check(name+'.'+method,typeof m[cls].prototype[method]==='function');
  behavior=true;
  if(name==='@deepseek-ai/dsh-agent-loop'){
   const cordis=await load('@deepseek-ai/cordis'),agents=await load('@deepseek-ai/dsh-agent'),sessions=await load('@deepseek-ai/dsh-session'),store=await load('@deepseek-ai/dsh-session-store'),persisted=await load('@deepseek-ai/dsh-session-data-persisted'),projection=await load('@deepseek-ai/dsh-session-projection'),prompt=await load('@deepseek-ai/dsh-system-prompt'),tools=await load('@deepseek-ai/dsh-tools'),nativeReg=await load('@deepseek-ai/dsh-tool-registry-native'),llm=await load('@deepseek-ai/dsh-llm');
   const logs=new Map();let effects=0;
   const makeHandle=(record,access)=>{let closed=false;return{
    id:record.header.id,header:record.header,inheritedEventCount:record.inheritedEventCount,access,
    async read(offset=0,length=Infinity){if(closed)throw new Error('fixture_handle_closed');return{events:record.events.slice(offset,offset+length),eventState:'shared-frozen'}},
    async append(events){if(closed||access!=='write')throw new Error('fixture_read_only');for(const e of events){if(e.seq!==record.events.length)throw new Error('fixture_noncontiguous');record.events.push(e)}},
    async flush(){},async close(){closed=true}
   }};
   const persistence={
    async create(header,options={}){if(logs.has(header.id))throw new Error('fixture_exists');const events=options.parentSource?options.parentSource.events.slice():[];const record={header,inheritedEventCount:options.inheritedEventCount??0,events};logs.set(header.id,record);return makeHandle(record,'write')},
    async open(id,access){const record=logs.get(id);if(!record)throw new Error('fixture_not_found');return makeHandle(record,access)},
    async flush(){},async stat(){return undefined},async list(){return []}
   };
   const compose=async(producer=false)=>{
    const ctx=new cordis.Context();
    await ctx.plugin(projection.SessionProjectionRegistry);
    await ctx.plugin(persisted.default??persisted.PersistedSessionDataService);
    ctx.provide('sessionPersistence',persistence);
    await ctx.plugin(store.SessionStore);
    await ctx.plugin(agents.AgentRegistry);
    await ctx.plugin(prompt.SystemPrompt,{includeHarnessIdentity:false,includeRuntimeContext:false,personaPrefix:'',personaSuffix:''});
    await ctx.plugin(tools.ToolRuntime,{});
    await ctx.plugin(nativeReg);
    ctx.on('session/event',(session,event)=>{const record=logs.get(session.id);if(record){if(event.seq<record.events.length)return;if(event.seq!==record.events.length)throw new Error('fixture_noncontiguous');record.events.push(event)}});
    ctx.on('session/flush',async()=>{});
    let streams=0;
    ctx.provide('llm',{prepareCall:async(config)=>({config,retryPolicy:{maxAttempts:1},stream:()=>{if(!producer||++streams!==1)throw new Error('fixture_no_model');return(async function*(){yield{type:'text-delta',index:0,text:'probe'};yield{type:'tool-call-delta',index:1,id:'loop-effect',name:'loop_effect',argumentsDelta:'{}'};yield{type:'block-end',index:1,block:{type:'tool-call',id:'loop-effect',name:'loop_effect',arguments:'{}'}};yield{type:'finish',reason:'tool_calls'}})()}})});
    ctx.tools.register(tools.defineTool({name:'loop_effect',description:'bounded fixture effect',parameters:{},output:{schema:{type:'object',properties:{status:{type:'string',required:true}},additionalProperties:false},render:()=>[{type:'text',text:'ok'}]},execute:async()=>{effects++;return new Promise(()=>{})}}));
    await ctx.plugin(m.AgentLoop,{maxParallelToolCalls:1});
    return ctx;
   };
   const first=await compose(true);
   let initialized=false;first.on('agent/created',async()=>{await new Promise(resolve=>setTimeout(resolve,10));initialized=true});
   const created=await first.agents.create({sessionId:'loop-source',meta:{cwd:process.cwd()},agentOptions:{provider:'fixture',model:'fixture-model'}});
   check('loop.created',initialized&&created?.agent?.id==='loop-source'&&first.agents.get(created.agent.id)===created.agent&&typeof created.dispose==='function');
   const agent=created.agent;
   agent.followup(llm.createUserMessage({source:{kind:'user'},content:[{type:'text',text:'probe'}]}));agent.wakeDriver();
   for(let tries=0;tries<100&&(!agent.session.snapshotEvents().some(e=>e.type==='tool/call')||effects!==1);tries++)await new Promise(resolve=>setTimeout(resolve,5));
   const open=agent.session.snapshotEvents();const boundary=open.findLastIndex(e=>e.type==='tool/call');check('loop.open_effect',boundary>=0&&effects===1&&!open.some(e=>e.type==='tool/result'));
   const unknown=(events,kind)=>events.some(e=>e.type==='tool/result'&&e.data.error?.name==='ToolOutcomeUnknownError'&&e.data.message.isError===true&&e.data.message.content.some(c=>typeof c.text==='string'&&c.text.length>0))&&events.some(e=>e.type==='turn/end'&&e.data.reason?.kind===kind)&&events.every((e,i)=>e.seq===i);
   const resumedCtx=await compose();const resumed=await resumedCtx.agents.resume({resumeSessionId:'loop-source',agentOptions:{provider:'fixture',model:'fixture-model'}});check('loop.resume_unknown',unknown(resumed?.agent.session.snapshotEvents()??[],'interrupted')&&effects===1);await resumed.dispose();
   const forkCtx=await compose();const seed=sessions.buildForkSeed(open,boundary);
   const forkData=await forkCtx.sessionData.create('loop-fork',{isSeeded:true,cwd:process.cwd()},{seed,inheritedEventCount:boundary+1,parentSource:{sessionId:'loop-source',endSeq:boundary+1,events:seed}});
   const fork=await forkCtx.agents.createFromData(forkData,{mode:'create',agentOptions:{provider:'fixture',model:'fixture-model'}});check('loop.fork_unknown',unknown(fork?.agent.session.snapshotEvents()??[],'forked')&&effects===1);await fork.dispose();
  }
  if(name==='@deepseek-ai/dsh-agent'){
   const cordis=await load('@deepseek-ai/cordis'),sessions=await load('@deepseek-ai/dsh-session'),scope=await load('@deepseek-ai/dsh-scope');
   const ctx=new cordis.Context();
   const registry=new m.AgentRegistry(ctx);
   const session={id:sessions.SessionId('contract-agent')};
   const agent={id:session.id,session,ctx,status:'idle',steer:()=>{}};
   agent.ctx=scope.createScope(ctx,agent).ctx;
   let initialized=false;
   ctx.on('agent/created',async()=>{await new Promise(resolve=>setTimeout(resolve,10));initialized=true});
   const detach=registry.enter(agent);
   try {
    await registry.announce(agent,'startup');
    check('agent.awaited_created',initialized&&registry.get(agent.id)===agent);
   } finally {
    detach();
   }
   check('agent.disposal',registry.get(agent.id)===undefined);
  }
  if(name==='@deepseek-ai/dsh-tools'){
   const cordis=await load('@deepseek-ai/cordis'),nativeReg=await load('@deepseek-ai/dsh-tool-registry-native');
   const ctx=new cordis.Context();await setupToolPrompt(ctx);const runtime=new m.ToolRuntime(ctx);
   runtime.setRoot(new nativeReg.NativeToolRegistry());
   const agent={id:'contract-tools',ctx};let effects=0;const unregister=runtime.register(m.defineTool({name:'contract_effect',description:'confined effect counter',parameters:{},output:{schema:{type:'object',properties:{status:{type:'string',required:true}},additionalProperties:false},render:()=>[{type:'text',text:'ok'}]},execute:async()=>{effects++;return {status:'ok'}}}));
   const sole=(batch)=>{if(batch.results.length!==1)throw new Error('probe_batch_shape');return batch.results[0].result};
   const input=(id)=>({agent,calls:[{type:'tool-call',id,name:'contract_effect',arguments:'{}'}],signal:new AbortController().signal});
   check('tools.normal_execution',sole(await runtime.execute(input('normal'))).isError===false&&effects===1);
   const dispose=runtime.guard(()=> 'contract-denied');const harmless=runtime.guard(()=>undefined);const off=ctx.on('tools/pre-execute',async(exec,next)=>{await Promise.resolve();return {kind:'allow'}});
   const deniedExec={name:'contract_effect',arguments:{},agent};
   const guardDenial=runtime.checkGuards(deniedExec);
   const guardReason=typeof guardDenial==='string'?guardDenial:guardDenial?.reason;
   check('tools.guard_readback',guardReason==='contract-denied'&&effects===1);
   check('tools.guard_denial',sole(await runtime.execute(input('denied'))).isError===true&&effects===1);off();harmless();dispose();
   check('tools.guard_disposal',runtime.checkGuards(deniedExec)===undefined&&sole(await runtime.execute(input('after-dispose'))).isError===false&&effects===2);unregister();check('tools.registration_disposal',sole(await runtime.execute(input('unregistered'))).isError===true&&effects===2);
   check('tools.valid_schema_value',m.validateJsonSchemaValue({type:'string'},'probe').length===0);check('tools.invalid_schema_value',m.validateJsonSchemaValue({type:'string'},12).length>0);
  }
  if(name==='@deepseek-ai/dsh-tool-registry-native'){
   const cordis=await load('@deepseek-ai/cordis'),tools=await load('@deepseek-ai/dsh-tools');
   const ctx=new cordis.Context();await setupToolPrompt(ctx);const runtime=new tools.ToolRuntime(ctx);
   const registry=new m.NativeToolRegistry();runtime.setRoot(registry);
   let effects=0;const unregister=runtime.register(tools.defineTool({name:'registry_effect',description:'confined registry effect',parameters:{},output:{schema:{type:'object',properties:{status:{type:'string',required:true}},additionalProperties:false},render:()=>[{type:'text',text:'ok'}]},execute:async()=>{effects++;return {status:'ok'}}}));
   const batch=await runtime.execute({agent:{id:'contract-registry',ctx},calls:[{type:'tool-call',id:'native',name:'registry_effect',arguments:'{}'}],signal:new AbortController().signal});
   check('tool_registry.dispatch',batch.results.length===1&&batch.results[0].result.isError===false&&effects===1);unregister();
   const ctx2=new cordis.Context();await setupToolPrompt(ctx2);const runtime2=new tools.ToolRuntime(ctx2);
   await m.apply(ctx2);
   let applied=0;runtime2.register(tools.defineTool({name:'registry_apply_effect',description:'confined applied registry effect',parameters:{},output:{schema:{type:'object',properties:{status:{type:'string',required:true}},additionalProperties:false},render:()=>[{type:'text',text:'ok'}]},execute:async()=>{applied++;return {status:'ok'}}}));
   const batch2=await runtime2.execute({agent:{id:'contract-registry-apply',ctx:ctx2},calls:[{type:'tool-call',id:'applied',name:'registry_apply_effect',arguments:'{}'}],signal:new AbortController().signal});
   check('tool_registry.apply',batch2.results.length===1&&batch2.results[0].result.isError===false&&applied===1);
  }
  if(name==='@deepseek-ai/cordis'){
   const ctx=new m.Context();let count=0;const dispose=ctx.on('contract-probe',async()=>{await Promise.resolve();count++});await ctx.parallel('contract-probe');check('cordis.awaited_event',count===1);dispose();await ctx.parallel('contract-probe');check('cordis.disposal',count===1);
  }
  if(name==='@deepseek-ai/dsh-llm'){
   const u=m.createUserMessage({source:{kind:'user'},content:[{type:'text',text:'probe'}]});check('llm.user',u.role==='user'&&u.content[0].text==='probe');
   const t=m.createToolResultMessage({callId:'probe',isError:true,content:[{type:'text',text:'unknown'}]});check('llm.error',t.role==='tool'&&t.isError===true&&t.toolCallId==='probe');
  }
 }
}catch{failures.push(sessionPackages.includes(name)?'host_contract_session_incompatible':name.startsWith('@deepseek-ai/dsh-goal')||name==='@deepseek-ai/dsh-tool-goal'?'host_contract_goal_qualification_required':(behavior?'host_contract_behavior_incompatible:':'host_contract_api_incompatible:')+name)}
}
console.log('DSH_CONTRACT_RESULT='+JSON.stringify({schema:'guard-host-contract/v2',checks:checks.sort(),failures:failures.sort()}));
`

function validateArchiveMember(archive: ProbeArchive, file: string): void {
  if (!probePackageName.test(archive.name) || file.startsWith('/') || file.includes('\\')
    || file.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === 'node_modules')) {
    throw new Error('host_contract_probe_archive_invalid')
  }
}

function stageProbeGraph(root: string, driver: string, archives: readonly ProbeArchive[], graph: HostProbeGraph,
  targets: readonly string[]): void {
  if (graph.nodes.length > MAX_PROBE_PACKAGES || graph.edges.length > MAX_PROBE_EDGES) throw new Error('host_contract_probe_graph_too_large')
  const identities = new Map(archives.map(archive => [probeArchiveKey(archive), archive]))
  const instances = new Map<string, { name: string; root: string }>()
  const staged = new Map<string, string>()
  for (const { id, ...identity } of graph.nodes) {
    const key = probeArchiveKey(identity), archive = identities.get(key)
    if (!archive || !probeInstanceId.test(id) || instances.has(id) || !probePackageName.test(identity.name)) throw new Error('host_contract_probe_graph_invalid')
    // Keep each instance physically distinct for Node's realpath-based caches.
    // Instances sharing a verified archive may reuse file contents via hard links.
    const destination = join(root, 'instances', String(instances.size), identity.name)
    instances.set(id, { name: identity.name, root: destination })
    const previous = staged.get(key)
    for (const [file, content] of Object.entries(archive.files)) {
      validateArchiveMember(archive, file)
      const path = join(destination, file)
      mkdirSync(dirname(path), { recursive: true })
      if (previous) linkSync(join(previous, file), path)
      else writeFileSync(path, content, { flag: 'wx' })
    }
    staged.set(key, destination)
  }
  function link(parent: string, name: string, id: string): void {
    const resolved = instances.get(id)
    if (!resolved || resolved.name !== name || !probePackageName.test(name)) throw new Error('host_contract_probe_graph_invalid')
    const route = join(parent, 'node_modules', name)
    mkdirSync(dirname(route), { recursive: true })
    symlinkSync(resolved.root, route, process.platform === 'win32' ? 'junction' : 'dir')
  }
  const driverRoutes = new Map(Object.entries(graph.roots))
  for (const target of new Set(targets)) {
    if (driverRoutes.has(target)) continue
    // A transitive consumer may itself be selected for behavior checks.
    const candidates = graph.nodes.filter(node => node.name === target)
    if (candidates.length !== 1) throw new Error('host_contract_probe_graph_invalid')
    driverRoutes.set(target, candidates[0].id)
  }
  const agentName = '@deepseek-ai/dsh-agent'
  const scopeName = '@deepseek-ai/dsh-scope'
  if (targets.includes(agentName)) {
    // Use the same scope instance as the AgentRegistry under test. There
    // may be other reachable scope implementations for different callers.
    const agent = driverRoutes.get(agentName)
    const bindings = graph.edges.filter(edge => edge.from === agent && edge.dependency === scopeName)
    const alreadySelected = driverRoutes.get(scopeName)
    if (bindings.length !== 1 || (alreadySelected && alreadySelected !== bindings[0].to)) {
      throw new Error('host_contract_probe_graph_invalid')
    }
    driverRoutes.set(scopeName, bindings[0].to)
  }
  for (const [name, id] of driverRoutes) link(driver, name, id)
  for (const edge of graph.edges) {
    const source = instances.get(edge.from)
    if (!source) throw new Error('host_contract_probe_graph_invalid')
    link(source.root, edge.dependency, edge.to)
  }
}

export function runHostContractProbe(archives: readonly ProbeArchive[], targets: readonly string[], graph?: HostProbeGraph): HostContractProbeResult {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'guard-host-contract-')))
  try {
    // Driver-only roots must not act as a Node fallback for an unbound
    // transitive import. Its top-level links live beside the instance store.
    const driver = join(root, 'driver')
    mkdirSync(driver)
    if (graph) stageProbeGraph(root, driver, archives, graph, targets)
    else for (const archive of archives) for (const [file, content] of Object.entries(archive.files)) {
      validateArchiveMember(archive, file)
      const path = join(driver, 'node_modules', archive.name, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content, { flag: 'wx' })
    }
    writeFileSync(join(driver, 'probe.mjs'), DRIVER)
    const env: Record<string, string> = {}
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot
    const conditions = hostNodeConditions()
    const combined: HostContractProbeResult = { schema: HOST_CONTRACT_SCHEMA, checks: [], failures: [] }
    // Separate processes avoid cross-lane module-cache or prototype mutations.
    for (const lane of ['import', conditions.requireModule ? 'require' : 'resolve']) {
      writeFileSync(join(driver, 'probe.json'), JSON.stringify({ targets, lane }))
      const child = spawnSync(process.execPath, [...conditions.childArgs, process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission', `--allow-fs-read=${root}`, join(driver, 'probe.mjs')], {
        cwd: driver, env, encoding: 'utf8', timeout: 20_000, maxBuffer: 128 * 1024, windowsHide: true,
      })
      const line = child.stdout?.trim().split('\n').at(-1)
      if (child.status !== 0 || child.error || !line?.startsWith('DSH_CONTRACT_RESULT=')) throw new Error('host_contract_probe_isolation_unavailable')
      const result = JSON.parse(line.slice('DSH_CONTRACT_RESULT='.length)) as HostContractProbeResult
      if (result.schema !== HOST_CONTRACT_SCHEMA || !Array.isArray(result.checks) || !Array.isArray(result.failures)) throw new Error('host_contract_probe_result_invalid')
      combined.checks.push(...result.checks, ...result.checks.map(check => 'lane:' + lane + ':' + check)); combined.failures.push(...result.failures)
    }
    combined.checks = [...new Set(combined.checks)].sort()
    combined.failures = [...new Set(combined.failures)].sort()
    return combined
  } finally { rmSync(root, { recursive: true, force: true }) }
}
