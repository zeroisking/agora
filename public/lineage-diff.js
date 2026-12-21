/*
 * Lineage diff: parent capsule prompt vs fork prompt, as an LCS line diff.
 * Pure module (no DOM) so Node can unit-test it; the browser imports it
 * versioned like every other public asset. Knowledge here evolves by fork —
 * this makes the mutation visible instead of trusting a fork note.
 */

const MAX_LINES = 400;

export function diffLines(oldText, newText) {
  const a = String(oldText ?? '').split('\n').slice(0, MAX_LINES);
  const b = String(newText ?? '').split('\n').slice(0, MAX_LINES);
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rows.push({ type: 'same', text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ type: 'del', text: a[i] });
      i++;
    } else {
      rows.push({ type: 'add', text: b[j] });
      j++;
    }
  }
  while (i < n) rows.push({ type: 'del', text: a[i++] });
  while (j < m) rows.push({ type: 'add', text: b[j++] });
  return rows;
}

export function diffStats(rows) {
  const stats = { same: 0, add: 0, del: 0 };
  for (const row of rows) stats[row.type] = (stats[row.type] ?? 0) + 1;
  return stats;
}
