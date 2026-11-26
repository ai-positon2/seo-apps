// The rules the server can write a fix for (server/modules/crawlScope/aiFixes.js
// KIND_BY_RULE), and what the button calls the thing it writes.
export const AI_FIX_RULES = {
  'image-alt-missing': 'alt text',
  'open-graph-image-alt-missing': 'image descriptions',
  'title-missing': 'titles',
  'title-short': 'titles',
  'title-long': 'titles',
  'title-duplicate': 'titles',
  'h1-title-duplicate': 'titles',
  'meta-missing': 'meta descriptions',
  'meta-short': 'meta descriptions',
  'meta-long': 'meta descriptions',
  'meta-duplicate': 'meta descriptions',
  'h1-missing': 'H1 headings',
  'h1-multiple': 'H1 headings',
  'h1-duplicate': 'H1 headings',
  'anchor-nondescriptive': 'link text',
  'anchor-missing': 'link text',
  'open-graph-description-missing': 'og:descriptions',
};

export const AI_FIX_BATCH = 25;

export const supportsAiFix = (ruleId) => Boolean(AI_FIX_RULES[ruleId]);
