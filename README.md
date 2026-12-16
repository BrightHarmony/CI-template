# GitHub CI Template

面向 GitHub 组织的可复用 CI 工作流。业务仓库只保留触发条件和少量参数，测试、安全扫描、容器构建和发布逻辑集中维护在本仓库。

## 合并门禁

普通业务仓库的默认合并条件：

1. `CI / CI Gate` 通过。
2. `Security / Security Gate` 通过。
3. 至少 1 个人工审批。
4. 受保护目录必须得到 Code Owner 审批。
5. 所有 Review 对话已解决。
6. 最新一次可审查 Push 已被其他人审批。

本模板仓库只允许管理员合并 PR。管理员发起的 PR 在检查通过、讨论解决后可直接合并。其他作者的最新提交还需要另一位 Maintain 或 Admin 成员批准。参见[中央仓库规则](docs/rulesets.md#中央-ci-模板仓库)。

AI Review 和线程复核由业务仓库按需接入。两者优先读取调用仓库自己的 `REVIEWER.md`，再按共享 [Review Skill](.github/skills/pr-review/SKILL.md) 核实证据。机器人仅发表评论，不计入人工审批。参见 [AI 审查接入说明](docs/agent-review.md)。

## 提供的工作流

| 工作流 | 用途 | 推荐触发 |
| --- | --- | --- |
| `ci-node.yml` | Node.js 安装、lint、类型检查、测试、构建和聚合 Gate | PR、merge queue |
| `ci-python.yml` | uv 锁定安装、Python 矩阵、lint、类型检查、离线测试、构建和可选仓库策略 | PR、merge queue |
| `ci-research.yml` | 对比 Git 基线，验证研究记录，按变更运行公共代码、Web 和部署检查 | PR、主干推送、merge queue |
| `ci-cpp.yml` | CMake 预设、GCC / Clang 矩阵、clang-tidy、Sanitizer、CTest 和 CI Gate | PR、main、merge queue |
| `ai-review.yml` | 按修改行生成中文建议和 P0、P1 行内评论 | 同仓 PR 准备就绪后 |
| `ai-review-reply.yml` | 协作者回复 AI 行内评论后在原线程复核 | pull_request_review_comment |
| `security.yml` | Dependency Review、CodeQL、Trivy 文件系统扫描和聚合 Gate | PR、merge queue |
| `build-container.yml` | 无发布权限的容器构建与镜像扫描 | PR、merge queue |
| `publish-container.yml` | 构建单平台 OCI 镜像，扫描通过后推送、核对摘要并签发证明 | `main` |
| `release-container.yml` | 验证主干发布记录和镜像证明，按摘要创建版本标签 | `v*` Tag |

所有第三方 Action 都固定到完整 commit SHA，并由 Dependabot 维护。

## 业务仓库接入

复制 `examples/consumer-ci.yml` 到业务仓库的 `.github/workflows/ci.yml`，再完成以下替换：

- 把 `YOUR_ORG/ci-template` 换成中央模板仓库地址。
- 把 `PINNED_TEMPLATE_SHA` 换成已发布版本对应的完整 commit SHA。
- 按项目修改 Node.js 版本、工作目录和命令。
- 如果项目包含 Dockerfile，保留容器构建 Job；否则删除它。

容器项目同时参考 `examples/consumer-main.yml` 和 `examples/consumer-release.yml`。两个入口使用同一个发布模板路径，注意大小写。Release 调用方需要授予 `actions: read` 和 `attestations: read`。升级时先在 main 完成一次新版发布，再给该提交打版本标签。自托管 Runner 需要安装 Skopeo、Buildx、gh、jq，并与目标平台一致。

研究仓库参考 [调用示例](examples/consumer-python-research.yml) 和 [合并条件](docs/rulesets.md#research-仓库)。模板使用 Python 3.12 和完整 Git 历史，将目标提交写入 `CI_BASE_SHA`。调用方提供离线校验命令。数据库集成测试保留为本地显式命令。

### C++20 / CMake

参考 [consumer-cpp.yml](examples/consumer-cpp.yml)，将两处 `PINNED_TEMPLATE_SHA` 替换成同一完整提交号。示例适用于未开通 GitHub Code Security 的私有仓库，保留 Trivy。启用 CodeQL 和依赖审查前，先确认仓库授权、构建目录与令牌权限。需要按角色审核的仓库可在独立的 PR 和 review 事件工作流中调用 `maintainer-review.yml`，授予 `pull-requests: read`。

`working_directory` 指向工程根目录。每个 `builds_json` 条目指定同名的 CMake 配置、构建和测试预设 `preset`、编译器 `compiler`（gcc 或 clang）及构建类型 `type`。Ubuntu 24.04 每个任务独立构建，开启警告转错误。可选字段如下。

| 字段 | 行为 |
| --- | --- |
| `tidy` | 开启 clang-tidy 的分析器和指定缺陷检查 |
| `sanitizer` | 每个任务单独选择 `address`、`undefined` 或 `thread` |
| `packages` | 安装空格分隔的 Ubuntu 开发包，例如 `libpq-dev` |
| `vcpkg` | 从 vcpkg.json 的 builtin-baseline 引导 vcpkg，按清单缓存二进制包。预设应指定 vcpkg 工具链 |
| `required_tests` | 空格分隔的必测 CTest 名称，缺失会失败 |

`exclude_tests` 是对所有矩阵项生效的 CTest 排除正则，只应排除另行验收的外部集成测试。所选测试为空、失败或跳过时，`C++ Gate` 失败。示例不递归签出子模块，不传入业务密钥。

私有中央仓库还需要在 GitHub 的 Actions 设置中允许组织内其他仓库调用 reusable workflows。

## 仓库初始化清单

1. 确认 `.github/CODEOWNERS` 中的负责人有写权限。
2. 先验证两个 PR 检查，再按 [docs/rulesets.md](docs/rulesets.md) 配置中央仓库的两条分支规则。
3. 启用 Dependency Graph、Dependabot alerts、Secret scanning 与 Push protection（取决于 GitHub 套餐）。
4. 将本仓库发布为 `v0.1.0`，业务仓库使用该版本的完整 commit SHA。
5. 先接入 2 个试点仓库，再推广到整个组织。

## 本地验证

```bash
bash scripts/validate-repository.sh
ruby tests/workflow_test.rb
node --test tests/*.test.js
(cd tests/fixtures/cpp && cmake --preset dev && cmake --build --preset dev && ctest --preset dev --no-tests=error)
# 需要 gh 登录和网络访问
ruby scripts/verify-action-pins.rb --online
npm --prefix tests/fixtures/node ci
npm --prefix tests/fixtures/node test
UV_CACHE_DIR=/tmp/ci-template-uv-cache uv sync --directory tests/fixtures/python --frozen --no-install-project
UV_CACHE_DIR=/tmp/ci-template-uv-cache uv run --directory tests/fixtures/python python -m unittest discover -s tests -v
```

完整治理策略见 [docs/governance.md](docs/governance.md)。
