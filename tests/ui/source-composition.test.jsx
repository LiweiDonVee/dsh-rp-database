import React from 'react'
import {afterEach,beforeEach,it,expect,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createDatabaseHost} from '../../src/host.mjs'
import {createDatabaseRoutes} from '../../src/routes.mjs'
import {createRpDatabaseApi} from '../../src/api.js'
import {DatabaseWorkspace} from '../../src/DatabaseWorkspace.jsx'
import {hostFixture} from '../fixtures/database-host.mjs'

const disposers=[]
beforeEach(()=>vi.stubGlobal('EventSource',class{addEventListener(){}close(){}}))
afterEach(async()=>{cleanup();for(const dispose of disposers.splice(0))await dispose();vi.unstubAllGlobals()})
async function fixture({emptyUnbound=false,embed}={}){
  const directory=await mkdtemp(join(tmpdir(),'rp-db-ui-sources-')),f=hostFixture()
  const embedding=embed?{embedding:{baseURL:'http://127.0.0.1:1/v1',model:'Synthetic vectors'},providers:{embed}}:{}
  const service=await createDatabaseHost(f.ctx,{directory,...embedding}),routes=createDatabaseRoutes(service),calls=[]
  disposers.push(async()=>{routes.close();await service.close();await rm(directory,{recursive:true,force:true})})
  assertV2(service)
  let world,actor
  if(!emptyUnbound){
    world=await service.import({rawText:JSON.stringify({name:'World',entries:[{id:'0',title:'Same title',content:'World original'}]}),expectedRevision:0})
    actor=await service.import({rawText:JSON.stringify({name:'Actor',entries:[{id:'0',title:'Same title',content:'Actor original'}]}),expectedRevision:1})
    await service.bindSources({sessionId:'story',sources:[{key:'world',databaseId:world.databaseId,version:1},{key:'actor',databaseId:actor.databaseId,version:1}],expectedRevision:2,resetOverlay:false})
  }
  const client=createRpDatabaseApi(async(url,options)=>{calls.push(JSON.parse(options.body));return routes.request(new Request(url,options))})
  render(<DatabaseWorkspace sessionId="story" client={client}/>);await screen.findByRole('region',{name:'故事来源组合'});if(!emptyUnbound)await screen.findByLabelText('数据库名称')
  return{service,agent:f.agent,calls,world,actor}
}
function assertV2(service){expect(service.apiVersion).toBe(2)}
const click=name=>fireEvent.click(screen.getByRole('button',{name,exact:true}))
it('creates an initial empty binding without a library and keeps an unchanged bound empty list disabled',async()=>{
  const f=await fixture({emptyUnbound:true}),region=screen.getByRole('region',{name:'故事来源组合'})
  expect(f.service.hasBinding('story')).toBe(false)
  expect(within(region).getByRole('button',{name:'添加来源'})).toBeDisabled()
  expect(within(region).getByRole('button',{name:'保存故事来源'})).toBeEnabled()
  click('保存故事来源')
  await screen.findByText('故事来源已保存，兼容的覆盖已保留。')
  expect(f.calls.find(input=>input.action==='bindSources')).toEqual({action:'bindSources',sessionId:'story',sources:[],expectedRevision:0,resetOverlay:false})
  expect(f.service.hasBinding('story')).toBe(true)
  const snapshot=await f.service.effectiveV2({sessionId:'story'})
  expect(snapshot.binding.sources).toEqual([]);expect(snapshot.revision).toBe(1)
  expect((await f.service.state()).databases).toEqual([])
  await waitFor(()=>expect(within(region).getByRole('button',{name:'保存故事来源'})).toBeDisabled())
})
it('shows qualified duplicate IDs and preserves overlay when the owner changes source order',async()=>{
  const f=await fixture()
  click('当前故事内容与变更')
  expect(await screen.findByText('world / 0')).toBeInTheDocument();expect(screen.getByText('actor / 0')).toBeInTheDocument()
  click('上移来源 actor');click('保存故事来源')
  await screen.findByText('故事来源已保存，兼容的覆盖已保留。')
  const value=await f.service.effectiveV2({sessionId:'story'})
  expect(value.binding.sources.map(source=>source.key)).toEqual(['actor','world'])
  expect(f.calls.find(value=>value.action==='bindSources')).toMatchObject({expectedRevision:3,resetOverlay:false})
})
it('explains the impact and requires owner acknowledgement before discarding dependent overlay',async()=>{
  const f=await fixture()
  await f.service.patchV2({sessionId:'story',agent:f.agent,expectedRevision:3,operations:[{op:'update',ref:{sourceKey:'world',entryId:'0'},patch:{content:'World changed'}}]})
  click('当前故事内容与变更');click('刷新数据库列表');await screen.findByText('World changed')
  click('移除来源 world');click('保存故事来源')
  await screen.findByText(/这些来源已有故事变化/)
  expect((await f.service.effectiveV2({sessionId:'story'})).entries.find(entry=>entry.ref.sourceKey==='world').content).toBe('World changed')
  fireEvent.click(screen.getByLabelText('确认丢弃当前故事覆盖与临时备注'));click('保存故事来源')
  await screen.findByText('故事来源已保存，当前故事覆盖已重置。')
  expect(f.calls.filter(value=>value.action==='bindSources').at(-1).resetOverlay).toBe(true)
  expect((await f.service.effectiveV2({sessionId:'story'})).changes).toEqual([])
})
it('keeps edited sources and their captured revision after a conflict until an explicit reload',async()=>{
  const f=await fixture(),region=screen.getByRole('region',{name:'故事来源组合'})
  fireEvent.change(within(region).getByLabelText('来源槽位 1'),{target:{value:'renamed-world'}})
  await f.service.create({name:'Concurrent library',expectedRevision:3})
  click('刷新数据库列表');await screen.findByRole('button',{name:'Concurrent library · v1 · 0 条'})
  click('保存故事来源');await screen.findByText(/来源组合已变化/)
  expect(f.calls.filter(value=>value.action==='bindSources').at(-1).expectedRevision).toBe(3)
  expect(within(region).getByLabelText('来源槽位 1')).toHaveValue('renamed-world')
  click('载入最新来源（放弃来源草稿）')
  await waitFor(()=>expect(within(region).getByLabelText('来源槽位 1')).toHaveValue('world'))
})

it('rebuilds only the selected saved version, then indexes the independently scoped story entries',async()=>{
  const embed=vi.fn(async texts=>texts.map(()=>[1,0,0]))
  const {calls,world}=await fixture({embed})
  const index=within(screen.getByRole('region',{name:'向量索引状态'}))
  click('World · v1 · 1 条')
  await index.findByText(/可用 0 · 待处理 1/)
  expect(calls.some(call=>call.action==='indexState'&&call.databaseId===world.databaseId&&call.version===1)).toBe(true)
  expect(embed).not.toHaveBeenCalled()
  const rebuildLibrary=index.getByRole('button',{name:'重建所选版本索引'})
  await waitFor(()=>expect(rebuildLibrary).toBeEnabled())
  fireEvent.click(rebuildLibrary)
  await index.findByText(/3 维 · 可用 1 · 待处理 0/)
  expect(calls.filter(call=>call.action==='rebuildIndex')).toEqual([{action:'rebuildIndex',databaseId:world.databaseId,version:1}])
  expect(embed.mock.calls[0][0]).toEqual([expect.stringContaining('World original')])

  fireEvent.change(index.getByLabelText('索引范围'),{target:{value:'story'}})
  await index.findByText(/可用 0 · 待处理 2/)
  fireEvent.click(index.getByText('查看条目向量状态'))
  const row=async label=>within((await index.findByText(label)).closest('li'))
  expect((await row('world / 0')).getByText('待处理')).toBeVisible()
  expect((await row('actor / 0')).getByText('待处理')).toBeVisible()
  expect(embed).toHaveBeenCalledTimes(1)
  fireEvent.click(index.getByRole('button',{name:'重建当前故事索引'}))
  await index.findByText(/3 维 · 可用 2 · 待处理 0/)
  expect(calls.filter(call=>call.action==='rebuildIndex').at(-1)).toEqual({action:'rebuildIndex',sessionId:'story'})
  expect(embed.mock.calls[1][0]).toEqual([expect.stringContaining('Actor original')])
  expect((await row('world / 0')).getByText('可用')).toBeVisible()
  expect((await row('actor / 0')).getByText('可用')).toBeVisible()
})
