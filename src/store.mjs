import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseError, importDatabase, validateDatabase } from './core.mjs';
import {applyScopedOperations,entryKey,legacySnapshot,sourceBindings} from './references.mjs';
import {factCommit,fingerprint,storySeed,validateFactState} from './facts.mjs';
import {candidateVisible,changeVisible,checkPreconditions,decisionApplied,decisionView,generationConfirmed,initialCandidate,reviewRoundView,worldState,originActive,preconditions,receiptVisible,runVisible} from './fact-review.mjs';
import {createFactReviewStorage} from './fact-review-storage.mjs';
import {contentPayload,publicSource} from './transfer.mjs';
import {documentContent,validateChunkReferences} from './document-types.mjs';
import {CHUNKING_VERSION,EXTRACTION_VERSION,chunkPages,textHash} from './documents.mjs';
import {checkExportDatabaseRefs,exportDatabaseState,restoreEnvelope,restoreConflicts,restoreTransport,sessionIds,validateCanonicalState} from './state-transfer.mjs';

// One writer queue per absolute directory, shared by every handle in this process.
const queues = new Map();
const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
const error = (code, message, status = 400) => { throw new DatabaseError(code, message, status); };
const receiptOrder=(left,right)=>left.receipt.source.turnStartSeq-right.receipt.source.turnStartSeq||(left.receipt.factRevision??0)-(right.receipt.factRevision??0)||left.receipt.databaseRevision-right.receipt.databaseRevision;
function identifier(value, label) {
  if (typeof value !== 'string' || !value.trim()) error('INVALID_DATA', `${label} must be a nonempty string`);
  return value;
}
function anchorSet(activeAnchors) {
  if (activeAnchors === undefined) return undefined;
  if (!Array.isArray(activeAnchors) || activeAnchors.some(anchor => typeof anchor !== 'string' || !anchor.trim())) error('INVALID_ANCHOR', 'Active anchors must be an array of nonempty strings');
  return new Set(activeAnchors);
}

function migrateV1(state) {
  for (const record of Object.values(state.sessions)) {
    const qualify = id => ({sourceKey:'legacy',entryId:id});
    record.binding = {schemaVersion:2,sources:[{key:'legacy',databaseId:record.databaseId,version:record.version}],factEntryRefs:[]};
    record.baseline = record.baseline.map(entry => ({...entry,ref:qualify(entry.id),sourceVersion:record.version}));
    record.baselineNotes = (record.baselineNotes ?? []).map(({id,...note}) => ({...note,ref:qualify(id)}));
    record.reservedKeys = record.reservedIds.map(id => entryKey(qualify(id)));
    record.changes = record.changes.map(change => ({...change,additionSourceKey:'legacy',operations:change.operations.map(operation => {
      if (operation.op === 'add') return operation;
      const {id,...rest} = operation;return {...rest,ref:qualify(id)};
    })}));
    delete record.databaseId;delete record.version;delete record.reservedIds;
  }
  state.schemaVersion = 2;
  return state;
}

export function createDatabaseStore({ directory }) {
  identifier(directory, 'Store directory');
  const root = resolve(directory);
  const queueKey = process.platform === 'win32' ? root.toLowerCase() : root;
  const statePath = join(root, 'state.json');
  async function readState() {
    try {
      const state = JSON.parse(await readFile(statePath, 'utf8'));
      if (![1,2].includes(state.schemaVersion) || !Number.isSafeInteger(state.revision) || !state.databases || !state.sessions || !state.sources) error('STORE_CORRUPT', 'Unsupported or invalid database state', 500);
      if (state.schemaVersion === 1) {migrateV1(state);await writeState(state);}
      return state;
    } catch (cause) {
      if (cause.code === 'ENOENT') return { schemaVersion: 2, revision: 0, databases: {}, sources: {}, sessions: {} };
      if (cause instanceof SyntaxError) error('STORE_CORRUPT', 'Invalid database state JSON', 500);
      throw cause;
    }
  }
  async function writeState(state) {
    await mkdir(root, { recursive: true });
    const temporary = join(root, `.state-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(state), { encoding: 'utf8', flag: 'wx' });
      await rename(temporary, statePath);
    } catch (cause) {
      await rm(temporary, { force: true });
      throw cause;
    }
  }
  function serial(action) {
    const previous = queues.get(queueKey) ?? Promise.resolve();
    const result = previous.then(action);
    const settled = result.then(() => {}, () => {});
    queues.set(queueKey, settled);
    void settled.then(() => { if (queues.get(queueKey) === settled) queues.delete(queueKey); });
    return result;
  }
  const read = action => serial(async () => structuredClone(action(await readState())));
  const mutate = (expectedRevision, action, recover) => serial(async () => {
    const state = await readState();
    const recovered = recover?.(state);
    if (recovered !== undefined) return structuredClone(recovered);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) error('INVALID_REVISION', 'An expectedRevision is required');
    if (expectedRevision !== state.revision) error('REVISION_CONFLICT', 'Database state changed; reload before saving', 409);
    const result = action(state);
    state.revision++;
    await writeState(state);
    return structuredClone({ ...result, revision: state.revision });
  });
  function versions(state, id) {
    const value = state.databases[hash(identifier(id, 'Database ID'))];
    if (!value) error('NOT_FOUND', 'Database not found', 404);
    return value.versions;
  }
  function sourceVersion(state, id, version) {
    const list = versions(state, id);
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) error('INVALID_DATA', 'Version must be a positive integer');
    const found = version === undefined ? list.at(-1) : list.find(item => item.database.version === version);
    if (!found) error('NOT_FOUND', 'Database version not found', 404);
    return found;
  }
  function sessionRecord(state, id) {
    const record = state.sessions[hash(identifier(id, 'Session ID'))];
    if (!record) error('NOT_FOUND', 'Session database is not bound', 404);
    return record;
  }
  function project(record, { activeAnchors, currentAnchor,view } = {}) {
    const active = anchorSet(activeAnchors);
    if (currentAnchor !== undefined) identifier(currentAnchor, 'Current anchor');
    let entries = structuredClone(record.baseline);
    const changes = record.changes.filter(change => (active === undefined || active.has(change.anchor))&&changeVisible(record,change,view));
    const notes = (record.baselineNotes ?? []).filter(note => note.anchor === currentAnchor && (active === undefined || active.has(note.anchor)));
    for (const change of changes) {
      let applied;
      try { applied = applyScopedOperations(entries, change.operations,{allowFacts:true,additionSourceKey:change.additionSourceKey ?? '@session'}); } catch {
        error('ANCHOR_CONFLICT', 'Active database changes depend on excluded or incompatible changes', 409);
      }
      entries = applied.entries;
      if (change.anchor === currentAnchor) notes.push(...applied.notes.map(note => ({ ...note, anchor: change.anchor })));
    }
    const order=new Map([...record.binding.sources.map((source,index)=>[source.key,index]),['@session',record.binding.sources.length]]);
    entries.sort((left,right)=>(order.get(left.ref.sourceKey) ?? order.size)-(order.get(right.ref.sourceKey) ?? order.size));
    return {binding:structuredClone(record.binding),entries,notes,changes};
  }
  function applyChange(record, operations, {anchor,activeAnchors,currentAnchor,view,additionSourceKey='@session',allowFacts=false}) {
    if (typeof anchor !== 'string' || !anchor.trim()) error('INVALID_ANCHOR', 'Agent mutations require an explicit canonical anchor');
    const effective = project(record,{activeAnchors,currentAnchor,view});
    if (!Array.isArray(operations)) error('INVALID_OPERATION', 'Operations must be an array');
    const reserved = new Set(record.reservedKeys);
    for (const operation of operations) if (operation?.op === 'add' && reserved.has(entryKey({sourceKey:additionSourceKey,entryId:operation.entry?.id}))) error('DUPLICATE_ID','Entry ID is already inherited or used');
    const applied = applyScopedOperations(effective.entries,operations,{additionSourceKey,allowFacts,factEntryRefs:record.binding.factEntryRefs});
    if (allowFacts) validateFactState(applied.entries,record.binding.factEntryRefs);
    const change = {id:randomUUID(),anchor,operations:structuredClone(operations),additionSourceKey};
    record.changes.push(change);
    for (const operation of operations) if (operation.op === 'add') reserved.add(entryKey({sourceKey:additionSourceKey,entryId:operation.entry.id}));
    record.reservedKeys = [...reserved];
    const nextActive = activeAnchors === undefined ? undefined : [...new Set([...activeAnchors,anchor])];
    return {session:project(record,{activeAnchors:nextActive,currentAnchor:currentAnchor ?? anchor,view}),entries:applied.entries,changeId:change.id};
  }
  function projectedReceipt(receipt,sessionId) {
    return {...receipt,...receipt.sessionId === sessionId ? {} : {sessionId,originSessionId:receipt.sessionId}};
  }
  function activeReceipt(item,activeAnchors,record,view) {
    const active=anchorSet(activeAnchors);
    return (!active || active.has(item.receipt.source.assistantMessageId))&&(!record||receiptVisible(record,item,view));
  }
  function factReview(record,sessionId,options={}) {
    const receipts=(record.receipts??[]).filter(item=>activeReceipt(item,options.activeAnchors,record,options.view));
    const view=options.view??{events:[],activeAnchors:options.activeAnchors??[]};
    const rounds=(record.factRounds??[]).map(round=>reviewRoundView(record,round,sessionId,view,receipts));
    const activeRoundIds=new Set(rounds.filter(round=>originActive(round,view)).map(round=>round.roundId));
    const decisions=(record.factDecisions??[]).filter(decision=>activeRoundIds.has(decision.roundId)&&(decision.request.sessionId===sessionId||decisionApplied(record,decision,view))).map(decision=>decisionView(record,decision,view,liveAttempts)).filter(Boolean);
    const eligible=rounds.filter(round=>round.blockCode!=='INACTIVE_SOURCE'&&(round.activeReceiptId||round.pendingCandidateId));
    const latest=eligible.sort((a,b)=>a.source.turnStartSeq-b.source.turnStartSeq).at(-1);
    const latestReceipt=receipts.filter(item=>item.receipt.kind==='turn').sort(receiptOrder).at(-1)?.receipt;
    const latestId=latest&&(!latestReceipt||latest.source.turnStartSeq>=latestReceipt.source.turnStartSeq)?latest.roundId:null;
    for(const round of rounds){
      round.latest=round.roundId===latestId;round.canRegenerate=round.latest;
      if(!round.latest&&!round.blockCode)round.blockCode='FACT_ROUND_NOT_LATEST';
      if(round.latest){
        const stored=record.factRounds.find(value=>value.roundId===round.roundId),conditions=round.activeReceiptId?stored.receiptPreconditions?.[round.activeReceiptId]:stored.writePreconditions;
        try{if(!conditions)error('LEGACY_BASELINE_UNAVAILABLE','This round has no reliable write preconditions',409);checkPreconditions(project(record,options).entries,conditions);}
        catch(error){round.canRegenerate=false;round.blockCode=error.code;}
        if(decisions.some(decision=>decision.roundId===round.roundId&&decision.status!=='applied'&&record.factDecisions.find(stored=>stored.operationId===decision.operationId)?.status!=='failed')){round.canRegenerate=false;round.blockCode='FACT_REVIEW_PENDING';}
      }
    }
    const groups=rounds.filter(round=>round.blockCode!=='INACTIVE_SOURCE').map(round=>({roundId:round.roundId,source:round.source,activeReceiptId:round.activeReceiptId,factRevision:receipts.find(item=>item.receipt.id===round.activeReceiptId)?.receipt.factRevision??null,pendingCandidateId:round.pendingCandidateId}));
    return{rounds,decisions,projection:{schemaVersion:1,latestRoundId:latestId,groups}};
  }
  function pendingReview(record,options) {
    const state=factReview(record,record.id,options);
    return state.rounds.some(round=>round.blockCode!=='INACTIVE_SOURCE'&&round.pendingCandidateId)||state.decisions.some(decision=>decision.status!=='applied'&&record.factDecisions.find(stored=>stored.operationId===decision.operationId)?.status!=='failed');
  }
  function createRound(record,sessionId,normalized,options,{proposal=false}={}) {
    const effective=project(record,options),candidate=initialCandidate(record,effective.entries,normalized),roundId=randomUUID(),id=randomUUID(),createdAt=new Date().toISOString();
    const round={roundId,version:1,sessionId,turnKey:normalized.turnKey,source:normalized.source,base:worldState(effective.entries,record.binding.factEntryRefs),baseChangeIds:effective.changes.map(change=>change.id),capture:normalized.capture,candidates:[{id,roundId,createdAt,origin:'main-gm',payload:candidate.payload,payloadHash:fingerprint(candidate.payload)}],pendingCandidateId:proposal?id:null,approvalRequired:proposal,initialApprovalRequired:proposal,fixedOperations:candidate.fixedOperations,writePreconditions:candidate.writePreconditions,initialFingerprint:fingerprint((({expectedRevision:_revision,...content})=>content)(normalized)),initialRequest:normalized};
    record.factReviewVersion=1;(record.factRounds??=[]).push(round);return round;
  }
  function pinnedDocument(state,id,version) {
    const versions=state.documents?.[hash(identifier(id,'Document ID'))]?.versions;
    const found=version===undefined?versions?.at(-1):versions?.find(value=>value.document.version===version);
    if(!found)error('DOCUMENT_NOT_FOUND','Document version is unavailable',404);
    return found;
  }
  function referencedDocuments(state,database,extra=[]) {
    const refs=new Map(extra.map(ref=>[JSON.stringify([ref.documentId,ref.version]),ref]));
    for(const entry of database.entries)if(entry.provenance){const p=entry.provenance,ref={documentId:p.documentId,version:p.documentVersion};refs.set(JSON.stringify([ref.documentId,ref.version]),ref);}
    const documents=[...refs.values()].map(ref=>{const value=pinnedDocument(state,ref.documentId,ref.version);return{document:value.document,extraction:value.extraction};});
    validateChunkReferences(database.entries,documents);return documents;
  }
  const liveAttempts=new Set();
  const reviewStorage=createFactReviewStorage({read,sessionRecord,project,applyChange,review:factReview,projectedReceipt,liveAttempts,write:(sessionId,action)=>serial(async()=>{
    const state=await readState(),result=action(sessionRecord(state,sessionId),state);
    if(result.changed!==false){state.revision++;await writeState(state);}
    return structuredClone(result.value);
  })});
  return {
    directory:root,
    stageFactCandidate:(input,options)=>reviewStorage.stage(input,options),
    recordFactDecision:(input,options)=>reviewStorage.record(input,options),
    finalizeFactDecision:(input,options)=>reviewStorage.finalize(input,options),
    factDecision:(sessionId,operationId,options)=>reviewStorage.decision(sessionId,operationId,options),
    checkExportDatabaseRefs(refs) {return read(state=>checkExportDatabaseRefs(state,refs));},
    exportState(input) {return read(state=>exportDatabaseState(state,sessionIds(input.sessionIds),input.additionalDatabaseRefs));},
    preflightRestore(input) {
      return read(state=>{
        try{
          const ids=sessionIds(input.sessionIds),restored=restoreEnvelope(input.state,ids),digest=fingerprint({sessionIds:[...ids].sort(),state:input.state}),owned=Object.values(state.restoreJobs??{}).some(job=>job.fingerprint===digest);
          const conflicts=restoreConflicts(state,restored,ids,{allowOwned:owned});return{supported:conflicts.length===0,conflicts,requirements:[]};
        }catch(error){return{supported:false,conflicts:[{code:error.code?.startsWith('RESTORE_')?error.code:'RESTORE_PAYLOAD_INVALID',id:'payload'}],requirements:error.code==='RESTORE_REQUIREMENT_MISSING'?[error.message]:[]};}
      });
    },
    async restoreReplay(input) {
      restoreTransport(input);
      return read(state=>{const previous=state.restoreJobs?.[hash(input.restoreId)];if(!previous)return null;const digest=fingerprint({sessionIds:[...input.sessionIds].sort(),state:input.state});if(previous.fingerprint!==digest)error('RESTORE_ID_CONFLICT','This restore ID already owns different state or sessions',409);return previous.result;});
    },
    async restoreState(input,views) {
      const ids=restoreTransport(input),restored=restoreEnvelope(input.state,ids),digest=fingerprint({sessionIds:[...ids].sort(),state:input.state}),restoreKey=hash(input.restoreId);
      return mutate(input.expectedRevision,state=>{
        const conflicts=restoreConflicts(state,restored,ids);if(conflicts.length)error(conflicts[0].code,'Destination identity or content conflicts with this restore',409);
        validateCanonicalState(restored,views);
        for(const source of restored.payload.sources)state.sources[hash(source.id)]??=source;
        for(const record of restored.payload.databases){const current=state.databases[hash(record.id)]??={versions:[]};for(const item of record.versions)if(!current.versions.some(value=>value.database.version===item.database.version))current.versions.push(item);current.versions.sort((a,b)=>a.database.version-b.database.version);}
        for(const record of restored.payload.documents){const current=(state.documents??={})[hash(record.id)]??={versions:[]};for(const item of record.versions)if(!current.versions.some(value=>value.document.version===item.document.version))current.versions.push(item);current.versions.sort((a,b)=>a.document.version-b.document.version);}
        for(const record of restored.payload.sessions)state.sessions[hash(record.id)]=record;
        const result={revision:state.revision+1,restoredSessionIds:ids};(state.restoreJobs??={})[restoreKey]={fingerprint:digest,result};return result;
      },state=>{const previous=state.restoreJobs?.[restoreKey];if(!previous)return undefined;if(previous.fingerprint!==digest)error('RESTORE_ID_CONFLICT','This restore ID already owns different state or sessions',409);return previous.result;});
    },
    indexEntries({databaseId,version,databaseIds}={}) {
      return read(state=>{
        const selected=databaseId!==undefined?[sourceVersion(state,databaseId,version)]
          :databaseIds!==undefined?[...new Set(databaseIds)].map(id=>sourceVersion(state,id))
          :Object.values(state.databases).map(record=>record.versions.at(-1));
        return selected.flatMap(({database})=>database.entries.map(entry=>({
          ...entry,vectorBinding:{databaseId:database.id,databaseVersion:database.version,entryId:entry.id,entryVersion:entry.version},
        })));
      });
    },
    cacheRead(identity,dimension,hashes=[],bindingKeys=[]) {
      return read(state=>{
        const provider=state.vectorIndex?.schemaVersion===1?state.vectorIndex.providers?.[fingerprint(identity)]:undefined;
        const d=dimension??provider?.dimension,rows=provider?.dimensions?.[d]??{},links=provider?.bindings?.[d]??{};
        return {
          dimension:d,activeDimension:provider?.dimension,
          vectors:Object.fromEntries(hashes.filter(key=>Object.hasOwn(rows,key)).map(key=>[key,rows[key]])),
          bindings:Object.fromEntries(bindingKeys.filter(key=>Object.hasOwn(links,key)).map(key=>[key,links[key]])),
          ...provider?.lastErrorCode?{lastErrorCode:provider.lastErrorCode}:{},
        };
      });
    },
    cacheWrite(identity,dimension,rows,errorCode,bindings=[],signal) {
      return serial(async()=>{
        const state=await readState();
        signal?.throwIfAborted();
        if(state.vectorIndex?.schemaVersion!==1)state.vectorIndex={schemaVersion:1,providers:{}};
        const provider=state.vectorIndex.providers[fingerprint(identity)]??={identity,dimensions:{}};
        if(errorCode)provider.lastErrorCode=errorCode;
        else{
          provider.dimension=dimension;delete provider.lastErrorCode;
          const values=provider.dimensions[dimension]??={};
          for(const row of rows)values[row.hash]=row.vector;
          if(bindings.length){
            const links=(provider.bindings??={})[dimension]??={};
            for(const {key,value} of bindings)links[key]=value;
          }
        }
        await writeState(state);
      });
    },
    contentRevision() {return read(state=>({revision:state.revision}));},
    exportContent({databaseId,version}) {
      return read(state=>{const pinned=sourceVersion(state,databaseId,version),source=pinned.sourceId?state.sources[hash(pinned.sourceId)]:undefined,documents=referencedDocuments(state,pinned.database,pinned.documentRefs);return{database:pinned.database,...source?{source:publicSource(source)}:{},...documents.length?{documents}:{}};});
    },
    async importContent(input) {
      identifier(input.requestId,'Request ID');
      const payload=contentPayload(input),digest=fingerprint({method:'importContent',...payload}),requestKey=hash(input.requestId);
      return mutate(input.expectedRevision,state=>{
        const database={...payload.database,id:randomUUID(),version:1},documentMappings={},documentRefs=[];let sourceId;
        if(payload.source){
          sourceId=randomUUID();const source={...payload.source,id:sourceId};
          if(source.rawText!==undefined){
            try{source.importReport=importDatabase(source.rawText).source.importReport;}catch{/* Foreign inert provenance need not be a current JSON importer format. */}
          }
          state.sources[hash(sourceId)]=source;
        }
        for(const value of payload.documents??[]){
          const id=randomUUID(),document={...value.document,id,version:1,databaseId:database.id},extraction={text:value.extraction.text,chunks:value.extraction.chunks.map(chunk=>({...chunk,ref:{...chunk.ref,documentId:id,documentVersion:1}}))};
          documentMappings[JSON.stringify([value.document.id,value.document.version])]={documentId:id,version:1};documentRefs.push({documentId:id,version:1});
          (state.documents??={})[hash(id)]={versions:[{document,extraction,diagnostics:[]}]};
        }
        database.entries=database.entries.map(entry=>{if(!entry.provenance)return entry;const p=entry.provenance,mapping=documentMappings[JSON.stringify([p.documentId,p.documentVersion])];return{...entry,provenance:{...p,documentId:mapping.documentId,documentVersion:mapping.version}};});
        referencedDocuments(state,database,documentRefs);
        state.databases[hash(database.id)]={versions:[{database,...sourceId?{sourceId}:{},...documentRefs.length?{documentRefs}:{}}]};
        const result={revision:state.revision+1,databaseId:database.id,version:1,...sourceId?{sourceId}:{},...documentRefs.length?{documentMappings}:{}};
        (state.importRequests??={})[requestKey]={fingerprint:digest,result};return result;
      },state=>{const existing=state.importRequests?.[requestKey];if(!existing)return undefined;if(existing.fingerprint!==digest)error('REQUEST_ID_CONFLICT','This request ID already owns different content',409);return existing.result;});
    },
    async importDocument(input,extracted) {
      identifier(input.name,'Document name');identifier(input.requestId,'Request ID');
      const dataBase64=extracted.bytes.toString('base64'),digest=fingerprint({method:'importDocument',name:input.name,mimeType:input.mimeType,dataBase64}),requestKey=hash(input.requestId);
      return mutate(input.expectedRevision,state=>{
        const id=randomUUID(),databaseId=randomUUID(),sourceId=randomUUID(),chunks=chunkPages(extracted.pages);
        const document={id,version:1,name:input.name,mimeType:input.mimeType,sha256:textHash(extracted.bytes),dataBase64,databaseId,extractionVersion:EXTRACTION_VERSION,chunkingVersion:CHUNKING_VERSION};
        const extraction={text:extracted.pages.map(page=>page.text).join('\n\n'),chunks:chunks.map(({chunkId,page,paragraph,text,sha256})=>({ref:{documentId:id,documentVersion:1,chunkId,...page===undefined?{}:{page},paragraph},text,sha256}))};
        documentContent({document,extraction});
        const database=validateDatabase({id:databaseId,name:input.name,version:1,entries:extraction.chunks.map(chunk=>({id:chunk.ref.chunkId,title:`${input.name} · ${chunk.ref.page?`第${chunk.ref.page}页`: `段落${chunk.ref.paragraph}`}`,content:chunk.text,provenance:{...chunk.ref,kind:'document-chunk',extractionVersion:EXTRACTION_VERSION,chunkingVersion:CHUNKING_VERSION,textSha256:chunk.sha256}}))});
        (state.documents??={})[hash(id)]={versions:[{document,extraction,diagnostics:extracted.diagnostics}]};
        state.sources[hash(sourceId)]={id:sourceId,format:'document',dataBase64,sha256:document.sha256,provenance:{name:input.name,mimeType:input.mimeType},importReport:{format:'document',entryCount:chunks.length,diagnostics:extracted.diagnostics}};
        state.databases[hash(databaseId)]={versions:[{database,sourceId,documentRefs:[{documentId:id,version:1}]}]};
        const result={revision:state.revision+1,documentId:id,version:1,databaseId,sourceKeySuggestion:`document-${id.slice(0,8)}`,diagnostics:extracted.diagnostics,chunkCount:chunks.length};
        (state.importRequests??={})[requestKey]={fingerprint:digest,result};return result;
      },state=>{const existing=state.importRequests?.[requestKey];if(!existing)return undefined;if(existing.fingerprint!==digest)error('REQUEST_ID_CONFLICT','This request ID already owns different content',409);return existing.result;});
    },
    document({documentId,version}) {return read(state=>{const value=pinnedDocument(state,documentId,version);return{document:value.document,extraction:value.extraction,diagnostics:value.diagnostics};});},
    bindings() {
      return read(state => Object.values(state.sessions).map(record => ({sessionId:record.id,databaseId:record.binding.sources[0]?.databaseId,version:record.binding.sources[0]?.version})));
    },
    bindingsV2() {return read(state => Object.values(state.sessions).map(record => ({sessionId:record.id,binding:record.binding})));},
    snapshot() {
      return read(state => ({ revision: state.revision, databases: Object.values(state.databases).map(record => {
        const latest = record.versions.at(-1);
        return { id: latest.database.id, name: latest.database.name, version: latest.database.version, entryCount: latest.database.entries.length, sourceId: latest.sourceId,...latest.documentRefs?{documentRefs:latest.documentRefs}:{} };
      }) }));
    },
    database(id, version) { return read(state => sourceVersion(state, id, version).database); },
    source(sourceId) {
      return read(state => {
        const source = state.sources[hash(identifier(sourceId, 'Source ID'))];
        if (!source) error('NOT_FOUND', 'Source not found', 404);
        return source;
      });
    },
    importSource(rawText, { name, expectedRevision } = {}) {
      return mutate(expectedRevision, state => {
        const { database, source, diagnostics } = importDatabase(rawText, { name });
        referencedDocuments(state,database);
        state.databases[hash(database.id)] = { versions: [{ database, sourceId: source.id }] };
        state.sources[hash(source.id)] = source;
        return { databaseId: database.id, version: database.version, sourceId: source.id, diagnostics };
      });
    },
    saveDatabase(value, { expectedRevision } = {}) {
      return mutate(expectedRevision, state => {
        const database = validateDatabase(value);
        referencedDocuments(state,database);
        const record = state.databases[hash(database.id)];
        let sourceId;
        if (record) {
          const latest = record.versions.at(-1);
          if (database.version !== latest.database.version) error('VERSION_CONFLICT', 'Save requires the latest explicit database base version', 409);
          sourceId = latest.sourceId;
          const prior = new Map(latest.database.entries.map(entry => [entry.id, entry]));
          database.entries = database.entries.map(entry => {
            const old = prior.get(entry.id);
            if (!old) return { ...entry, version: 1 };
            const changed = JSON.stringify({ ...old, version: 0 }) !== JSON.stringify({ ...entry, version: 0 });
            return { ...entry, version: old.version + Number(changed) };
          });
          database.version++;
          record.versions.push({ database, sourceId,...latest.documentRefs?{documentRefs:latest.documentRefs}:{} });
        } else {
          if (database.version !== 1) error('VERSION_CONFLICT', 'A new database must start at version 1', 409);
          state.databases[hash(database.id)] = { versions: [{ database }] };
        }
        return { databaseId: database.id, version: database.version, sourceId };
      });
    },
    bindSession(sessionId, { databaseId, version, expectedRevision } = {}) {
      return mutate(expectedRevision, state => {
        identifier(sessionId, 'Session ID');
        if (state.sessions[hash(sessionId)]?.initialization) error('STORY_RESTART_REQUIRED','An initialized GM story cannot reset its facts or receipts; create a new story',409);
        if (!Number.isSafeInteger(version) || version < 1) error('INVALID_DATA', 'Binding requires an explicit source version');
        const source = sourceVersion(state, databaseId, version);
        const baseline = source.database.entries.map(entry => ({...entry,ref:{sourceKey:'legacy',entryId:entry.id},sourceVersion:version}));
        const record = {id:sessionId,binding:{schemaVersion:2,sources:[{key:'legacy',databaseId,version}],factEntryRefs:[]},sourceId:source.sourceId,baseline,baselineNotes:[],reservedKeys:baseline.map(entry => entryKey(entry.ref)),changes:[]};
        state.sessions[hash(sessionId)] = record;
        const session = legacySnapshot({...project(record),sourceId:record.sourceId});delete session.revision;
        return {session,databaseId,version};
      });
    },
    bindSources(sessionId,{sources,expectedRevision,resetOverlay=false}={}) {
      return mutate(expectedRevision,state => {
        identifier(sessionId,'Session ID');
        if (typeof resetOverlay !== 'boolean') error('INVALID_BINDING','resetOverlay must be boolean');
        const normalized = sourceBindings(sources),prior = state.sessions[hash(sessionId)];
        if (prior?.initialization && resetOverlay) error('STORY_RESTART_REQUIRED','An initialized GM story cannot reset its facts or receipts; create a new story',409);
        const retained = new Set(normalized.filter(source => prior?.binding.sources.some(old => old.key === source.key && old.databaseId === source.databaseId && old.version === source.version)).map(source => source.key));
        const affected = new Set((prior?.binding.sources ?? []).filter(source => !retained.has(source.key)).map(source => source.key));
        const dependent = prior && (prior.changes.some(change => change.operations.some(operation => operation.op === 'add' ? affected.has(change.additionSourceKey) : affected.has(operation.ref.sourceKey))) || prior.binding.factEntryRefs.some(ref => affected.has(ref.sourceKey)));
        if (dependent && prior.initialization) error('STORY_RESTART_REQUIRED','Changing these sources would discard initialized story state; create a new story',409);
        if (dependent && !resetOverlay) error('BINDING_CHANGE_REQUIRES_RESET','The changed source slots have story changes; review and explicitly reset the overlay',409);
        const baseline = normalized.flatMap(source => {
          const pinned = sourceVersion(state,source.databaseId,source.version);
          return prior && retained.has(source.key) && !resetOverlay ? prior.baseline.filter(entry => entry.ref.sourceKey === source.key) : pinned.database.entries.map(entry => ({...entry,ref:{sourceKey:source.key,entryId:entry.id},sourceVersion:source.version}));
        });
        if (prior && !resetOverlay) baseline.push(...prior.baseline.filter(entry => entry.ref.sourceKey === '@session'));
        const record = prior && !resetOverlay ? {...prior,baseline,binding:{...prior.binding,sources:normalized}} : {id:sessionId,binding:{schemaVersion:2,sources:normalized,factEntryRefs:[]},baseline,baselineNotes:[],reservedKeys:[],changes:[]};
        if(normalized.length===1)record.sourceId=sourceVersion(state,normalized[0].databaseId,normalized[0].version).sourceId;
        else delete record.sourceId;
        record.reservedKeys = [...new Set([...record.reservedKeys,...baseline.map(entry => entryKey(entry.ref))])];
        state.sessions[hash(sessionId)] = record;
        return {binding:record.binding};
      });
    },
    session(sessionId, options) {
      return read(state => {const record=sessionRecord(state,sessionId);return legacySnapshot({...project(record,options),sourceId:record.sourceId,revision:state.revision});});
    },
    sessionV2(sessionId,options) {return read(state => ({...project(sessionRecord(state,sessionId),options),revision:state.revision}));},
    applyOperations(sessionId, operations, { expectedRevision, anchor, activeAnchors, currentAnchor, view } = {}) {
      return mutate(expectedRevision, state => {
        const record = sessionRecord(state, sessionId);
        const effective = project(record,{activeAnchors,currentAnchor,view});legacySnapshot(effective);
        if (!Array.isArray(operations)) error('INVALID_OPERATION','Operations must be an array');
        const qualified = operations.map(operation => {
          if (operation?.op === 'add') return operation;
          const {id,...rest}=operation ?? {};
          const entry = effective.entries.find(entry => entry.id === id);
          if (!entry) error('NOT_FOUND',`Entry not found: ${id}`,404);
          return {...rest,ref:entry.ref};
        });
        const result=applyChange(record,qualified,{anchor,activeAnchors,currentAnchor,view,additionSourceKey:record.binding.sources[0]?.key ?? '@session'});
        const session=legacySnapshot({...result.session,sourceId:record.sourceId});delete session.revision;
        return {...result,session,entries:session.entries};
      });
    },
    applyOperationsV2(sessionId,operations,{expectedRevision,...options}={}) {return mutate(expectedRevision,state => applyChange(sessionRecord(state,sessionId),operations,options));},
    initializeStoryState(sessionId,input) {
      const seed=storySeed(input),digest=fingerprint({entries:seed.entries,factEntryRefs:seed.factEntryRefs});
      return mutate(input.expectedRevision,state => {
        const record=sessionRecord(state,sessionId),reserved=new Set(record.reservedKeys);
        if (seed.entries.some(entry => reserved.has(entryKey(entry.ref)))) error('SEED_CONFLICT','A story seed cannot overwrite an existing session entry',409);
        record.baseline.push(...seed.entries);
        record.reservedKeys.push(...seed.entries.map(entry => entryKey(entry.ref)));
        record.binding.factEntryRefs=seed.factEntryRefs;
        const result={revision:state.revision+1,factEntryRefs:seed.factEntryRefs};
        record.initialization={launchId:seed.launchId,fingerprint:digest,result};
        record.receipts=[];
        return result;
      },state => {
        const initialized=sessionRecord(state,sessionId).initialization;
        if (!initialized) return undefined;
        if (initialized.launchId !== seed.launchId) error('STORY_ALREADY_INITIALIZED','This story already has a GM seed',409);
        if (initialized.fingerprint !== digest) error('LAUNCH_CONFLICT','This launch ID was already used with a different seed',409);
        return initialized.result;
      });
    },
    factReviewState(sessionId,options) {return read(state=>({databaseRevision:state.revision,...factReview(sessionRecord(state,sessionId),sessionId,options)}));},
    async proposeFacts(sessionId,input,options={}) {
      const normalized=factCommit(input,sessionId),{expectedRevision,...content}=normalized,digest=fingerprint(content);
      if(normalized.kind!=='turn'||!normalized.capture)error('INVALID_FACT_CAPTURE','A pending ordinary fact turn requires a captured baseline');
      const result=await mutate(expectedRevision,state=>{
        const record=sessionRecord(state,sessionId);
        if(!record.initialization)error('STORY_NOT_INITIALIZED','Initialize the story before proposing facts',409);
        if(pendingReview(record,options))error('FACT_REVIEW_PENDING','Resolve the pending fact review before starting another turn',409);
        const round=createRound(record,sessionId,normalized,options,{proposal:true});
        return{round:factReview(record,sessionId,options).rounds.find(value=>value.roundId===round.roundId),candidateId:round.candidates[0].id};
      },state=>{
        const record=sessionRecord(state,sessionId),round=(record.factRounds??[]).find(round=>round.source.turnStartSeq===normalized.source.turnStartSeq&&originActive(round,options.view));
        if(!round)return undefined;
        if(round.initialFingerprint!==digest)error('TURN_ALREADY_COMMITTED','This turn already owns a different candidate',409);
        return{round:factReview(record,sessionId,options).rounds.find(value=>value.roundId===round.roundId),candidateId:round.candidates[0].id};
      });
      const{revision:_revision,...proposal}=result;return proposal;
    },
    async commitFacts(sessionId,input,{activeAnchors,currentAnchor,view}={}) {
      const normalized=factCommit(input,sessionId),{expectedRevision,...content}=normalized,digest=fingerprint(content);
      const result=await mutate(expectedRevision,state => {
        const record=sessionRecord(state,sessionId);
        if (!record.initialization) error('STORY_NOT_INITIALIZED','Initialize the GM story state before committing facts',409);
        if(pendingReview(record,{activeAnchors,currentAnchor,view}))error('FACT_REVIEW_PENDING','Resolve the pending fact review before committing another fact turn',409);
        const round=normalized.capture&&normalized.kind==='turn'?createRound(record,sessionId,normalized,{activeAnchors,currentAnchor,view}):null;
        const anchor=normalized.source.assistantMessageId;
        const applied=normalized.operations.length ? applyChange(record,normalized.operations,{anchor,activeAnchors,currentAnchor,view,allowFacts:true}) : {session:project(record,{activeAnchors,currentAnchor,view}),changeId:null};
        const stateRefs=record.binding.factEntryRefs.map(ref => ({...ref,version:applied.session.entries.find(entry => entryKey(entry.ref) === entryKey(ref)).version}));
        const receipt={schemaVersion:1,id:randomUUID(),sessionId,turnKey:normalized.turnKey,source:normalized.source,kind:normalized.kind,databaseRevision:state.revision+1,changeId:applied.changeId,stateRefs,summary:normalized.summary,packet:normalized.packet,...round?{factRoundId:round.roundId,factRevision:1,candidateId:round.candidates[0].id}:{},...normalized.kind === 'opening' ? {openingText:normalized.openingText} : {},createdAt:new Date().toISOString()};
        (record.receipts ??= []).push({receipt,fingerprint:digest});
        if(round){round.initialAcceptedReceiptId=receipt.id;round.receiptPreconditions={[receipt.id]:preconditions(applied.session.entries,record.binding.factEntryRefs)};}
        return {receipt};
      },state => {
        const record=sessionRecord(state,sessionId),round=(record.factRounds??[]).find(round=>round.source.turnStartSeq===normalized.source.turnStartSeq&&originActive(round,view)),item=round?.initialAcceptedReceiptId?(record.receipts??[]).find(item=>item.receipt.id===round.initialAcceptedReceiptId):(record.receipts ?? []).find(item => item.receipt.source.turnStartSeq === normalized.source.turnStartSeq && activeReceipt(item,activeAnchors,record,view));
        if (!item) return undefined;
        if (item.fingerprint !== digest) {
          const conflict=new DatabaseError('TURN_ALREADY_COMMITTED','This active turn already has a fact receipt',409);conflict.receiptId=item.receipt.id;throw conflict;
        }
        return {receipt:projectedReceipt(item.receipt,sessionId)};
      });
      return result.receipt;
    },
    receipt(sessionId,{id,turnKey},{activeAnchors,view}={}) {
      return read(state => {
        const record=sessionRecord(state,sessionId);
        let seq;try{const parts=JSON.parse(turnKey);if(Array.isArray(parts)&&parts[0]===sessionId&&Number.isSafeInteger(parts[1]))seq=parts[1];}catch{/* Receipt IDs do not require a turn selector. */}
        const matches=(record.receipts ?? []).filter(item => id ? item.receipt.id === id : item.receipt.turnKey === turnKey || seq !== undefined && item.receipt.source.turnStartSeq === seq);
        const selected=turnKey===undefined&&!id?(record.receipts??[]).filter(item=>activeReceipt(item,activeAnchors,record,view)).sort(receiptOrder):matches.filter(item=>activeReceipt(item,activeAnchors,record,view));
        const item=selected.at(-1) ?? matches[0];
        if (!item) {if(id)error('RECEIPT_NOT_FOUND','The receipt is unavailable in this story',404);return null;}
        if (!activeReceipt(item,activeAnchors,record,view)) error('INACTIVE_SOURCE','The receipt source is no longer active',409);
        return projectedReceipt(item.receipt,sessionId);
      });
    },
    forkSession(fromId, toId, { activeAnchors, currentAnchor,view, expectedRevision } = {}) {
      return mutate(expectedRevision, state => {
        identifier(toId, 'Child session ID');
        if (fromId === toId || state.sessions[hash(toId)]) error('SESSION_EXISTS', 'Fork requires a distinct unbound child session', 409);
        const parent = sessionRecord(state, fromId);
        const effective = project(parent, { activeAnchors, currentAnchor,view });
        // Retain inherited causal changes so a child rollback into its seed can
        // exclude them. Flattening to effective.entries would make them permanent.
        const inherited = effective.changes.map(change => ({ ...change, operations: change.operations.filter(operation => operation.op !== 'note' || change.anchor === currentAnchor) }));
        const baselineNotes = (parent.baselineNotes ?? []).filter(note => note.anchor === currentAnchor);
        const child = {...structuredClone(parent),id:toId,baselineNotes,changes:inherited};
        child.receipts=structuredClone((parent.receipts ?? []).filter(item => activeReceipt(item,activeAnchors,parent,view)));
        if(view&&parent.factReviewVersion===1){
          child.factDecisions=(parent.factDecisions??[]).flatMap(decision=>{
            const attempts=decision.attempts.filter(source=>runVisible(view,source,decision.operationId,decision.requestHash,'rp-gm-fact-decision'));
            if(!attempts.length)return[];
            const inherited={...structuredClone(decision),source:attempts.at(-1),attempts};
            if(!decisionApplied(parent,decision,view)&&!(decision.status==='failed'&&decision.completion&&runVisible(view,decision.completion,decision.operationId,decision.requestHash,'rp-gm-fact-decision',true))){delete inherited.completion;delete inherited.finalized;delete inherited.factReceiptId;delete inherited.status;delete inherited.errorCode;delete inherited.errorMessage;delete inherited.errorStatus;}
            return[inherited];
          });
          child.factRounds=(parent.factRounds??[]).filter(round=>originActive(round,view)).map(original=>{
            const round=structuredClone(original),visible=reviewRoundView(parent,original,toId,view,child.receipts);
            round.candidates=round.candidates.filter(candidate=>candidateVisible(original,candidate,view));
            round.candidateCauses=Object.fromEntries(Object.entries(round.candidateCauses??{}).filter(([id])=>round.candidates.some(candidate=>candidate.id===id)));
            round.generations=(round.generations??[]).filter(generation=>round.candidates.some(candidate=>candidate.id===generation.candidateId)).map(generation=>({...generation,attempts:generation.attempts.filter(source=>runVisible(view,source,generation.request.operationId,generation.requestHash,'rp-gm-fact-regenerate')),confirmations:generation.confirmations.filter(source=>runVisible(view,source,generation.request.operationId,generation.requestHash,'rp-gm-fact-regenerate',true,{schemaVersion:1,operationId:generation.request.operationId,candidateId:generation.candidateId,payloadHash:generation.payloadHash}))}));
            for(const candidate of round.candidates)if(candidate.origin==='regenerated')candidate.generationConfirmed=generationConfirmed(round,candidate,view);
            round.reviewEvents=(round.reviewEvents??[]).filter(event=>event.type==='candidate'?round.candidates.some(candidate=>candidate.id===event.candidateId):child.factDecisions.some(decision=>decision.operationId===event.operationId&&decision.completion));
            round.receiptPreconditions=Object.fromEntries(Object.entries(round.receiptPreconditions??{}).filter(([id])=>child.receipts.some(item=>item.receipt.id===id)));
            round.pendingCandidateId=visible.pendingCandidateId;round.approvalRequired=visible.approvalRequired;
            round.version=1+round.generations.length*2+child.factDecisions.filter(decision=>decision.roundId===round.roundId).length+round.reviewEvents.filter(event=>event.type==='settled').length;
            return round;
          });
        }
        state.sessions[hash(toId)] = child;
        return {session:project(child,{currentAnchor,view}),binding:child.binding};
      });
    },
  };
}
