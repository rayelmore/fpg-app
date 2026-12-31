/* ============================================================
   FPG App — pairing rules (settings/pairing) and auto-pair
   No Firebase and no page code in here, so it can be tested on its own.

   rules  = { sets:[{ ids:[pid, …] }, …], first:[pid, …] }
            (sets hold objects because Firestore can't store a list inside a list)
   lineup = [{ id, guest, host }, …]   everyone in the round
   ============================================================ */
export const MAX = 4;

// Tidy rules: known players only, nobody in two sets, no set smaller than two
export function cleanRules(rules, known = () => true){
  const used = new Set(), sets = [];
  (rules?.sets || []).forEach(s => {
    const ids = [...new Set(s?.ids || [])].filter(id => known(id) && !used.has(id));
    if (ids.length < 2) return;
    ids.forEach(id => used.add(id)); sets.push({ ids });
  });
  return { sets, first:[...new Set(rules?.first || [])].filter(id => known(id)) };
}

function shuffle(a, rnd){ const x = [...a]; for (let i = x.length - 1; i > 0; i--){ const j = Math.floor(rnd() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; } return x; }

// Who has to stay together in this round. Each unit is a list of blocks, and a block is one member followed by
// that member's guests (or a guest whose host isn't playing). Set members who aren't playing are left out.
export function unitsOf(lineup, rules){
  const R = cleanRules(rules), members = lineup.filter(x => !x.guest).map(x => x.id), inRound = new Set(members);
  const block = id => [id, ...lineup.filter(g => g.guest && g.host === id).map(g => g.id)];
  const used = new Set(), units = [];
  const add = (ids, isSet) => { ids.forEach(id => used.add(id)); units.push({ members:ids, isSet, blocks:ids.map(block), first:ids.some(id => R.first.includes(id)) }); };
  R.sets.forEach(s => { const ids = s.ids.filter(id => inRound.has(id)); if (ids.length) add(ids, ids.length > 1); });
  members.filter(id => !used.has(id)).forEach(id => add([id], false));
  lineup.filter(g => g.guest && !inRound.has(g.host)).forEach(g => units.push({ members:[], isSet:false, blocks:[[g.id]], first:false }));
  return { units, R };
}

// Break blocks into pieces of at most `cap`, keeping each guest with their host whenever they fit.
// The blocks given first (first-group players) end up in the first piece.
function pack(blocks, cap){
  const pieces = [];
  blocks.flatMap(b => { const out = []; for (let i = 0; i < b.length; i += cap) out.push(b.slice(i, i + cap)); return out; })
    .forEach(b => { const p = pieces.find(q => q.length + b.length <= cap); p ? p.push(...b) : pieces.push([...b]); });
  return pieces;
}

// Seat every piece in n groups of at most 4, as evenly as possible. Returns null when it can't be done.
function seat(pieces, start, n, rnd){
  const groups = Array.from({ length:n }, (_, i) => i === 0 ? [...start] : []);
  const order = shuffle(pieces, rnd).sort((a, b) => b.length - a.length), dead = new Set();
  const go = i => {
    if (i === order.length) return true;
    const key = i + ':' + groups.map(g => g.length).sort().join('');
    if (dead.has(key)) return false;
    const tried = new Set();
    for (const g of shuffle(groups, rnd).sort((a, b) => a.length - b.length)){
      if (g.length + order[i].length > MAX || tried.has(g.length)) continue;
      tried.add(g.length);
      g.push(...order[i]);
      if (go(i + 1)) return true;
      g.length -= order[i].length;
    }
    dead.add(key); return false;
  };
  return go(0) ? groups : null;
}

// Auto-pair. First-group players go in group 1, sets and guests stay together, everyone else is random.
// maxGroups = the round's tee times: an extra one may be used if that's what it takes to keep people together.
export function autoPair(lineup, rules, { maxGroups = 0, rnd = Math.random } = {}){
  if (!lineup.length) return [[]];
  const { units, R } = unitsOf(lineup, rules), need = Math.ceil(lineup.length / MAX), most = Math.max(need, maxGroups);
  const size = u => u.blocks.reduce((a, b) => a + b.length, 0), isFirst = b => R.first.includes(b[0]);
  // first-group players lead their own unit, so they're in its first piece
  const list = shuffle(units, rnd).map(u => { const blocks = [...u.blocks].sort((a, b) => isFirst(b) - isFirst(a)); return { ...u, blocks, pieces: size(u) > MAX ? pack(blocks, MAX) : [blocks.flat()] }; });
  const attempt = () => {
    const start = [], rest = [];
    list.filter(u => u.first).sort((a, b) => R.first.findIndex(id => a.members.includes(id)) - R.first.findIndex(id => b.members.includes(id)))
      .forEach(u => u.pieces.forEach(p => (p.some(id => R.first.includes(id)) && start.length + p.length <= MAX) ? start.push(...p) : rest.push(p)));
    list.filter(u => !u.first).forEach(u => rest.push(...u.pieces));
    for (let n = need; n <= most; n++){ const g = seat(rest, start, n, rnd); if (g) return g; }
    return null;
  };
  let groups = attempt();
  // Every tee time is used and it still doesn't fit: break up as few as possible, first-group players last
  while (!groups){
    const can = list.filter(u => u.pieces.some(p => p.length > 1)).sort((a, b) => a.first - b.first || (b.blocks.length > 1) - (a.blocks.length > 1) || size(b) - size(a));
    for (const u of can){
      const was = u.pieces, big = was.reduce((m, p) => p.length > m.length ? p : m, []);
      u.pieces = pack(u.blocks, big.length - 1); groups = attempt();
      if (groups) break;
      u.pieces = was;
    }
    if (!groups){ const u = can[0], big = Math.max(...u.pieces.map(p => p.length)); u.pieces = pack(u.blocks, big - 1); groups = attempt(); }
  }
  groups = groups.filter(g => g.length);
  // anyone split up tees off back to back
  list.filter(u => u.pieces.length > 1).forEach(u => {
    const mine = groups.filter(g => u.pieces.some(p => g.includes(p[0])));
    const at = groups.indexOf(mine[0]), others = mine.slice(1);
    const left = groups.filter(g => !others.includes(g));
    left.splice(at + 1, 0, ...others); groups = left;
  });
  return groups;
}

// What in these groups goes against the rules. Works on hand-made pairings too, so the warning is always current.
export function checkPairs(groups, lineup, rules, nameOf){
  const { units, R } = unitsOf(lineup, rules), at = id => groups.findIndex(g => g.includes(id)), out = [];
  const join = a => a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
  units.forEach(u => {
    const ids = u.blocks.flat(), where = [...new Set(ids.map(at).filter(g => g >= 0))].sort((a, b) => a - b);
    if (where.length < 2) return;
    const guests = ids.length - u.members.length, who = join(u.members.map(nameOf)) + (guests ? ` with ${guests} guest${guests > 1 ? 's' : ''}` : '');
    out.push(`${who}: ${ids.length > MAX ? `${ids.length} players won’t fit in one group of ${MAX}, so they’re split` : 'not all together'} (${where.map(g => `Group ${g + 1}: ${join(ids.filter(id => at(id) === g).map(nameOf))}`).join('; ')}).`);
  });
  const inRound = new Set(lineup.map(x => x.id));
  R.first.filter(id => inRound.has(id) && at(id) > 0).forEach(id => out.push(`${nameOf(id)} is in Group ${at(id) + 1}, not the first group.`));
  return out;
}

// Read a pairing-rules file: people are listed by name, and matched here to the members in the app.
// Each person is { last, first:[ways the first name or nickname may be written] }.
export function matchRules(data, members){
  if (data?.kind !== 'fpg-pairing-rules' || !Array.isArray(data.sets) || !Array.isArray(data.first)) throw new Error('This isn’t an FPG pairing rules file.');
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z]/g, ''), missing = [];
  const find = p => {
    const names = [].concat(p.first || []).map(norm).filter(Boolean);
    const hit = members.filter(m => norm(m.last) === norm(p.last) && [m.first, m.nick].some(x => norm(x) && names.includes(norm(x))));
    if (hit.length === 1) return hit[0].pid;
    missing.push(`${[].concat(p.first)[0]} ${p.last}`); return null;
  };
  const sets = data.sets.map(s => ({ ids:s.map(find).filter(Boolean) })).filter(s => s.ids.length), first = data.first.map(find).filter(Boolean);
  return { rules:{ sets, first }, missing };
}
