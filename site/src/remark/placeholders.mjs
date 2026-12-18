import { PLACEHOLDERS } from '../config.ts';

const PATTERN = /\{\{([A-Z0-9_]+)\}\}/g;

function replacePlaceholders(value, source) {
  return value.replace(PATTERN, (match, key) => {
    if (!Object.prototype.hasOwnProperty.call(PLACEHOLDERS, key)) {
      throw new Error(`[remark-placeholders] Unknown placeholder ${match} in ${source}`);
    }
    return PLACEHOLDERS[key];
  });
}

function walk(node, source) {
  if (!node || typeof node !== 'object') return;
  if (
    typeof node.value === 'string' &&
    (node.type === 'text' || node.type === 'inlineCode' || node.type === 'code' || node.type === 'html')
  ) {
    node.value = replacePlaceholders(node.value, source);
    if (node.value.includes('{{')) {
      throw new Error(`[remark-placeholders] Unreplaced placeholder remains in ${source}: ${node.value}`);
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, source);
  }
}

/** Replaces {{PLACEHOLDER}} tokens in Markdown docs from src/config.ts at build time. */
export function remarkPlaceholders() {
  return (tree, file) => {
    walk(tree, file?.path ?? 'markdown');
  };
}
