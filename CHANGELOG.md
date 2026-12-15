# Changelog

所有重要变更都会记录在此文件中。本项目遵循语义化版本。

## Unreleased

### Fixed

- 首轮 AI Review 和回复复核优先读取调用仓库的 `REVIEWER.md`，共用审查 Skill，过滤缺乏代码依据的发现，输出异常时允许一次简短重试。

- 修复 setup-python 引用与 Docker 夹具的非 root 配置，并检查上游 Action 清单。
- 新增中央仓库的维护者审批检查及独立的管理员合并限制。
- 镜像经过扫描后按原始摘要推送。版本晋级校验主干记录、镜像证明和目标摘要。Release 调用方需新增 actions 和 attestations 读权限。

### Added

- 增加 CMake / CTest 复用工作流、GCC 和 Clang 双编译器夹具、私有仓库接入示例与可复用的维护者审批检查。

- Node.js 可复用 CI 与稳定的 `CI Gate`。
- 基于 uv 的 Python 矩阵 CI、Research 仓库接入示例与专用 Ruleset。
- Dependency Review、CodeQL、Trivy 与 `Security Gate`。
- 容器构建检查、主干发布和镜像晋级流程。
- CODEOWNERS、Dependabot、PR 模板和 Ruleset 配置指南。
- 合入 ci-tpl-builder 的可选 AI 审查和评论复核，补充 C++、Research 提示词及离线验证。现有调用方保持原有审批规则。
