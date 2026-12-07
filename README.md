# DSH RP Database

原生 DSH 故事数据库插件，用可复用、可编辑的条目替代依附 Agent preset 的世界书。一个故事可按顺序固定多个来源版本；同 ID 条目按来源区分，Agent 只维护自己的故事覆盖，不写回原件或其他故事。GM 的事实提交与回执保存在同一个数据库事务中，材料准备阶段不能改写已注册事实。

**0.3.1 界面更新：** 安装 RP Studio 1.5.0 后，从 **RP ▾ → 数据库** 打开完整原生页面；会话顶部与空白页的重复入口自动收纳。未安装或卸载 Studio 时恢复独立入口，右侧原生页签始终保留。管理界面的字体和字号随宿主设置变化。

![DSH 原生工作区](docs/images/workspace.png)

## 安装

0.3.7 需要 DSH `>=0.2.2-rc.1 <0.3.0-0`。下载 `dsh-rp-database-0.3.7.tgz`，完全退出 DSH，在安装包所在目录执行以下命令，再重启。[GitHub Release](https://github.com/LiweiDonVee/dsh-rp-database/releases/tag/v0.3.7)

```powershell
dsh plugin --profile desktop add ./dsh-rp-database-0.3.7.tgz
```

Web 模式将 `desktop` 改为 `web`。搭配 RP Studio 时，从 **RP ▾ → 数据库** 打开。单独安装时可点击会话顶部 **数据库**，也可从右侧新增页签进入 **故事数据库**。Windows 找不到 `dsh` 时可使用默认官方启动器。

```powershell
$dshCli = Join-Path $env:LOCALAPPDATA 'Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd'
& $dshCli plugin --profile desktop add ./dsh-rp-database-0.3.7.tgz
```

## 使用

1. 导入 SillyTavern 世界书 JSON，或新建空白数据库并添加条目。也可上传 UTF-8 TXT、Markdown 或有文本层的 PDF：原始字节独立保存，按页/段生成来源片段；宏、脚本和未知扩展不执行，无文本层 PDF 明确报告 NO_TEXT_LAYER，不执行 OCR。
2. 编辑正文、关键词、标签与叙事备注；设置 **Agent 只读** 及 **自动／必开／禁用**。
3. 保存源版本，再在 **故事来源组合** 添加来源、指定槽位和固定版本；可调整顺序。同 ID 不覆盖彼此，顺序只影响迭代与展示。
4. 保留相同槽位/数据库/版本可保留变化。移除或替换有变化的来源时，界面说明影响，并要求确认重置；GM 初始化后的事实与回执不能在这里丢弃，需另开故事。来源草稿和源条目草稿分别保留自己的 revision，冲突不会自动重放。
5. Agent 用目录、读取、搜索和补丁工具维护当前故事。目录返回程序生成的 entryKey；按 key 读取、修改具体来源。新条目进入当前故事的 @session 槽位。界面显示来源、条目 ID 与资料原始页/段，可查看有效内容、变更与临时备注；编辑提取条目不会改写原始文件或提取文本。

在 **源版本编辑 → 条目** 里，使用 **筛选当前库条目** 按标题、ID、关键词、标签或正文查找（英文字母忽略大小写）。筛选只读取当前库草稿，保留正在编辑的条目和未保存修改。点 **清除** 恢复全列表。下方 **当前故事搜索** 检索当前故事的有效内容。

旧 **应用到当前故事** 是替换为单一来源的兼容操作；已有绑定时先确认重置影响。模型没有重新绑定、重置、人类策略或事实所有权参数。

只读与选材相互独立：只读条目仍可按需选择，必开条目不能从材料中移除，禁用条目不能经模型直接读取或搜索绕过。人类可以编辑锁定条目的源版本；Agent 不能改这些策略。

人物知情、误解、传闻和揭示条件写在自由文本 **叙事备注**，由 GM 判断；插件不建立 NPC 权限表。资料、提案和已确认事实的区别也应在备注中说明。GM 故事使用单独的事实阶段 facade 提交 gm.scene/gm.facts；普通补丁和材料准备不能修改其注册事实，但仍可编辑允许的工作资料。人类只读/禁用策略同样约束事实阶段。

分叉继承有效来源变化，回退后不再使用失效分支的覆盖；原始文本和变化记录仍保留供回溯。临时备注属于其创建的准备步骤，不自动变成永久世界事实。

## SillyTavern 导入范围

支持独立世界书 JSON 的 entries 映射、常见 ST 条目数组、标准 Character Book，以及角色卡 V2／V3 JSON 中的 character_book / data.character_book。只提取其中的世界书，不把角色系统指令、开场或其他角色字段冒充数据库条目；PNG/APNG 角色卡与压缩包尚未支持。

正文、标题、ID、关键词、启停和常驻条目会映射；常驻转为必开，禁用优先。源 displayIndex 用于稳定整理导入条目。源里的禁止覆盖标记不会自动变成人类设置的 Agent 锁。

正则、复杂宏、AND/NOT 激活条件、概率、递归、深度位置、粘滞/冷却和角色过滤只保留来源，导入报告明确列出，不执行或宣称复现。否定次级键不会转成正向检索词。报告随原件保存，重新打开仍能查看。

[完整字段映射与示例](docs/sillytavern-import.md) · [SillyTavern 功能对照](docs/sillytavern-comparison.md)。

## 检索与模型

关键词检索可以独立运行，支持 ID、标题、关键词、标签、中文分词与正文。可配置 OpenAI-compatible embedding 和 rerank 服务：

```yaml
- id: rp-database
  config:
    embedding:
      baseURL: http://127.0.0.1:8080/v1
      model: your-embedding-model
    reranking:
      baseURL: http://127.0.0.1:8081/v1
      model: your-rerank-model
```

将示例 URL/model 改成自己实际服务，通过 DSH 插件配置应用。远程服务可增加 apiKey，密钥不进入模型选材结果或浏览器状态。两个接口分别为 `/embeddings` 与 `/rerank`，不是聊天补全接口。未配置或失败时明确标记降级，不伪装成已经完成语义检索；模型不会自行指定外发地址。

重排在关键词/向量融合完成后执行，只发送排名前 24 的相关候选；这个上限不随世界书大小或调用方的返回数量 `limit` 增长。没有候选时不发重排请求，不用整库补足；未配置 embedding 时只能重排关键词命中的条目。必开条目独立返回，不因必开而自动加入重排。提供方索引按这次候选清单映射，未重排的候选保留融合顺序；`limit` 大于 24 时可继续返回这些候选。重排失败或响应无效会显示 `reranking_failed`，保留之前的融合结果；embedding 同时失败时仍可用关键词结果。

已配置的 embedding 向量按有效内容哈希、提取与分块策略、提供方、模型和维度持久缓存。固定的资料库版本和会话分支分别把条目版本和有效内容哈希绑定到共享向量。原缓存里的向量可在重建或检索时补上绑定。每次检索的条目向量全部命中缓存时，`/embeddings` 只接收该次查询文本。内容、模型或维度变化时按新键选取向量。禁用条目以及分支中已经失效的修改在新请求发出前过滤。向量和绑定为本机派生数据，缓存写入不推进 `contentRevision`，也不进入内容包或故事备份。

资料库用 `indexState({databaseId, version})` 查询显示的固定库版本，会话用 `indexState({sessionId})` 查询当前分支有效条目。逐条状态为 `ready`、`pending`、`disabled` 或 `unconfigured`，会话条目带有原来的限定引用。只有保存的绑定与当前内容哈希和已知维度都匹配，且对应向量有效，才是 `ready`。查看索引不会调用提供方。无参数的旧入口仍统计最新库版本的向量缓存覆盖率。重建接受同样的范围，原 `rebuildIndex({databaseIds})` 仍支持按库列表重建最新版本。

例如只启用硅基流动 embedding，可在已有 `rp-database` 插件行的 `config` 中配置以下内容，不添加 `reranking`。模型 ID 与密钥由用户从自己的服务账户填写；这里的占位值不能直接调用：

```yaml
- id: rp-database
  config:
    embedding:
      baseURL: https://api.siliconflow.cn/v1
      model: REPLACE_WITH_EMBEDDING_MODEL_ID
      apiKey: REPLACE_WITH_YOUR_OWN_KEY
```

实际请求是 `POST /v1/embeddings`，正文为 `{model, input: [文本…]}`，认证为 `Authorization: Bearer <apiKey>`。此配置不复用聊天模型或其密钥，也不会请求 `/rerank`；结果中的 `reranking_unconfigured` 仅表示未启用重排。需要重排时可另外配置同一 `baseURL` 的 `reranking` 和对应重排模型，按 `{model, query, documents, top_n}` 调用 `/v1/rerank`。

启用远程 embedding 后，首次查询会向该服务发送查询文本及当前有效、未缓存条目的标题、关键词、标签、正文和备注；重建索引也会发送所选资料中缺失的向量文本。24 条上限仅限制重排，不限制首次 embedding 建索引；缓存命中后仍会发送每次查询文本。先确认资料适合外发再配置，密钥只保存在用户自己的插件配置中。

检索产生候选而不替 GM 决定。配合 [RP Context](https://github.com/LiweiDonVee/dsh-rp-context)，中间模型能重新搜索整个启用库、读原候选之外的条目、修改允许的会话资料并排序选材。配合 [RP 最后一步](https://github.com/LiweiDonVee/dsh-rp-last-step)，正式正文消费冻结快照。

### 为参考材料配置语义搜索

参考材料 0.4.1 使用 Database 0.3.7 的向量索引。已有 Database 向量配置可直接沿用。首次设置时，在 DSH 的 `rp-database` 插件配置中填写 `embedding.baseURL`、`embedding.model`，服务需要认证时再填 `embedding.apiKey`。本机或远端服务均可使用上面的 OpenAI-compatible 配置。参考材料只调用 embedding。

1. 打开 **参考材料 → 导入材料 → 从文件导入**，预览并确认导入 TXT、Markdown 或 JSON。
2. 在 **材料库** 打开一份材料，在 **向量索引** 区点击 **建立索引**。也可以在 **本故事** 点击已选的材料名称，从详情页为故事固定的版本建索引。要批量处理，在材料库展开 **向量索引**，点击 **为全库建立索引**，范围为未归档材料的当前可索引版本。
3. 面板显示模型与片段进度，例如 **已缓存 · 24/24 个片段**。失败后点击 **重试建立索引** 或 **重试全库索引**。DSH 重开后会从磁盘读回已保存的进度。若只缓存了部分片段，可用 **续建索引** 或 **续建全库索引** 补齐。
4. 在材料库选 **语义** 检查命中。在 **本故事** 开启 **回合语义检索** 后，GM 会在故事绑定的材料范围内查询。配合 RP 最后一步 0.4.9，写手会收到 GM 为本轮选出的片段。[参考材料 0.4.1 操作说明](https://github.com/LiweiDonVee/dsh-rp-references/blob/v0.4.1/README.md)

参考片段向量与世界书分别缓存。同一端点、模型和维度下，文本相同的片段可跨材料版本复用。更换端点或模型后，界面显示新配置的缓存覆盖率，缺失片段可重新构建。使用远程服务时，查看状态只读本机缓存，建索引发送缺失的正文或备注片段，语义查询在索引齐全时只发送检索词。索引缺片时，参考材料返回本机文字结果及原因。[Host 接口](docs/api-v2.md#参考片段检索)

## 工具与服务

绑定会话获得 `rp_db_catalog`、`rp_db_read`、`rp_db_search`、`rp_db_patch`，工具只处理实际调用 Agent 的会话。工具保持 entryIds/operations[].id 字段，值使用目录给出的 entryKey；旧单来源 legacy 槽位可继续使用无歧义裸 ID。修改要求当前 revision；一个批次全部通过才提交。来源数据库 ID 和版本不由模型改动。

可选服务 `ctx.get('rpDatabase')` 的 apiVersion 为 2，新增 bindSources、effectiveV2/catalogV2/readV2/searchV2/patchV2、initializeStoryState、factAccess 和 materialAccess。typed v2 使用 `{sourceKey,entryId}`，材料 facade.version 为 2，planner 使用 entryKey。旧单来源服务保留，多来源调用须显式使用资格引用。[精确 API、事实回执和合成示例](docs/api-v2.md)。

0.3.0 增加 `capabilities.factReview=1`：GM 可保存待审事实候选、冻结回合前状态与工具证据，并在真实 owner 审批命令成功后原子选择新事实版本。候选和审批 intent 都不写世界；重新生成只修订 scene/facts，原先允许的工作资料操作只在首接受时执行一次。旧事实和候选保留审计，缺少原始基线的旧回执不能重新生成事实。审批界面、开关及模型调用由 GM 提供；Database 不运行模型，也不改写原生日志。

资料 API 提供 importDocument/document/indexState/rebuildIndex。内容包 provider 提供 contentRevision/exportContent/importContent，创建新库与文档 ID、返回幂等 mapping，保留原件审计。SavedStory provider 提供 exportState/preflightRestore/restoreState：保留精确 ID、固定版本、因果覆盖和回执；预检不要求目标 Session 已存在，实际恢复必须在宿主导入并冷验证日志后核验真实引用。既有无关内容不覆盖，向量 cache 不进传输包。完整故事保存/恢复由 StoryKit 协调，Database 单独恢复自己的状态不等于整包恢复。[资料与传输接口](docs/documents-transfer.md)。

## 数据与开发

本地事务文件位于 `$DSH_HOME/app-data/rp-database/state.json`；未设置 DSH_HOME 时使用 `~/.dsh`。备份或升级前退出 DSH。首次读取旧 schemaVersion 1 时原子迁移为 2，保留原件、固定版本、legacy 槽位和带 anchor 的变化，不压平分叉状态；旧 0.1.1 不读取 v2 文件。文件包含原始资料、会话变化与事实回执，不应当作公开调试附件。

开发需要 Node24、pnpm11.9：

```powershell
pnpm install --frozen-lockfile
pnpm check
pnpm package
```

产物与 SHA256SUMS 在 artifacts。`pnpm smoke` 单独安装本包到隔离 home 验证原生事实/来源/界面回归；`pnpm smoke:documents` 使用两个独立临时 home 验证真实 PDF、HTTP 增量计数、公共 Session persistence 的冷恢复和索引进程重启。测试使用确定性本地模型与合成资料，不代表 GM/Context/Last Step 完整组合或真实推理质量。MIT 许可证；包内 pdf2json 4.1.0 为 Apache-2.0，通知与许可证在 third-party。

[架构说明](docs/architecture.md) · [验收记录](docs/acceptance.md) · [更新记录](CHANGELOG.md)


## DSH 0.2.2 story-fork compatibility

The original story-fork and saved-story integration check used Desktop `0.2.2-rc.1`, Database/Context `0.3.2`, Last Step `0.4.2`, and GM/StoryKit `0.2.2`. Reference-book search in Database `0.3.5` was verified separately on DSH `0.2.2-rc.5`.

DSH 0.2.2 ordinary forks preserve a verified event prefix without adding a parent to the canonical Session header. The host-only `rpGM.sessionLineage({sessionId, signal})` returns `{sessionId, parentSessionId: string | null, inheritedEventCount}` from GM's existing durable binding and actual Session observations. RP owners derive ancestry from this result; canonical headers and event logs retain their original bytes. Conflicting legacy header parents or changed prefixes are rejected.

Saved-story format remains schema 1. StoryKit derives the host-only restore argument `lineages: [{sessionId, parentSessionId: string | null}]` from existing `pluginState.gm.payload.bindings`, with one row per destination and `null` for roots. Database, Context, and LastStep verify the actual destination Session prefixes before using this mapping. It is not a model tool or a public owner route.
