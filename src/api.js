const indexStreamType='application/x-ndjson'
const requestError=(error,status)=>Object.assign(new Error(error?.message||'数据库请求失败，请重试。'),{
  status,code:error?.code,...error?.code==='TURN_ALREADY_COMMITTED'&&typeof error.receiptId==='string'?{receiptId:error.receiptId}:{},
})
const interrupted=()=>Object.assign(new Error('重建连接中断，请继续重建未完成的条目。'),{code:'INDEX_STREAM_INCOMPLETE'})

async function readIndexStream(response,signal,onProgress){
  if(!response.body)throw interrupted()
  const reader=response.body.getReader(),decoder=new TextDecoder()
  let buffer=''
  try{
    for(;;){
      let part
      try{part=await reader.read()}catch{signal?.throwIfAborted();throw interrupted()}
      signal?.throwIfAborted()
      if(part.done)throw interrupted()
      buffer+=decoder.decode(part.value,{stream:true})
      let end=buffer.indexOf('\n')
      while(end!==-1){
        const line=buffer.slice(0,end)
        buffer=buffer.slice(end+1)
        end=buffer.indexOf('\n')
        let frame
        try{frame=JSON.parse(line)}catch{throw interrupted()}
        if(frame?.type==='progress')onProgress(frame)
        else if(frame?.type==='result'&&frame.result&&typeof frame.result==='object')return frame.result
        else if(frame?.type==='error')throw requestError(frame.error,frame.status)
        else throw interrupted()
      }
    }
  }finally{
    void reader.cancel().catch(()=>{})
    reader.releaseLock()
  }
}

export function createRpDatabaseApi(send = (...args) => globalThis.fetch(...args)) {
  async function request(action, input, signal, onProgress) {
    const response = await send(new URL('api/rp-database/request', document.baseURI), {
      method: 'POST', headers: {'content-type': 'application/json',...onProgress?{accept:indexStreamType}:{}}, signal,
      body: JSON.stringify({action, ...input}),
    })
    if(onProgress&&response.ok&&response.headers?.get('content-type')?.split(';',1)[0]===indexStreamType)return readIndexStream(response,signal,onProgress)
    let data
    try { data = await response.json() }
    catch { signal?.throwIfAborted();throw Object.assign(new Error('无法读取数据库响应，请重试。'), {status: response.status}) }
    if (!response.ok || data?.error) throw requestError(data?.error,response.status)
    if (!data || typeof data !== 'object') throw new Error('数据库响应不完整，请重新载入。')
    return data
  }
  return {
    importDocument: (input,signal) => request('importDocument',input,signal),
    document: (documentId,version,signal) => request('document',{documentId,...version===undefined?{}:{version}},signal),
    indexState: (input,signal) => request('indexState',input??{},signal),
    rebuildIndex: (input,signal,onProgress) => request('rebuildIndex',input??{},signal,onProgress),
    state: (sessionId, signal) => request('state', sessionId ? {sessionId} : {}, signal),
    database: (databaseId, version, signal) => request('database', {databaseId, ...(version === undefined ? {} : {version})}, signal),
    source: (sourceId, signal) => request('source', {sourceId}, signal),
    create: (name, expectedRevision, signal) => request('create', {name, expectedRevision}, signal),
    import: (rawText, options, signal) => request('import', {rawText, ...options}, signal),
    save: (database, expectedRevision, signal) => request('save', {database, expectedRevision}, signal),
    bind: (sessionId, input, signal) => request('bind', {sessionId, ...input}, signal),
    bindSources: (sessionId, input, signal) => request('bindSources', {sessionId, ...input}, signal),
    effectiveV2: (sessionId, signal) => request('effectiveV2', {sessionId}, signal),
    catalogV2: (sessionId, signal) => request('catalogV2', {sessionId}, signal),
    readV2: (sessionId, refs, signal) => request('readV2', {sessionId, refs}, signal),
    searchV2: (sessionId, query, signal) => request('searchV2', {sessionId, query}, signal),
    search: (sessionId, query, signal) => request('search', {sessionId, query}, signal),
    subscribe(sessionId, onEvent, onError) {
      const url = new URL('api/rp-database/events', document.baseURI)
      url.searchParams.set('sessionId', sessionId)
      const source = new EventSource(url)
      for (const type of ['connected', 'changed']) source.addEventListener(type, event => {
        let data
        try { data = JSON.parse(event.data) } catch { return }
        if (data?.sessionId === sessionId) onEvent({...data, type})
      })
      source.onerror = onError
      return () => source.close()
    },
  }
}
