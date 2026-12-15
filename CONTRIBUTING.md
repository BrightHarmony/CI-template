# Contributing

## 开发流程

1. 从 `main` 创建短生命周期分支。
2. 修改 reusable workflow 时同步更新 fixture、示例和文档。
3. 在本地运行 `bash scripts/validate-repository.sh`。
4. 创建 Pull Request，并说明影响范围、回滚方式和兼容性。

## Review 要求

- 所有变更必须通过 `Template Gate`。
- `Maintainer Review` 按作者的仓库角色判断。管理员提交时免额外审批，其他人提交时需另一位 Maintain 或 Admin 成员批准最新提交。
- 只有管理员可以合并 PR。合并前请特别检查工作流、权限、审批逻辑和 CODEOWNERS 的变化。
- 所有 Review 对话必须解决后才能合并。

不得通过降低权限、跳过测试或移动受保护版本标签来绕过失败的流水线。
