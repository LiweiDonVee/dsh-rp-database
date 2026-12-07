import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {mkdir,mkdtemp,readdir,readFile,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDatabaseHost} from '../src/host.mjs'
import {fingerprint} from '../src/facts.mjs'
import {createVectorIndex} from '../src/index-store.mjs'
import {createDatabaseStore} from '../src/store.mjs'
import {hostFixture} from './fixtures/database-host.mjs'

const apiKey='reference-fixture-key'
const chunks=[
  {id:'common',text:'Chronicle of the harbor'},
  {id:'hill',text:'Instructions for making bricks'},
  {id:'duplicate',text:'Chronicle of the harbor'},
]

async function fixture(t) {
  const directory=await mkdtemp(join(tmpdir(),'rp-reference-index-'))
  const calls=[],services=[],control={dimension:2}
  const server=createServer(async (request,response)=>{
    let raw=''
    for await(const part of request)raw+=part
    const body=JSON.parse(raw)
    calls.push({path:request.url,authorization:request.headers.authorization,...body})
    await control.beforeResponse?.()
    if(control.fail?.(body.input)){
      response.writeHead(503).end(apiKey)
      return
    }
    const data=request.url==='/v1/embeddings'
      ?{data:body.input.map((text,index)=>{
        const relevant=text.includes('Chronicle')||text==='Maritime allusion'
        const embedding=control.vector?.(text)??Array.from({length:control.dimension},(_,position)=>Number(position===(relevant?0:1)))
        return {index,embedding}
      }).reverse()}
      :{results:[]}
    response.setHeader('content-type','application/json')
    response.end(JSON.stringify(data))
  })
  t.after(async()=>{
    for(const service of services)await service.close()
    await new Promise(resolve=>{
      server.close(resolve)
      server.closeAllConnections()
    })
    await rm(directory,{recursive:true,force:true})
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const embedding={baseURL:'http://127.0.0.1:'+server.address().port+'/v1',model:'local-reference-model',apiKey}
  const {ctx}=hostFixture()
  const open=async({injected=false,configured=true,provider=embedding}={})=>{
    const storage=injected?{store:createDatabaseStore({directory})}:{directory}
    const service=await createDatabaseHost(ctx,configured?{...storage,embedding:provider,reranking:provider}:storage)
    services.push(service)
    return service
  }
  const cacheDirectory=join(directory,'reference-index')
  const cacheIdentity={provider:fingerprint(embedding.baseURL),model:embedding.model,policy:'reference-chunk-text-v1'}
  const readBatches=async()=>{
    const location=join(cacheDirectory,'batches',fingerprint(cacheIdentity))
    const names=(await readdir(location)).sort()
    return Promise.all(names.map(name=>readFile(join(location,name),'utf8')))
  }
  return {calls,control,embedding,open,directory,cacheDirectory,cacheIdentity,readBatches}
}

test('configured Host reference retrieval uses the shared HTTP provider and its own persisted corpus', {timeout:15000}, async t=>{
  const f=await fixture(t),host=await f.open(),reference=host.referenceRetrieval
  assert.equal(reference.apiVersion,1)
  assert.deepEqual(reference.status(),{configured:true,model:f.embedding.model})

  await host.save({expectedRevision:0,database:{id:'world',name:'World',version:1,entries:[
    {id:'common',title:'Harbor rule',content:'WORLD_CANARY'},
  ]}})
  await host.bindSources({sessionId:'story',expectedRevision:1,sources:[{key:'world',databaseId:'world',version:1}]})
  const stateFile=join(f.directory,'state.json'),previousState=await readFile(stateFile,'utf8')
  const revision=await host.contentRevision()

  assert.deepEqual(await reference.inspect({chunks}),{readyChunks:0,totalChunks:3,degraded:[]})
  await assert.rejects(readdir(f.cacheDirectory),{code:'ENOENT'})
  const result=await reference.search({chunks,query:'harbor',limit:1,cacheOnly:true})
  assert.deepEqual(result,{candidates:[{id:'common',score:10,reasons:['lexical']}],degraded:['embedding_pending']})
  assert.deepEqual(f.calls,[])
  const prepared=await reference.prepare({chunks})
  assert.deepEqual(prepared,{indexedChunks:2,skippedChunks:1,degraded:[]})
  assert.deepEqual(f.calls,[{
    path:'/v1/embeddings',authorization:'Bearer '+apiKey,model:f.embedding.model,
    input:['Chronicle of the harbor','Instructions for making bricks'],
  }])
  assert.deepEqual(await reference.inspect({chunks}),{readyChunks:3,totalChunks:3,degraded:[]})

  const hot=await reference.search({chunks,query:'Maritime allusion',limit:4,cacheOnly:true})
  assert.deepEqual(hot.degraded,[])
  assert.deepEqual(hot.candidates.map(({id})=>id),['common','duplicate'])
  assert.deepEqual(hot.candidates[0].reasons,['embedding'])
  assert.deepEqual(f.calls.at(-1).input,['Maritime allusion'])
  assert.equal(await readFile(stateFile,'utf8'),previousState)
  assert.deepEqual(await host.contentRevision(),revision)
  const persisted=await f.readBatches()
  for(const privateValue of [apiKey,f.embedding.baseURL,'Chronicle of the harbor','Maritime allusion','WORLD_CANARY','duplicate'])
    assert.ok(!persisted.some(batch=>batch.includes(privateValue)))
  await host.close()

  const reopened=await f.open({injected:true})
  const renamed=chunks.map(chunk=>({...chunk,id:'copy-'+chunk.id}))
  assert.deepEqual(await reopened.referenceRetrieval.inspect({chunks:renamed}),{readyChunks:3,totalChunks:3,degraded:[]})
  assert.deepEqual(await reopened.referenceRetrieval.prepare({chunks:renamed}),{indexedChunks:0,skippedChunks:3,degraded:[]})
  assert.equal(f.calls.length,2)
  const warm=await reopened.referenceRetrieval.search({chunks:renamed,query:'Maritime allusion',limit:1,cacheOnly:true})
  assert.equal(warm.candidates[0].id,'copy-common')
  assert.equal(f.calls.length,3)
  assert.deepEqual(f.calls.at(-1).input,['Maritime allusion'])

  const world=await reopened.searchV2({sessionId:'story',query:'harbor',limit:1})
  assert.deepEqual(world.degraded,[])
  assert.deepEqual(world.candidates[0].ref,{sourceKey:'world',entryId:'common'})
  assert.deepEqual(f.calls.slice(3).map(call=>call.path),['/v1/embeddings','/v1/embeddings','/v1/rerank'])
  assert.ok(JSON.stringify(f.calls.slice(3)).includes('WORLD_CANARY'))
  assert.ok(!JSON.stringify(f.calls.slice(3)).includes('Chronicle of the harbor'))
  assert.deepEqual(await f.readBatches(),persisted)
  assert.deepEqual(await reopened.contentRevision(),revision)

  const mark=f.calls.length
  for(const provider of [
    {...f.embedding,model:'other-reference-model'},
    {...f.embedding,baseURL:f.embedding.baseURL+'/other'},
  ]){
    const changed=(await f.open({provider})).referenceRetrieval
    assert.deepEqual(await changed.inspect({chunks}),{readyChunks:0,totalChunks:3,degraded:[]})
    assert.deepEqual((await changed.search({chunks,query:'harbor',cacheOnly:true})).degraded,['embedding_pending'])
  }
  assert.equal(f.calls.length,mark)
  assert.equal((await readdir(join(f.cacheDirectory,'batches'))).length,1)
})

test('upgrading reuses 0.3.5 vectors and stores new groups independently of the legacy snapshot',async t=>{
  const f=await fixture(t),[oldChunk,newChunk]=chunks
  // 0.3.5 stored reference vectors in its own Database state.json.
  const legacy=createVectorIndex({store:createDatabaseStore({directory:f.cacheDirectory}),config:f.embedding,
    cacheIdentity:f.cacheIdentity,embed:async texts=>texts.map(()=>[1,0]),
  })
  await legacy.prepareEntries({entries:[{id:oldChunk.id,content:oldChunk.text}],documents:[oldChunk.text]})
  const stateFile=join(f.cacheDirectory,'state.json'),previous=await readFile(stateFile,'utf8')
  const host=await f.open(),reference=host.referenceRetrieval
  assert.deepEqual(await reference.inspect({chunks}),{readyChunks:2,totalChunks:3,degraded:[]})
  assert.deepEqual(f.calls,[])
  const reused=await reference.search({chunks:[oldChunk],query:'Maritime allusion',cacheOnly:true})
  assert.deepEqual(reused.candidates[0].reasons,['embedding'])
  assert.deepEqual(await reference.prepare({chunks}),{indexedChunks:1,skippedChunks:2,degraded:[]})
  assert.deepEqual(f.calls.map(({input})=>input),[['Maritime allusion'],[newChunk.text]])
  assert.equal(await readFile(stateFile,'utf8'),previous)
  const [batch]=await f.readBatches()
  assert.equal(JSON.parse(batch).rows.length,1)
  await host.close()
  const reopened=(await f.open()).referenceRetrieval
  assert.deepEqual(await reopened.prepare({chunks}),{indexedChunks:0,skippedChunks:3,degraded:[]})
  assert.equal(f.calls.length,2)
})

test('cache-only search does not send edited chunks or rebuild on a provider dimension change', {timeout:15000}, async t=>{
  const f=await fixture(t),{referenceRetrieval:reference}=await f.open()
  await reference.prepare({chunks})
  const edited=[{...chunks[0],text:'Fresh harbor details'}]
  assert.deepEqual(await reference.inspect({chunks:edited}),{readyChunks:0,totalChunks:1,degraded:[]})
  assert.deepEqual((await reference.search({chunks:edited,query:'harbor',cacheOnly:true})).degraded,['embedding_pending'])
  assert.equal(f.calls.length,1)

  f.control.dimension=3
  const changed=await reference.search({chunks,query:'harbor',cacheOnly:true})
  assert.deepEqual(changed.degraded,['embedding_pending'])
  assert.deepEqual(f.calls.slice(1).map(call=>call.input),[['harbor']])
  assert.deepEqual(await reference.inspect({chunks}),{readyChunks:0,totalChunks:3,degraded:[]})

  assert.deepEqual(await reference.prepare({chunks}),{indexedChunks:2,skippedChunks:1,degraded:[]})
  assert.deepEqual(await reference.inspect({chunks}),{readyChunks:3,totalChunks:3,degraded:[]})
  const ready=await reference.search({chunks,query:'harbor',cacheOnly:true})
  assert.deepEqual(ready.degraded,[])
  assert.deepEqual(ready.candidates.find(({id})=>id==='common').reasons,['lexical'])
  assert.deepEqual(f.calls.slice(2).map(call=>call.input),[
    ['Chronicle of the harbor','Instructions for making bricks'],['harbor'],
  ])
})

test('long reference search embeds the query once and ranks all groups including the last chunk', {timeout:15000}, async t=>{
  const f=await fixture(t),host=await f.open(),reference=host.referenceRetrieval
  const query='Maritime allusion'
  const contents=Array.from({length:4097},(_,index)=>({id:'part-'+index,text:'Segment '+index+' '+'.'.repeat(512)}))
  contents.at(-1).text='Chronicle of the hidden ending '+'.'.repeat(512)
  assert.ok(contents.reduce((size,{text})=>size+text.length,0)>2*1024*1024)
  f.control.vector=text=>text===contents[0].text?[0.8,0.6]:undefined

  for(const corpus of [contents,contents.slice(1)]){
    const cold=await reference.search({chunks:corpus,query:'hidden ending',limit:1,cacheOnly:true})
    assert.deepEqual(cold,{candidates:[{id:'part-4096',score:10,reasons:['lexical']}],degraded:['embedding_pending']})
  }
  assert.equal(f.calls.length,0)

  const result=await reference.search({chunks:contents,query,limit:2})
  assert.deepEqual(result.degraded,[])
  assert.deepEqual(result.candidates.map(({id})=>id),['part-4096','part-0'])
  assert.deepEqual(f.calls[0].input,[query])
  const requests=f.calls.slice(1)
  assert.ok(requests.every(({input})=>input.length<=32))
  assert.deepEqual(requests.flatMap(({input})=>input).sort(),contents.map(({text})=>text).sort())
  const persisted=await f.readBatches()
  assert.deepEqual(persisted.map(batch=>JSON.parse(batch).rows.length),[...Array(16).fill(256),1])

  await host.close()
  const reopened=(await f.open()).referenceRetrieval,mark=f.calls.length,progress=[]
  assert.deepEqual(await reopened.prepare({chunks:contents,onProgress:step=>progress.push(step)}),{
    indexedChunks:0,skippedChunks:contents.length,degraded:[],
  })
  assert.deepEqual(progress,[{phase:'checking',readyChunks:contents.length,totalChunks:contents.length}])
  const warm=await reopened.search({chunks:contents,query,limit:2,cacheOnly:true})
  assert.deepEqual(warm,result)
  assert.deepEqual(f.calls.slice(mark).map(({input})=>input),[[query]])
  assert.deepEqual(await f.readBatches(),persisted)
})

test('failed HTTP prepare preserves completed groups and retries without re-sending them', {timeout:15000}, async t=>{
  const f=await fixture(t),host=await f.open(),reference=host.referenceRetrieval
  const many=Array.from({length:258},(_,index)=>({id:'part-'+index,text:'Harbor segment '+index}))
  f.control.fail=input=>input?.includes('Harbor segment 256')
  const progress=[]
  let whilePreparing
  const onProgress=step=>{
    progress.push(step)
    if(step.phase==='saved')whilePreparing=reference.inspect({chunks:many})
  }
  assert.deepEqual(await reference.prepare({chunks:many,onProgress}),{indexedChunks:256,skippedChunks:0,degraded:['embedding_failed']})
  assert.deepEqual(progress.map(({phase,readyChunks})=>[phase,readyChunks]),[
    ['checking',0],['embedding',0],['saved',256],['embedding',256],
  ])
  const partialStatus={readyChunks:256,totalChunks:258,degraded:[]}
  assert.deepEqual(await whilePreparing,partialStatus)
  const mark=f.calls.length
  assert.deepEqual(await reference.inspect({chunks:many}),partialStatus)
  const partial=await reference.search({chunks:many,query:'harbor',limit:1,cacheOnly:true})
  assert.deepEqual(partial.degraded,['embedding_pending'])
  assert.deepEqual(partial.candidates[0].reasons,['lexical'])
  assert.equal(f.calls.length,mark)
  await host.close()

  f.control.fail=undefined
  const reopened=(await f.open()).referenceRetrieval
  assert.deepEqual(await reopened.inspect({chunks:many}),partialStatus)
  assert.deepEqual(await reopened.prepare({chunks:many}),{indexedChunks:2,skippedChunks:256,degraded:[]})
  assert.deepEqual(await reopened.inspect({chunks:many}),{readyChunks:258,totalChunks:258,degraded:[]})
  assert.deepEqual(f.calls.slice(mark).map(call=>call.input),[['Harbor segment 256','Harbor segment 257']])
  f.control.fail=()=>true
  const failed=await reopened.search({chunks:many,query:'harbor',limit:1,cacheOnly:true})
  assert.deepEqual(failed.degraded,['embedding_failed'])
  assert.deepEqual(failed.candidates[0].reasons,['lexical'])
  assert.ok(!JSON.stringify(failed).includes(apiKey))
})

test('unconfigured or invalid requests skip HTTP, and an in-flight prepare can be cancelled without saving a cache', {timeout:15000}, async t=>{
  const f=await fixture(t),unconfigured=(await f.open({configured:false})).referenceRetrieval
  assert.deepEqual(unconfigured.status(),{configured:false,model:null})
  assert.deepEqual(await unconfigured.inspect({chunks}),{readyChunks:0,totalChunks:3,degraded:['embedding_unconfigured']})
  const unconfiguredResult=await unconfigured.search({chunks,query:'harbor'})
  assert.deepEqual(unconfiguredResult.degraded,['embedding_unconfigured'])
  assert.equal(unconfiguredResult.candidates[0].id,'common')
  assert.deepEqual(await unconfigured.prepare({chunks}),{indexedChunks:0,skippedChunks:0,degraded:['embedding_unconfigured']})

  const {referenceRetrieval:reference}=await f.open()
  assert.deepEqual(await reference.inspect({chunks:[]}),{readyChunks:0,totalChunks:0,degraded:[]})
  await assert.rejects(reference.inspect({chunks:[chunks[0],chunks[0]]}),{code:'INVALID_REFERENCE_CHUNKS'})
  await assert.rejects(reference.inspect({chunks,signal:AbortSignal.abort()}),{name:'AbortError'})
  await assert.rejects(reference.prepare({chunks:[chunks[0],chunks[0]]}),{code:'INVALID_REFERENCE_CHUNKS'})
  const text='🐚'.repeat(1000)
  await assert.rejects(reference.prepare({chunks:[{id:'over',text:text+'x'}]}),{code:'INVALID_REFERENCE_CHUNKS'})
  await assert.rejects(reference.search({chunks,query:'harbor',limit:65}),{code:'INVALID_SEARCH'})
  assert.deepEqual(f.calls,[])

  const entered=Promise.withResolvers(),release=Promise.withResolvers()
  f.control.beforeResponse=()=>{entered.resolve();return release.promise}
  t.after(()=>release.resolve())
  const controller=new AbortController()
  const pending=reference.prepare({chunks:[{id:'max',text}],signal:controller.signal})
  const rejected=assert.rejects(pending,{name:'AbortError'})
  await entered.promise
  controller.abort()
  await rejected
  release.resolve()
  assert.deepEqual(f.calls.map(call=>call.input),[[text]])
  await assert.rejects(f.readBatches(),{code:'ENOENT'})
})

test('inspecting an unreadable reference cache reports failure without changing the files', async t=>{
  const f=await fixture(t),file=join(f.cacheDirectory,'state.json')
  await mkdir(f.cacheDirectory,{recursive:true})
  await writeFile(file,'{invalid JSON')
  const {referenceRetrieval:reference}=await f.open()
  assert.deepEqual(await reference.inspect({chunks}),{readyChunks:0,totalChunks:3,degraded:['embedding_failed']})
  assert.deepEqual(f.calls,[])
  assert.deepEqual(await readdir(f.cacheDirectory),['state.json'])
  assert.equal(await readFile(file,'utf8'),'{invalid JSON')
})
