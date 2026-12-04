'use strict';

/*
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
// DeepSeek Harness dsh-v0.2.2-rc.4, compaction-basic config.ts and summarizer.ts.
;(function (root) {
  const SUMMARY_OPEN_TAG = '<compacted-summary>';
  const DEFAULT_THRESHOLD_RATIO = 0.8;
  const DEFAULT_RETAIN_RATIO = 0.16;
  const COMPACTION_INSTRUCTION = [
  'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error: how it was resolved, plus any related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  `- If the conversation already contains a ${SUMMARY_OPEN_TAG} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.`,
].join('\n');
  // compaction-tool-result-pruner/config.ts
  const PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n';
  // Adapted from compaction-basic/src/config.ts (resolveCompactSpec).
  function resolveBudgets(contextWindow, reservedCompletionTokens, headroomTokens) {
    const messageBudgetTokens = contextWindow - reservedCompletionTokens;
    const pressureBudgetTokens = messageBudgetTokens - headroomTokens;
    const thresholdTokens = Math.floor(Math.min(contextWindow * DEFAULT_THRESHOLD_RATIO, pressureBudgetTokens));
    const retainTokens = Math.floor(messageBudgetTokens * DEFAULT_RETAIN_RATIO);
    return { thresholdTokens, retainTokens };
  }

  // Adapted from compaction-basic/src/region.ts (selectCompactableRange).
  function tailStart(nodes, accumulated, retainTokens, estimate) {
    let keepFromIdx = nodes.length;
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      accumulated += estimate(nodes[index]);
      keepFromIdx = index;
      if (accumulated >= retainTokens) break;
    }
    return keepFromIdx;
  }

  // Adapted from compaction-tool-result-pruner/src/index.ts for one text block.
  function pruneText(text, thresholdChars, headChars, tailChars) {
    if (text.length <= thresholdChars) return text;
    const points = Array.from(text);
    if (points.length <= thresholdChars) return text;
    return points.slice(0, headChars).join('') + PRUNE_MARKER + points.slice(-tailChars).join('');
  }

  (root.WBCore ||= {}).DeepSeekCompaction = Object.freeze({ COMPACTION_INSTRUCTION, resolveBudgets, tailStart, pruneText });
})(globalThis);
