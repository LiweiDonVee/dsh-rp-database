import {DatabaseError} from './core.mjs'
import {fingerprint} from './facts.mjs'
import {createVectorIndex} from './index-store.mjs'
import {createReferenceCache} from './reference-cache.mjs'
import {createRetriever} from './retrieval.mjs'

const maxChunkCodePoints=1000

function exceedsChunkLength(text){
  if(text.length<=maxChunkCodePoints)return false
  if(text.length>2*maxChunkCodePoints)return true
  let points=0
  for(const _point of text)if(++points>maxChunkCodePoints)return true
  return false
}

function referenceEntries(chunks) {
  if(!Array.isArray(chunks))
    throw new DatabaseError('INVALID_REFERENCE_CHUNKS', 'Reference chunks must be an array')
  const entries=[],ids=new Set()
  for(const chunk of chunks) {
    const {id,text}=chunk??{}
    if(typeof id!=='string'||!id.trim()||id.length>256||ids.has(id))
      throw new DatabaseError('INVALID_REFERENCE_CHUNKS', 'Reference chunks require unique IDs of at most 256 code units')
    if(typeof text!=='string'||exceedsChunkLength(text)||!text.trim())
      throw new DatabaseError('INVALID_REFERENCE_CHUNKS', 'Each reference chunk requires up to 1000 code points of text')
    ids.add(id)
    entries.push({id,content:text})
  }
  return entries
}

const chunkTexts=entries=>entries.map(({content})=>content)

export function createReferenceRetrieval({directory,embedding,embed,run}) {
  const configured=Boolean(embedding&&embed),model=configured?embedding.model:null
  // Keep the endpoint and credentials in the existing HTTP adapter. The cache only needs the endpoint fingerprint.
  const cacheIdentity=configured?{
    provider:fingerprint(new URL(embedding.baseURL).href.replace(/\/+$/u,'')),
    model,
    policy:'reference-chunk-text-v1',
  }:undefined
  const cache=configured?createReferenceCache(directory,cacheIdentity):undefined
  const index=createVectorIndex({store:cache?.store,embed,config:embedding,cacheIdentity})
  const makeRetriever=embedEntries=>createRetriever({
    minCosineSimilarity:0,embedEntries,embeddingDocument:entry=>entry.content,
  })
  const regular=makeRetriever(index.embedReferenceEntries),cached=makeRetriever(index.embedCachedEntries)
  const service=Object.freeze({
    apiVersion:1,
    status:()=>({configured,model}),
    inspect({chunks,signal}={}) {
      return run(signal, async signal=>{
        const entries=referenceEntries(chunks),totalChunks=entries.length
        if(!configured)return {readyChunks:0,totalChunks,degraded:['embedding_unconfigured']}
        if(!totalChunks)return {readyChunks:0,totalChunks,degraded:[]}
        try{
          const readyChunks=await index.inspectReferenceEntries({entries,signal})
          return {readyChunks,totalChunks,degraded:[]}
        }catch{
          signal?.throwIfAborted()
          return {readyChunks:0,totalChunks,degraded:['embedding_failed']}
        }
      })
    },
    search({query,chunks,limit=4,cacheOnly=false,signal}={}) {
      return run(signal, async signal=>{
        if(typeof query!=='string'||query.length>2048||!query.trim()||
          !Number.isSafeInteger(limit)||limit<0||limit>64||typeof cacheOnly!=='boolean')
          throw new DatabaseError('INVALID_SEARCH', 'Reference search requires a nonempty query of up to 2048 code units and an integer limit between 0 and 64')
        const entries=referenceEntries(chunks)
        if(!entries.length||limit===0) return {candidates:[],degraded:configured?[]:['embedding_unconfigured']}
        const {candidates,degraded}=await (cacheOnly?cached:regular).search({entries,query,limit,signal})
        return {candidates,degraded:degraded.filter(code=>code!=='reranking_unconfigured')}
      })
    },
    prepare({chunks,signal,onProgress}={}) {
      return run(signal, async signal=>{
        const entries=referenceEntries(chunks)
        if(onProgress!==undefined&&typeof onProgress!=='function')
          throw new DatabaseError('INVALID_PROGRESS', 'Reference prepare onProgress must be a function')
        if(!configured)return {indexedChunks:0,skippedChunks:0,degraded:['embedding_unconfigured']}
        const {diagnostics,...counts}=await index.prepareEntries({entries,documents:chunkTexts(entries),signal,onProgress})
        return {...counts,degraded:diagnostics.length?['embedding_failed']:[]}
      })
    },
  })
  return {service,close:()=>cache?.close()}
}
