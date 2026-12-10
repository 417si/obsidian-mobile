// <merge3>
// Line-based three-way merge. base, mine, theirs are strings.
// Changes from both sides are combined; where both changed the same lines
// differently, `mine` wins for that stretch. Returns { text, conflicts }.
function merge3(base, mine, theirs) {
  if (mine === theirs) return { text: mine, conflicts: 0 };
  if (base === mine) return { text: theirs, conflicts: 0 };
  if (base === theirs) return { text: mine, conflicts: 0 };
  const B = base.split('\n'), M = mine.split('\n'), T = theirs.split('\n');
  if (B.length * Math.max(M.length, T.length) > 4e6) return { text: mine, conflicts: 1 };
  // hunks: base[bs, be) is replaced by lines
  const hunks = (a, b) => {
    const n = a.length, m = b.length, L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const out = []; let i = 0, j = 0, h = null;
    const flush = () => { if (h) { out.push(h); h = null; } };
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) { flush(); i++; j++; }
      else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) { h = h || { bs: i, be: i, lines: [] }; h.lines.push(b[j]); j++; }
      else { h = h || { bs: i, be: i, lines: [] }; i++; h.be = i; }
    }
    flush();
    return out;
  };
  const hm = hunks(B, M).map(h => ({ ...h, side: 'm' })), ht = hunks(B, T).map(h => ({ ...h, side: 't' }));
  const all = hm.concat(ht).sort((x, y) => x.bs - y.bs || x.be - y.be);
  const out = []; let pos = 0, conflicts = 0, k = 0;
  // apply one side's hunks inside base[cs, ce)
  const render = (list, cs, ce) => { const r = []; let p = cs; for (const h of list) { r.push(...B.slice(p, h.bs), ...h.lines); p = h.be; } r.push(...B.slice(p, ce)); return r; };
  while (k < all.length) {
    const cl = [all[k]]; let cs = all[k].bs, ce = all[k].be; k++;
    while (k < all.length) {
      const h = all[k];
      const ins = h.bs === h.be || cl.some(c => c.bs === c.be && c.bs === h.bs);
      if (h.bs < ce || (h.bs === ce && ins && cl.some(c => c.side !== h.side))) { cl.push(h); ce = Math.max(ce, h.be); k++; } else break;
    }
    out.push(...B.slice(pos, cs));
    const sm = cl.filter(c => c.side === 'm'), st = cl.filter(c => c.side === 't');
    if (!st.length) out.push(...render(sm, cs, ce));
    else if (!sm.length) out.push(...render(st, cs, ce));
    else {
      const a = render(sm, cs, ce), b = render(st, cs, ce);
      if (a.join('\n') !== b.join('\n')) conflicts++;
      out.push(...a);
    }
    pos = ce;
  }
  out.push(...B.slice(pos));
  return { text: out.join('\n'), conflicts };
}
// </merge3>
if (typeof module !== 'undefined') module.exports = { merge3 };
