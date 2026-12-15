# AI 代码审查与回复复核

中央模板提供两个可选工作流，改编自 [BrightHarmony/ci-tpl-builder 的 b64428c](https://github.com/BrightHarmony/ci-tpl-builder/tree/b64428cc4b10bfd5379bfed3c4df436e63d0561c)。仓库原有 CI、人工审批、管理员合并权限和发布流程保持独立。

## 接入

1. 确认模型服务获准处理仓库的代码和评论。将 [审查调用示例](../examples/consumer-ai-review.yml) 与 [回复调用示例](../examples/consumer-ai-review-reply.yml) 分别放入调用方默认分支的 `.github/workflows/ai-review.yml` 和 `.github/workflows/ai-review-reply.yml`。只需要首轮审查时可以省略第二份。
2. 把两处 `PINNED_TEMPLATE_SHA` 替换为同一个已验证的完整提交号。可用 `gh api repos/BrightHarmony/CI-template/commits/main --jq .sha` 查看当前主干。模板在 GitHub.com 上使用 [job.workflow_sha](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#job-context) 加载同一版本的脚本和提示词，不再接收自定义脚本仓库、`ci-ref` 或私有仓库令牌。
3. 在调用仓库的 Actions Secrets 中设置下表三项，按示例逐项传递。只授予 `contents: read` 与 `pull-requests: write`，无需继承其他 Secret。审查环境不应获得数据库、云平台或部署凭据。
4. 按分支名调整触发条件，在 `project-context` 填写经过确认的业务约定。示例与测试并行执行。希望节省模型调用时，可将审查 job 放入调用方的 PR 工作流，并用 `needs` 依赖该仓库已有的 CI 汇总 job。请勿将 AI job 加入必需检查。
5. 用同仓分支创建一个小型非草稿 PR，确认 Actions 中模型调用和评论发布步骤确实执行。回复 AI 行内评论可验证复核。回滚时移除调用方入口或恢复上一版完整 SHA。

| Secret | 用途 |
| --- | --- |
| `LLM_API_KEY` | 模型服务的专用 Bearer 凭据 |
| `LLM_API_URL` | 完整 HTTPS Chat Completions 接口地址 |
| `LLM_MODEL` | 模型服务支持的模型标识 |

## 每个仓库如何指定审查规则

在**调用仓库**根目录提交 `REVIEWER.md`。首轮和回复复核都先按 PR 目标分支的提交读取完整文件。若那里没有该文件，再检查同一仓库默认分支的固定提交。两处都缺失才单独使用项目背景和通用规则。无需复制中央脚本，也无需把业务规则提交到模板仓库。PR 中对规则的改动只作为待审内容，合并后再生效。

规则文件应为 1 到 65536 字节的 UTF-8 普通文件。读取失败、内容校验失败、链接或空文件会停止本次模型调用。Actions 摘要记录读取结果、提交号和字节数，首轮评论也附上来源。文件全文会提交给本仓库配置的模型服务，勿写入敏感数据。

建议记录可核实的业务约束、允许例外、历史误报与重新提报条件、严重度映射。例如，若快照按键覆盖，只有证明相同记录在同一结算区间被重复累计且影响结果时才重新报告。

[共享 Review Skill](../.github/skills/pr-review/SKILL.md) 随工作流版本固定。两次请求都将 Skill 和各自的输出格式放入系统消息，将调用仓库规则放在用户消息首段，随后才提供差异或讨论。业务规则优先于 `project-context` 和通用经验。工作流的权限、输出格式和证据要求始终由中央模板控制。

## 行为和边界

- 首轮审查只处理同仓、开放、非草稿的人类 PR。通过 GitHub API 读取可用补丁，按新文件行号标注。不会运行 PR 代码。默认优先展示源码，整个补丁最多 1500 行，每个文件最多 400 行。可通过 `max-diff-lines`、`max-file-lines` 调整。
- 仅审查 GitHub 提供的文本补丁。跳过删除的文件、常见生成物、锁文件和部分敏感文件。缺少补丁的文件、超出预算部分与完整业务上下文仍须人工审查。检测到部分常见凭据格式、超大输入或非 HTTPS 地址时会拒绝调用。这些过滤无法识别所有敏感值。
- 模型服务会收到选中差异、路径和项目背景。复核会额外发送对应代码片段、原意见及对话。不要在评论中粘贴密钥或隐私数据。模型密钥只交给请求步骤，原始输入和响应不上传为构建产物。仅在可信的同仓协作环境启用，工作流、脚本和提示词改动应由 Code Owner 审查。
- 按影响排序，每轮最多发布 5 项。只保留标记为高置信度、有触发条件且代码片段与所示新增行匹配的发现。默认 P0、P1 挂行内，其他级别进入正文。GitHub 返回 422 时会将已核对的行内评论改为正文。可用 `inline-severities` 选择级别、用 `max-inline-comments` 降低行内上限。模型的 BLOCK 仅表示建议，工作流只发 COMMENT，不提交批准或拒绝，不改变人工审批票数。若启用解决讨论规则，行内讨论仍需处理。
- 仅 OWNER、MEMBER、COLLABORATOR 回复带本模板标记的机器人行内评论会触发复核。结论为撤回、坚持或待确认。坚持必须具备高置信度和可在原补丁新增行或上下文中核实的代码片段，否则降为待确认。每线程默认最多 2 次，使用 `max-auto-replies` 调整。不会自动解决讨论。来自旧版本、没有标记的评论保留人工处理。
- 缺少任一 Secret 时在日志和运行摘要说明未执行。无有效差异、提交变化或回复超限时跳过。模型调用失败、无效首轮审查结果或发布错误时检查报错。模型网关拒绝 JSON 模式时自动重试，也可将 `llm-json-mode` 设为 `"off"`。输出截断或 JSON 无法解析时最多补试一次，每次审查最多请求 3 次。首轮输出默认限制 3000 tokens，可通过 `max-tokens` 设置。

## 离线回归

```sh
node --test tests/*.test.js
ruby tests/workflow_test.rb
bash scripts/validate-repository.sh
```

中央自测使用合成的 GitHub 和模型响应，覆盖调用仓库规则隔离、默认分支回退、Skill 加载、证据过滤、差异筛选、行号、权限、非结构化结果、过期提交、422 回退、重复回复和复核上限。测试不消耗模型额度，也不会向真实 PR 发评论。
