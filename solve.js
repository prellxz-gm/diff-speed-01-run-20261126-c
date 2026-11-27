// A fast drop-in for makefun-diff 1.0.0: run(input) returns make.fun's own
// patch of { old, new }, two texts, as one JSON string, byte-identical to
// the reference.
//
// Design (adaptive — one exact diff, three engines, picked per case):
//  1. Cut each text into lines on "\n" only. Lines are stored WITHOUT the
//     newline (a split, dropping the trailing empty piece); a line's
//     newline-presence is just "not the last line, or the text ends in \n".
//     That keeps tokenize cheap (no per-line concatenation) and makes the
//     strings the Map hashes shorter. Only a text's own last line can lack
//     "\n", so newline-presence is part of a line's identity only there.
//  2. Keep the longest common prefix of lines, then the longest common
//     suffix of what is left, comparing raw lines with === plus the
//     newline-presence check at the last line of either text.
//  3. Diagonal probe: when both middles are long, walk the first 4096
//     diagonal steps. If >= 90% match, the edit distance is tiny next to
//     the size (huge text, a couple of edits) — run the half-row Myers
//     straight on the raw lines, no interning at all. That shape is where
//     interning costs more than the search itself.
//  4. Otherwise intern the middle lines to integer ids through one shared
//     Map (flags: bit 1 seen in the old middle, bit 2 seen in the new),
//     and DISCARD every middle line whose value never occurs in the other
//     middle: it can never be kept in any edit script, so it is a forced
//     delete (old side) or forced insert (new side) in every script. The
//     changed lines of the generator's cases are almost all unique, so the
//     discard halves the edit distance the search has to cover.
//  5. Run Myers's greedy search on the small remaining core of ids, with
//     every V row stored in one flat typed-array trace (row d starts at
//     d*d, diagonal k sits at d*d + k + d). Uint16 while the core fits
//     (measured ~20% faster than Int32 on the practice set), Int32 above.
//     Deletion wins ties, no move past either end, no edge diagonal
//     pruned, every equal run followed as far as it goes; the first path
//     to both ends wins. If the distance grows past the trace cap, the
//     trace is abandoned and the same core is searched with half-row
//     Myers (O(D) memory, rows kept for the backtrack) — the reversal
//     shape, where a quadratic trace would cost hundreds of megabytes.
//  6. Expand the core runs back to full middle runs by flushing the
//     forced gaps around each core line, then build the patch exactly
//     like the reference: header, hunks with 3 lines of context, runs at
//     most 6 kept lines apart sharing a hunk, deletions before insertions
//     inside a change run, and a "%" line after a final line with no
//     newline. Identical texts give the header alone.

const KEEP = 0;
const DEL = 1;
const INS = 2;

// The trace search is abandoned past this edit distance (the generator's
// cases stay well under it) in favour of the half-row search.
const TRACE_CAP_D = 2600;
// The diagonal probe's window, and the match share that picks the
// no-intern path (tiny edit distance next to a long middle).
const PROBE_STEPS = 4096;
const PROBE_MIN_MATCH = 3686; // 90% of 4096

function splitLines(text) {
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') parts.length -= 1;
  return parts;
}

// Myers over two sequences with a comparator eq(x, y) on positions.
// Rows are flat typed arrays, one per edit distance d, kept for the
// backtrack; the two edge diagonals of each row are handled apart, so
// the interior loop carries no edge tests. Deletion wins ties.
function myersHalfRows(aLen, bLen, eq) {
  const n = aLen;
  const m = bLen;
  if (n === 0) return m === 0 ? [] : [{ kind: INS, count: m }];
  if (m === 0) return [{ kind: DEL, count: n }];
  const small = n < 65535 && m < 65535;
  const Row = small ? Uint16Array : Int32Array;
  const NONE = small ? 65535 : -1;
  const rows = [];
  let row = new Row(1);
  let x = 0;
  while (x < n && x < m && eq(x, x)) x += 1;
  row[0] = x;
  rows.push(row);
  if (x >= n && x >= m) return [];
  let D = -1;
  for (let d = 1; d <= n + m; d += 1) {
    const prev = rows[d - 1];
    const cur = new Row(d + 1);
    let done = false;
    // Edge diagonal k = -d: insertion only, from prev[0].
    {
      const pv = prev[0];
      if (pv !== NONE && pv + d <= m) {
        let xx = pv;
        let yy = xx + d;
        while (xx < n && yy < m && eq(xx, yy)) { xx += 1; yy += 1; }
        cur[0] = xx;
        if (xx === n && yy === m) { D = d; done = true; }
      } else {
        cur[0] = NONE;
      }
    }
    if (!done) {
      for (let i = 1, k = 2 - d; i < d; i += 1, k += 2) {
        const pd = prev[i - 1];
        const pi = prev[i];
        const byDel = pd !== NONE && pd < n ? pd + 1 : -2;
        const byIns = pi !== NONE && pi - k <= m ? pi : -2;
        if (byDel === -2 && byIns === -2) { cur[i] = NONE; continue; }
        let xx = byDel >= byIns ? byDel : byIns;
        let yy = xx - k;
        while (xx < n && yy < m && eq(xx, yy)) { xx += 1; yy += 1; }
        cur[i] = xx;
        if (xx === n && yy === m) { D = d; done = true; break; }
      }
    }
    if (!done) {
      // Edge diagonal k = d: deletion only, from prev[d - 1].
      const pv = prev[d - 1];
      if (pv !== NONE && pv < n) {
        let xx = pv + 1;
        let yy = xx - d;
        while (xx < n && yy < m && eq(xx, yy)) { xx += 1; yy += 1; }
        cur[d] = xx;
        if (xx === n && yy === m) { D = d; done = true; }
      } else {
        cur[d] = NONE;
      }
    }
    rows.push(cur);
    if (done) break;
  }
  if (D < 0) throw new Error('diff: the search ended without reaching both ends');
  // Walk back from (D, k = n - m), re-deriving each step's choice.
  const rev = [];
  let k = n - m;
  let xCur = rows[D][(k + D) / 2];
  for (let d = D; d >= 1; d -= 1) {
    const prev = rows[d - 1];
    const i = (k + d) / 2;
    let byDel = -2;
    let byIns = -2;
    if (i >= 1) {
      const pv = prev[i - 1];
      if (pv !== NONE && pv + 1 <= n) byDel = pv + 1;
    }
    if (i <= d - 1) {
      const pv = prev[i];
      if (pv !== NONE && pv - k <= m) byIns = pv;
    }
    const del = byDel >= byIns;
    const xPre = del ? byDel : byIns;
    const keep = xCur - xPre;
    if (keep > 0) rev.push([KEEP, keep]);
    rev.push([del ? DEL : INS, 1]);
    xCur = del ? xPre - 1 : xPre;
    k = del ? k - 1 : k + 1;
  }
  if (xCur > 0) rev.push([KEEP, xCur]);
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i -= 1) {
    const pair = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === pair[0]) last.count += pair[1];
    else runs.push({ kind: pair[0], count: pair[1] });
  }
  return runs;
}

// Myers on int-id core arrays a[0..n), b[0..m) with one flat trace.
// Returns the core runs, or null when the distance passes TRACE_CAP_D.
function myersTrace(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m === 0 ? [] : [{ kind: INS, count: m }];
  if (m === 0) return [{ kind: DEL, count: n }];
  const small = n < 65535 && m < 65535;
  const NONE = small ? 65535 : -1;
  let cap = 4 * 1024 * 1024;
  let trace = small ? new Uint16Array(cap) : new Int32Array(cap);
  let x = 0;
  while (x < n && x < m && a[x] === b[x]) x += 1;
  trace[0] = x;
  let D = -1;
  let kEnd = 0;
  if (x >= n && x >= m) {
    D = 0;
    kEnd = 0;
  }
  for (let d = 1; D < 0; d += 1) {
    if (d > TRACE_CAP_D) return null;
    if ((d + 1) * (d + 1) > cap) {
      let next = cap;
      while ((d + 1) * (d + 1) > next) next *= 2;
      const grown = small ? new Uint16Array(next) : new Int32Array(next);
      grown.set(trace);
      trace = grown;
      cap = next;
    }
    // Rolling read: row d-1's entry for diagonal k+1 is row d-1's entry
    // for diagonal (k+2)-1, so each entry is read once, carried in
    // vPrev, and both row indices advance by 2 per step. At k=-d there
    // is no k-1 entry (vPrev starts -1); at k=d no k+1 entry is read.
    const prev = (d - 1) * (d - 1);
    const cur = d * d;
    let vPrev = -1;
    let ridx = prev;
    let widx = cur;
    for (let k = -d; k <= d; k += 2) {
      const delX = vPrev >= 0 && vPrev < n ? vPrev + 1 : -1;
      const vIns = k < d ? trace[ridx] : -1;
      const insX = vIns >= 0 && vIns !== NONE && vIns - (k + 1) < m ? vIns : -1;
      if (delX < 0 && insX < 0) {
        trace[widx] = NONE;
        vPrev = vIns;
        ridx += 2;
        widx += 2;
        continue;
      }
      let xx = delX >= insX ? delX : insX;
      let yy = xx - k;
      while (xx < n && yy < m && a[xx] === b[yy]) { xx += 1; yy += 1; }
      trace[widx] = xx;
      if (xx >= n && yy >= m) { D = d; kEnd = k; break; }
      vPrev = vIns;
      ridx += 2;
      widx += 2;
    }
  }
  const at = (d, k) => d * d + k + d;
  const rev = [];
  let cx = n;
  let ck = kEnd;
  for (let d = D; d >= 1; d -= 1) {
    let delX = -1;
    let delPrev = -1;
    if (ck > -d) {
      delPrev = trace[at(d - 1, ck - 1)];
      if (delPrev !== NONE && delPrev >= 0 && delPrev < n) delX = delPrev + 1;
    }
    let insX = -1;
    let insPrev = -1;
    if (ck < d) {
      insPrev = trace[at(d - 1, ck + 1)];
      if (insPrev !== NONE && insPrev >= 0 && insPrev - (ck + 1) < m) insX = insPrev;
    }
    let stepX;
    let stepKind;
    let prevX;
    let prevK;
    if (delX >= insX) {
      stepX = delX;
      stepKind = DEL;
      prevX = delPrev;
      prevK = ck - 1;
    } else {
      stepX = insX;
      stepKind = INS;
      prevX = insPrev;
      prevK = ck + 1;
    }
    const keep = cx - stepX;
    if (keep > 0) rev.push([KEEP, keep]);
    rev.push([stepKind, 1]);
    cx = prevX;
    ck = prevK;
  }
  if (cx > 0) rev.push([KEEP, cx]);
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i -= 1) {
    const pair = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === pair[0]) last.count += pair[1];
    else runs.push({ kind: pair[0], count: pair[1] });
  }
  return runs;
}

// Expand core runs to full middle runs by flushing the forced gaps. The
// gaps between two kept lines are fixed by the core indices, and the patch
// builder prints deletions before insertions inside a change run, so the
// order of a flushed gap inside a change run cannot change the patch.
function unfold(coreRuns, coreOld, coreNew, nMid, mMid) {
  const runs = [];
  const push = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  let oi = 0;
  let ni = 0;
  let co = 0;
  let cn = 0;
  for (let r = 0; r < coreRuns.length; r += 1) {
    const kind = coreRuns[r].kind;
    const cnt = coreRuns[r].count;
    if (kind === KEEP) {
      for (let j = 0; j < cnt; j += 1) {
        push(DEL, (co < coreOld.length ? coreOld[co] : nMid) - oi);
        push(INS, (cn < coreNew.length ? coreNew[cn] : mMid) - ni);
        push(KEEP, 1);
        oi = coreOld[co] + 1;
        ni = coreNew[cn] + 1;
        co += 1;
        cn += 1;
      }
    } else if (kind === DEL) {
      for (let j = 0; j < cnt; j += 1) {
        push(DEL, (co < coreOld.length ? coreOld[co] : nMid) - oi);
        push(INS, (cn < coreNew.length ? coreNew[cn] : mMid) - ni);
        push(DEL, 1);
        oi = coreOld[co] + 1;
        co += 1;
        // The flushed new gap is accounted for: move ni past it, since
        // the next core new line is not consumed by a deletion.
        ni = cn < coreNew.length ? coreNew[cn] : mMid;
      }
    } else {
      for (let j = 0; j < cnt; j += 1) {
        push(DEL, (co < coreOld.length ? coreOld[co] : nMid) - oi);
        push(INS, (cn < coreNew.length ? coreNew[cn] : mMid) - ni);
        push(INS, 1);
        ni = coreNew[cn] + 1;
        cn += 1;
        // Likewise, the flushed old gap is accounted for.
        oi = co < coreOld.length ? coreOld[co] : nMid;
      }
    }
  }
  push(DEL, nMid - oi);
  push(INS, mMid - ni);
  return runs;
}

function renderPatch(a, b, n, m, endsA, endsB, runs) {
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let ri = 0; ri < runs.length; ri += 1) {
    const r = runs[ri];
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DEL) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }
  const hunks = [];
  for (let ci = 0; ci < changes.length; ci += 1) {
    const c = changes[ci];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }
  const out = [
    `makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`,
  ];
  // A line has its newline unless it is its text's last line and the text
  // does not end in "\n"; such a line is written with a "%" line after it.
  const emit = (op, lines, idx, ends) => {
    const line = lines[idx];
    out.push(idx < lines.length - 1 || ends ? op + line + '\n' : op + line + '\n%\n');
  };
  for (let hi = 0; hi < hunks.length; hi += 1) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci += 1) {
      const c = h[ci];
      for (; at < c.o; at += 1) emit('=', a, at, endsA);
      for (let i = 0; i < c.dels; i += 1) emit('-', a, c.o + i, endsA);
      for (let i = 0; i < c.ins; i += 1) emit('+', b, c.p + i, endsB);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at += 1) emit('=', a, at, endsA);
  }
  return out.join('');
}

export function run(input) {
  if (
    input === null ||
    typeof input !== 'object' ||
    typeof input.old !== 'string' ||
    typeof input.new !== 'string'
  ) {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = splitLines(input.old);
  const b = splitLines(input.new);
  const n = a.length;
  const m = b.length;
  const endsA = input.old === '' || input.old.charCodeAt(input.old.length - 1) === 10;
  const endsB = input.new === '' || input.new.charCodeAt(input.new.length - 1) === 10;
  const nlA = (i) => i < n - 1 || endsA;
  const nlB = (i) => i < m - 1 || endsB;
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix] && nlA(prefix) === nlB(prefix)) prefix += 1;
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    a[n - 1 - suffix] === b[m - 1 - suffix] &&
    nlA(n - 1 - suffix) === nlB(m - 1 - suffix)
  ) {
    suffix += 1;
  }
  const nMid = n - prefix - suffix;
  const mMid = m - prefix - suffix;
  if (nMid === 0 && mMid === 0) {
    return `makefun-diff/1 old=${n} new=${m} hunks=0 deleted=0 inserted=0\n`;
  }
  // Diagonal probe: a long middle whose first steps almost all match has
  // a tiny edit distance — search the raw lines with half rows, no
  // interning. The probe compares strings, so it also checks newline
  // presence at each step.
  if (nMid >= PROBE_STEPS && mMid >= PROBE_STEPS) {
    let match = 0;
    for (let s = 0; s < PROBE_STEPS; s += 1) {
      if (a[prefix + s] === b[prefix + s] && nlA(prefix + s) === nlB(prefix + s)) match += 1;
    }
    if (match >= PROBE_MIN_MATCH) {
      const eq = (x, y) => {
        const ai = prefix + x;
        const bi = prefix + y;
        return a[ai] === b[bi] && nlA(ai) === nlB(bi);
      };
      const midRuns = myersHalfRows(nMid, mMid, eq);
      const runs = [];
      if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
      runs.push(...midRuns);
      if (suffix > 0) runs.push({ kind: KEEP, count: suffix });
      return renderPatch(a, b, n, m, endsA, endsB, runs);
    }
  }
  // Intern the middle lines; flags bit 1 = seen in the old middle,
  // bit 2 = seen in the new middle.
  const map = new Map();
  const flags = [];
  const oldIds = new Int32Array(nMid);
  for (let i = 0; i < nMid; i += 1) {
    const line = a[prefix + i];
    let id = map.get(line);
    if (id === undefined) {
      id = map.size;
      map.set(line, id);
      flags.push(0);
    }
    flags[id] |= 1;
    oldIds[i] = id;
  }
  const newIds = new Int32Array(mMid);
  for (let i = 0; i < mMid; i += 1) {
    const line = b[prefix + i];
    let id = map.get(line);
    if (id === undefined) {
      id = map.size;
      map.set(line, id);
      flags.push(0);
    }
    flags[id] |= 2;
    newIds[i] = id;
  }
  // A last line with no newline is a different value from the same string
  // with one. Only each text's own last line can lack a newline, so fix
  // up just those two positions: give the no-newline line(s) fresh ids
  // (one shared id when both lasts lack a newline and read the same).
  const oldLastNoNL = nMid > 0 && prefix + nMid - 1 === n - 1 && !endsA;
  const newLastNoNL = mMid > 0 && prefix + mMid - 1 === m - 1 && !endsB;
  if (oldLastNoNL || newLastNoNL) {
    if (oldLastNoNL && newLastNoNL && a[n - 1] === b[m - 1]) {
      const id = flags.length;
      flags.push(3);
      oldIds[nMid - 1] = id;
      newIds[mMid - 1] = id;
    } else {
      if (oldLastNoNL) {
        const id = flags.length;
        flags.push(1);
        oldIds[nMid - 1] = id;
      }
      if (newLastNoNL) {
        const id = flags.length;
        flags.push(2);
        newIds[mMid - 1] = id;
      }
    }
  }
  // Discard: keep only lines whose value occurs on both sides.
  const coreOld = [];
  const coreNew = [];
  for (let i = 0; i < nMid; i += 1) if (flags[oldIds[i]] & 2) coreOld.push(i);
  for (let i = 0; i < mMid; i += 1) if (flags[newIds[i]] & 1) coreNew.push(i);
  const coreA = new Int32Array(coreOld.length);
  const coreB = new Int32Array(coreNew.length);
  for (let i = 0; i < coreOld.length; i += 1) coreA[i] = oldIds[coreOld[i]];
  for (let i = 0; i < coreNew.length; i += 1) coreB[i] = newIds[coreNew[i]];
  let midRuns;
  if (coreOld.length === 0 && coreNew.length === 0) {
    midRuns = [
      ...(nMid > 0 ? [{ kind: DEL, count: nMid }] : []),
      ...(mMid > 0 ? [{ kind: INS, count: mMid }] : []),
    ];
  } else {
    const traced = myersTrace(coreA, coreB);
    if (traced !== null) {
      midRuns = unfold(traced, coreOld, coreNew, nMid, mMid);
    } else {
      // Distance past the trace cap: half-row search on the core ids.
      const coreRuns = myersHalfRows(coreA.length, coreB.length, (x, y) => coreA[x] === coreB[y]);
      midRuns = unfold(coreRuns, coreOld, coreNew, nMid, mMid);
    }
  }
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...midRuns);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });
  return renderPatch(a, b, n, m, endsA, endsB, runs);
}
