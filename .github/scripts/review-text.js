'use strict';

// Render model-provided text as plain text. Keep code identifiers, suppress mentions,
// external links, hidden bot markers and Markdown images.
function plain(text) {
  return String(text ?? '').replace(/@/g, '＠').replace(/</g, '＜').replace(/>/g, '＞')
    .replace(/!/g, '！').replace(/\[/g, '［').replace(/\]/g, '］')
    .replace(/https?:\/\//gi, 'https：//').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}

module.exports = { plain, marker: '<!-- ci-template:ai-review-inline -->' };
