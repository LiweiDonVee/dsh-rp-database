import {randomUUID} from 'node:crypto'
import {mkdir,readdir,readFile,rename,rm,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {fingerprint} from './facts.mjs'

const openCaches=new Map()
const batchName=/^\d{12}-[a-f\d-]+\.json$/u

async function readJson(file){return JSON.parse(await readFile(file,'utf8'))}

function applyBatch(state,{dimension,rows,errorCode}){
  if(errorCode){state.lastErrorCode=errorCode;return}
  state.dimension=dimension
  delete state.lastErrorCode
  const vectors=state.dimensions[dimension]??={}
  for(const {hash,vector} of rows)vectors[hash]=vector
}

function openCache(root,key,directory){
  let tail=Promise.resolve(),state
  function serial(action){
    const result=tail.then(action)
    tail=result.catch(()=>{})
    return result
  }
  async function load(){
    if(state)return state
    // Reuse vectors from 0.3.5 without copying or rewriting its full cache file.
    const legacy=await readJson(join(root,'state.json')).catch(error=>{
      if(error.code!=='ENOENT')throw error
    })
    const provider=legacy?.vectorIndex?.schemaVersion===1?legacy.vectorIndex.providers?.[key]:undefined
    const next={...provider,dimensions:provider?.dimensions??{},sequence:0}
    const files=await readdir(directory).catch(error=>{
      if(error.code!=='ENOENT')throw error
      return []
    })
    for(const file of files.filter(name=>batchName.test(name)).sort()){
      applyBatch(next,await readJson(join(directory,file)))
      next.sequence=Number(file.slice(0,12))+1
    }
    state=next
    return state
  }

  return {
    users:0,serial,
    store:{
      cacheRead(_identity,dimension,hashes=[]){
        return serial(async()=>{
          const cache=await load(),selected=dimension??cache.dimension
          const rows=cache.dimensions[selected]??{},vectors={}
          for(const hash of hashes)if(Object.hasOwn(rows,hash))vectors[hash]=rows[hash]
          return {dimension:selected,activeDimension:cache.dimension,vectors,lastErrorCode:cache.lastErrorCode}
        })
      },
      cacheWrite(_identity,dimension,rows,errorCode,_bindings,signal){
        return serial(async()=>{
          signal?.throwIfAborted()
          const cache=await load()
          if(errorCode&&cache.lastErrorCode===errorCode)return
          const batch=errorCode?{errorCode}:{dimension,rows}
          const name=String(cache.sequence).padStart(12,'0')+'-'+randomUUID()
          const temporary=join(directory,name+'.tmp')
          await mkdir(directory,{recursive:true})
          try{
            await writeFile(temporary,JSON.stringify(batch),{encoding:'utf8',flag:'wx',signal})
            signal?.throwIfAborted()
            await rename(temporary,join(directory,name+'.json'))
          }catch(error){
            await rm(temporary,{force:true})
            throw error
          }
          cache.sequence++
          applyBatch(cache,batch)
        })
      },
    },
  }
}

export function createReferenceCache(directory,identity){
  const root=resolve(directory),key=fingerprint(identity),location=join(root,'batches',key)
  const cacheKey=process.platform==='win32'?location.toLowerCase():location
  const cache=openCaches.get(cacheKey)??openCache(root,key,location)
  openCaches.set(cacheKey,cache)
  cache.users++
  return {store:cache.store,close:()=>{
    cache.users--
    return cache.serial(()=>{if(!cache.users)openCaches.delete(cacheKey)})
  }}
}
