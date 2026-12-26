const MAX_INPUT_LEN = 128;

/**
 * Compute Levenshtein edit distance between two strings (inputs capped at 128 chars).
 */
export function levenshteinDistance(a, b) {
  const s1 = String(a ?? '').slice(0, MAX_INPUT_LEN);
  const s2 = String(b ?? '').slice(0, MAX_INPUT_LEN);
  if (s1 === s2) return 0;
  if (!s1.length) return s2.length;
  if (!s2.length) return s1.length;

  let short = s1;
  let long = s2;
  if (short.length > long.length) {
    short = s2;
    long = s1;
  }

  let prev = new Array(short.length + 1);
  let curr = new Array(short.length + 1);
  for (let j = 0; j <= short.length; j += 1) prev[j] = j;

  for (let i = 1; i <= long.length; i += 1) {
    curr[0] = i;
    const chLong = long[i - 1];
    for (let j = 1; j <= short.length; j += 1) {
      const cost = chLong === short[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost,
      );
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[short.length];
}

/**
 * Suggest the closest candidate IDs using case-insensitive prefix match,
 * substring match, then Levenshtein edit distance <= maxDistance.
 * Pure in-memory with zero I/O; inputs longer than 128 chars are truncated.
 */
export function suggestClosestIds(input, candidates, { maxDistance = 3, limit = 3 } = {}) {
  const raw = String(input ?? '').trim().slice(0, MAX_INPUT_LEN);
  if (!raw || !Array.isArray(candidates) || limit <= 0) return [];

  const lowInput = raw.toLowerCase();
  const seen = new Set();
  const matches = [];

  for (const cand of candidates) {
    if (typeof cand !== 'string') continue;
    const trimmed = cand.trim();
    if (!trimmed || seen.has(cand)) continue;
    seen.add(cand);

    const lowCand = cand.slice(0, MAX_INPUT_LEN).toLowerCase();
    const dist = levenshteinDistance(lowInput, lowCand);

    let tier = -1;
    if (lowCand.startsWith(lowInput)) {
      tier = 0;
    } else if (lowCand.includes(lowInput) || (lowInput.length >= 2 && lowInput.includes(lowCand))) {
      tier = 1;
    } else if (dist <= maxDistance && dist < Math.max(lowInput.length, lowCand.length)) {
      tier = 2;
    }

    if (tier === -1) continue;
    matches.push({
      cand,
      tier,
      dist,
      lenDelta: Math.abs(lowCand.length - lowInput.length),
    });
  }

  matches.sort((a, b) =>
    a.tier - b.tier
    || a.dist - b.dist
    || a.lenDelta - b.lenDelta
    || (a.cand < b.cand ? -1 : a.cand > b.cand ? 1 : 0)
  );

  return matches.slice(0, limit).map(m => m.cand);
}

/**
 * Format a concise not-found message with fuzzy "Did you mean" suggestions
 * and a truncated list of available IDs.
 */
export function formatNotFoundWithSuggestions({
  kind = 'item',
  unknown,
  candidates = [],
  scopeLabel = '',
  maxDistance = 3,
  limit = 3,
  availableLimit = 10,
  suggestions = null,
} = {}) {
  const sug = Array.isArray(suggestions)
    ? suggestions
    : suggestClosestIds(unknown, candidates, { maxDistance, limit });
  const available = [...new Set(
    (Array.isArray(candidates) ? candidates : []).filter(c => typeof c === 'string' && c.length > 0),
  )].sort();

  const kindStr = String(kind || 'item');
  const label = kindStr.charAt(0).toUpperCase() + kindStr.slice(1);
  const plural = kindStr.endsWith('s') ? kindStr : `${kindStr}s`;

  const lines = [
    `${label} "${unknown}" not found${scopeLabel ? ` in ${scopeLabel}` : ''}.`,
  ];
  if (sug.length > 0) {
    lines.push(`Did you mean: ${sug.join(', ')}?`);
  }
  if (available.length > 0) {
    const shown = available.slice(0, availableLimit).join(', ');
    const more = available.length > availableLimit ? ` (+${available.length - availableLimit} more)` : '';
    lines.push(`Available ${plural}: ${shown}${more}`);
  } else {
    lines.push(`Available ${plural}: (none)`);
  }
  return lines.join('\n');
}
