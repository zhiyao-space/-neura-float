# 需求文档

## 1. 改动目标
把「共创（Co·Create）」模块的插图从当前的裸文本占位（"场景插图 + 描述 + 生成插图"素字）升级为「剧情」模块同款的精美配图卡片（骨架屏 / 生成中进度条 / 失败原因显示 / 成图展示），并修复共创配图不显示的两个根因：中文描述直送 NovelAI 被清空导致生图失败、mediaRef 回填存在快照覆盖竞态。

## 2. 现状 vs 目标
- 现状：共创插图块无样式类生效（`.cocreate-illustration*` 样式只存在于未被 import 的死副本 `src/cocreate.css`，实际生效的 `src/styles/cocreate.css` 里完全没有）；无生成中/进度/失败原因状态；生图失败静默；中文描述无翻译兜底；spawn 回填用旧快照可能互相覆盖。
- 目标：与剧情模块一致的精美卡片视觉（圆角 14px、阴影、渐变遮罩 caption、进度条、失败原因提示、重新生成按钮）；点按钮后显示进度百分比；失败时显示具体原因；自动生成与手动生成都能稳定回填并即时显示成图。

## 3. 改动点说明
1. **共享卡片组件抽取**：把 `story-app-base.tsx` 里的 `StoryIllustrationCard`（含 generating/progress/failReason/onError 逻辑）抽为共享组件 `src/components/illustration-card.tsx`（具名导出 `IllustrationCard`），story 侧改为复用，共创侧 `CoCreateIllustrationBlock` 替换为该卡片（沿用 story 卡片类名，视觉完全一致）。卡片独立小文件，不新增行为差异。
2. **生图层透传错误 + 中文兜底**：`cocreate-illustration.ts` 的 `generateIllustrationMediaRef` 增加 `onError` 透传（image-generation-service 已支持），并参照 story-illustration.ts 加中文描述→英文 danbooru 提示词的 LLM 翻译兜底（中文直送 NAI 会被过滤导致提示词近乎为空，这是"点了生成却不出图"的根因之一）。
3. **修复回填竞态**：`cocreate-app.tsx` 的 `spawnIllustrationTasks` / `retryIllustration` 回填时统一从 `sessionRef.current` 取最新会话快照再 `persistSession`，避免旧快照覆盖丢 mediaRef。
4. **retry 返回成败**：`retryIllustration` 改为返回 `boolean` 并透传 onError，9 处调用点（聊天流 + 章节阅读器）签名同步。
5. **样式落位**：把 story 卡片样式（`.story-illustration-*` 全套 + 深色适配）写入实际生效的 `src/styles/cocreate.css`，并同步 `src/cocreate.css` 死副本（避免历史教训复发）。
6. **AI 强制插图标签对齐**：检查 `cocreate-engine.ts` 插图提示词，与剧情模块一致要求英文 danbooru 风格描述（已有硬性要求则仅核对措辞，不重复改）。

## 4. 影响面与调用链
```
cocreate-engine.ts(插图标签提示词)
  → cocreate-app.tsx runCoCreateGeneration → spawnIllustrationTasks ┐
  → 用户点「生成插图」→ retryIllustration ──────────────────────────┤→ cocreate-illustration.generateIllustrationMediaRef
        → image-generation-service.generateImageFromConfiguredApi(onError)
        → applyIllustrationMediaRef 回填 content → persistSession(kv 整库)
  → 渲染: CoCreateRichContent.splitIllustrationBlocks → IllustrationCard(共享) → styles/cocreate.css
story-app-base.tsx StoryIllustratedContent → IllustrationCard(复用同一组件) → styles/story.css(已有)
```
波及：共创聊天流 9 处插图渲染点、章节阅读器；剧情模块仅组件引用替换（行为不变）。

## 5. 回归与兼容风险
| 风险点 | 是否破坏现有行为 | 策略 | 需回归 |
|---|---|---|---|
| StoryIllustrationCard 抽出复用 | 不破坏（逻辑原样搬移） | story 侧 import 共享组件，props 签名不变 | 剧情配图卡片生成/重试/失败显示 |
| spawn 竞态修复改用 sessionRef.current | 低 | 仅取最新快照，回填协议不变 | 自动插图回填后 UI 即时刷新 |
| 中文翻译兜底 | 不破坏（翻译失败回退原文） | 复用 story 同款实现 | 中文旧标签点生成能出图 |
| 共创 CSS 新增 | 不破坏 | 只加不改 | 深色模式下卡片可读 |

## 6. 涉及文件定位
- `src/components/illustration-card.tsx`（新建：共享 IllustrationCard）
- `src/components/story/story-app-base.tsx`（删除内联卡片，改 import；约 L118-218）
- `src/components/cocreate/cocreate-app.tsx`（CoCreateIllustrationBlock 替换、retryIllustration/spawnIllustrationTasks 竞态与签名、9 处调用点；L190-275、L1128-1181、L2065-2340、L2650-2700）
- `src/lib/cocreate-illustration.ts`（onError 透传 + 中文翻译兜底）
- `src/styles/cocreate.css`（生效副本，新增卡片样式）+ `src/cocreate.css`（死副本同步）
- `src/lib/cocreate-engine.ts`（仅核对插图标签提示词是否要求英文，需要才改）

## 7. 验收标准
- [ ] 共创回复中的插图标签渲染为精美卡片（与剧情模块同款视觉，深色模式正常）
- [ ] 点「生成配图」显示百分比进度条；成功后卡片即时显示成图
- [ ] 失败时卡片显示具体失败原因（如"未配置 NovelAI API Key"）+「重新生成」
- [ ] 含中文描述的旧标签点生成，先自动翻译成英文提示词再生成，能出图
- [ ] 自动生成（spawn）回填后界面即时刷新，多次生成不互相覆盖丢失
- [ ] 剧情模块配图卡片行为与之前完全一致
- [ ] pnpm run build 通过；改动文件无新增 tsc 错误

## 8. 不改动范围
- 不动剧情模块的插图协议、存储结构、记忆通连逻辑
- 不动生图设置页与统一生图入口的其他调用方（角色/朋友圈/头像等）
- 不动共创的其他功能（章节、工具步骤、消息流结构）