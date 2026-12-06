import {DatabaseError} from './core.mjs'
import {fingerprint} from './facts.mjs'
import {createVectorIndex} from './index-store.mjs'
import {createRetriever} from './retrieval.mjs'
import {createDatabaseStore} from './store.mjs'

const maxChunks=4096
const maxChunkCodePoints=1000
const maxCorpusLength=2*1024*1024

function referenceEntries(chunks) {
  if(!Array.isArray(chunks)||chunks.length>maxChunks)
    throw new DatabaseError('INVALID_REFERENCE_CHUNKS', 'Reference chunks must be an array of at most 4096 items')
  const entries=[],ids=new Set()
  let corpusLength=0
  for(const chunk of chunks) {
    const {id,text}=chunk??{}
    if(typeof id!=='string'||!id.trim()||id.length>256||ids.has(id))
      throw new DatabaseError('INVALID_REFERENCE_CHUNKS', 'Reference chunks require unique IDs of at most 256 code units')
    if(typeof text!=='string'||text.length>2*maxChunkCodePoints||!text.trim()||[...text].length>maxChunkCodePoints)
      throw new DatabaseError('INVALID_REFERENCE_CHUNKS', 'Each reference chunk requires up to 1000 code points of text')
    corpusLength+=text.length
    if(corpusLength>maxCorpusLength)
      throw new DatabaseError('INVALID_REFERENCE_CHUNKS', 'Reference chunks may contain at most 2097152 code units in total')
    ids.add(id)
    entries.push({id,content:text})
  }
  return entries
}

const chunkTexts=entries=>entries.map(({content})=>content)

export function createReferenceRetrieval({directory,embedding,embed,run}) {
  const configured=Boolean(embedding&&embed),model=configured?embedding.model:null
  const store=createDatabaseStore({directory})
  // Keep the endpoint and credentials in the existing HTTP adapter. The cache only needs the endpoint fingerprint.
  const cacheIdentity=configured?{
    provider:fingerprint(new URL(embedding.baseURL).href.replace(/\/+$/u,'')),
    model,
    policy:'reference-chunk-text-v1',
  }:undefined
  const index=createVectorIndex({store,embed,config:embedding,cacheIdentity})
  const makeRetriever=embedEntries=>createRetriever({
    minCosineSimilarity:0,
    embedEntries:embedEntries&& (input=>embedEntries({...input,documents:chunkTexts(input.entries)})),
  })
  const regular=makeRetriever(index.embedEntries),cached=makeRetriever(index.embedCachedEntries)
  return Object.freeze({
    apiVersion:1,
    status:()=>({configured,model}),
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
    prepare({chunks,signal}={}) {
      return run(signal, async signal=>{
        const entries=referenceEntries(chunks)
        if(!configured)return {indexedChunks:0,skippedChunks:0,degraded:['embedding_unconfigured']}
        const {diagnostics,...counts}=await index.prepareEntries({entries,documents:chunkTexts(entries),signal})
        return {...counts,degraded:diagnostics.length?['embedding_failed']:[]}
      })
    },
  })
}
