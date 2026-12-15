'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const { rulesForBase, policyFirst, withReviewSkill } = require('./reviewer-rules');

const excluded = /(^|\/)(dist|build|out|node_modules|__pycache__|\.venv|venv|\.env(?:\..*)?|\.npmrc|\.netrc|id_rsa|id_ed25519|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock)$|\.(pem|key|p12|pfx|pyc|min\.js|map)$/i;
const { REPO, PR_NUMBER, HEAD_SHA, GH_TOKEN, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;

async function request(path) {
  const res = await fetch('https://api.github.com' + path, {
    headers: { Authorization: 'Bearer ' + GH_TOKEN, Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(30000),
    redirect: 'error',
  });
  if (!res.ok) throw new Error('GitHub HTTP ' + res.status);
  return { ok: true, json: await res.json() };
}

async function get(suffix = '') {
  return (await request('/repos/' + REPO + '/pulls/' + PR_NUMBER + suffix)).json;
}

function finish(proceed, summary) {
  fs.appendFileSync(GITHUB_OUTPUT, 'proceed=' + proceed + '\n');
  fs.appendFileSync(GITHUB_STEP_SUMMARY, summary + '\n');
}

async function prepare() {
  const pr = await get();
  if (pr.head.sha !== HEAD_SHA || pr.state !== 'open' || pr.draft || pr.head.repo?.full_name !== REPO) {
    return finish(false, 'PR 已变更或不在审查范围内，未调用模型。');
  }
  const rules = await rulesForBase(REPO, pr.base, request);
  fs.appendFileSync(GITHUB_STEP_SUMMARY, rules.status + '\n');
  const diffs = [];
  let bytes = 0;
  // GitHub returns at most 3,000 files. Bound memory before sending text to the model.
  for (let page = 1; page <= 30; page++) {
    const files = await get('/files?per_page=100&page=' + page);
    for (const { filename, previous_filename, patch, status } of files) {
      if (!patch || status === 'removed' || excluded.test(filename) ||
          excluded.test(previous_filename || '') || /[\x00-\x1f]/.test(filename)) continue;
      const header = 'diff --git a/ b/\n+++ b/' + filename + '\n';
      bytes += Buffer.byteLength(header + patch);
      if (bytes > 8 * 1024 * 1024) throw new Error('PR diff exceeds 8 MiB, split the PR for review.');
      diffs.push(header + patch);
    }
    if (files.length < 100) break;
  }
  if (!diffs.length) return finish(false, '没有适用的文本差异，未调用模型。');
  const current = await get();
  if (current.head.sha !== HEAD_SHA || current.base.sha !== pr.base.sha) {
    return finish(false, 'PR 或目标分支已更新，丢弃旧差异。');
  }
  fs.writeFileSync('pr.diff', diffs.join('\n'));
  execFileSync(process.execPath, [join(__dirname, 'build-review-input.js')], { stdio: 'inherit' });
  const diff = fs.readFileSync('review_input.md', 'utf8');
  const summary = 'GitHub 返回的可用文本差异涉及 ' + diffs.length + ' 个文件，PR 共 ' + pr.changed_files + ' 个文件。';
  const context = (process.env.PROJECT_CONTEXT || '').trim();
  const messages = [
    { role: 'system', content: withReviewSkill(fs.readFileSync(join(__dirname, '../prompts/ai-review-prompt.md'), 'utf8')) },
    { role: 'user', content: policyFirst(rules, [summary, context, diff].filter(Boolean).join('\n\n')) },
  ];
  fs.writeFileSync('review_request.json', JSON.stringify({ messages }));
  fs.writeFileSync('review_scope.txt', rules.status + summary + (diff.includes('diff 超过审查预算') ? ' 已截断部分内容。' : ''));
  fs.writeFileSync('review_base.txt', pr.base.sha);
  finish(true, summary);
}

if (require.main === module) {
  prepare().catch(() => {
    console.error('Could not prepare the review diff. Check PR access and size limits.');
    process.exitCode = 1;
  });
}

module.exports = { prepare, excluded };
