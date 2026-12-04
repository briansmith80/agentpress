// Version ordering, on its own so `env/` can use it without importing wp.mjs
// (wp.mjs asks the environment where PHP is, so the import cannot go both ways).

/** Numeric-aware descending sort for versioned dir names — a plain string sort puts "php-8.9" above "php-8.10". */
export function compareVersionsDesc(a, b) {
  const numsA = (a.match(/\d+/g) || []).map(Number);
  const numsB = (b.match(/\d+/g) || []).map(Number);
  for (let i = 0; i < Math.max(numsA.length, numsB.length); i += 1) {
    const diff = (numsB[i] ?? -1) - (numsA[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}
