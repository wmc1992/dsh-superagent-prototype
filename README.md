# dsh-superagent

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-superagent is a proactive coding agent for one GitHub or GitLab repository, packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). In GitHub mode it listens to GitHub and, optionally, Feishu. In GitLab mode it receives work in Feishu and follows associated merge requests, reviews and Pipelines. When someone allowed asks the agent for work, it opens a work item, works on it in its own agent session and directory, and answers in the original conversation with the result. A web panel shows what needs a person.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source

GitLab adaptation:

- [飞书接单与 GitLab 交付改造执行计划](adaptation-plans/gitlab-feishu-plan.md): scope, implementation steps and acceptance criteria
- [GitLab 飞书助手启动与配置手册](adaptation-plans/gitlab-setup.md): startup commands, settings for every panel page, task preparation and daily use
- [GitLab 改造实现与验证索引](adaptation-plans/gitlab-implementation.md): source modules and validation
- [GitLab 改造交付结果与待补联调](adaptation-plans/gitlab-delivery-results.md): completed local checks and deferred live validation
- [飞书单工单跨 GitLab 仓库技术方案](adaptation-plans/gitlab-multi-repo-design.md): cross-repository workspaces, delivery and prompt compatibility
- [GitLab 多仓改造交付结果](adaptation-plans/gitlab-multi-repo-results.md): implemented features, live validation and remaining limits

## Development

`pnpm check` runs the typecheck, the tests and the build.

## License

[MIT](LICENSE)
