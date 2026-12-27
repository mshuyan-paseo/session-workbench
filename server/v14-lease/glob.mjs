// Pure path-set algebra for repo-relative POSIX glob patterns.
// Supported syntax: literal characters, '*' (within one path segment), and '**' as a
// whole path segment (zero or more path segments). Matching is case-folded so that
// Windows' case-insensitive filesystem cannot be used to bypass an overlap guard.

function parsePattern(pattern) {
  return pattern
    .toLowerCase()
    .split('/')
    .map((segment) => {
      if (segment === '**') return { globstar: true };
      const tokens = [];
      for (const ch of segment) {
        if (ch === '*') {
          if (tokens.length === 0 || !tokens[tokens.length - 1].star) tokens.push({ star: true });
        } else {
          tokens.push({ star: false, ch });
        }
      }
      return { globstar: false, tokens };
    });
}

function parseConcretePath(filePath) {
  return filePath.toLowerCase().split('/');
}

function segmentMatches(tokens, text) {
  // Classic wildcard match where '*' matches any (possibly empty) sequence of characters.
  const chars = Array.from(text);
  let ti = 0;
  let ci = 0;
  let starTi = -1;
  let starCi = 0;
  while (ci < chars.length) {
    if (ti < tokens.length && !tokens[ti].star && tokens[ti].ch === chars[ci]) {
      ti += 1;
      ci += 1;
    } else if (ti < tokens.length && tokens[ti].star) {
      starTi = ti;
      starCi = ci;
      ti += 1;
    } else if (starTi !== -1) {
      ti = starTi + 1;
      starCi += 1;
      ci = starCi;
    } else {
      return false;
    }
  }
  while (ti < tokens.length && tokens[ti].star) ti += 1;
  return ti === tokens.length;
}

function pathMatchesParsed(segments, concreteSegments) {
  const memo = new Map();
  const rec = (i, j) => {
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let result = false;
    if (i === segments.length) {
      result = j === concreteSegments.length;
    } else if (segments[i].globstar) {
      // '**' consumes zero segments (skip) or one segment and stays globstar.
      result = rec(i + 1, j) || (j < concreteSegments.length && rec(i, j + 1));
    } else if (j < concreteSegments.length) {
      result = segmentMatches(segments[i].tokens, concreteSegments[j]) && rec(i + 1, j + 1);
    }
    memo.set(key, result);
    return result;
  };
  return rec(0, 0);
}

// Whether two single-segment wildcard patterns share at least one non-empty string.
// Product epsilon-NFA reachability over the token automata of both patterns.
function segmentOverlap(tokensP, tokensQ) {
  const visited = new Set();
  const queue = [[0, 0, false]];
  const push = (i, j, consumed) => {
    const key = `${i}:${j}:${consumed ? 1 : 0}`;
    if (!visited.has(key)) {
      visited.add(key);
      queue.push([i, j, consumed]);
    }
  };
  visited.add('0:0:0');
  while (queue.length > 0) {
    const [i, j, consumed] = queue.shift();
    if (i === tokensP.length && j === tokensQ.length) {
      if (consumed) return true;
      continue;
    }
    const pStar = i < tokensP.length && tokensP[i].star;
    const qStar = j < tokensQ.length && tokensQ[j].star;
    // Epsilon transitions: a '*' may match zero characters.
    if (pStar) push(i + 1, j, consumed);
    if (qStar) push(i, j + 1, consumed);
    // Consuming transitions need one common next character.
    if (i < tokensP.length && j < tokensQ.length) {
      if (pStar && qStar) {
        push(i, j, true);
      } else if (pStar) {
        push(i, j + 1, true);
      } else if (qStar) {
        push(i + 1, j, true);
      } else if (tokensP[i].ch === tokensQ[j].ch) {
        push(i + 1, j + 1, true);
      }
    }
  }
  return false;
}

function singlePatternOverlap(pSegments, qSegments) {
  const visited = new Set();
  const queue = [[0, 0, false]];
  const push = (i, j, consumed) => {
    const key = `${i}:${j}:${consumed ? 1 : 0}`;
    if (!visited.has(key)) {
      visited.add(key);
      queue.push([i, j, consumed]);
    }
  };
  visited.add('0:0:0');
  while (queue.length > 0) {
    const [i, j, consumed] = queue.shift();
    if (i === pSegments.length && j === qSegments.length) {
      if (consumed) return true;
      continue;
    }
    const p = i < pSegments.length ? pSegments[i] : null;
    const q = j < qSegments.length ? qSegments[j] : null;
    // Epsilon: globstar can match zero segments.
    if (p && p.globstar) push(i + 1, j, consumed);
    if (q && q.globstar) push(i, j + 1, consumed);
    // Consuming: one shared non-empty path segment.
    if (p && q) {
      if (p.globstar && q.globstar) {
        push(i, j, true);
      } else if (p.globstar) {
        // Every normal segment pattern has at least one non-empty witness string.
        push(i, j + 1, true);
      } else if (q.globstar) {
        push(i + 1, j, true);
      } else if (segmentOverlap(p.tokens, q.tokens)) {
        push(i + 1, j + 1, true);
      }
    }
  }
  return false;
}

/**
 * @param {string[]} patternsA normalized POSIX glob patterns
 * @param {string[]} patternsB normalized POSIX glob patterns
 */
export function patternsOverlap(patternsA, patternsB) {
  if (!Array.isArray(patternsA) || !Array.isArray(patternsB)) return false;
  if (patternsA.length === 0 || patternsB.length === 0) return false;
  const parsedA = patternsA.map(parsePattern);
  const parsedB = patternsB.map(parsePattern);
  for (const a of parsedA) {
    for (const b of parsedB) {
      if (singlePatternOverlap(a, b)) return true;
    }
  }
  return false;
}

/**
 * Does a concrete repo-relative file path match any of the glob patterns?
 * @param {string} concretePath normalized POSIX file path
 * @param {string[]} patterns normalized POSIX glob patterns
 */
export function concretePathMatches(concretePath, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const segments = parseConcretePath(concretePath);
  for (const pattern of patterns) {
    if (pathMatchesParsed(parsePattern(pattern), segments)) return true;
  }
  return false;
}

/** Return the subset of concrete paths not covered by any pattern. */
export function unmatchedConcretePaths(concretePaths, patterns) {
  return concretePaths.filter((filePath) => !concretePathMatches(filePath, patterns));
}
