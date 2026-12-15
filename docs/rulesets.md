# GitHub Ruleset 配置

在每个仓库的 `Settings → Rules → Rulesets` 中配置分支保护。中央模板通过单独的工作流检查按作者角色区分的审批要求。

仓库提供以下可导入的安全默认配置：

- `config/rulesets/business-main.json`
- `config/rulesets/research-main.json`
- `config/rulesets/template-main.json`
- `config/rulesets/template-admin-merge.json`
- `config/rulesets/release-tags.json`

中央模板的两份分支配置为 `active`，导入后即生效。其他示例为 `evaluate`，仅适用于支持评估模式的套餐。

也可以使用已具备仓库 Administration 写权限的 GitHub CLI 导入：

```bash
gh api --method POST repos/OWNER/REPOSITORY/rulesets \
  --input config/rulesets/template-main.json
```

导入前应确认仓库中不存在同名 Ruleset，避免重复创建。

## 普通业务仓库

目标：默认分支 `main`。

启用以下规则：

- Require a pull request before merging
- Required approvals: `1`
- Require review from Code Owners
- Require approval of the most recent reviewable push
- Require conversation resolution before merging
- Require status checks to pass before merging
- Block force pushes
- Restrict deletions

Required Status Checks：

- `CI / CI Gate`
- `Security / Security Gate`
- 存在 Dockerfile 时增加 `Container / Container Gate`

如果仓库使用 Merge Queue，启用 Require merge queue，并确认入口工作流包含 `merge_group: checks_requested`。

## Research 仓库

导入 `config/rulesets/research-main.json`：

- Required approvals: `1`
- Require review from Code Owners
- Code Owner 的批准计入这 1 个批准，不额外要求第二人
- Required Status Check: `Research CI / Research Gate`
- 不配置数据库集成检查；PR Gate 保持完全离线

## 中央 CI 模板仓库

目标：默认分支 `main`。

先用一个 PR 验证检查名称和运行结果，再应用以下两条规则，保持它们独立。

1. `template-main.json` 对所有人要求 PR、解决讨论、分支更新、GitHub Actions 的 `Template Gate` 与 `Maintainer Review`。不设置绕过者。原生固定审批票数为 0，按作者身份检查的票数由后一个必需检查执行。
2. `template-admin-merge.json` 限制默认分支更新。仅仓库管理员（RepositoryRole 5）可以通过 PR 更新分支。该例外只适用于本条规则，管理员仍需通过第一条规则。

`maintainer-review.yml` 在 PR 变更和 review 提交或撤销时重算。管理员发起的 PR 免审批，其他作者需另一位 Maintain 或 Admin 对最新 SHA 批准。Write、作者自批、旧提交审批均不计票。角色变更后重新运行审批检查。CODEOWNERS 负责默认指派。合并者应核对 PR 对检查工作流本身的修改。

这两条规则仅供中央仓库使用。中央仓库采用直接 Squash 合并 PR，未启用 Merge Queue。

## Release Tag

导入 `config/rulesets/release-tags.json`，保护 `v*` Tag：

- 只接受 `v1.2.3` 或 `v1.2.3-rc.1` 形式。
- 禁止删除已经发布的版本 Tag。
- 禁止移动已经发布的版本 Tag。

如果组织要求只有 Release Team 可以创建 Tag，请在 GitHub UI 中为该 Ruleset 增加 Restrict creations，并为 Release Team 配置最小 bypass；模板不预填团队 ID，避免引用错误团队。

## Code Owner 注意事项

`.github/CODEOWNERS` 中配置多个 Owner 时，其中任意一个 Owner 的审批通常即可满足 Code Owner 要求。如果需要“平台团队和安全团队各一人”，应在 Ruleset 中为对应路径分别设置 Required Reviewer team 和审批数量。

## 组织推广

1. 先建立 Evaluate 模式的组织 Ruleset，观察受影响仓库。
2. 修正缺少工作流或状态名称不一致的项目。
3. 将 Ruleset 切换到 Active。
4. 定期审查 bypass、失败率、平均反馈时间和例外数量。
