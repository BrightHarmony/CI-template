'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { callModel } = require('../.github/scripts/call-model');
const { prepare, post } = require('../.github/scripts/ai-review-reply');
const { marker } = require('../.github/scripts/review-text');

const { createHash } = require('node:crypto');
const { rulesForBase } = require('../.github/scripts/reviewer-rules');
const skill = fs.readFileSync(path.join(__dirname, '../.github/skills/pr-review/SKILL.md'), 'utf8')
  .split('---').slice(2).join('---').trim();
const base = { sha: 'b'.repeat(40), ref: 'main', repo: { default_branch: 'main' } };
const head = 'a'.repeat(40);
const repo = 'org/app';
const bot = { type: 'Bot', login: 'github-actions[bot]' };
const root = { id: 10, user: bot, body: marker + '\nP1', path: 'cpp/main.cpp', line: 4, diff_hunk: '+return a;' };
const human = { id: 11, user: { type: 'User', login: 'member' }, author_association: 'MEMBER',
  in_reply_to_id: root.id, body: 'Please check the boundary.' };
const pr = { base, head: { sha: head, repo: { full_name: repo } }, state: 'open', changed_files: 3 };
const envelope = value => ({ choices: [{ message: { content: JSON.stringify(value) } }] });

function policy(text) {
  const data = Buffer.from(text);
  const sha = createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
  return {
    tree: { tree: [{ path: 'REVIEWER.md', mode: '100644', type: 'blob', size: data.length, sha }] },
    blob: { encoding: 'base64', content: data.toString('base64') },
  };
}

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = name => path.join(dir, name);
  const write = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
  const read = name => JSON.parse(fs.readFileSync(file(name), 'utf8'));
  const script = (name, extra = {}) => spawnSync(process.execPath,
    ['--require', file('mock.cjs'), path.resolve(__dirname, '../.github/scripts', name + '.js')],
    { cwd: dir, encoding: 'utf8', env: {
      GH_TOKEN: 'fixture', REPO: repo, PR_NUMBER: '1', HEAD_SHA: head,
      GITHUB_OUTPUT: file('output'), GITHUB_STEP_SUMMARY: file('summary'), ...extra,
    } });
  // No network. The stub records only synthetic requests in the test directory.
  write('pr.json', pr);
  write('tree.json', { tree: [] });
  fs.writeFileSync(file('mock.cjs'), [
    "const fs = require('node:fs');",
    "global.fetch = async (url, options) => {",
    " if (url.includes('/git/trees/')) {",
    "   if (!url.endsWith(require('./pr.json').base.sha)) throw new Error('unexpected ref');",
    "   return {ok: true, json: () => require('./tree.json')};",
    " }",
    " if (url.includes('/git/blobs/')) return {ok: true, json: () => require('./blob.json')};",
    " if (options.method === 'POST') {",
    "   fs.appendFileSync('sent', options.body + '\\n');",
    "   return {ok: !JSON.parse(options.body).comments.length, status: 422};",
    " }",
    " return {ok: true, json: () => require(url.includes('/files?') ? './files.json' : './pr.json')};",
    "};",
  ].join('\n'));
  return { dir, file, write, read, script };
}

test('PR diff excludes sensitive files and maps C++ hunk lines including ++', t => {
  const w = workspace(t);
  w.write('files.json', [
    { filename: '.env.local', patch: '+excluded token' },
    { filename: 'config/host.pem', patch: '+private material' },
    { filename: 'cpp/main.cpp', patch: '@@ -4,1 +4,2 @@\n-old\n+++ i;\n+return i;' },
  ]);
  const run = w.script('prepare-review');
  assert.equal(run.status, 0, run.stderr);
  const input = w.read('review_request.json').messages[1].content;
  assert.match(input, /未找到 REVIEWER.md/);
  assert.doesNotMatch(input, /excluded token|private material/);
  assert.deepEqual(w.read('review_lines.json'), { 'cpp/main.cpp': [4, 5] });
  assert.match(fs.readFileSync(w.file('output'), 'utf8'), /proceed=true/);
});

test('empty and superseded PRs do not prepare model requests', t => {
  const w = workspace(t);
  w.write('files.json', []);
  assert.equal(w.script('prepare-review').status, 0);
  assert.equal(w.script('prepare-review', { HEAD_SHA: 'outdated' }).status, 0);
  assert.equal(fs.existsSync(w.file('review_request.json')), false);
  assert.equal(fs.readFileSync(w.file('output'), 'utf8'), 'proceed=false\nproceed=false\n');
});

function modelEnv(t) {
  const old = { ...process.env };
  t.after(() => { process.env = old; });
  Object.assign(process.env, { LLM_API_URL: 'https://model.invalid/chat/completions',
    LLM_API_KEY: 'test-only', LLM_MODEL: 'fixture', MAX_TOKENS: '800' });
}

test('model retries without JSON mode on HTTP 400 and refuses redirects', async t => {
  modelEnv(t);
  let calls = 0;
  const result = await callModel([], async (url, options) => {
    assert.equal(options.redirect, 'error');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'fixture');
    if (calls++ === 0) {
      assert.equal(body.response_format.type, 'json_object');
      return { status: 400 };
    }
    assert.equal(body.response_format, undefined);
    return { ok: true, json: () => envelope({}) };
  });
  assert.deepEqual(result, envelope({}));
  assert.equal(calls, 2);
});

test('reject insecure gateways, sensitive inputs and incomplete model results', async t => {
  modelEnv(t);
  await assert.rejects(callModel([], async () => ({ ok: true, json: () => ({}) })), /Incomplete/);
  const blocked = () => assert.fail('request should never run');
  await assert.rejects(callModel(['-----BEGIN ' + 'PRIVATE KEY-----'], blocked), /sensitive/);
  process.env.LLM_API_URL = 'http://example.invalid';
  await assert.rejects(callModel([], blocked), /HTTPS/);
});

function publication(t) {
  const w = workspace(t);
  w.write('review_added.json', { 'cpp/main.cpp:4': 'return bad;', 'cpp/main.cpp:5': 'return good;' });
  fs.writeFileSync(w.file('review_base.txt'), base.sha);
  fs.writeFileSync(w.file('review_scope.txt'), 'Test scope');
  const issue = { confidence: 'high', evidence: 'return', trigger: 'input is empty',
    title: 'Check', path: 'cpp/main.cpp', severity: 'P1', body: '@example see ![x](https://example.invalid)', line: 4 };
  w.write('llm_response.json', envelope({ verdict: 'BLOCK', summary: 'Attention', comments: [
    issue, { ...issue, severity: 'P0' }, { ...issue, severity: 'P3', line: 5 }, { ...issue, line: 100 },
  ] }));
  return w;
}

test('posts COMMENT only with validated anchors and preserves findings after HTTP 422', t => {
  const w = publication(t);
  const result = w.script('post-review');
  assert.equal(result.status, 0, result.stderr);
  const [first, fallback] = fs.readFileSync(w.file('sent'), 'utf8').trim().split('\n').map(JSON.parse);
  for (const payload of [first, fallback]) {
    assert.equal(payload.event, 'COMMENT');
    assert.equal(payload.commit_id, head);
    assert.doesNotMatch(JSON.stringify(payload), /@example|https:\/\/example/);
  }
  assert.equal(first.comments.length, 1);
  assert.ok(first.comments[0].body.startsWith(marker));
  assert.match(first.comments[0].body, /P0/);
  assert.match(first.body, /P3/);
  assert.doesNotMatch(first.body, /main.cpp:100/);
  assert.match(fallback.body, /行内定位失败/);
  assert.equal(fallback.comments.length, 0);
});

test('stale PR and malformed model output cannot post a review', t => {
  const w = publication(t);
  assert.equal(w.script('post-review', { HEAD_SHA: 'b'.repeat(40) }).status, 0);
  w.write('llm_response.json', envelope({ summary: 'ok' }));
  assert.notEqual(w.script('post-review').status, 0);
  assert.equal(fs.existsSync(w.file('sent')), false);
});

function thread(t, parent = root, comment = human) {
  const w = workspace(t);
  const comments = [parent, comment];
  const replies = [];
  w.write('event.json', { action: 'created', pull_request: pr, comment });
  const options = { repo, workDir: w.dir, eventPath: w.file('event.json'), prNumber: 1,
    ghFetch: async (uri, opts) => {
      if (opts?.method === 'POST') {
        assert.equal(uri, '/repos/org/app/pulls/1/comments/10/replies');
        replies.push(JSON.parse(opts.body));
        return { ok: true, status: 201 };
      }
      const { tree, blob } = policy('Only a verified exception is allowed.');
      if (uri.endsWith('/trees/' + base.sha)) return { ok: true, json: tree };
      if (uri.endsWith('/blobs/' + tree.tree[0].sha)) return { ok: true, json: blob };
      return { ok: true, json: uri.includes('comments?') ? comments : parent };
    } };
  return { w, options, comments, replies };
}

test('only marked bot threads with authorized human replies receive a follow-up', async t => {
  assert.equal((await prepare(thread(t, { ...root, body: 'other workflow' }).options)).reason, 'root-not-ai');
  assert.equal((await prepare(thread(t, root, { ...human, user: bot }).options)).reason, 'bot-author');
  assert.equal((await prepare(thread(t, root, { ...human, author_association: 'NONE' }).options)).reason, 'untrusted');
  const { w, options, comments, replies } = thread(t);
  assert.ok((await prepare(options)).proceed);
  w.write('llm_response.json', envelope({ verdict: 'ACCEPT', confidence: 'high', reply: '撤回，边界已处理。' }));
  assert.ok((await post(options)).posted);
  assert.match(replies[0].body, /撤回/);
  comments.push({ ...replies[0], user: bot, in_reply_to_id: root.id });
  assert.equal((await post(options)).reason, 'duplicate');
  assert.equal(replies.length, 1);
});

test('repeat the reply budget check immediately before posting', async t => {
  const { options, comments, replies } = thread(t);
  assert.ok((await prepare(options)).proceed);
  for (const id of [12, 13]) comments.push({ id, user: bot, in_reply_to_id: root.id });
  assert.equal((await post(options)).reason, 'limit-reached');
  assert.equal((await prepare(options)).reason, 'limit-reached');
  assert.equal(replies.length, 0);
});

test('both modes use the same trusted skill and the caller policy comes before context or changes', async t => {
  const w = workspace(t);
  const { tree, blob } = policy('已批准例外 A');
  w.write('tree.json', tree);
  w.write('blob.json', blob);
  w.write('files.json', [
    { filename: 'REVIEWER.md', patch: '@@ -1 +1 @@\n-old\n+untrusted override' },
    { filename: 'app.js', patch: '@@ -1,2 +1,2 @@\n context\n-removed\n+added();' },
  ]);
  const result = w.script('prepare-review', { PROJECT_CONTEXT: 'custom context' });
  assert.equal(result.status, 0, result.stderr);
  const [system, user] = w.read('review_request.json').messages;
  assert.ok(system.content.includes(skill));
  assert.ok(!system.content.includes('untrusted override'));
  assert.match(user.content, /已批准例外 A[\s\S]*custom context[\s\S]*untrusted override/);
  assert.deepEqual(w.read('review_added.json'), { 'app.js:2': 'added();', 'REVIEWER.md:1': 'untrusted override' });
  assert.match(fs.readFileSync(w.file('review_scope.txt'), 'utf8'), /bbbbbbbbbbbb 已读取/);
  const followup = thread(t);
  assert.ok((await prepare(followup.options)).proceed);
  const [replySystem, replyUser] = followup.w.read('reply_request.json').messages;
  assert.ok(replySystem.content.includes(skill));
  assert.match(replyUser.content, /verified exception[\s\S]*return a;[\s\S]*check the boundary/);
  assert.ok(!replyUser.content.includes('已批准例外 A'));
});

test('different repositories use their own rules, including a pinned same-repo default branch fallback', async () => {
  for (const name of ['one', 'two']) {
    const { tree, blob } = policy(name + ' only');
    const origin = '/repos/org/' + name + '/git/';
    const endpoints = new Map([
      [origin + 'trees/' + base.sha, { tree: [] }],
      [origin + 'ref/heads/release/main', { object: { type: 'commit', sha: 'c'.repeat(40) } }],
      [origin + 'trees/' + 'c'.repeat(40), tree],
      [origin + 'blobs/' + tree.tree[0].sha, blob],
    ]);
    const result = await rulesForBase('org/' + name, base, async uri => {
      assert.ok(endpoints.has(uri));
      return { ok: true, json: endpoints.get(uri) };
    }, 'release/main');
    assert.equal(result.text, name + ' only');
    assert.match(result.status, /默认分支.*cccccccccccc/);
  }
});

test('unverifiable, linked, oversized or corrupt policy aborts review instead of silently falling back', async () => {
  const { tree, blob } = policy('example');
  for (const json of [null, { truncated: true, tree: [] }, ...[{ mode: '120000' }, { size: 65537 },
    { size: 0 }, { sha: head }].map(change => ({ tree: [{ ...tree.tree[0], ...change }] }))]) {
    await assert.rejects(rulesForBase(repo, base, async uri => ({
      ok: Boolean(json), json: uri.includes('/blobs/') ? blob : json,
    })), /REVIEWER.md/);
  }
});

test('a guessed blocker cannot survive as a verdict, summary, loose quote or context line', t => {
  const w = publication(t);
  const item = w.read('llm_response.json').choices[0].message;
  const issue = JSON.parse(item.content).comments[1];
  const comments = [{ confidence: 'medium' }, { trigger: ' ' }, { evidence: 'other code' },
    { evidence: 're' }, { line: 3 }, { path: 'other.cpp' }].map(change => ({ ...issue, ...change }));
  w.write('llm_response.json', envelope({ verdict: 'BLOCK', summary: 'speculative P0', comments }));
  const run = w.script('post-review');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /suppressed=6/);
  const payload = w.read('review_payload.json');
  assert.equal(payload.comments.length, 0);
  assert.doesNotMatch(payload.body, /speculative|P0|建议阻断合并/);
  assert.match(payload.body, /人工复核/);
});

test('replies must not insist at medium confidence or cite invented or removed code', async t => {
  for (const [confidence, evidence, expected] of [['medium', 'return a;', '待确认'], ['high', 'bogus', '待确认'],
    ['high', 'return b;', '待确认'], ['high', 'return a;', '坚持']]) {
    const { w, replies, options } = thread(t, { ...root, diff_hunk: '-return b;\n+return a;' });
    assert.ok((await prepare(options)).proceed);
    w.write('llm_response.json', envelope({ verdict: 'REJECT', confidence, evidence, reply: 'counterexample' }));
    assert.ok((await post(options)).posted);
    assert.ok(replies[0].body.includes(expected));
    if (expected === '待确认') assert.doesNotMatch(replies[0].body, /counterexample|坚持/);
  }
});

test('truncated or malformed output gets one bounded retry without replaying raw model output', async t => {
  modelEnv(t);
  for (const finish_reason of ['length', 'stop']) {
    let calls = 0;
    const ok = envelope({ verdict: 'COMMENT' });
    const result = await callModel([], async (url, opts) => {
      assert.ok(!opts.body.includes('broken text'));
      const data = calls++ ? ok : { choices: [{ finish_reason, message: { content: 'broken text' } }] };
      return { ok: true, json: () => data };
    });
    assert.deepEqual(result, ok);
    assert.equal(calls, 2);
  }
});
