import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react'

const mime=file=>file.type==='application/pdf'||/\.pdf$/i.test(file.name)?'application/pdf':/\.md$/i.test(file.name)?'text/markdown':'text/plain'
const base64=buffer=>{let value='';for(const byte of new Uint8Array(buffer))value+=String.fromCharCode(byte);return btoa(value)}
const rebuildLabels={all:'重建启用库索引',library:'重建所选版本索引',story:'重建当前故事索引'}
const progressLabels={checking:'已检查缓存',embedding:'正在生成缺失向量',saved:'已写入本组'}
const statusLabels={ready:'可用',pending:'待处理',disabled:'禁用',unconfigured:'未配置'}
const entryKey=(ref,id)=>ref?JSON.stringify([ref.sourceKey,ref.entryId]):id

function VectorIndex({client,state,visible,blocked,busy,setBusy,target,mode,entries}){
  const [index,setIndex]=useState(null),[failure,setFailure]=useState(null),[notice,setNotice]=useState('')
  const [progress,setProgress]=useState(null),[retry,setRetry]=useState(false)
  const [expanded,setExpanded]=useState(false)
  const life=useRef(null)
  const refreshIndex=useCallback(async (scope=life.current)=>{
    const signal=scope?.controller.signal
    if(!signal||signal.aborted)return
    const sequence=++scope.sequence
    try{
      const value=await client.indexState(target,signal)
      if(!signal.aborted&&sequence===scope.sequence)setIndex(value)
    }catch(error){
      if(!signal.aborted&&error.name!=='AbortError'&&sequence===scope.sequence)setIndex({lastErrorCode:error.code??'INDEX_UNAVAILABLE'})
    }
  },[client,target])
  useEffect(()=>{
    if(!visible)return
    const scope={controller:new AbortController(),sequence:0,rebuilding:null}
    life.current=scope
    setIndex(null);setFailure(null);setNotice('');setProgress(null);setRetry(false)
    return ()=>{
      scope.controller.abort()
      if(scope.rebuilding)setBusy('')
    }
  },[client,visible,setBusy])
  useEffect(()=>{if(visible)void refreshIndex()},[state,visible,refreshIndex])

  const configured=state.retrieval?.embedding?.configured
  async function rebuild(){
    const scope=life.current
    if(!scope||scope.controller.signal.aborted||scope.rebuilding||blocked||busy||!configured)return
    const rebuildController=new AbortController()
    const signal=AbortSignal.any([scope.controller.signal,rebuildController.signal])
    const active=()=>life.current===scope&&!scope.controller.signal.aborted
    scope.rebuilding=rebuildController
    setBusy('index');setFailure(null);setNotice('');setProgress(null);setRetry(false)
    try{
      const result=await client.rebuildIndex(target,signal,value=>{if(active()&&!signal.aborted)setProgress(value)})
      signal.throwIfAborted()
      if(result.diagnostics.length){
        setRetry(true)
        setFailure(new Error(result.diagnostics.map(item=>`${item.code} · ${item.message}`).join('；')))
      }else setNotice(`已索引 ${result.indexedChunks} 项，复用 ${result.skippedChunks} 项。`)
    }catch(error){
      if(active()){
        setRetry(true)
        if(signal.aborted||error.name==='AbortError')setNotice('已停止重建。继续重建时会复用已保存的向量。')
        else setFailure(error)
      }
    }finally{
      if(active()){
        await refreshIndex(scope)
        if(active()){scope.rebuilding=null;setBusy('')}
      }
    }
  }

  const statuses=index?.entries
  const running=busy==='index'
  const titles=new Map(entries.map(entry=>[entryKey(entry.ref,entry.id),entry.title]))
  return <>
    {index?.readyChunks!==undefined?<p role="status">索引模型：{index.model??'未配置'}{index.dimension===undefined?'':` · ${index.dimension} 维`}{running&&progress?'':` · 可用 ${index.readyChunks} · 待处理 ${index.staleChunks}`}</p>
      :<p className="rpdb-help" role="status">{index?'无法读取索引状态。':'正在读取索引状态…'}</p>}
    {index?.lastErrorCode&&<p className="rpdb-help">{index.lastErrorCode}</p>}
    {mode==='all'&&<p className="rpdb-help">概览按启用库的向量缓存统计，选择数据库版本或当前故事可查看逐条状态。</p>}
    <button type="button" disabled={blocked||!!busy||!configured} onClick={()=>void rebuild()}>{retry?'继续重建索引':rebuildLabels[mode]}</button>
    {configured&&<p className="rpdb-help">重建会把此范围内缺少向量的启用条目发送给已配置的向量服务。</p>}
    {running&&<>
      {progress?<div className="rpdb-help">
        <label>向量索引进度 <progress max={Math.max(1,progress.totalChunks)} value={progress.readyChunks}/></label>
        <p role="status">{progressLabels[progress.phase]} · 已落盘 {progress.readyChunks} / {progress.totalChunks} · 未完成 {progress.totalChunks-progress.readyChunks}</p>
      </div>:<p className="rpdb-help" role="status">正在检查已保存向量…</p>}
      <button type="button" onClick={()=>life.current?.rebuilding?.abort()}>取消重建</button>
    </>}
    {!running&&progress&&index?.readyChunks===undefined&&<p className="rpdb-help">最后确认已落盘 {progress.readyChunks} / {progress.totalChunks} 条。</p>}
    {failure&&<p className="rpdb-help" role="alert">{failure.message}</p>}
    {notice&&<p className="rpdb-help" role="status">{notice}</p>}
    {statuses&&<details className="rpdb-details rpdb-index-details" open={expanded} onToggle={event=>setExpanded(event.currentTarget.open)}>
      <summary>查看条目向量状态</summary>
      {expanded&&(statuses.length?<ul className="rpdb-index-entries" aria-label="条目向量状态">
        {statuses.map(({entryId,ref,status})=>{
          const key=entryKey(ref,entryId),label=ref?`${ref.sourceKey} / ${ref.entryId}`:entryId
          return <li key={key}><div><strong>{titles.get(key)||'未命名条目'}</strong><small className="rpdb-id">{label}</small></div><span className="rpdb-badge">{statusLabels[status]}</span></li>
        })}
      </ul>:<p className="rpdb-help">此范围内没有条目。</p>)}
    </details>}
  </>
}

export function DocumentPanel({client,state,visible,sessionId,blocked,documentRef,selectedDatabase,selectedEntry,onImported,onRefresh}){
  const [draft,setDraft]=useState(null),[preview,setPreview]=useState(null),[busy,setBusy]=useState(''),[failure,setFailure]=useState(null),[notice,setNotice]=useState('')
  const [requestedMode,setRequestedMode]=useState('')
  const life=useRef(null),fileToken=useRef(0),previewToken=useRef(0)
  const hasLibrary=!!selectedDatabase,hasStory=!!(sessionId&&state.binding)
  const available={all:true,library:hasLibrary,story:hasStory}
  const mode=available[requestedMode]?requestedMode:hasLibrary?'library':hasStory?'story':'all'
  const databaseId=mode==='library'?selectedDatabase.id:undefined
  const version=mode==='library'?selectedDatabase.version:undefined
  const storyId=mode==='story'?sessionId:undefined
  const target=useMemo(()=>databaseId?{databaseId,version}:storyId?{sessionId:storyId}:{},[databaseId,version,storyId])
  const entries=mode==='library'?selectedDatabase.entries:mode==='story'?state.binding.entries??[]:[]
  const active=scope=>scope?.active&&life.current===scope
  async function request(work,scope=life.current){if(!active(scope))throw new DOMException('Cancelled','AbortError');const controller=new AbortController();scope.controllers.add(controller);try{const value=await work(controller.signal);if(!active(scope))throw new DOMException('Cancelled','AbortError');return value}finally{scope.controllers.delete(controller)}}
  useEffect(()=>{if(!visible)return;const scope={active:true,controllers:new Set(),readers:new Set()};life.current=scope;setBusy('');return()=>{scope.active=false;for(const controller of scope.controllers)controller.abort();for(const reader of scope.readers)reader.abort();fileToken.current++;previewToken.current++}},[client,visible,sessionId])
  useEffect(()=>{
    const token=++previewToken.current
    if(!documentRef){setPreview(null);return}
    if(!visible)return
    void request(signal=>client.document(documentRef.documentId,documentRef.version,signal)).then(value=>{if(token===previewToken.current)setPreview(value)}).catch(error=>{if(error.name!=='AbortError'&&token===previewToken.current)setFailure(error)})
  },[documentRef?.documentId,documentRef?.version,selectedDatabase?.id,visible,client])
  async function choose(file){
    const scope=life.current,token=++fileToken.current,capturedRevision=state.revision
    if(!file||!scope?.active)return
    setFailure(null);setNotice('')
    try{
      const buffer=await new Promise((resolve,reject)=>{const reader=new FileReader();scope.readers.add(reader);const done=()=>scope.readers.delete(reader);reader.onload=()=>{done();resolve(reader.result)};reader.onerror=()=>{done();reject(new Error('无法读取资料文件。'))};reader.onabort=()=>{done();reject(new DOMException('Cancelled','AbortError'))};reader.readAsArrayBuffer(file)})
      if(scope.active&&token===fileToken.current)setDraft({name:file.name,mimeType:mime(file),dataBase64:base64(buffer),requestId:crypto.randomUUID(),baseRevision:capturedRevision})
    }catch(error){if(scope.active&&token===fileToken.current&&error.name!=='AbortError')setFailure(error)}
  }
  async function submit(){
    if(!draft||busy||blocked||!active(life.current))return
    const scope=life.current,captured=draft;setBusy('import');setFailure(null);setNotice('')
    try{
      const {baseRevision,...input}=captured,result=await request(signal=>client.importDocument({...input,expectedRevision:baseRevision},signal),scope),document=await request(signal=>client.document(result.documentId,result.version,signal),scope)
      await onImported(result)
      if(active(scope)){setPreview(document);setDraft(null);setNotice(`已导入 ${result.chunkCount} 个资料片段，尚未自动绑定故事。`)}
    }catch(error){if(active(scope)&&error.name!=='AbortError')setFailure(error)}finally{if(active(scope))setBusy('')}
  }
  async function rebase(){const scope=life.current;if(!active(scope))return;setBusy('rebase');try{const next=await onRefresh();if(active(scope)&&next){setDraft(current=>current?{...current,baseRevision:next.revision}:current);setFailure(null)}}catch(error){if(active(scope)&&error.name!=='AbortError')setFailure(error)}finally{if(active(scope))setBusy('')}}
  const edited=preview&&selectedEntry?.provenance?.documentId===preview.document.id&&preview.extraction.chunks.some(chunk=>chunk.ref.chunkId===selectedEntry.provenance.chunkId&&chunk.text!==selectedEntry.content)
  return <section className="rpdb-documents" aria-label="资料与索引">
    <div className="rpdb-section-title"><h3>资料与索引</h3><span>TXT / MD / PDF</span></div>
    <p className="rpdb-help">原始字节独立保留。PDF 只提取文本层；片段存入新来源库，核对后再明确绑定故事。</p>
    <label className="rpdb-field"><span>TXT、Markdown 或 PDF 文件</span><input type="file" accept=".txt,.md,.pdf,text/plain,text/markdown,application/pdf" disabled={blocked||!!busy} onChange={event=>{void choose(event.target.files?.[0]);event.target.value=''}}/></label>
    {draft&&<label className="rpdb-field"><span>资料名称</span><input value={draft.name} disabled={blocked||!!busy} onChange={event=>setDraft({...draft,name:event.target.value,requestId:crypto.randomUUID()})}/></label>}
    <button type="button" disabled={blocked||!!busy||!draft?.name.trim()} onClick={()=>void submit()}>{busy==='import'?'正在提取…':'导入资料'}</button>
    {failure&&<div className="rpdb-message rpdb-warning" role="alert"><p>{failure.code==='REVISION_CONFLICT'?'资料修订冲突，文件与请求 ID 已保留。请核对最新内容后再提交。':failure.message}</p>{failure.code==='REVISION_CONFLICT'&&<button type="button" disabled={!!busy} onClick={()=>void rebase()}>更新资料修订并保留文件</button>}</div>}
    {notice&&<p className="rpdb-help" role="status">{notice}</p>}
    <section className="rpdb-index" aria-label="向量索引状态">
      <label className="rpdb-field"><span>索引范围</span><select value={mode} onChange={event=>setRequestedMode(event.target.value)}>
        {hasLibrary&&<option value="library">所选数据库 · {selectedDatabase.name} · v{selectedDatabase.version}</option>}
        {hasStory&&<option value="story">当前故事</option>}
        <option value="all">启用库概览</option>
      </select></label>
      <VectorIndex key={JSON.stringify(target)} client={client} state={state} visible={visible} blocked={blocked} busy={busy} setBusy={setBusy} target={target} mode={mode} entries={entries}/>
    </section>
    {preview&&<section className="rpdb-document-preview" aria-label="资料提取预览"><h4>{preview.document.name} · v{preview.document.version}</h4><p className="rpdb-hash">原件 SHA-256 · {preview.document.sha256}</p><p className="rpdb-help">{preview.document.extractionVersion} / {preview.document.chunkingVersion}</p>{edited&&<p className="rpdb-help">当前条目已编辑，以下保留原始提取文本。</p>}{preview.diagnostics.map((item,index)=><p key={index} className="rpdb-help">{item.code} · {item.message}</p>)}{preview.extraction.chunks.map(chunk=><article key={chunk.ref.chunkId}><strong>{chunk.ref.page?`第 ${chunk.ref.page} 页 · `:''}第 {chunk.ref.paragraph} 段</strong><pre>{chunk.text}</pre></article>)}{!preview.extraction.chunks.length&&<p className="rpdb-help">没有提取出正文片段。</p>}</section>}
  </section>
}
