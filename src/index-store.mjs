import {textHash} from './documents.mjs'
import {fingerprint} from './facts.mjs'
import {embeddingPending,retrievalDocument,validateVectors} from './retrieval.mjs'

const valid=(vector,dimension)=>Number.isSafeInteger(dimension)&&dimension>0&&Array.isArray(vector)&&vector.length===dimension&&vector.every(value=>typeof value==='number'&&Number.isFinite(value))
const cacheHash=(text,provenance)=>textHash(JSON.stringify([textHash(text),provenance?.extractionVersion??'entry-text-v1',provenance?.chunkingVersion??'entry-single-v1']))
const enabled=entry=>entry.mode!=='disabled'
const rebuildGroupSize=64
const referenceGroupSize=256

function target(entry,text=retrievalDocument(entry),binding=entry.vectorBinding){
  const hash=cacheHash(text,entry.provenance)
  if(!binding)return{entry,text,hash}
  // The hash is part of the key. A late response can only bind its own content version.
  const value={...binding,hash}
  return{entry,text,hash,binding:{key:fingerprint(value),value}}
}

const linked=(binding,cached)=>cached.bindings[binding.key]?.hash===binding.value.hash

export function createVectorIndex({store,embed,config,cacheIdentity,onChange=()=>{}}){
  const identity=config&&embed?(cacheIdentity??{provider:new URL(config.baseURL).href.replace(/\/+$/,''),model:config.model,policy:'retrieval-fields-v2'}):null
  const unconfigured=embed?'EMBEDDING_IDENTITY_REQUIRED':'EMBEDDING_UNCONFIGURED'

  async function recordFailure(error,signal,onPersist=onChange){
    signal?.throwIfAborted()
    if(error?.name==='AbortError')throw error
    await store.cacheWrite(identity,undefined,[],'EMBEDDING_FAILED',[],signal)
    onPersist()
  }

  async function readiness(targets,signal,scoped,dimension){
    const hashes=[...new Set(targets.map(row=>row.hash))]
    const keys=scoped?targets.map(row=>row.binding.key):[]
    const cached=await store.cacheRead(identity,dimension,hashes,keys)
    signal?.throwIfAborted()
    const available=new Set(hashes.filter(hash=>valid(cached.vectors[hash],cached.dimension)))
    const ready=new Set(targets.filter(row=>available.has(row.hash)&&(!scoped||linked(row.binding,cached))).map(row=>row.entry))
    return{cached,ready}
  }

  async function ensure(targets,signal,requiredDimension,{onEmbed,onPersist=onChange}={}){
    signal?.throwIfAborted()
    const unique=new Map(targets.map(({hash,text})=>[hash,text])),hashes=[...unique.keys()]
    const bindings=new Map(targets.filter(row=>row.binding).map(({binding})=>[binding.key,binding]))
    const keys=[...bindings.keys()]
    let cached=await store.cacheRead(identity,requiredDimension,hashes,keys)
    let dimension=requiredDimension??cached.dimension
    const added=[]
    const values=new Map(hashes.filter(hash=>valid(cached.vectors[hash],dimension)).map(hash=>[hash,cached.vectors[hash]]))
    const embedNew=async missing=>{
      signal?.throwIfAborted()
      onEmbed?.()
      return validateVectors(await embed(missing.map(hash=>unique.get(hash)),signal),missing.length)
    }
    const add=(hashes,vectors)=>hashes.forEach((hash,index)=>{
      values.set(hash,vectors[index])
      added.push({hash,vector:vectors[index]})
    })
    const missing=hashes.filter(hash=>!values.has(hash))
    if(missing.length){
      const vectors=await embedNew(missing),actual=vectors[0].length
      if(requiredDimension!==undefined&&actual!==requiredDimension)throw Error('Embedding dimensions changed inside one request')
      if(dimension!==actual){
        dimension=actual
        cached=await store.cacheRead(identity,dimension,hashes,keys)
        values.clear()
        for(const hash of hashes)if(valid(cached.vectors[hash],dimension))values.set(hash,cached.vectors[hash])
      }
      add(missing,vectors)
      const other=hashes.filter(hash=>!values.has(hash))
      if(other.length){
        const more=await embedNew(other)
        if(more[0].length!==dimension)throw Error('Inconsistent embedding dimensions')
        add(other,more)
      }
    }
    signal?.throwIfAborted()
    const unlinked=[...bindings.values()].filter(binding=>dimension!==cached.dimension||!linked(binding,cached))
    if(dimension!==undefined&&(added.length||unlinked.length||cached.activeDimension!==dimension||cached.lastErrorCode)){
      await store.cacheWrite(identity,dimension,added,undefined,unlinked,signal)
      onPersist()
    }
    return{vectors:targets.map(({hash})=>values.get(hash)),indexedChunks:added.length,dimension}
  }

  async function rebuildTargets(entries,{documents,signal,onProgress,scoped,groupSize=rebuildGroupSize}){
    signal?.throwIfAborted()
    const totalChunks=entries.length
    if(!identity||!totalChunks){
      onProgress?.({phase:'checking',readyChunks:0,totalChunks})
      return{indexedChunks:0,skippedChunks:totalChunks,diagnostics:identity?[]:[{code:unconfigured,message:'需明确配置 embedding 提供方与模型后重建。'}]}
    }
    const targets=entries.map((entry,index)=>target(entry,documents?.[index]))
    let ready=new Set(),indexedChunks=0,changed=false
    const progress=phase=>onProgress?.({phase,readyChunks:ready.size,totalChunks})
    const onPersist=()=>{changed=true}
    try{
      const snapshot=await readiness(targets,signal,scoped)
      ready=snapshot.ready
      progress('checking')
      if(ready.size===totalChunks&&!snapshot.cached.lastErrorCode)return{indexedChunks,skippedChunks:totalChunks,diagnostics:[]}
      let dimension=snapshot.cached.dimension,requiredDimension,offset=0
      while(offset<totalChunks){
        const group=targets.slice(offset,offset+groupSize)
        const before=ready.size
        const saved=await ensure(group,signal,requiredDimension,{onEmbed:()=>progress('embedding'),onPersist})
        indexedChunks+=saved.indexedChunks
        if(saved.indexedChunks||saved.dimension!==dimension)requiredDimension=saved.dimension
        if(saved.dimension!==dimension){
          // Earlier bindings may have been for the old dimension. Read the new partition and revisit that prefix.
          dimension=saved.dimension
          ready=(await readiness(targets,signal,scoped,dimension)).ready
          offset=offset===0?group.length:0
          progress('saved')
        }else{
          for(const row of group)ready.add(row.entry)
          offset+=group.length
          if(ready.size!==before)progress('saved')
        }
      }
      return{indexedChunks,skippedChunks:totalChunks-indexedChunks,diagnostics:[]}
    }catch(error){
      try{await recordFailure(error,signal,onPersist)}catch(cause){if(signal?.aborted||cause?.name==='AbortError')throw cause}
      return{indexedChunks,skippedChunks:Math.max(0,ready.size-indexedChunks),diagnostics:[{code:'EMBEDDING_FAILED',message:'本次重建中断。可以继续重建，已保存的向量会被复用。'}]}
    }finally{
      if(changed&&!onProgress)onChange()
    }
  }

  async function searchVectors({query,documents,entries,bindings,signal},groupSize=entries.length){
    try{
      const [queryVector]=validateVectors(await embed([query],signal),1)
      const targets=entries.map((entry,index)=>target(entry,documents[index],bindings?.[index]))
      const vectors=[queryVector]
      for(let offset=0;offset<targets.length;offset+=groupSize){
        const indexed=await ensure(targets.slice(offset,offset+groupSize),signal,queryVector.length)
        for(const vector of indexed.vectors)vectors.push(vector)
      }
      return vectors
    }catch(error){await recordFailure(error,signal);throw error}
  }

  return{
    embedEntries:identity?searchVectors:undefined,
    embedReferenceEntries:identity?input=>searchVectors(input,referenceGroupSize):undefined,
    async inspectReferenceEntries({entries,signal}){
      const targets=entries.map(entry=>target(entry,entry.content))
      const {ready}=await readiness(targets,signal,false)
      return ready.size
    },
    embedCachedEntries:identity?async({query,documents,entries,signal})=>{
      const targets=entries.map((entry,index)=>target(entry,documents[index]))
      const {cached,ready}=await readiness(targets,signal,false)
      if(ready.size!==targets.length)return embeddingPending
      const [vector]=validateVectors(await embed([query],signal),1)
      signal?.throwIfAborted()
      if(vector.length!==cached.dimension){
        // The next prepare can fill the new partition. This caller sends no chunk texts.
        await store.cacheWrite(identity,vector.length,[],undefined,[],signal)
        return embeddingPending
      }
      return[vector,...targets.map(({hash})=>cached.vectors[hash])]
    }:undefined,
    prepareEntries:({entries,documents,signal,onProgress})=>
      rebuildTargets(entries,{documents,signal,onProgress,scoped:false,groupSize:referenceGroupSize}),
    async state({entries,databaseId,version,signal}={}){
      signal?.throwIfAborted()
      const scoped=entries!==undefined||databaseId!==undefined
      const selected=entries??await store.indexEntries({databaseId,version}),active=selected.filter(enabled)
      const{cached,ready}=identity?await readiness(active.map(entry=>target(entry)),signal,scoped):{ready:new Set()}
      signal?.throwIfAborted()
      const result={readyChunks:ready.size,staleChunks:active.length-ready.size}
      if(identity)result.model=config.model
      const lastErrorCode=identity?cached.lastErrorCode:unconfigured
      if(lastErrorCode)result.lastErrorCode=lastErrorCode
      if(scoped){
        const awaiting=identity?'pending':'unconfigured'
        result.entries=selected.map(entry=>({
          entryId:entry.id,
          status:!enabled(entry)?'disabled':ready.has(entry)?'ready':awaiting,
          ...entry.ref?{ref:entry.ref}:{},
        }))
        if(cached?.dimension!==undefined)result.dimension=cached.dimension
      }
      return result
    },
    async rebuild({entries,databaseId,version,databaseIds,signal,onProgress}={}){
      const active=(entries??await store.indexEntries({databaseId,version,databaseIds})).filter(enabled)
      return rebuildTargets(active,{signal,onProgress,scoped:true})
    },
  }
}
