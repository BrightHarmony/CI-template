#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"
cd "$repo_root"

required_files=(
  .github/workflows/ci-node.yml
  .github/workflows/ci-python.yml
  .github/workflows/ci-research.yml
  examples/consumer-python-research.yml
  .github/workflows/ci-cpp.yml
  examples/consumer-cpp.yml
  tests/fixtures/cpp/CMakeLists.txt
  tests/fixtures/cpp/CMakePresets.json
  tests/fixtures/cpp/main.cpp
  .github/workflows/security.yml
  .github/workflows/build-container.yml
  .github/workflows/publish-container.yml
  .github/workflows/release-container.yml
  .github/workflows/self-test.yml
  .github/workflows/maintainer-review.yml
  .github/workflows/ai-review.yml
  .github/workflows/ai-review-reply.yml
  .github/prompts/ai-review-prompt.md
  .github/prompts/ai-review-reply-prompt.md
  .github/skills/pr-review/SKILL.md
  .github/scripts/prepare-review.js
  .github/scripts/reviewer-rules.js
  .github/scripts/build-review-input.js
  .github/scripts/call-model.js
  .github/scripts/llm-json.js
  .github/scripts/post-review.js
  .github/scripts/ai-review-reply.js
  .github/scripts/review-text.js
  examples/consumer-ai-review.yml
  examples/consumer-ai-review-reply.yml
  tests/ai-review.test.js
  docs/agent-review.md
  .github/CODEOWNERS
  scripts/verify-action-pins.rb
  .github/dependabot.yml
  config/rulesets/business-main.json
  config/rulesets/research-main.json
  config/rulesets/release-tags.json
  config/rulesets/template-main.json
  config/rulesets/template-admin-merge.json
  README.md
  docs/rulesets.md
)

for file in "${required_files[@]}"; do
  if [[ ! -f "$file" ]]; then
    echo "Missing required file: $file" >&2
    exit 1
  fi
done

yaml_files=()
yaml_files+=(examples/consumer-ai-review*.yml)
yaml_files+=(examples/consumer-python-research.yml)
while IFS= read -r file; do
  yaml_files+=("$file")
done < <(find .github/workflows .github -maxdepth 2 -type f \( -name '*.yml' -o -name '*.yaml' \) | sort -u)

ruby -e '
  require "yaml"
  ARGV.each do |file|
    YAML.safe_load(File.read(file), aliases: true)
  rescue StandardError => error
    warn "#{file}: #{error.message}"
    exit 1
  end
' "${yaml_files[@]}"

ruby -e '
  require "json"
  ARGV.each do |file|
    JSON.parse(File.read(file))
  rescue StandardError => error
    warn "#{file}: #{error.message}"
    exit 1
  end
' config/rulesets/*.json

ruby scripts/verify-action-pins.rb

for workflow in .github/workflows/*.yml; do
  if ! grep -q '^permissions:' "$workflow"; then
    echo "Workflow must declare top-level permissions: $workflow" >&2
    exit 1
  fi
done

bash -n scripts/validate-repository.sh

if grep -q '@YOUR_ORG/' .github/CODEOWNERS || ! grep -Eq '^\*[[:space:]]+@' .github/CODEOWNERS; then
  echo "Configure a real default owner in .github/CODEOWNERS." >&2
  exit 1
fi

echo "Repository structure, YAML syntax, permissions, and Action pins are valid."
