# GitLab 改造实现与验证索引

本目录记录 GitLab 适配，原始 `docs/` 文档保留为上游说明。使用方法见 [GitLab 部署与使用](gitlab-setup.md)，功能与验收范围见 [执行计划](gitlab-feishu-plan.md)。

GitLab 模式复用现有飞书接收、任务调度、持久化、会话和发件箱。GitLab 插件只跟踪关联 MR，并在缺失上报时按智能体作者、项目和任务分支找回 MR，不提供 Issue 或全仓库 @助手接单。

## Modules

| Module | Responsibility |
| --- | --- |
| `src/sources/gitlab.ts` | GitLab 配置表单、授权项、执行变量、插件入口及关联 MR 的轮询与恢复 |
| `src/sources/gitlab-trigger.ts` | MR、用户与讨论的数据校验，项目 ID 与 MR IID 组成的稳定线程标识，反馈事件转换 |
| `src/sources/gitlab-merge.ts` | MR 归属与显式采用校验，任务绑定、合并关闭处理及飞书结束通知 |
| `src/sources/gitlab-read.ts` | 仓库文件目录、MR 描述、讨论、当前提交 Pipeline 与 Job 日志读取 |
| `src/sources/gitlab-channel.ts` | MR 评论及原评审讨论回复，使用消息标记防止重试重复发言 |
| `src/sources/gitlab-projects.ts` | 跨仓身份、项目上下文及完整 MR 链接解析 |
| `src/app/gitlab-routing.ts` | 保留正常消息接收和准入，在接单时选择项目、持久化确认，并记录跨项目追问的拦截原因 |
| `src/app/gitlab-workspace.ts` | 逐仓准备、重试恢复、提交核对及整单交付检查 |
| `src/app/tools/gitlab.ts` | 仓库计划、MR 创建接手、逐仓检查与联合验证工具 |

## Tests

| Test | Coverage |
| --- | --- |
| `tests/gitlab.spec.ts` | 实例与项目认证、凭据环境、MR 归属、上报、读取、分页、回复去重、反馈跟进、Pipeline 状态与持久化 |
| `tests/gitlab-multi.spec.ts` | 持久化选仓、真实本地检出恢复、跨仓读取隔离、同号 MR 上报与整单结束 |
| `tests/gitlab-intake.spec.ts` | 全部消息与仅 @ 接收、准入模式和白名单、接单时选项目、确认持久化与去重、跨项目追问留痕 |

## 现有模块的接入

`src/deployment.ts` 和 `src/app/setup.ts` 增加 GitLab 配置与启动探测；部署只选择一个代码平台。`src/infra/commands.ts` 将 GitLab API 固定到配置实例和项目，并显式翻页。`src/infra/environment.ts` 为选定平台生成凭据助手和 CLI 包装环境。

`src/app/tools/executor.ts` 接受 `mr_number`，在记录报告的同一事务中校验并绑定 MR。`src/app/runtime.ts` 按平台发送结束通知。评估阶段的仓库读取与 `orchestrator_read` 增加 GitLab 路由。新增 GitLab 技能和交付规则，GitLab 模式使用人工合并。

`src/client/` 显示 GitLab 配置、账号、错误和 MR 链接；`cordis.patch.yml`、`package.json` 和 `tsdown.config.ts` 包含 GitLab 插件入口。GitHub 插件在 GitLab 部署中暂停，原有 GitHub 行为保持兼容。

## 检查方式

运行 `pnpm check` 完成类型检查、测试和打包。GitLab 集成测试使用本地可控接口数据和真实 SQLite，覆盖失败与重试路径，不依赖在线 GitLab 服务。

可复现检查与真实部署验收边界见 [验证说明](gitlab-delivery-results.md)。
