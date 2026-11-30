# 多飞书机器人面板实现调研

## 调研范围

本记录用于管理面板 Phase 2 的实现取舍，重点检查当前仓库的 Source 多实例机制、Phase 1 管理 API 契约，以及成熟飞书集成中的账号隔离和身份路由方式。外部项目仅参考公开配置与路由设计，不复制其代码或生命周期实现。

## 本仓库现状与证据

- `src/sources/registry.ts` 以 Source ID 保存实例，并允许相同 kind 对应多个实例。`src/app/views/settings.ts` 为每个实例生成独立 revision、配置、标签、facts、策略和 `projectBindings`。`src/app/views/sources.ts` 为每个实例生成健康状态、统计和飞书身份副标题。
- `src/app/http.ts` 与 `src/app/api.ts` 暴露 `POST feishu-bots`、设置视图及接入状态。`GET state` 同时保留旧 `accounts.feishu` 和新的 `accounts.feishuBots`，便于旧面板及新面板兼容。
- `src/client/settings-kit.tsx` 的 `useBlockDraft` 已处理 Source revision、并发保存和重启状态。面板可以通过 `PUT settings/:block` 更新 `source:<id>`，无需新增持久化或状态管理链路。
- Phase 1 当前契约中，飞书 `SourceView` 的 `labels`、`projectBindings`、`facts`、`bot` 均按 Source ID 隔离。群绑定告警包括群 ID、名称、目标项目和绑定错误。群标签刷新使用 `POST sources/:id/labels`。
- `tests/fixtures/panel-server.ts` 是面板测试的统一假管理 API。Phase 2 让其按机器人隔离群标签和身份，并通过现有 routes 记录创建、刷新与保存请求。

## 外部参考

- 规划文档记录官方 `lark-cli` 1.0.90 已验证支持 `LARKSUITE_CLI_CONFIG_DIR` 和 `LARKSUITE_CLI_DATA_DIR`，用于隔离 CLI 配置与数据。仓库侧已通过 `src/deployment.ts`、`src/infra/commands.ts` 和 `src/infra/environment.ts` 接入这些目录，面板只需分别填写路径，不采集 App Secret。参考入口为 [Lark Suite CLI](https://github.com/larksuite/lark-cli)。
- OpenClaw 的飞书扩展使用账号配置标识区分多个账号，并在消息事件中保留账号上下文，供后续回复选择来源。面板采用同样的确定性来源身份展示方式，使用仓库已有的 `feishu` 或 `feishu-<24hex>` Source ID，不新增并行 Bot ID 系统。参考入口为 [OpenClaw Feishu extension](https://github.com/openclaw/openclaw/tree/main/extensions/feishu)。
- Koishi 的账号适配采用平台实例与账号实例分离配置的模式。面板借鉴账号独立配置与显式路由的原则，将 CLI、群绑定、私聊仓库和 Policy 都保存在对应 Source 实例。参考入口为 [Koishi](https://github.com/koishijs/koishi)。

## 关键取舍

1. 机器人标签和仓库群数从现有 `SourceView` 配置及绑定视图派生，不维护第二份前端关联状态。仓库范围汇总所有飞书 Source 的群绑定，机器人范围只编辑所选机器人的 `source:<id>`。
2. 绑定流程先选机器人，再使用其 `labels`。选项同时指出其他项目绑定及其他机器人在当前项目占用同一群的情况；最终约束由服务端保存校验负责，面板原样显示结构化 API 错误。
3. 单个默认 `feishu` 实例仍使用本地化 Source 标题。新增实例优先使用备注名或已解析 bot 名称，没有名称时显示稳定 Source ID。状态页仅在多个机器人或存在可辨别名称时增加副标题，兼顾旧单实例文案。
4. 私聊直连按 `directMessages` 与 `directProjectSourceId` 联合展示。切换私聊目标继续使用既有 Source 配置表单和保存 draft，不另建快捷写入接口。
5. 部署页展示 `accounts.feishuBots` 的全部已解析实例；旧 `accounts.feishu` 仍用于兼容单机器人和较旧响应。无就绪实例时显示逐实例 Setup 问题。

## 验证方式

- 使用 `tests/panel-source.spec.tsx` 覆盖添加成功与失败、机器人切换、不同机器人下群列表刷新与绑定、群/机器人身份、私聊直连展示和精确 Source 写入。
- 使用 `tests/panel-eval.spec.tsx`、`tests/panel-deployment.spec.tsx`、`tests/panel-overview.spec.tsx`、`tests/client.spec.tsx` 与 `tests/locales.spec.ts` 检查策略、部署、搜索和中英文文案。
- 使用 `tests/docs.spec.ts` 校验模块/测试索引、文档链接与编号；运行 TypeScript 检查、构建和面板相关 Vitest。

## 前端验收修复依据

- `Fields` 和 `Field` 已提供保存态与标签关联，`RowsField` 已使用原生下拉框。继续复用这些组件，为私聊仓库和选项较多的来源字段使用原生下拉框。Grafana UI 的 Select 指南也建议在选项较多时改用下拉选择，本项目按验收指定的三项上限切换。[Grafana Select 指南](https://github.com/grafana/grafana/blob/main/packages/grafana-ui/src/components/Select/Select.mdx)
- 仓库工作区继续使用 `SourceView` 的启用状态、检查问题和绑定数据，保存与刷新沿用当前机器人各自的 API。React 文档中的聊天表单以接收方作为 `key`，用同样的方式按仓库 ID 重建绑定表单。保存失败时保留当前仓库的草稿。[React 表单状态示例](https://react.dev/learn/preserving-and-resetting-state#resetting-a-form-with-a-key)
- 机器人仓库汇总复用 `projectBindings`，消息、工单和告警复用 `sourceLabel`。部署页继续读取 `accounts.feishuBots` 和逐实例检查结果，沿用旧响应的单机器人信息作为兼容回退。

## 前端验收结果

- 本地 `pnpm check` 完成类型检查、全量测试和构建。通过 1411 项，失败 0 项，按环境开关跳过 2 项。`git diff --check` 通过。
- 面板测试使用假管理 API，验证健康机器人切换、群绑定与刷新、失败草稿、作用域与国际化。Chromium 使用实际样式验证 720px 卡片内的绑定操作同排和长仓库名选择。
- 真实平台相关用例沿用仓库既有环境开关，本次飞书配置与群操作由假管理 API 验证。
