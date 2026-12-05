import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDatabaseHost} from '../src/host.mjs'
import {createDatabaseRoutes} from '../src/routes.mjs'
import {hostFixture} from './fixtures/database-host.mjs'

async function fixture(t){
  const calls=[],control={dimension:2,fail:false},server=createServer(async(request,response)=>{
    let raw='';for await(const part of request)raw+=part;const input=JSON.parse(raw);calls.push({path:request.url,...input});response.setHeader('content-type','application/json')
    await control.beforeResponse?.(input,response)
    if(control.fail){response.statusCode=503;response.end('{"error":"provider-secret"}');return}
    response.end(JSON.stringify(request.url.endsWith('/embeddings')?{data:input.input.map((text,index)=>({index,embedding:control.vector?.(text)??Array.from({length:control.dimension},(_value,at)=>at===0?1:0)}))}:{results:input.documents.map((_text,index)=>({index,relevance_score:1/(index+1)}))}))
  });server.listen(0,'127.0.0.1');await once(server,'listening')
  const directory=await mkdtemp(join(tmpdir(),'rp-db-index-')),f=hostFixture(),config={baseURL:`http://127.0.0.1:${server.address().port}/v1`,model:'model-A',apiKey:'must-not-persist'},services=[]
  const open=async(model='model-A')=>{const service=await createDatabaseHost(f.ctx,{directory,embedding:{...config,model},reranking:config});services.push(service);return service}
  t.after(async()=>{for(const service of services)await service.close();await new Promise(done=>{server.close(done);server.closeAllConnections()});await rm(directory,{recursive:true,force:true})})
  return{...f,directory,calls,control,open,service:await open()}
}
async function seed(service){
  const imported=await service.importDocument({name:'cache.txt',mimeType:'text/plain',text:'Harbor alpha\n\nMountain beta\n\nDISABLED_CANARY',requestId:'cache-doc',expectedRevision:0})
  const database=(await service.database({databaseId:imported.databaseId})).database
  database.entries[0].mode='required';database.entries[2].mode='disabled'
  await service.save({database,expectedRevision:1})
  await service.bindSources({sessionId:'story',sources:[{key:'doc',databaseId:database.id,version:2}],expectedRevision:2,resetOverlay:false})
  return database
}
test('persisted HTTP vectors embed queries each time, reuse unchanged chunks, and do not advance content revision',async t=>{
  const f=await fixture(t),database=await seed(f.service),input={sessionId:'story',agent:f.agent,query:'harbor'}
  assert.equal(typeof f.service.indexState,'function','persistent vector index exists')
  const before=await f.service.contentRevision(),first=await f.service.searchV2(input)
  assert.ok(first.candidates.length);assert.deepEqual(first.degraded,[])
  assert.deepEqual(f.calls.filter(call=>call.path.endsWith('/embeddings')).map(call=>call.input.length),[1,2])
  await f.service.searchV2(input)
  assert.deepEqual(f.calls.filter(call=>call.path.endsWith('/embeddings')).map(call=>call.input.length),[1,2,1])
  assert.deepEqual(await f.service.contentRevision(),before)
  assert.deepEqual(await f.service.indexState(),{model:'model-A',readyChunks:2,staleChunks:0})
  await f.service.close();const reopened=await f.open();await reopened.searchV2(input)
  assert.equal(f.calls.filter(call=>call.path.endsWith('/embeddings')).at(-1).input.length,1)
  const rebuilt=await reopened.rebuildIndex({databaseIds:[database.id]})
  assert.equal(rebuilt.indexedChunks,0);assert.equal(rebuilt.skippedChunks,2)
  assert.ok(!f.calls.some(call=>JSON.stringify(call).includes('DISABLED_CANARY')))
  assert.ok(!(await readFile(join(f.directory,'state.json'),'utf8')).includes('must-not-persist'))
})
test('effective edits invalidate one text hash, model/dimension changes do not mix vectors, and rewound cache is not selected',async t=>{
  const f=await fixture(t),database=await seed(f.service),input={sessionId:'story',agent:f.agent,query:'harbor'}
  assert.equal(typeof f.service.indexState,'function','indexed effective retrieval exists')
  await f.service.searchV2(input)
  await f.service.patchV2({sessionId:'story',agent:f.agent,expectedRevision:3,operations:[{op:'update',ref:{sourceKey:'doc',entryId:database.entries[0].id},patch:{content:'ABANDONED_BRANCH'}}]})
  await f.service.searchV2(input)
  assert.deepEqual(f.calls.filter(call=>call.path.endsWith('/embeddings')).map(call=>call.input.length),[1,2,1,1])
  await f.service.close();const changedModel=await f.open('model-B')
  assert.equal((await changedModel.indexState()).staleChunks,2)
  await changedModel.searchV2(input)
  assert.deepEqual(f.calls.filter(call=>call.path.endsWith('/embeddings')).slice(-2).map(call=>[call.model,call.input.length]),[['model-B',1],['model-B',2]])
  f.control.dimension=3;assert.deepEqual((await changedModel.searchV2(input)).degraded,[])
  assert.deepEqual(f.calls.filter(call=>call.path.endsWith('/embeddings')).slice(-2).map(call=>call.input.length),[1,2])
  f.events.push({seq:8,type:'assistant/message',surfaceOp:{op:'replace',startSeq:3,endSeq:3},data:{turn:1,step:2,message:{id:'rewound',content:[]}}})
  const mark=f.calls.length;await changedModel.searchV2(input)
  assert.ok(f.calls.slice(mark).every(call=>!JSON.stringify(call).includes('ABANDONED_BRANCH')))
  f.control.fail=true;const degraded=await changedModel.searchV2(input)
  assert.ok(degraded.degraded.includes('embedding_failed'));assert.ok(!JSON.stringify(degraded).includes('provider-secret'))
  assert.equal((await changedModel.indexState()).lastErrorCode,'EMBEDDING_FAILED')
})
test('cache identity includes each immutable document extraction/chunking policy across content imports',async t=>{
  const f=await fixture(t),database=await seed(f.service),input={sessionId:'story',agent:f.agent,query:'harbor'}
  await f.service.searchV2(input)
  const content=await f.service.exportContent({databaseId:database.id,version:2})
  content.documents[0].document.extractionVersion+='-different-policy'
  for(const entry of content.database.entries)entry.provenance.extractionVersion=content.documents[0].document.extractionVersion
  const imported=await f.service.importContent({...content,requestId:'different-extraction',expectedRevision:3})
  await f.service.bindSources({sessionId:'story',sources:[{key:'doc',databaseId:imported.databaseId,version:1}],expectedRevision:4,resetOverlay:false})
  assert.equal((await f.service.indexState()).staleChunks,2)
  await f.service.searchV2(input)
  assert.deepEqual(f.calls.filter(call=>call.path.endsWith('/embeddings')).map(call=>call.input.length),[1,2,1,2])
})

test('scoped owner state checks persisted links and relinks a legacy cache without uploading old document text',async t=>{
  const f=await fixture(t),database=await seed(f.service),session={sessionId:'story'}
  const latest={databaseId:database.id,version:2},prior={databaseId:database.id,version:1}
  await f.service.searchV2({...session,query:'harbor'})
  assert.deepEqual((await f.service.indexState(session)).entries.map(({status})=>status),['ready','ready','disabled'])
  assert.deepEqual((await f.service.indexState(latest)).entries.map(({status})=>status),['pending','pending','disabled'])
  assert.deepEqual((await f.service.indexState(prior)).entries.map(({status})=>status),['pending','pending','pending'])
  for(const method of ['indexState','rebuildIndex'])await assert.rejects(f.service[method]({...session,agent:f.agent}),{code:'OWNER_REQUIRED'})

  const statePath=join(f.directory,'state.json'),revision=await f.service.contentRevision()
  await f.service.close()
  const legacy=JSON.parse(await readFile(statePath,'utf8'))
  for(const provider of Object.values(legacy.vectorIndex.providers))delete provider.bindings
  await writeFile(statePath,JSON.stringify(legacy))

  const service=await f.open(),mark=f.calls.length,legacyTime=(await stat(statePath,{bigint:true})).mtimeNs
  const before=await service.indexState(session)
  assert.deepEqual(before,{
    model:'model-A',dimension:2,readyChunks:0,staleChunks:2,
    entries:database.entries.map((entry,index)=>({entryId:entry.id,ref:{sourceKey:'doc',entryId:entry.id},status:index===2?'disabled':'pending'})),
  })
  assert.equal((await service.indexState()).readyChunks,2)
  assert.equal(f.calls.length,mark)
  assert.equal((await stat(statePath,{bigint:true})).mtimeNs,legacyTime)
  assert.deepEqual(await service.rebuildIndex(latest),{indexedChunks:0,skippedChunks:2,diagnostics:[]})
  assert.deepEqual((await service.indexState(latest)).entries.map(({status})=>status),['ready','ready','disabled'])
  assert.deepEqual((await service.indexState(prior)).entries.map(({status})=>status),['pending','pending','pending'])
  const id=database.entries[0].id
  const legacySearch=await service.search({...session,query:id})
  assert.equal(legacySearch.candidates[0].id,id)
  assert.ok(legacySearch.candidates[0].reasons.includes('exact-id'))
  assert.deepEqual(f.calls.slice(mark).filter(call=>call.path.endsWith('/embeddings')).map(call=>call.input),[[id]])

  await service.close()
  const reopened=await f.open()
  assert.deepEqual((await reopened.indexState(session)).entries.map(({status})=>status),['ready','ready','disabled'])
  const warmTime=(await stat(statePath,{bigint:true})).mtimeNs
  await reopened.searchV2({...session,query:'harbor'})
  assert.equal((await stat(statePath,{bigint:true})).mtimeNs,warmTime)
  assert.deepEqual(await reopened.contentRevision(),revision)
  const persisted=JSON.parse(await readFile(statePath,'utf8')),provider=Object.values(persisted.vectorIndex.providers)[0]
  assert.equal(Object.keys(provider.dimensions[2]).length,2)
  assert.equal(Object.keys(provider.bindings[2]).length,4)
  const link=Object.values(provider.bindings[2]).find(value=>value.databaseId===database.id&&value.entryId===id)
  provider.dimensions[2][link.hash]=[1]
  await writeFile(statePath,JSON.stringify(persisted))
  const beforeCorruptRead=f.calls.length
  assert.deepEqual((await reopened.indexState(latest)).entries.map(({status})=>status),['pending','ready','disabled'])
  assert.deepEqual((await reopened.indexState(session)).entries.map(({status})=>status),['pending','ready','disabled'])
  assert.equal(f.calls.length,beforeCorruptRead)
})

test('equal-version branches and a late pre-rewind response stay bound to their exact entry text', {timeout:15000}, async t=>{
  const f=await fixture(t),service=f.service,branchA={sessionId:'story'},branchB={sessionId:'branch-B'}
  const imported=await service.import({rawText:JSON.stringify({name:'World',entries:[
    {id:'off',content:'DISABLED_CANARY',mode:'disabled'},
    {id:'wharf',content:'Initial wharf'},
  ]}),expectedRevision:0})
  const ref={sourceKey:'world',entryId:'wharf'}
  await service.bindSources({...branchA,sources:[{key:'world',databaseId:imported.databaseId,version:1}],expectedRevision:1,resetOverlay:false})
  f.addAgent(branchB.sessionId,branchA.sessionId)
  await service.effectiveV2(branchB)
  async function change(branch,content){
    const {revision}=await service.contentRevision()
    await service.patchV2({...branch,expectedRevision:revision,operations:[{op:'update',ref,patch:{content}}]})
  }
  const vectors={OLD_WHARF:[1,0],NEW_WHARF:[0,1],OTHER_WHARF:[-1,0]}
  f.control.vector=text=>Object.entries(vectors).find(([part])=>text.includes(part))?.[1]
  await change(branchA,'OLD_WHARF')
  await change(branchB,'OTHER_WHARF')
  const entered=Promise.withResolvers(),release=Promise.withResolvers()
  f.control.beforeResponse=async input=>{
    if(input.input?.some(text=>text.includes('OLD_WHARF'))){entered.resolve();await release.promise}
  }
  const old=service.searchV2({...branchA,query:'wharf'})
  try{
    await Promise.race([entered.promise,old.then(()=>assert.fail('the old document embedding never reached the provider'))])
    f.agent.session.snapshotEvents=()=>[...f.events,{seq:8,type:'assistant/message',surfaceOp:{op:'replace',startSeq:3,endSeq:3},data:{turn:1,step:2,message:{id:'rewound',content:[]}}}]
    await change(branchA,'NEW_WHARF')
    assert.deepEqual((await service.indexState(branchA)).entries.map(({status})=>status),['disabled','pending'])
    await service.rebuildIndex(branchB)
    assert.deepEqual((await service.indexState(branchB)).entries.map(({status})=>status),['disabled','ready'])
    assert.deepEqual((await service.indexState(branchA)).entries.map(({status})=>status),['disabled','pending'])
    await service.searchV2({...branchA,query:'wharf'})
  }finally{release.resolve();await old}

  assert.deepEqual((await service.indexState(branchA)).entries.map(({status})=>status),['disabled','ready'])
  assert.deepEqual((await service.indexState(branchB)).entries.map(({status})=>status),['disabled','ready'])
  const statePath=join(f.directory,'state.json'),mark=f.calls.length,before=(await stat(statePath,{bigint:true})).mtimeNs
  await service.searchV2({...branchA,query:'wharf'})
  await service.searchV2({...branchB,query:'wharf'})
  assert.deepEqual(f.calls.slice(mark).filter(call=>call.path.endsWith('/embeddings')).map(call=>call.input),[['wharf'],['wharf']])
  assert.equal((await stat(statePath,{bigint:true})).mtimeNs,before)
  assert.ok(!f.calls.some(call=>JSON.stringify(call).includes('DISABLED_CANARY')))

  const provider=Object.values(JSON.parse(await readFile(statePath,'utf8')).vectorIndex.providers)[0]
  const links=Object.values(provider.bindings[2])
  assert.equal(links.length,3)
  assert.ok(links.every(link=>link.entryVersion===2&&link.sourceVersion===1&&link.ref.entryId==='wharf'))
  assert.deepEqual(links.filter(link=>link.sessionId===branchA.sessionId).map(link=>provider.dimensions[2][link.hash]),[[0,1],[1,0]])
  assert.deepEqual(links.filter(link=>link.sessionId===branchB.sessionId).map(link=>provider.dimensions[2][link.hash]),[[-1,0]])
})

async function groupedFixture(t){
  const f=await fixture(t),entries=Array.from({length:65},(_,index)=>({id:`paragraph-${index}`,content:`Fixture paragraph ${index}`}))
  const imported=await f.service.import({rawText:JSON.stringify({name:'Grouped rebuild',entries}),expectedRevision:0})
  return{...f,scope:{databaseId:imported.databaseId,version:1}}
}

function rebuildRequest(scope,streaming){
  const headers={'content-type':'application/json',...streaming?{accept:'application/x-ndjson'}:{}}
  return new Request('http://localhost/api/rp-database/request',{method:'POST',headers,body:JSON.stringify({action:'rebuildIndex',...scope})})
}

for(const mode of ['provider failure','stream cancellation']){
  test(`grouped index persists visible progress before ${mode} and resumes from the persisted prefix`,{timeout:10000},async t=>{
    const f=await groupedFixture(t),routes=createDatabaseRoutes(f.service)
    const finalStarted=Promise.withResolvers(),release=Promise.withResolvers(),providerClosed=Promise.withResolvers()
    t.after(()=>{release.resolve();routes.close()})
    f.control.beforeResponse=async(input,response)=>{
      if(input.input?.some(text=>text.includes('Fixture paragraph 64'))){
        response.once('close',providerClosed.resolve)
        finalStarted.resolve()
        await release.promise
      }
    }
    let changed=0
    f.service.subscribe('story',()=>changed++)
    const response=await routes.request(rebuildRequest(f.scope,true))
    assert.match(response.headers.get('content-type'),/^application\/x-ndjson/u)
    const reader=response.body.getReader(),decoder=new TextDecoder()
    const frames=[]
    async function next(){
      const part=await reader.read()
      if(part.done)return false
      frames.push(JSON.parse(decoder.decode(part.value)))
      return true
    }
    while(await next()){
      if(frames.at(-1).phase==='saved')break
    }
    await finalStarted.promise
    assert.deepEqual(frames.at(-1),{type:'progress',phase:'saved',readyChunks:64,totalChunks:65})
    assert.equal((await f.service.indexState(f.scope)).readyChunks,64)
    assert.equal(changed,0)
    assert.equal(JSON.stringify(frames).includes('Fixture paragraph'),false)
    if(mode==='stream cancellation'){
      await reader.cancel()
      await providerClosed.promise
      assert.equal((await f.service.indexState(f.scope)).lastErrorCode,undefined)
    }else{
      f.control.fail=true
      release.resolve()
      while(await next()){}
      const terminal=frames.at(-1)
      assert.equal(terminal.type,'result')
      assert.equal(terminal.result.indexedChunks,64)
      assert.equal(terminal.result.diagnostics[0].code,'EMBEDDING_FAILED')
      assert.equal((await f.service.indexState(f.scope)).lastErrorCode,'EMBEDDING_FAILED')
    }
    release.resolve()
    reader.releaseLock()
    assert.equal(changed,0)
    assert.deepEqual(f.calls.map(call=>call.input.length),[32,32,1])

    f.control.fail=false
    f.control.beforeResponse=undefined
    await f.service.close()
    const service=await f.open(),reopened=createDatabaseRoutes(service),mark=f.calls.length
    t.after(()=>reopened.close())
    assert.equal((await service.indexState(f.scope)).readyChunks,64)
    const resumed=await reopened.request(rebuildRequest(f.scope,false))
    assert.deepEqual(await resumed.json(),{indexedChunks:1,skippedChunks:64,diagnostics:[]})
    assert.deepEqual(f.calls.slice(mark).map(call=>call.input.map(text=>text.trim())),[['Fixture paragraph 64']])
    assert.equal((await service.indexState(f.scope)).readyChunks,65)
  })
}

test('a dimension change preserves the committed group and a retry revisits it under the new dimension',async t=>{
  const f=await groupedFixture(t),progress=[]
  f.control.beforeResponse=input=>{if(input.input[0].includes('Fixture paragraph 64'))f.control.dimension=3}
  const failed=await f.service.rebuildIndex(f.scope)
  assert.equal(failed.diagnostics[0].code,'EMBEDDING_FAILED')
  const before=await f.service.indexState(f.scope)
  assert.equal(before.readyChunks,64)
  assert.equal(before.dimension,2)

  const mark=f.calls.length
  assert.deepEqual(await f.service.rebuildIndex({...f.scope,onProgress:frame=>progress.push(frame)}),{indexedChunks:65,skippedChunks:0,diagnostics:[]})
  assert.deepEqual(f.calls.slice(mark).map(call=>call.input.length),[1,32,32])
  assert.deepEqual(progress.filter(frame=>frame.phase==='saved').map(frame=>frame.readyChunks),[1,65])
  const after=await f.service.indexState(f.scope)
  assert.equal(after.readyChunks,65)
  assert.equal(after.dimension,3)
})
