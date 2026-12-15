const test = require('node:test');
const assert = require('node:assert/strict');
const { extractJson } = require('../.github/scripts/llm-json');

test('parses plain JSON', () => {
  assert.deepEqual(extractJson('{"summary":"ok","comments":[]}'), {
    summary: 'ok',
    comments: [],
  });
});

test('parses fenced JSON and surrounding text', () => {
  const content = '这里是结果：\n```json\n{"summary":"ok"}\n```\n';
  assert.deepEqual(extractJson(content), { summary: 'ok' });
});

test('repairs illegal escapes such as backtick', () => {
  assert.deepEqual(extractJson('{"summary":"use \\`code\\`"}'), {
    summary: 'use `code`',
  });
});

test('repairs raw newlines inside strings', () => {
  assert.deepEqual(extractJson('{"summary":"line1\nline2"}'), {
    summary: 'line1\nline2',
  });
});

test('repairs trailing commas', () => {
  assert.deepEqual(extractJson('{"comments":[{"path":"a.js",}],}'), {
    comments: [{ path: 'a.js' }],
  });
});

test('returns null for unparseable content', () => {
  assert.equal(extractJson('not json at all'), null);
});
