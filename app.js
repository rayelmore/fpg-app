/* ============================================================
   FPG App — Florida Players Group
   Phase 1: sign-in, roles, members, payment handles, courses
   ============================================================ */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { initializeFirestore, collection, doc, onSnapshot, setDoc, deleteDoc, getDoc, getDocs, getDocFromCache, addDoc, query, orderBy, limit, writeBatch } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut, sendPasswordResetEmail, createUserWithEmailAndPassword, sendEmailVerification } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';

const firebaseConfig = {
  apiKey: "AIzaSyCLKQBlBdBC9Y5jdWOVR8uHsNvYn5KirJ0",
  authDomain: "fpg-app-f133d.firebaseapp.com",
  projectId: "fpg-app-f133d",
  storageBucket: "fpg-app-f133d.firebasestorage.app",
  messagingSenderId: "428008166555",
  appId: "1:428008166555:web:a2686769f5650668f3623e"
};
// First-time setup: these verified emails may make themselves the administrator. Must match firestore.rules.
const BOOTSTRAP = { 'ray.elmore@powerflightgolf.com':'ray-elmore', 'ray.elmore@gmail.com':'ray-elmore' };
// Ray's existing login (Firebase user ID). Lets setup finish even if the verification email never arrives. Must match firestore.rules.
const BOOT_UIDS = ['ZElkG6hzHoa1khWYd6vGDzcYVNy2'];
const MOTTO = 'Good Golf, Good Friends, Good Times';

const app = initializeApp(firebaseConfig);
const fs = initializeFirestore(app, { ignoreUndefinedProperties: true });
const auth = getAuth(app);
// second instance so a leader can create someone else's login without being signed out
const auth2 = getAuth(initializeApp(firebaseConfig, 'invite'));

/* ---------- helpers ---------- */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const now = () => new Date().toISOString();
const clean = v => JSON.parse(JSON.stringify(v));
const say = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
const noWrite = 'Couldn’t save. Check your connection, or ask Ray if you should have access.';
const ask = msg => Promise.resolve(window.confirm(msg));

const S = {
  user:null, prof:null, me:null,          // Firebase user, users/{uid} profile, my members/{pid} doc
  members:{}, priv:{}, courses:{}, users:{}, gc:null,
  rounds:{}, su:{}, pair:{}, hist:{}, standings:null, potm:null, audit:null,
  view:'home', arg:'', edit:{}, notes:{}
};
const role = () => S.prof?.role || 'member';
const isAdmin = () => role() === 'admin';
const isLeaderRole = () => ['admin','leader'].includes(role());
const isGC = () => !!(S.gc && S.gc.pid && S.prof && S.gc.pid === S.prof.pid);
const isLead = () => isLeaderRole() || isGC();
const roleName = r => ({admin:'Administrator', leader:'Leader', member:'Member', disabled:'Disabled'}[r] || r);

/* ---------- golf math ---------- */
// Strokes for a round: Index × Slope/113 + (Rating − Par), rounded, never more than 18 (one per hole) and never below 0
function strokes(index, tee){
  if (index == null || index === '' || !tee) return null;
  const v = Math.round(+index * (+tee.slope / 113) + (+tee.rating - +tee.par));
  return Math.max(0, Math.min(18, v));
}
// Which holes get a stroke: the hardest holes first by hole difficulty (1 = hardest)
const strokeHoles = (n, tee) => (tee?.hcp || []).map((h, i) => h <= n ? i + 1 : 0).filter(Boolean);
const teesFor = (course, gender) => (course?.tees || []).filter(t => t.gender === gender);
function myTee(course, m){
  const list = teesFor(course, m?.gender || 'M');
  return list.find(t => t.role === (m?.teePref || 'default')) || list.find(t => t.role === 'default') || list[0] || null;
}
const fmtIdx = v => v == null || v === '' ? '—' : (+v).toFixed(1);
const fullName = m => m ? `${m.first||''}${m.nick ? ` ‘${m.nick}’` : ''} ${m.last||''}`.replace(/\s+/g,' ').trim() : '';
const shortName = m => m ? `${m.first||''} ${m.last||''}`.trim() : '';
const callName = m => m ? (m.nick || m.first || '') : '';
const initials = m => ((m?.first||'?')[0] + (m?.last||'')[0] || '').toUpperCase();
const sortedMembers = () => Object.values(S.members).sort((a,b) => (a.last||'').localeCompare(b.last||'') || (a.first||'').localeCompare(b.first||''));
const sortedCourses = () => Object.values(S.courses).sort((a,b) => (b.regular?1:0)-(a.regular?1:0) || a.name.localeCompare(b.name));

/* ---------- saving (leader saves are logged to Change History) ---------- */
const AUDIT_SKIP = new Set(['at','by']);
function flatOf(o, pre='', out={}, d=0){
  if (o && typeof o==='object' && !Array.isArray(o) && d<3){ for (const k of Object.keys(o)){ if (!pre && AUDIT_SKIP.has(k)) continue; flatOf(o[k], pre?pre+'.'+k:k, out, d+1); } }
  else if (pre) out[pre] = o;
  return out;
}
async function save(path, data, {merge=false} = {}){
  const ref = doc(fs, path);
  const before = isLead() ? await getDocFromCache(ref).then(s => s.exists() ? s.data() : null, () => undefined) : undefined;
  const v = clean({ ...data, by: shortName(S.me) || S.prof?.name || '', at: now() });
  await setDoc(ref, v, { merge });
  if (isLead()) logChange(path, before, merge ? { ...(before||{}), ...v } : v);
}
async function remove(path){
  const ref = doc(fs, path);
  const before = isLead() ? await getDocFromCache(ref).then(s => s.exists() ? s.data() : null, () => undefined) : undefined;
  await deleteDoc(ref);
  if (isLead()) logChange(path, before, null);
}
function logChange(path, before, after){
  if (before === undefined && after) before = null;
  const A = flatOf(before||{}), B = flatOf(after||{}), changes = [];
  new Set([...Object.keys(A), ...Object.keys(B)]).forEach(k => {
    if (JSON.stringify(A[k] ?? null) !== JSON.stringify(B[k] ?? null)){
      const sv = x => x == null ? null : typeof x === 'object' ? JSON.stringify(x).slice(0,80) : String(x).slice(0,80);
      changes.push({ f:k, from:sv(A[k]), to:sv(B[k]) });
    }
  });
  const action = after === null ? 'delete' : !before ? 'add' : 'edit';
  if (action === 'edit' && !changes.length) return;
  addDoc(collection(fs, 'auditlog'), { at:now(), uid:S.user.uid, email:S.user.email||'', name:shortName(S.me)||S.prof?.name||'', action, path, changes:changes.slice(0,30) }).catch(()=>{});
}

/* ---------- sign-in gate ---------- */
const gate = $('#gate');
function showGate(html){ gate.innerHTML = html; gate.hidden = false; document.body.classList.add('gated'); }
function hideGate(){ gate.hidden = true; gate.innerHTML = ''; document.body.classList.remove('gated'); }
const ERR = { 'auth/invalid-credential':'Email or password is not right.', 'auth/wrong-password':'Email or password is not right.', 'auth/user-not-found':'No login for that email yet. Ask a leader to add you.', 'auth/too-many-requests':'Too many tries. Wait a few minutes, or use "Forgot password".', 'auth/invalid-email':'That email doesn’t look right.', 'auth/email-already-in-use':'That email already has a login. Use "Forgot password" to set a new password.', 'auth/weak-password':'Use at least 6 characters.', 'auth/network-request-failed':'No connection. Check your signal and try again.' };
const em = e => ERR[e?.code] || (e?.message || 'Something went wrong.');
const APP_URL = location.origin + location.pathname;
async function sendReset(email){
  try{ return await sendPasswordResetEmail(auth, email, { url: APP_URL }); }
  catch(err){ if (/continue-uri|unauthorized-domain|invalid-url|argument-error/.test(err?.code||'')) return sendPasswordResetEmail(auth, email); throw err; }
}
function loginForm(msg='', email=''){
  showGate(`<div class="gbox"><img src="fpg-logo.jpg" alt="Florida Players Group shield" class="glogo">
    <h1>Florida Players Group</h1><p class="muted motto">${MOTTO}</p>
    <form id="gForm" class="form" novalidate>
      <label>Email<input type="email" id="gEmail" autocomplete="username" value="${esc(email)}" required></label>
      <label>Password<input type="password" id="gPass" autocomplete="current-password" required></label>
      <button class="btn big" type="submit">Sign in</button>
    </form>
    <div class="row" style="justify-content:space-between;margin-top:10px"><button class="linkbtn" id="gForgot">Forgot password / first time?</button><button class="linkbtn" id="gSetup">Administrator setup</button></div>
    <div class="small" id="gMsg" role="status">${esc(msg)}</div></div>`);
}
gate.addEventListener('submit', async e => {
  if (e.target.id !== 'gForm') return; e.preventDefault();
  say('gMsg', 'Signing in…');
  try{ await signInWithEmailAndPassword(auth, $('#gEmail').value.trim(), $('#gPass').value); }catch(err){ say('gMsg', em(err)); }
});
gate.addEventListener('click', async e => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.id === 'gForgot'){
    const email = $('#gEmail')?.value.trim(); if (!email){ say('gMsg','Type your email above first, then tap this again.'); return; }
    try{ await sendReset(email); say('gMsg', `If ${email} has an FPG login, an email to set your password is on its way. Check spam too.`); }catch(err){ say('gMsg', em(err)); }
  } else if (t.id === 'gSetup'){
    const email = $('#gEmail').value.trim().toLowerCase(), pass = $('#gPass').value;
    if (!BOOTSTRAP[email]){ say('gMsg','Administrator setup is only for the group’s administrator. Everyone else: ask a leader to add you, then use "Forgot password / first time?".'); return; }
    try{ const c = await createUserWithEmailAndPassword(auth, email, pass); await sendEmailVerification(c.user); }catch(err){ say('gMsg', em(err)); }
  } else if (t.id === 'gResend'){
    try{ await sendEmailVerification(auth.currentUser); say('gMsg','Sent again. Check your inbox and spam.'); }catch(err){ say('gMsg', em(err)); }
  } else if (t.id === 'gReload'){ await auth.currentUser.reload(); await auth.currentUser.getIdToken(true); start(auth.currentUser); }
  else if (t.id === 'gOut'){ await signOut(auth); }
});

let unsubs = [];
async function start(user){
  unsubs.forEach(u => u()); unsubs = [];
  if (!user){ S.user = null; loginForm(); return; }
  const email = (user.email||'').toLowerCase();
  let prof = null;
  try{ const s = await getDoc(doc(fs, 'users/'+user.uid)); prof = s.exists() ? s.data() : null; }catch(e){ prof = null; }
  if (!prof && BOOTSTRAP[email]){
    if (!user.emailVerified && !BOOT_UIDS.includes(user.uid)){
      showGate(`<div class="gbox"><h1>Check your email</h1><p>We sent a link to <b>${esc(email)}</b>. Tap it, then come back and press Continue.</p>
        <div class="row" style="justify-content:center"><button class="btn" id="gReload">Continue</button><button class="btn ghost" id="gResend">Send again</button><button class="linkbtn" id="gOut">Sign out</button></div><div class="small" id="gMsg" role="status"></div></div>`); return;
    }
    prof = { role:'admin', pid:BOOTSTRAP[email], email, name:'Ray Elmore', at:now() };
    try{ await setDoc(doc(fs, 'users/'+user.uid), prof); }
    catch(e){ showGate(`<div class="gbox"><h1>Setup blocked</h1><p>The database rules haven’t been published yet. Paste firestore.rules into Firebase → Firestore Database → Rules, publish, then reload.</p><button class="linkbtn" id="gOut">Sign out</button></div>`); return; }
  }
  if (!prof || prof.role === 'disabled'){
    showGate(`<div class="gbox"><img src="fpg-logo.jpg" alt="" class="glogo"><h1>Not set up yet</h1><p>${esc(email)} is signed in, but it isn’t linked to an FPG member. Ask a leader to add you.</p><button class="btn" id="gOut">Sign out</button></div>`); return;
  }
  S.user = user; S.prof = prof;
  hideGate();
  const sub = (q, fn) => unsubs.push(onSnapshot(q, fn, e => console.warn(e.code)));
  sub(collection(fs, 'members'), s => { S.members = {}; s.docs.forEach(d => S.members[d.id] = { pid:d.id, ...d.data() }); S.me = S.members[prof.pid] || null; render(); });
  sub(collection(fs, 'courses'), s => { S.courses = {}; s.docs.forEach(d => S.courses[d.id] = { key:d.id, ...d.data() }); render(); });
  sub(collection(fs, 'rounds'), s => { S.rounds = {}; s.docs.forEach(d => S.rounds[d.id] = { date:d.id, ...d.data() }); render(); });
  sub(collection(fs, 'history'), s => { S.hist = {}; s.docs.forEach(d => S.hist[d.id] = { date:d.id, ...d.data() }); render(); });
  sub(doc(fs, 'settings/standings'), s => { S.standings = s.exists() ? s.data() : null; render(); });
  sub(doc(fs, 'settings/potm'), s => { S.potm = s.exists() ? s.data() : null; render(); });
  sub(doc(fs, 'settings/gc'), s => { S.gc = s.exists() ? s.data() : null; watchLeaderData(); render(); });
  sub(doc(fs, 'users/'+user.uid), s => { if (s.exists()){ S.prof = s.data(); if (S.prof.role === 'disabled') signOut(auth); watchLeaderData(); render(); } });
  // my own private record (payment handle) is readable by me
  sub(doc(fs, 'private/'+prof.pid), s => { if (s.exists()) S.priv[prof.pid] = s.data(); render(); });
  render();
}
// Leaders and the Game Coordinator also see everyone's payment handles and the login list
let leaderUnsubs = [];
function watchLeaderData(){
  const want = isLead();
  if (want && leaderUnsubs.length) return;
  leaderUnsubs.forEach(u => u()); leaderUnsubs = [];
  if (!want){ S.priv = S.prof ? { [S.prof.pid]: S.priv[S.prof.pid] } : {}; S.users = {}; return; }
  leaderUnsubs.push(onSnapshot(collection(fs, 'private'), s => { S.priv = {}; s.docs.forEach(d => S.priv[d.id] = d.data()); render(); }, () => {}));
  leaderUnsubs.push(onSnapshot(collection(fs, 'users'), s => { S.users = {}; s.docs.forEach(d => S.users[d.id] = { uid:d.id, ...d.data() }); render(); }, () => {}));
}
onAuthStateChanged(auth, start);

/* ---------- views ---------- */
const V = {};
const card = (title, body, cls='') => `<section class="card ${cls}">${title ? `<h2>${title}</h2>` : ''}${body}</section>`;
const back = (to='#home', label='Back') => `<a class="small" href="${to}">‹ ${label}</a>`;
const av = m => `<div class="av sm" aria-hidden="true">${esc(initials(m))}</div>`;

V.members = () => {
  const q = (S.edit.mq || '').toLowerCase();
  const list = sortedMembers().filter(m => m.active !== false || isLead()).filter(m => !q || fullName(m).toLowerCase().includes(q));
  return `<main><div class="pagehead"><h1>Members</h1>${isLeaderRole() ? `<a class="btn ghost" href="#member/new">Add member</a>` : ''}</div>
    <input type="search" id="mq" placeholder="Search members" value="${esc(S.edit.mq||'')}" aria-label="Search members">
    <section class="card list" style="padding:6px 18px">${list.map(m => {
      const p = S.priv[m.pid];
      return `<a class="li" href="#member/${esc(m.pid)}" style="text-decoration:none;color:inherit">${av(m)}<div><div class="name">${esc(fullName(m))}${m.active===false?' <span class="pill neutral">Inactive</span>':''}</div>
        <div class="small muted">Index ${fmtIdx(m.index)}${isLead() && p ? ` · ${p.payHandle ? `${esc(p.payMethod||'Zelle')} ${esc(p.payHandle)}` : '<span class="down">no payment handle</span>'}` : ''}</div></div><span class="muted">›</span></a>`; }).join('') || '<p class="muted">No members yet.</p>'}</section>
    <div class="small muted">${list.length} member${list.length===1?'':'s'}</div></main>`;
};

V.member = pid => {
  const isNew = pid === 'new';
  const m = isNew ? { pid:'', first:'', last:'', nick:'', index:'', ghin:'', gender:'M', teePref:'default', active:true } : S.members[pid];
  if (!m) return `<main>${back('#members','Members')}<p class="muted">Member not found.</p></main>`;
  const p = S.priv[pid] || {};
  const mine = S.prof?.pid === pid, canEdit = isLeaderRole();
  if (!canEdit && !isNew){
    return `<main>${back('#members','Members')}<section class="card"><div class="photobox">${av(m)}<div><h2 style="margin:0">${esc(fullName(m))}</h2><div class="muted">Handicap Index ${fmtIdx(m.index)}</div></div></div></section></main>`;
  }
  const u = Object.values(S.users).find(x => x.pid === pid);
  return `<main>${back('#members','Members')}
    <section class="card"><h2>${isNew ? 'Add member' : esc(fullName(m))}</h2>
    <form class="form" id="mForm" data-pid="${esc(pid)}">
      <div class="grid2"><label>First name<input type="text" name="first" value="${esc(m.first)}" required></label><label>Last name<input type="text" name="last" value="${esc(m.last)}" required></label></div>
      <div class="grid2"><label>Nickname<input type="text" name="nick" value="${esc(m.nick)}"></label><label>Handicap Index<input type="text" inputmode="decimal" name="index" value="${m.index ?? ''}"></label></div>
      <div class="grid2"><label>GHIN number<input type="text" inputmode="numeric" name="ghin" value="${esc(m.ghin||'')}"></label>
        <label>Plays from<select name="gender"><option value="M"${m.gender==='M'?' selected':''}>Men’s tees</option><option value="F"${m.gender==='F'?' selected':''}>Women’s tees</option></select></label></div>
      <div class="grid2"><label>Usual tee<select name="teePref"><option value="default"${m.teePref!=='alternate'?' selected':''}>Default</option><option value="alternate"${m.teePref==='alternate'?' selected':''}>Alternate</option></select></label>
        <label>Status<select name="active"><option value="1"${m.active!==false?' selected':''}>Active</option><option value="0"${m.active===false?' selected':''}>Inactive</option></select></label></div>
      <fieldset class="locked"><legend>Private · leaders only</legend>
        <div class="grid2"><label>Email<input type="email" name="email" value="${esc(p.email||'')}"></label><label>Phone<input type="tel" name="phone" value="${esc(p.phone||'')}"></label></div>
        <div class="grid2"><label>Paid by<select name="payMethod"><option${(p.payMethod||'Zelle')==='Zelle'?' selected':''}>Zelle</option><option${p.payMethod==='Cash App'?' selected':''}>Cash App</option></select></label>
          <label>Zelle phone/email or $cashtag<input type="text" name="payHandle" value="${esc(p.payHandle||'')}"></label></div>
      </fieldset>
      <div class="row"><button class="btn" type="submit">${isNew ? 'Add member' : 'Save'}</button><span class="small" id="mMsg" role="status">${esc(S.notes.m||'')}</span></div>
    </form></section>
    ${!isNew && isAdmin() ? loginBox(m, u, p) : ''}
    ${!isNew && !isAdmin() && u ? `<section class="card"><h2>App login</h2><div class="small">${esc(u.email)} · <b>${roleName(u.role)}</b></div></section>` : ''}
  </main>`;
};
function loginBox(m, u, p){
  return `<section class="card"><h2>App login</h2>
    ${u ? `<div class="small">${esc(u.email)} · <b>${roleName(u.role)}</b></div>
      <div class="row" style="margin-top:8px"><select id="luRole" aria-label="Role">${['member','leader','admin','disabled'].map(r => `<option value="${r}"${u.role===r?' selected':''}>${roleName(r)}</option>`).join('')}</select>
      <button class="btn ghost" id="luSave" data-uid="${esc(u.uid)}">Update role</button><button class="btn ghost" id="luReset" data-email="${esc(u.email)}">Resend password email</button></div>`
    : `<div class="small muted">No login yet. We’ll create one for this email and send a link to set a password.</div>
      <div class="row" style="margin-top:8px"><input type="email" id="luEmail" value="${esc(p.email||'')}" placeholder="their@email.com" aria-label="Login email" style="flex:1;min-width:0">
      <select id="luRole" aria-label="Role"><option value="member">Member</option><option value="leader">Leader</option></select></div>
      <button class="btn gold" id="luCreate" data-pid="${esc(m.pid)}" style="margin-top:8px">Create login &amp; send invite</button>`}
    <div class="small" id="luMsg" role="status">${esc(S.notes.lu||'')}</div></section>`;
}

V.courses = () => {
  const list = sortedCourses();
  const sec = (title, arr) => arr.length ? `<h2 class="sect">${title}</h2><section class="card list" style="padding:6px 18px">${arr.map(c => {
    const tees = (c.tees||[]).map(t => t.name + (t.gender==='F'?' (W)':'')).join(', ');
    return `<a class="li" href="#course/${esc(c.key)}" style="text-decoration:none;color:inherit"><div class="ti">⛳</div><div><div class="name">${esc(c.name)}</div><div class="small muted">${esc(tees)}</div></div><span class="muted">›</span></a>`; }).join('')}</section>` : '';
  return `<main><div class="pagehead"><h1>Courses</h1>${isLeaderRole() ? `<a class="btn ghost" href="#course/new">Add course</a>` : ''}</div>
    ${sec('FPG courses', list.filter(c => c.regular))}${sec('Special courses', list.filter(c => !c.regular))}
    ${!list.length ? '<p class="muted">No courses loaded yet.</p>' : ''}
    <p class="small muted">Ratings, slopes, pars and hole difficulty come from GHIN, the source of truth when anything differs.</p></main>`;
};

V.course = key => {
  if (key === 'new' || S.edit.courseKey === key && S.edit.courseForm) return courseForm(key === 'new' ? null : S.courses[key]);
  const c = S.courses[key]; if (!c) return `<main>${back('#courses','Courses')}<p class="muted">Course not found.</p></main>`;
  const tees = c.tees || [];
  const sel = tees.find(t => t.key === S.edit.tee) || myTee(c, S.me) || tees[0];
  const n = sel ? strokes(S.me?.index, sel) : null, sh = sel && n ? strokeHoles(n, sel) : [];
  const holes = sel ? sel.pars.map((p,i) => ({ h:i+1, par:p, hcp:sel.hcp[i], st:sh.includes(i+1) })) : [];
  const nineT = (a) => `<table class="card9"><thead><tr><th>Hole</th>${a.map(x=>`<th>${x.h}</th>`).join('')}</tr></thead><tbody>
    <tr><td>Par</td>${a.map(x=>`<td>${x.par}</td>`).join('')}</tr><tr><td>Hdcp</td>${a.map(x=>`<td>${x.hcp}</td>`).join('')}</tr>
    ${S.me ? `<tr><td>You</td>${a.map(x=>`<td>${x.st?'●':''}</td>`).join('')}</tr>` : ''}</tbody></table>`;
  return `<main>${back('#courses','Courses')}<div class="pagehead"><h1>${esc(c.name)}</h1>${isLeaderRole() ? `<button class="btn ghost" id="cEdit" data-key="${esc(key)}">Edit</button>` : ''}</div>
    <div class="small muted">${c.regular ? 'FPG course' : 'Special course'}${c.ghinCourseId ? ` · GHIN course ${esc(c.ghinCourseId)}` : ''}</div>
    <div class="tablewrap"><table><thead><tr><th>Tee</th><th></th><th class="num">Yards</th><th class="num">Rating</th><th class="num">Slope</th><th class="num">Par</th></tr></thead><tbody>
      ${tees.map(t => `<tr class="${sel && t.key===sel.key ? 'sel' : ''}"><td><button class="linkbtn teepick" data-tee="${esc(t.key)}"><span class="teechip t-${esc(t.name.toLowerCase())}">${esc(t.name)}</span></button></td><td class="small muted">${t.gender==='F'?'Women':'Men'} · ${t.role}</td><td class="num">${(+t.yards).toLocaleString()}</td><td class="num">${(+t.rating).toFixed(1)}</td><td class="num">${t.slope}</td><td class="num">${t.par}</td></tr>`).join('')}
    </tbody></table></div>
    ${sel ? `<section class="card"><h2>${esc(sel.name)} tee · ${sel.gender==='F'?'Women':'Men'}</h2>
      ${S.me ? `<p class="small" style="margin-top:-6px">With your ${fmtIdx(S.me.index)} index you get <b>${n ?? '—'}</b> stroke${n===1?'':'s'} from this tee${n ? ' (● holes)' : ''}.</p>` : ''}
      <div class="tablewrap">${nineT(holes.slice(0,9))}</div><div class="tablewrap" style="margin-top:8px">${nineT(holes.slice(9))}</div></section>` : ''}
  </main>`;
};
function courseForm(c){
  const tees = S.edit.cTees || (c ? clean(c.tees||[]) : [{ key:'', name:'', gender:'M', role:'default', yards:'', rating:'', slope:'', par:'', pars:[], hcp:[] }]);
  S.edit.cTees = tees;
  return `<main>${back(c ? '#course/'+c.key : '#courses', c ? c.name : 'Courses')}
    <section class="card"><h2>${c ? 'Edit course' : 'Add a special course'}</h2>
    <form class="form" id="cForm" data-key="${esc(c?.key||'')}">
      <label>Course name<input type="text" name="name" value="${esc(c?.name||'')}" required></label>
      <div class="grid2"><label>Type<select name="regular"><option value="0"${c && c.regular ? '' : ' selected'}>Special course</option><option value="1"${c && c.regular ? ' selected' : ''}>Regular FPG course</option></select></label>
        <label>GHIN course number<input type="text" inputmode="numeric" name="ghinCourseId" value="${esc(c?.ghinCourseId||'')}"></label></div>
      ${tees.map((t,i) => `<fieldset class="locked"><legend>Tee ${i+1}</legend>
        <div class="grid2"><label>Tee name<input type="text" name="t${i}name" value="${esc(t.name)}" placeholder="Blue"></label>
          <label>For<select name="t${i}gender"><option value="M"${t.gender==='M'?' selected':''}>Men</option><option value="F"${t.gender==='F'?' selected':''}>Women</option></select></label></div>
        <div class="grid2"><label>Role<select name="t${i}role"><option value="default"${t.role==='default'?' selected':''}>Default</option><option value="alternate"${t.role==='alternate'?' selected':''}>Alternate</option></select></label>
          <label>Yards<input type="text" inputmode="numeric" name="t${i}yards" value="${t.yards??''}"></label></div>
        <div class="grid3"><label>Rating<input type="text" inputmode="decimal" name="t${i}rating" value="${t.rating??''}"></label><label>Slope<input type="text" inputmode="numeric" name="t${i}slope" value="${t.slope??''}"></label><label>Par<input type="text" inputmode="numeric" name="t${i}par" value="${t.par??''}"></label></div>
        <label>Hole pars, 1–18 (comma or space separated)<input type="text" name="t${i}pars" value="${(t.pars||[]).join(' ')}" placeholder="4 5 3 4 4 3 4 4 5 …"></label>
        <label>Hole difficulty, 1–18 (from the scorecard)<input type="text" name="t${i}hcp" value="${(t.hcp||[]).join(' ')}" placeholder="7 11 15 5 …"></label>
        ${tees.length > 1 ? `<button type="button" class="linkbtn danger" data-rmtee="${i}">Remove this tee</button>` : ''}</fieldset>`).join('')}
      <button type="button" class="btn ghost" id="cAddTee">Add another tee</button>
      <div class="row"><button class="btn" type="submit">Save course</button>${c && !c.regular && isAdmin() ? `<button type="button" class="btn ghost danger" id="cDel" data-key="${esc(c.key)}">Remove course</button>` : ''}<span class="small" id="cMsg" role="status"></span></div>
    </form></section></main>`;
}

V.me = () => {
  const m = S.me, p = S.priv[S.prof?.pid] || {};
  return `<main><div class="pagehead"><h1>Me</h1></div>
    ${m ? `<section class="card"><div class="photobox">${av(m)}<div><h2 style="margin:0">${esc(fullName(m))}</h2><div class="muted">Handicap Index ${fmtIdx(m.index)} · ${roleName(role())}${isGC()?' · Game Coordinator':''}</div></div></div></section>
    <section class="card"><h2>My tees</h2><form class="form" id="meTee">
      <label>Usual tee<select name="teePref"><option value="default"${m.teePref!=='alternate'?' selected':''}>Default tees</option><option value="alternate"${m.teePref==='alternate'?' selected':''}>Alternate tees</option></select></label>
      <div class="row"><button class="btn" type="submit">Save</button><span class="small" id="meTeeMsg" role="status"></span></div></form>
      <p class="small muted">You’ll still pick your tee when you sign up for each round.</p></section>
    <section class="card"><h2>How FPG pays you</h2><p class="small muted" style="margin-top:-6px">Only you and FPG leaders can see this. Never enter a bank account or card number.</p>
      <form class="form" id="mePay"><div class="grid2"><label>Paid by<select name="payMethod"><option${(p.payMethod||'Zelle')==='Zelle'?' selected':''}>Zelle</option><option${p.payMethod==='Cash App'?' selected':''}>Cash App</option></select></label>
        <label>Zelle phone/email or $cashtag<input type="text" name="payHandle" value="${esc(p.payHandle||'')}" autocomplete="off"></label></div>
      <div class="row"><button class="btn" type="submit">Save</button><span class="small" id="mePayMsg" role="status"></span></div></form></section>` : `<div class="banner">Your login isn’t linked to a member record yet.</div>`}
    <section class="card"><h2>Account</h2><div class="small">${esc(S.user?.email||'')}</div>
      <div class="row" style="margin-top:8px"><button class="btn ghost" id="pwReset">Change password</button><button class="btn ghost" id="signOut">Sign out</button></div><div class="small" id="accMsg" role="status"></div></section></main>`;
};

V.admin = () => {
  if (!isLead()) return `<main><p class="muted">Leaders only.</p></main>`;
  const tile = (href, t, s) => `<a class="tile" href="${href}"><b>${t}</b><span>${s}</span></a>`;
  return `<main><div class="pagehead"><h1>Admin</h1></div><div class="tiles">
    ${tile('#payments','Payment handles','Who gets paid where')}
    ${isAdmin() ? tile('#gc','Game Coordinator','Assign or remove') : ''}
    ${isLeaderRole() ? tile('#members','Members','Add, edit, logins') : ''}
    ${tile('#courses','Courses','Tees and ratings')}
    ${isLeaderRole() ? tile('#roundedit/new','Add a round','Schedule a game day') : ''}
    ${isAdmin() ? tile('#import','Import data','Members and courses') : ''}
    ${isAdmin() ? tile('#history','Change history','Every leader save') : ''}
  </div>
  <section class="card"><h2>Leaders</h2>${Object.values(S.users).filter(u => ['admin','leader'].includes(u.role)).map(u => `<div>${esc(shortName(S.members[u.pid]) || u.name || u.email)} · <span class="muted">${roleName(u.role)}</span></div>`).join('') || '<p class="muted">None yet.</p>'}
    ${S.gc?.pid ? `<div style="margin-top:6px">${esc(shortName(S.members[S.gc.pid]))} · <span class="muted">Game Coordinator (${esc(S.gc.label||'')})</span></div>` : ''}</section></main>`;
};

V.payments = () => {
  if (!isLead()) return `<main><p class="muted">Leaders only.</p></main>`;
  const rows = sortedMembers().filter(m => m.active !== false).map(m => { const p = S.priv[m.pid] || {};
    return `<tr><td>${esc(shortName(m))}</td><td>${esc(p.payMethod || '')}</td><td>${p.payHandle ? `<button class="linkbtn copy" data-copy="${esc(p.payHandle)}">${esc(p.payHandle)}</button>` : '<span class="down">Missing</span>'}</td></tr>`; }).join('');
  return `<main>${back('#admin','Admin')}<div class="pagehead"><h1>Payment handles</h1></div>
    <p class="small muted">Leaders only. Tap a handle to copy it. Payments are sent from your own Zelle or Cash App; this app never moves money.</p>
    <div class="tablewrap"><table><thead><tr><th>Member</th><th>Method</th><th>Handle</th></tr></thead><tbody>${rows}</tbody></table></div>
    <div class="small" id="copyMsg" role="status"></div></main>`;
};

V.gc = () => {
  if (!isAdmin()) return `<main><p class="muted">Administrator only.</p></main>`;
  const g = S.gc;
  return `<main>${back('#admin','Admin')}<div class="pagehead"><h1>Game Coordinator</h1></div>
    <section class="card">${g?.pid ? `<p><b>${esc(fullName(S.members[g.pid]))}</b> is Game Coordinator for ${esc(g.label||'this round')} (since ${esc(new Date(g.at).toLocaleDateString('en-US',{month:'short',day:'numeric'}))}).</p>
      <button class="btn gold" id="gcOff">Remove now</button><p class="small muted">Removal takes effect right away: they can’t load leader tools or payment handles after this.</p>`
    : `<p class="muted">No Game Coordinator right now.</p>`}</section>
    <section class="card"><h2>${g?.pid ? 'Change' : 'Assign'}</h2><form class="form" id="gcForm">
      <label>Player<select name="pid">${sortedMembers().filter(m => m.active !== false).map(m => `<option value="${esc(m.pid)}">${esc(shortName(m))}</option>`).join('')}</select></label>
      <label>Round<select name="date">${roundsSorted().filter(r => r.date >= todayET()).map(r => `<option value="${r.date}">${fmtDay(r.date)} · ${esc(r.courseName)}</option>`).join('') || '<option value="">No upcoming rounds</option>'}</select></label>
      <div class="row"><button class="btn" type="submit">Make Game Coordinator</button><span class="small" id="gcMsg" role="status"></span></div></form>
      <p class="small muted">The role covers one round. Once round finalizing is built (phase 3), it ends automatically when the round is finalized.</p></section></main>`;
};

V.import = () => {
  if (!isAdmin()) return `<main><p class="muted">Administrator only.</p></main>`;
  return `<main>${back('#admin','Admin')}<div class="pagehead"><h1>Import data</h1></div>
    <section class="card"><h2>Courses</h2><p class="small">Loads the 8 FPG courses and their 27 tees from GHIN (December 14, 2026). Existing courses with the same name are replaced; special courses you added stay.</p>
      <div class="row"><button class="btn" id="impCourses">Load FPG courses</button><span class="small" id="impCMsg" role="status"></span></div></section>
    <section class="card"><h2>Members</h2><p class="small">Pick the <b>fpg-members-import.json</b> file Claude gave you. It adds or updates each member and their private payment details. It doesn’t create logins: do that from each member’s page.</p>
      <input type="file" id="impFile" accept=".json,application/json" aria-label="Member import file">
      <div id="impPrev"></div><span class="small" id="impMMsg" role="status"></span></section>
    <section class="card"><h2>History</h2><p class="small">Pick <b>fpg-history-import.json</b>: everyone’s last three rounds and quota, this month’s standings, the 2026 Players of the Month and recent results from the old app.</p>
      <input type="file" id="histFile" accept=".json,application/json" aria-label="History import file">
      <div id="histPrev"></div><span class="small" id="histMsg" role="status"></span></section></main>`;
};

V.history = () => {
  if (!isAdmin()) return `<main><p class="muted">Administrator only.</p></main>`;
  if (!S.audit){ S.audit = 'loading';
    getDocs(query(collection(fs, 'auditlog'), orderBy('at','desc'), limit(100))).then(s => { S.audit = s.docs.map(d => d.data()); render(); }, e => { S.audit = { err: e.code }; render(); }); }
  const H = Array.isArray(S.audit) ? S.audit : [];
  return `<main>${back('#admin','Admin')}<div class="pagehead"><h1>Change history</h1><button class="btn ghost" id="histReload">Refresh</button></div>
    ${S.audit === 'loading' ? '<p class="muted">Loading…</p>' : S.audit?.err ? `<p class="muted">Couldn’t load (${esc(S.audit.err)}).</p>` : ''}
    <section class="card list" style="padding:6px 18px">${H.map(h => `<div class="li" style="grid-template-columns:1fr"><div><b>${esc(h.name||h.email)}</b> · ${esc(h.action)} <span class="muted">${esc(h.path)}</span></div>
      <div class="small muted">${esc(new Date(h.at).toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}))}</div>
      ${(h.changes||[]).slice(0,6).map(c => `<div class="small">${esc(c.f)}: ${esc(c.from ?? '—')} → ${esc(c.to ?? '—')}</div>`).join('')}</div>`).join('') || (Array.isArray(S.audit) ? '<p class="muted">No changes yet.</p>' : '')}</section></main>`;
};

/* ---------- rounds, sign-up, pairings, history (phase 2) ---------- */
const GAMES = [
  { k:'skins',  n:'Skins',               fee:10 },
  { k:'champ',  n:'Champion of the Day', fee:5 },
  { k:'quota',  n:'Quota',               fee:5, members:true },
  { k:'ctp',    n:'Closest to the Pin',  fee:5 },
  { k:'blind',  n:'Blind Draw',          fee:5 },
  { k:'birdie', n:'Birdie Pot',          fee:10, cash:true }
];
const money = n => '$' + (Math.round(n*100)/100).toFixed(Number.isInteger(n) ? 0 : 2);
const zelleDue = g => GAMES.filter(x => !x.cash && g?.[x.k]).reduce((a,x) => a + x.fee, 0);
const cashDue = g => GAMES.filter(x => x.cash && g?.[x.k]).reduce((a,x) => a + x.fee, 0);
const gameList = g => GAMES.filter(x => g?.[x.k]).map(x => x.n).join(', ') || 'No games';
const hasQuota = m => Array.isArray(m?.recent) && m.recent.length >= 3;

// Eastern time helpers (FPG deadlines are Eastern: sign-up Thursday 12:00 PM, Zelle Friday 3:00 PM)
const TZ = 'America/New_York';
function etMs(date, hh, mm){
  const [y,mo,d] = date.split('-').map(Number), naive = Date.UTC(y, mo-1, d, hh, mm);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone:TZ, hourCycle:'h23', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' }).formatToParts(new Date(naive)).map(x => [x.type, x.value]));
  const asET = Date.UTC(+p.year, +p.month-1, +p.day, +p.hour % 24, +p.minute);
  return naive - (asET - naive);
}
const addDays = (date, n) => { const t = new Date(date + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0,10); };
const dow = date => new Date(date + 'T12:00:00Z').getUTCDay();
const defaultDeadline = date => etMs(addDays(date, -((dow(date) + 3) % 7 || 7)), 12, 0);   // the Thursday before, 12:00 PM
const defaultPayBy = date => etMs(addDays(date, -((dow(date) + 2) % 7 || 7)), 15, 0);      // the Friday before, 3:00 PM
const todayET = () => new Intl.DateTimeFormat('en-CA', { timeZone:TZ }).format(new Date());
const fmtDay = (date, o = { weekday:'short', month:'short', day:'numeric' }) => new Date(date + 'T12:00:00').toLocaleDateString('en-US', o);
const fmtWhen = ms => new Date(ms).toLocaleString('en-US', { timeZone:TZ, weekday:'short', hour:'numeric', minute:'2-digit' }).replace(':00','');
const fmtTime = t => { if (!t) return ''; const [h,m] = t.split(':').map(Number); return `${(h % 12) || 12}:${String(m).padStart(2,'0')} ${h < 12 ? 'AM' : 'PM'}`; };
const teeTimes = r => { const out = []; if (!r?.firstTee) return out; let [h,m] = r.firstTee.split(':').map(Number);
  for (let i = 0; i < (r.groups || 6); i++){ out.push(`${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`); m += (r.interval || 8); h += Math.floor(m/60); m %= 60; } return out; };
const roundsSorted = () => Object.values(S.rounds).sort((a,b) => a.date.localeCompare(b.date));
const nextRound = () => roundsSorted().find(r => r.date >= todayET() && r.status !== 'final');
const isOpen = r => r && Date.now() < (r.deadlineMs || defaultDeadline(r.date));
const courseOf = r => S.courses[r?.courseKey] || null;

// live sign-ups and pairings for the rounds being looked at
const watched = {};
function watchRound(date){
  if (!date || watched[date]) return;
  S.su[date] = S.su[date] || { players:{}, guests:{} };
  watched[date] = [
    onSnapshot(collection(fs, `signups/${date}/players`), s => { S.su[date].players = {}; s.docs.forEach(d => S.su[date].players[d.id] = { pid:d.id, ...d.data() }); render(); }, () => {}),
    onSnapshot(collection(fs, `signups/${date}/guests`), s => { S.su[date].guests = {}; s.docs.forEach(d => S.su[date].guests[d.id] = { id:d.id, ...d.data() }); render(); }, () => {}),
    onSnapshot(doc(fs, `pairings/${date}`), s => { S.pair[date] = s.exists() ? s.data() : null; render(); }, () => {})
  ];
}
const suOf = date => S.su[date] || { players:{}, guests:{} };
const nameOf = id => { const m = S.members[id]; if (m) return callName(m) === m.first ? shortName(m) : `${m.first} ‘${m.nick}’ ${m.last}`; const g = Object.values(S.su).map(x => x.guests[id]).find(Boolean); return g ? `${g.first} ${g.last} (guest)` : id; };
const shortOf = id => { const m = S.members[id]; if (m) return m.nick || `${m.first} ${(m.last||'')[0]||''}.`; const g = Object.values(S.su).map(x => x.guests[id]).find(Boolean); return g ? `${g.first} ${(g.last||'')[0]||''}. (G)` : id; };
// who's in, with their tee and strokes for that round
function lineup(r){
  const su = suOf(r.date), c = courseOf(r), out = [];
  Object.values(su.players).forEach(p => { const m = S.members[p.pid] || {}; const t = c ? (teesFor(c, m.gender||'M').find(x => x.key === p.tee) || myTee(c, { ...m, teePref:p.teeRole })) : null;
    out.push({ id:p.pid, guest:false, name:nameOf(p.pid), tee:t, strokes:strokes(m.index, t), games:p.games||{}, paid:!!p.paid, at:p.at, host:null }); });
  Object.values(su.guests).forEach(g => { const t = c ? teesFor(c, g.gender||'M').find(x => x.key === g.tee) || teesFor(c, g.gender||'M')[0] : null;
    out.push({ id:g.id, guest:true, name:`${g.first} ${g.last}`, tee:t, strokes:strokes(g.index, t), games:g.games||{}, paid:!!g.paid, at:g.at, host:g.host }); });
  return out.sort((a,b) => (a.at||'').localeCompare(b.at||''));
}
const avatarRow = ids => `<div class="avatars">${ids.map(id => { const m = S.members[id]; return `<div class="avwrap"><div class="av sm">${esc(m ? initials(m) : 'G')}</div><span>${esc(shortOf(id))}</span></div>`; }).join('')}</div>`;

/* ---- Home: cards with the critical information ---- */
V.home = () => {
  const m = S.me, r = nextRound();
  if (r) watchRound(r.date);
  const hero = `<div class="hero"><div class="inner"><div class="logo"><img src="fpg-logo.jpg" alt="FPG shield"></div>
    <div class="htxt"><h1>Florida Players Group</h1><div class="tag">${MOTTO}</div><div class="welcome">Welcome back, ${esc(callName(m) || S.prof?.name || '')}!</div></div></div></div>`;
  let h = hero + '<main>';
  if (!m) h += `<div class="banner">Your login isn’t linked to a member record yet. ${isAdmin() ? 'Load the member list under Admin → Import data.' : 'Ask Ray to finish setting up the member list.'}</div>`;
  if (isGC()) h += `<div class="banner good">You’re the Game Coordinator for ${esc(S.gc.label || 'this round')}. <a href="#manage/${esc(S.gc.date || r?.date || '')}">Check in payments</a></div>`;
  h += nextCard(r) + playingCard(r) + scheduleCard(r) + lastCard() + standingsCard() + potmCard() + teesCard();
  return h + '</main>';
};
function nextCard(r){
  if (!r) return card('Next round', `<p class="muted" style="margin:0">No rounds on the schedule yet.</p>${isLeaderRole() ? '<a class="btn" href="#roundedit/new" style="margin-top:10px">Add a round</a>' : ''}`);
  const c = courseOf(r), me = S.prof?.pid, su = suOf(r.date), mine = su.players[me], open = isOpen(r);
  const myGuests = Object.values(su.guests).filter(g => g.host === me);
  const t = c ? ((mine && teesFor(c, S.me?.gender||'M').find(x => x.key === mine.tee)) || myTee(c, mine ? { ...S.me, teePref:mine.teeRole } : S.me)) : null;
  const n = strokes(S.me?.index, t);
  const days = Math.max(0, Math.ceil((etMs(r.date, 0, 0) - Date.now()) / 864e5));
  const z = mine ? zelleDue(mine.games) + myGuests.reduce((a,g) => a + zelleDue(g.games), 0) : 0, cash = mine ? cashDue(mine.games) + myGuests.reduce((a,g) => a + cashDue(g.games), 0) : 0;
  const status = mine
    ? `<div class="instat"><b>You’re in</b> · ${t ? `<span class="teechip t-${esc(t.name.toLowerCase())}">${esc(t.name)}</span> ${n ?? '—'} strokes` : ''}${myGuests.length ? ` · ${myGuests.length} guest${myGuests.length>1?'s':''}` : ''}
       <div class="small">${z ? `Zelle ${money(z)} to floridaplayersgroup@gmail.com by ${fmtWhen(r.payByMs || defaultPayBy(r.date))}` : 'No Zelle games'}${cash ? ` · ${money(cash)} cash for the Birdie Pot` : ''}${mine.paid ? ' · <b>Paid ✓</b>' : ''}</div></div>`
    : open ? `<div class="instat">Sign up by <b>${fmtWhen(r.deadlineMs || defaultDeadline(r.date))}</b>${t ? ` · your tee: <span class="teechip t-${esc(t.name.toLowerCase())}">${esc(t.name)}</span> ${n ?? '—'} strokes` : ''}</div>`
    : `<div class="instat">Sign-up closed ${fmtWhen(r.deadlineMs || defaultDeadline(r.date))}. Ask a leader to add you.</div>`;
  return `<section class="card next"><div class="kicker">Next round</div>
    <div class="body"><div class="datebox"><b>${fmtDay(r.date,{day:'numeric'})}</b><span>${fmtDay(r.date,{month:'short'}).toUpperCase()}</span></div>
    <div><div class="course">${esc(r.courseName || c?.name || '')}</div><div class="meta">${fmtDay(r.date,{weekday:'long'})} · ${fmtTime(r.firstTee)}${r.greenFee ? ` · Green fee ${money(+r.greenFee)}` : ''}</div>
    <div class="meta small">${days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : `${days} days away`}</div></div></div>
    ${r.notes ? `<div class="note">${esc(r.notes)}</div>` : ''}
    ${status}
    <div class="row" style="margin-top:12px">${open || isLead() ? `<a class="btn gold" href="#signup/${r.date}">${mine ? 'Change my sign-up' : 'Sign up'}</a>` : ''}<a class="btn ghostw" href="#round/${r.date}">Round details</a></div></section>`;
}
function playingCard(r){
  if (!r) return '';
  const p = S.pair[r.date];
  if (p && p.status === 'published' && (p.groups||[]).length){
    return card(`Pairings · ${fmtDay(r.date)}`, `<div class="pgroups">${p.groups.map((g,i) => `<div class="pg${g.ids.includes(S.prof?.pid) ? ' mine' : ''}"><div class="pgt"><b>${fmtTime(g.time)}</b> · Group ${i+1}</div>${g.ids.map(id => `<div>${esc(nameOf(id))}</div>`).join('')}</div>`).join('')}</div>`);
  }
  const L = lineup(r);
  return card(`Who’s playing · ${L.length}`, L.length ? avatarRow(L.map(x => x.id)) + `<div class="small muted" style="margin-top:8px">Pairings show here once a leader publishes them.</div>` : '<p class="muted" style="margin:0">No one has signed up yet.</p>');
}
function scheduleCard(r){
  const up = roundsSorted().filter(x => x.date >= todayET() && x.status !== 'final' && x.date !== r?.date).slice(0, 4);
  return card('Schedule', (up.length ? `<div class="list">${up.map(x => `<a class="li li2" href="#round/${x.date}"><div class="sdate"><b>${fmtDay(x.date,{day:'numeric'})}</b><span>${fmtDay(x.date,{month:'short'})}</span></div><div><div class="name">${esc(x.courseName)}</div><div class="small muted">${fmtDay(x.date,{weekday:'long'})} · ${fmtTime(x.firstTee)}</div></div></a>`).join('')}</div>` : '<p class="muted" style="margin:0">Nothing else scheduled yet.</p>')
    + `<a class="small" href="#schedule">Full schedule ›</a>`);
}
function lastCard(){
  const H = Object.values(S.hist).sort((a,b) => b.date.localeCompare(a.date))[0]; if (!H) return '';
  const P = H.players || [], me = P.find(x => x.pid === S.prof?.pid);
  const top = P.filter(x => !x.guest).sort((a,b) => b.diff - a.diff).slice(0, 3);
  return card(`Last round · ${fmtDay(H.date)}`, `<div class="muted small" style="margin-top:-6px">${esc(H.course)} · top 3 over quota</div>
    ${me ? `<div class="instat2">You: <b>${me.pts}</b> points · quota ${me.quota} · <span class="${me.diff>=0?'up':'down'}">${me.diff>0?'+':''}${me.diff}</span>${me.won ? ` · won ${money(me.won)}` : ''}</div>` : ''}
    <div class="list">${top.map((x,i) => `<div class="li"><span class="medal">${i+1}</span><div class="name">${esc(x.pid ? nameOf(x.pid) : x.name + ' (guest)')}</div><span class="up">${x.diff>0?'+':''}${x.diff}</span></div>`).join('')}</div>
    <a class="small" href="#past/${H.date}">All results ›</a>`);
}
function standingsCard(){
  const s = S.standings; if (!s || !(s.rows||[]).length) return '';
  const rows = [...s.rows].sort((a,b) => b.over - a.over || b.rounds - a.rounds), mi = rows.findIndex(x => x.pid === S.prof?.pid);
  const label = new Date(s.month + '-15T12:00:00').toLocaleDateString('en-US', { month:'long' });
  const lead = rows.find(x => x.rounds >= 3);
  const li = (x,i) => `<div class="li"${x.rounds<3?' style="opacity:.7"':''}><span class="medal">${i+1}</span><div class="name">${esc(x.pid ? nameOf(x.pid) : x.name)}</div><span class="small muted">${x.rounds} rd${x.rounds>1?'s':''}</span><span class="${x.over>=0?'up':'down'}" style="min-width:34px;text-align:right">${x.over>0?'+':''}${x.over}</span></div>`;
  return card(`Player of the Month · ${label}`, `<div class="list">${rows.slice(0,5).map(li).join('')}</div>
    ${mi >= 5 ? `<div class="small" style="margin-top:6px">You: ${mi+1}th · ${rows[mi].over>0?'+':''}${rows[mi].over} · ${rows[mi].rounds} rd${rows[mi].rounds>1?'s':''}</div>` : ''}
    <div class="small muted" style="margin-top:6px">Total over quota for the month. Members need 3 rounds to win. ${lead ? `Leading with 3+: <b>${esc(lead.pid ? nameOf(lead.pid) : lead.name)}</b> ${lead.over>0?'+':''}${lead.over}.` : 'Nobody has 3 rounds yet.'}</div>`, 'stand');
}
function potmCard(){
  const p = S.potm; if (!p || !(p.winners||[]).length) return '';
  const mon = m => new Date(m + '-15T12:00:00').toLocaleDateString('en-US', { month:'short' });
  const poy = p.poy?.month ? new Date(p.poy.month + '-15T12:00:00').toLocaleDateString('en-US', { month:'long', year:'numeric' }) : '';
  return card(`${p.year} Players of the Month`, `<div class="muted small" style="margin-top:-6px">Each winner plays in the Player of the Year tournament${poy ? ` (${poy})` : ''}.</div>
    <div class="list">${p.winners.map(w => `<div class="li"><span class="small muted" style="min-width:34px">${mon(w.month)}</span><div class="name">${esc(w.pid ? nameOf(w.pid) : w.name)}</div><span class="up">+${w.over}</span></div>`).join('')}</div>`, 'potm');
}
function teesCard(){
  const reg = sortedCourses().filter(c => c.regular); if (!reg.length || !S.me) return '';
  const open = !!S.edit.teesOpen;
  return `<section class="card"><button class="cardtoggle" id="teesToggle" aria-expanded="${open}"><h2 style="margin:0">Your tees</h2><span class="muted">${open ? 'Hide' : `${reg.length} courses ›`}</span></button>
    ${open ? `<p class="small muted">Your tee at each FPG course and your strokes there with a ${fmtIdx(S.me.index)} index (max 18).</p>${teesTable(reg)}<div class="small muted" style="margin-top:8px">Playing ${S.me.teePref === 'alternate' ? 'alternate' : 'default'} tees. Change it under <a href="#me">Me</a>.</div>` : ''}</section>`;
}
function teesTable(reg){
  return `<div class="tablewrap"><table><thead><tr><th>Course</th><th>Your tee</th><th class="num">Strokes</th></tr></thead><tbody>${reg.map(c => { const t = myTee(c, S.me), n = t ? strokes(S.me?.index, t) : null;
    return `<tr><td class="wrap"><a href="#course/${esc(c.key)}">${esc(c.name)}</a></td><td>${t ? `<span class="teechip t-${esc(t.name.toLowerCase())}">${esc(t.name)}</span><div class="small muted">${t.yards.toLocaleString()} yd</div>` : '—'}</td><td class="num">${n ?? '—'}</td></tr>`; }).join('')}</tbody></table></div>`;
}

/* ---- Schedule ---- */
V.schedule = () => {
  const all = roundsSorted(), t = todayET();
  const up = all.filter(r => r.date >= t && r.status !== 'final'), past = all.filter(r => !(r.date >= t && r.status !== 'final')).reverse();
  const row = r => `<a class="li li2" href="#round/${r.date}"><div class="sdate"><b>${fmtDay(r.date,{day:'numeric'})}</b><span>${fmtDay(r.date,{month:'short'})}</span></div><div><div class="name">${esc(r.courseName)}</div><div class="small muted">${fmtDay(r.date,{weekday:'long'})} · ${fmtTime(r.firstTee)}${r.greenFee ? ` · ${money(+r.greenFee)}` : ''}</div></div><span class="muted">›</span></a>`;
  const hist = Object.values(S.hist).sort((a,b) => b.date.localeCompare(a.date));
  return `<main><div class="pagehead"><h1>Schedule</h1>${isLeaderRole() ? '<a class="btn ghost" href="#roundedit/new">Add round</a>' : ''}</div>
    <section class="card list" style="padding:6px 18px">${up.map(row).join('') || '<p class="muted">No upcoming rounds.</p>'}</section>
    ${hist.length ? `<h2 class="sect">Past results</h2><section class="card list" style="padding:6px 18px">${hist.map(h => `<a class="li li2" href="#past/${h.date}"><div class="sdate"><b>${fmtDay(h.date,{day:'numeric'})}</b><span>${fmtDay(h.date,{month:'short'})}</span></div><div><div class="name">${esc(h.course)}</div><div class="small muted">${(h.players||[]).length} players</div></div><span class="muted">›</span></a>`).join('')}</section>` : ''}
    ${past.length ? `<h2 class="sect">Earlier rounds</h2><section class="card list" style="padding:6px 18px">${past.map(row).join('')}</section>` : ''}</main>`;
};

V.round = date => {
  const r = S.rounds[date]; if (!r) return `<main>${back('#schedule','Schedule')}<p class="muted">Round not found.</p></main>`;
  watchRound(date);
  const L = lineup(r), open = isOpen(r), p = S.pair[date];
  return `<main>${back('#schedule','Schedule')}<div class="pagehead"><h1>${esc(r.courseName)}</h1>${isLeaderRole() ? `<a class="btn ghost" href="#roundedit/${date}">Edit</a>` : ''}</div>
    <div class="muted">${fmtDay(date,{weekday:'long',month:'long',day:'numeric'})} · first tee ${fmtTime(r.firstTee)} · ${r.groups||6} tee times${r.greenFee ? ` · green fee ${money(+r.greenFee)}` : ''}</div>
    ${r.notes ? `<div class="banner">${esc(r.notes)}</div>` : ''}
    <section class="card"><div class="small">Sign-up ${open ? 'closes' : 'closed'} <b>${fmtWhen(r.deadlineMs || defaultDeadline(date))}</b> · Zelle due <b>${fmtWhen(r.payByMs || defaultPayBy(date))}</b></div>
      <div class="row" style="margin-top:10px">${open || isLead() ? `<a class="btn gold" href="#signup/${date}">${suOf(date).players[S.prof?.pid] ? 'Change my sign-up' : 'Sign up'}</a>` : ''}
      ${isLead() ? `<a class="btn ghost" href="#manage/${date}">Sign-ups &amp; payments</a><a class="btn ghost" href="#pairings/${date}">Pairings</a>` : ''}</div></section>
    ${p && p.status === 'published' ? card('Pairings', `<div class="pgroups">${p.groups.map((g,i) => `<div class="pg${g.ids.includes(S.prof?.pid)?' mine':''}"><div class="pgt"><b>${fmtTime(g.time)}</b> · Group ${i+1}</div>${g.ids.map(id => `<div>${esc(nameOf(id))}</div>`).join('')}</div>`).join('')}</div>`) : ''}
    ${card(`Who’s playing · ${L.length}`, L.length ? `<div class="tablewrap"><table><thead><tr><th>Player</th><th>Tee</th><th class="num">Strokes</th></tr></thead><tbody>${L.map(x => `<tr><td class="wrap">${esc(x.name)}${x.guest ? `<div class="small muted">guest of ${esc(shortOf(x.host))}</div>` : ''}</td><td>${x.tee ? `<span class="teechip t-${esc(x.tee.name.toLowerCase())}">${esc(x.tee.name)}</span>` : '—'}</td><td class="num">${x.strokes ?? '—'}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted" style="margin:0">No one yet.</p>')}</main>`;
};

/* ---- Sign up (me and my guests) ---- */
V.signup = arg => {
  const [date, forPid] = arg.split('/'), r = S.rounds[date]; if (!r) return `<main>${back()}<p class="muted">Round not found.</p></main>`;
  watchRound(date);
  const pid = (isLead() && forPid) ? forPid : S.prof?.pid, m = S.members[pid], c = courseOf(r);
  if (!m) return `<main>${back('#round/'+date,'Round')}<p class="muted">Member not found.</p></main>`;
  const open = isOpen(r), cur = suOf(date).players[pid];
  if (!open && !isLead()) return `<main>${back('#round/'+date,'Round')}<div class="banner">Sign-up closed ${fmtWhen(r.deadlineMs || defaultDeadline(date))}. Ask a leader to add you.</div></main>`;
  const tees = c ? teesFor(c, m.gender||'M') : [];
  const curTee = cur?.tee || (c && myTee(c, m)?.key);
  const g = S.edit.games || cur?.games || Object.fromEntries(GAMES.map(x => [x.k, !(x.members && !hasQuota(m))]));
  S.edit.games = g;
  const guests = Object.values(suOf(date).guests).filter(x => x.host === pid);
  const gameBoxes = (gm, isGuest, idp) => GAMES.map(x => { const dis = x.members && (isGuest || !hasQuota(m));
    return `<label class="chk"><input type="checkbox" name="${idp}${x.k}"${gm?.[x.k] && !dis ? ' checked' : ''}${dis ? ' disabled' : ''}> <span>${x.n} · ${money(x.fee)}${x.cash ? ' cash' : ''}${dis ? ` <span class="muted small">${isGuest ? '(members only)' : '(needs 3 FPG rounds)'}</span>` : ''}</span></label>`; }).join('');
  return `<main>${back('#round/'+date,'Round')}<div class="pagehead"><h1>${pid === S.prof?.pid ? 'Sign up' : esc(shortName(m))}</h1></div>
    <div class="muted">${fmtDay(date,{weekday:'long',month:'short',day:'numeric'})} · ${esc(r.courseName)} · ${fmtTime(r.firstTee)}</div>
    ${!open ? '<div class="banner">Sign-up is closed; you’re changing this as a leader.</div>' : ''}
    <section class="card"><form class="form" id="suForm" data-date="${date}" data-pid="${esc(pid)}">
      <fieldset style="border:0;padding:0;margin:0"><legend><b>Tee box</b> <span class="small muted">· pick where you’re playing from</span></legend>
        ${tees.length ? `<div class="teepick">${tees.map(t => { const n = strokes(m.index, t), usual = t.key === (c && myTee(c, m)?.key);
          return `<label class="teeopt"><input type="radio" name="tee" value="${esc(t.key)}"${t.key===curTee?' checked':''} required><span class="teechip t-${esc(t.name.toLowerCase().split(' ')[0])}">${esc(t.name)}</span>
            <div><div><b>${t.yards.toLocaleString()} yd</b>${t.role === 'alternate' ? '<span class="teetag">Alternate</span>' : ''}${usual ? '<span class="teetag">Your usual</span>' : ''}</div><div class="tmeta">Rating ${(+t.rating).toFixed(1)} · Slope ${t.slope} · Par ${t.par}</div></div>
            <div class="tstk">${n ?? '—'}<small>strokes</small></div></label>`; }).join('')}</div>` : '<p class="small muted">This course’s tees aren’t set up yet.</p>'}
      </fieldset>
      <div><div class="row" style="justify-content:space-between"><b>Games</b><button type="button" class="linkbtn" id="suAll" style="margin:0">All in</button></div>${gameBoxes(g, false, 'g_')}</div>
      <div class="small" id="suTotal"></div>
      <div class="row"><button class="btn" type="submit">${cur ? 'Save changes' : 'Sign me up'}</button>${cur ? `<button type="button" class="btn ghost danger" id="suOut" data-date="${date}" data-pid="${esc(pid)}">Withdraw</button>` : ''}<span class="small" id="suMsg" role="status"></span></div>
    </form></section>
    <section class="card"><h2>Guests</h2>${guests.map(x => `<div class="li" style="grid-template-columns:1fr auto"><div><b>${esc(x.first)} ${esc(x.last)}</b><div class="small muted">Index ${fmtIdx(x.index)} · ${esc(gameList(x.games))}</div></div><button class="linkbtn danger" data-rmguest="${esc(x.id)}" data-date="${date}">Remove</button></div>`).join('') || '<p class="muted small">No guests.</p>'}
      ${S.edit.addGuest ? `<form class="form" id="gForm2" data-date="${date}" data-host="${esc(pid)}" style="margin-top:10px">
        <div class="grid2"><label>First name<input type="text" name="first" required></label><label>Last name<input type="text" name="last" required></label></div>
        <div class="grid2"><label>GHIN number<input type="text" inputmode="numeric" name="ghin"></label><label>Handicap Index<input type="text" inputmode="decimal" name="index" required></label></div>
        <div class="grid2"><label>Plays from<select name="gender"><option value="M">Men’s tees</option><option value="F">Women’s tees</option></select></label>
          <label>Tee<select name="tee">${c ? [...teesFor(c,'M'), ...teesFor(c,'F')].map(t => `<option value="${esc(t.key)}">${esc(t.name)} (${t.gender==='F'?'W':'M'})</option>`).join('') : ''}</select></label></div>
        <div><b>Games</b>${gameBoxes(Object.fromEntries(GAMES.map(x => [x.k, !x.members])), true, 'gg_')}</div>
        <div class="row"><button class="btn" type="submit">Add guest</button><button type="button" class="linkbtn" id="gCancel">Cancel</button><span class="small" id="gMsg2" role="status"></span></div></form>`
      : `<button class="btn ghost" id="gAdd" style="margin-top:8px">Add a guest</button>`}
      <p class="small muted">Guests play every game except Quota. Their winnings go to you unless they have their own Zelle.</p></section></main>`;
};
function suTotal(){
  const f = $('#suForm'); if (!f) return;
  const g = Object.fromEntries(GAMES.map(x => [x.k, !!f.querySelector(`[name=g_${x.k}]`)?.checked]));
  say('suTotal', `Zelle ${money(zelleDue(g))}${cashDue(g) ? ` + ${money(cashDue(g))} cash for the Birdie Pot` : ''}`);
}

/* ---- Leaders: sign-ups & payment check-off ---- */
V.manage = date => {
  if (!isLead()) return `<main><p class="muted">Leaders only.</p></main>`;
  const r = S.rounds[date]; if (!r) return `<main>${back('#schedule','Schedule')}<p class="muted">Round not found.</p></main>`;
  watchRound(date);
  const L = lineup(r), z = L.reduce((a,x) => a + zelleDue(x.games), 0), paid = L.filter(x => x.paid).reduce((a,x) => a + zelleDue(x.games), 0);
  const notIn = sortedMembers().filter(m => m.active !== false && !suOf(date).players[m.pid]);
  return `<main>${back('#round/'+date,'Round')}<div class="pagehead"><h1>Sign-ups</h1></div>
    <div class="muted">${fmtDay(date)} · ${esc(r.courseName)} · ${L.length} players · Zelle ${money(paid)} of ${money(z)} in</div>
    <div class="tablewrap"><table><thead><tr><th>Paid</th><th>Player</th><th>Games</th><th class="num">Zelle</th></tr></thead><tbody>
    ${L.map(x => `<tr><td><input type="checkbox" class="paidbox" data-date="${date}" data-id="${esc(x.id)}" data-guest="${x.guest?1:0}"${x.paid?' checked':''} aria-label="Paid: ${esc(x.name)}"></td>
      <td class="wrap">${x.guest ? esc(x.name) : `<a href="#signup/${date}/${esc(x.id)}">${esc(x.name)}</a>`}${x.guest ? `<div class="small muted">guest of ${esc(shortOf(x.host))}</div>` : ''}</td>
      <td class="wrap small">${esc(GAMES.filter(g => x.games[g.k]).map(g => g.k === 'champ' ? 'COD' : g.k === 'ctp' ? 'CTP' : g.n.split(' ')[0]).join(', '))}</td><td class="num">${money(zelleDue(x.games))}${cashDue(x.games) ? '<div class="small muted">+$10 cash</div>' : ''}</td></tr>`).join('')}
    </tbody></table></div>
    ${isLead() && notIn.length ? `<section class="card"><h2>Add a member</h2><div class="row"><select id="addPid" aria-label="Member">${notIn.map(m => `<option value="${esc(m.pid)}">${esc(shortName(m))}</option>`).join('')}</select><button class="btn" id="addGo" data-date="${date}">Add</button></div><p class="small muted">Opens their sign-up so you can pick tee and games. Works after the deadline.</p></section>` : ''}</main>`;
};

/* ---- Leaders: pairings ---- */
V.pairings = date => {
  if (!isLead()) return `<main><p class="muted">Leaders only.</p></main>`;
  const r = S.rounds[date]; if (!r) return `<main>${back('#schedule','Schedule')}<p class="muted">Round not found.</p></main>`;
  watchRound(date);
  const L = lineup(r), times = teeTimes(r);
  const saved = S.pair[date];
  const P = S.edit.pair && S.edit.pairDate === date ? S.edit.pair : (saved ? clean(saved) : { status:'draft', groups: times.map(t => ({ time:t, ids:[] })) });
  S.edit.pair = P; S.edit.pairDate = date;
  const placed = new Set(P.groups.flatMap(g => g.ids)), unplaced = L.filter(x => !placed.has(x.id));
  const sel = (id, gi) => `<select class="pmove" data-id="${esc(id)}" aria-label="Group for ${esc(nameOf(id))}"><option value="-1">—</option>${P.groups.map((g,i) => `<option value="${i}"${i===gi?' selected':''}>${fmtTime(g.time)}</option>`).join('')}</select>`;
  return `<main>${back('#round/'+date,'Round')}<div class="pagehead"><h1>Pairings</h1><span class="pill ${saved?.status==='published'?'good':'neutral'}">${saved?.status==='published'?'Published':'Draft'}</span></div>
    <div class="muted">${fmtDay(date)} · ${esc(r.courseName)} · ${L.length} players · ${P.groups.length} tee times</div>
    <div class="row"><button class="btn ghost" id="pAuto">Auto-pair</button><button class="btn ghost" id="pClear">Clear</button><button class="btn ghost" id="pAddTime">Add tee time</button></div>
    ${unplaced.length ? card(`Not placed · ${unplaced.length}`, unplaced.map(x => `<div class="li" style="grid-template-columns:1fr auto"><div>${esc(x.name)}</div>${sel(x.id,-1)}</div>`).join('')) : ''}
    ${P.groups.map((g,i) => `<section class="card"><div class="row" style="justify-content:space-between"><h2 style="margin:0">${fmtTime(g.time)} · Group ${i+1}</h2><span class="small ${g.ids.length>4?'down':'muted'}">${g.ids.length}/4</span></div>
      ${g.ids.map(id => `<div class="li" style="grid-template-columns:1fr auto"><div>${esc(nameOf(id))}</div>${sel(id,i)}</div>`).join('') || '<p class="muted small">Empty</p>'}</section>`).join('')}
    <div class="row"><button class="btn" id="pSave" data-date="${date}">Save draft</button><button class="btn gold" id="pPub" data-date="${date}">${saved?.status==='published' ? 'Republish' : 'Publish to members'}</button>${saved?.status==='published' ? `<button class="btn ghost" id="pUnpub" data-date="${date}">Unpublish</button>` : ''}<span class="small" id="pMsg" role="status"></span></div></main>`;
};

/* ---- Leaders: add or edit a round ---- */
V.roundedit = date => {
  if (!isLeaderRole()) return `<main><p class="muted">Leaders only.</p></main>`;
  const isNew = date === 'new', r = isNew ? { date:'', courseKey:'', firstTee:'09:00', groups:6, interval:8, greenFee:'', notes:'' } : S.rounds[date];
  if (!r) return `<main>${back('#schedule','Schedule')}<p class="muted">Round not found.</p></main>`;
  return `<main>${back(isNew ? '#schedule' : '#round/'+date, isNew ? 'Schedule' : 'Round')}<section class="card"><h2>${isNew ? 'Add a round' : 'Edit round'}</h2>
    <form class="form" id="rForm" data-date="${esc(isNew ? '' : date)}">
      <div class="grid2"><label>Date<input type="date" name="date" value="${esc(r.date)}" ${isNew ? '' : 'disabled'} required></label>
        <label>Course<select name="courseKey" required>${sortedCourses().map(c => `<option value="${esc(c.key)}"${c.key===r.courseKey?' selected':''}>${esc(c.name)}${c.regular?'':' (special)'}</option>`).join('')}</select></label></div>
      <div class="grid3"><label>First tee time<input type="time" name="firstTee" value="${esc(r.firstTee)}" required></label><label>Tee times<input type="number" name="groups" value="${r.groups}" min="1" max="20"></label><label>Minutes apart<input type="number" name="interval" value="${r.interval}" min="5" max="20"></label></div>
      <label>Green fee ($)<input type="text" inputmode="decimal" name="greenFee" value="${esc(r.greenFee)}"></label>
      <label>Notes for members<textarea name="notes">${esc(r.notes)}</textarea></label>
      <p class="small muted">Sign-up closes the Thursday before at 12:00 PM and Zelle is due Friday at 3:00 PM (Eastern), set automatically from the date.</p>
      <div class="row"><button class="btn" type="submit">${isNew ? 'Add round' : 'Save'}</button>${!isNew && isAdmin() ? `<button type="button" class="btn ghost danger" id="rDel" data-date="${esc(date)}">Delete round</button>` : ''}<span class="small" id="rMsg" role="status"></span></div>
    </form></section>
    ${!isNew ? `<p class="small muted">Special course not listed? <a href="#course/new">Add it first</a>.</p>` : `<p class="small muted">Special course not listed? <a href="#course/new">Add it first</a>.</p>`}</main>`;
};

/* ---- Past results ---- */
V.past = date => {
  const H = S.hist[date]; if (!H) return `<main>${back('#schedule','Schedule')}<p class="muted">No results for that date.</p></main>`;
  const P = [...(H.players||[])].sort((a,b) => b.pts - a.pts);
  return `<main>${back('#schedule','Schedule')}<div class="pagehead"><h1>${esc(H.course)}</h1></div><div class="muted">${fmtDay(date,{weekday:'long',month:'long',day:'numeric'})}</div>
    <div class="tablewrap"><table><thead><tr><th>Player</th><th class="num">Pts</th><th class="num">Quota</th><th class="num">+/−</th><th class="num">Won</th></tr></thead><tbody>
    ${P.map(x => `<tr${x.pid===S.prof?.pid?' class="sel"':''}><td class="wrap">${esc(x.pid ? nameOf(x.pid) : x.name)}${x.guest ? ' <span class="small muted">(guest)</span>' : ''}</td><td class="num">${x.pts}</td><td class="num">${x.guest ? '—' : x.quota}</td><td class="num ${x.diff>=0?'up':'down'}">${x.guest ? '' : (x.diff>0?'+':'')+x.diff}</td><td class="num">${x.won ? money(x.won) : ''}</td></tr>`).join('')}
    </tbody></table></div><p class="small muted">From the previous FPG app. Only groups whose scores were saved there are listed.</p></main>`;
};
V.tees = () => `<main>${back()}<div class="pagehead"><h1>Your tees</h1></div>${S.me ? teesTable(sortedCourses().filter(c => c.regular)) : ''}</main>`;

/* ---- actions for phase 2 ---- */
document.addEventListener('change', e => { if (e.target.closest('#suForm')) suTotal(); });
document.addEventListener('change', e => {
  const s = e.target.closest('.pmove'); if (!s) return;
  const P = S.edit.pair, id = s.dataset.id, to = +s.value;
  P.groups.forEach(g => g.ids = g.ids.filter(x => x !== id));
  if (to >= 0) P.groups[to].ids.push(id);
  render();
});
document.addEventListener('change', async e => {
  const b = e.target.closest('.paidbox'); if (!b) return;
  const path = `signups/${b.dataset.date}/${b.dataset.guest === '1' ? 'guests' : 'players'}/${b.dataset.id}`;
  try{ await setDoc(doc(fs, path), { paid:b.checked, paidBy:shortName(S.me)||'', paidAt:now() }, { merge:true });
    logChange(path, { paid:!b.checked }, { paid:b.checked }); }
  catch(err){ b.checked = !b.checked; alert(noWrite); }
});
document.addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  const P = S.edit.pair;
  switch (b.id){
    case 'teesToggle': S.edit.teesOpen = !S.edit.teesOpen; render(); return;
    case 'suAll': { const f = $('#suForm'); GAMES.forEach(x => { const i = f.querySelector(`[name=g_${x.k}]`); if (i && !i.disabled) i.checked = true; }); suTotal(); return; }
    case 'gAdd': S.edit.addGuest = true; blurRender(); return;
    case 'gCancel': S.edit.addGuest = false; blurRender(); return;
    case 'suOut': if (await ask('Withdraw from this round?')){ try{ await deleteDoc(doc(fs, `signups/${b.dataset.date}/players/${b.dataset.pid}`)); if (isLead()) logChange(`signups/${b.dataset.date}/players/${b.dataset.pid}`, { in:true }, null); location.hash = '#round/'+b.dataset.date; }catch(err){ say('suMsg', noWrite); } } return;
    case 'addGo': location.hash = `#signup/${b.dataset.date}/${$('#addPid').value}`; return;
    case 'pClear': P.groups.forEach(g => g.ids = []); render(); return;
    case 'pAddTime': { const last = P.groups[P.groups.length-1]?.time || S.rounds[S.edit.pairDate].firstTee; let [h,m] = last.split(':').map(Number); m += S.rounds[S.edit.pairDate].interval || 8; h += Math.floor(m/60); m %= 60;
      P.groups.push({ time:`${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`, ids:[] }); render(); return; }
    case 'pAuto': { const L = lineup(S.rounds[S.edit.pairDate]);
      // keep each guest with the member who brought them; fill groups of 4 in random order
      const units = []; L.filter(x => !x.guest).forEach(x => units.push([x.id, ...L.filter(g => g.guest && g.host === x.id).map(g => g.id)]));
      L.filter(g => g.guest && !L.some(x => x.id === g.host)).forEach(g => units.push([g.id]));
      units.sort(() => Math.random() - .5);
      const n = Math.max(1, Math.ceil(L.length / 4)); while (P.groups.length < n) P.groups.push({ time:P.groups[P.groups.length-1]?.time || '09:00', ids:[] });
      P.groups.forEach(g => g.ids = []);
      units.sort((a,b) => b.length - a.length).forEach(u => { const g = P.groups.slice(0, n).sort((a,b) => a.ids.length - b.ids.length).find(x => x.ids.length + u.length <= 4) || P.groups.slice(0,n).sort((a,b) => a.ids.length - b.ids.length)[0]; g.ids.push(...u); });
      render(); return; }
    case 'pSave': case 'pPub': case 'pUnpub': {
      const status = b.id === 'pPub' ? 'published' : b.id === 'pUnpub' ? 'draft' : (S.pair[b.dataset.date]?.status === 'published' ? 'published' : 'draft');
      if (b.id === 'pPub' && P.groups.some(g => g.ids.length > 4) && !await ask('A group has more than 4 players. Publish anyway?')) return;
      try{ await save(`pairings/${b.dataset.date}`, { status, groups:P.groups.filter(g => g.ids.length || status === 'draft') }); say('pMsg', status === 'published' ? 'Published. Members see it on Home.' : 'Saved.'); S.edit.pair = null; }
      catch(err){ say('pMsg', noWrite); } return; }
    case 'rDel': if (await ask('Delete this round and its sign-ups list?')){ try{ await remove('rounds/'+b.dataset.date); location.hash = '#schedule'; }catch(err){ say('rMsg', noWrite); } } return;
    case 'impHist': return importHistory();
  }
  if (b.dataset.rmguest && await ask('Remove this guest?')){ try{ await deleteDoc(doc(fs, `signups/${b.dataset.date}/guests/${b.dataset.rmguest}`)); }catch(err){ alert(noWrite); } }
});
document.addEventListener('submit', async e => {
  const f = e.target; if (!['suForm','gForm2','rForm'].includes(f.id)) return; e.preventDefault();
  const F = Object.fromEntries(new FormData(f));
  if (f.id === 'suForm'){
    const date = f.dataset.date, pid = f.dataset.pid, games = Object.fromEntries(GAMES.map(x => [x.k, !!F['g_'+x.k]]));
    const c = courseOf(S.rounds[date]), t = c && teesFor(c, S.members[pid]?.gender||'M').find(x => x.key === F.tee);
    const cur = suOf(date).players[pid];
    const v = { pid, tee:F.tee||'', teeRole:t?.role||'default', games, at:cur?.at || now(), by:shortName(S.me)||'' };
    try{ await setDoc(doc(fs, `signups/${date}/players/${pid}`), v, { merge:true }); if (isLead() && pid !== S.prof?.pid) logChange(`signups/${date}/players/${pid}`, cur || null, v);
      S.edit.games = null; say('suMsg', 'Saved.'); location.hash = '#round/'+date; }
    catch(err){ say('suMsg', err?.code === 'permission-denied' ? 'Sign-up is closed for this round. Ask a leader to add you.' : noWrite); }
  }
  if (f.id === 'gForm2'){
    const idx = num(F.index); if (idx == null || isNaN(idx)){ say('gMsg2','Enter the guest’s Handicap Index.'); return; }
    const games = Object.fromEntries(GAMES.map(x => [x.k, !x.members && !!F['gg_'+x.k]]));
    const tee = F.tee, gender = tee.endsWith('-f') ? 'F' : F.gender;
    try{ await addDoc(collection(fs, `signups/${f.dataset.date}/guests`), { host:f.dataset.host, first:F.first.trim(), last:F.last.trim(), ghin:F.ghin.trim(), index:idx, gender, tee, games, at:now(), by:shortName(S.me)||'' });
      S.edit.addGuest = false; blurRender(); }
    catch(err){ say('gMsg2', err?.code === 'permission-denied' ? 'Sign-up is closed. Ask a leader to add your guest.' : noWrite); }
  }
  if (f.id === 'rForm'){
    const date = f.dataset.date || F.date; if (!date){ say('rMsg','Pick a date.'); return; }
    if (!f.dataset.date && S.rounds[date]){ say('rMsg','There’s already a round that day.'); return; }
    const c = S.courses[F.courseKey];
    const v = { date, courseKey:F.courseKey, courseName:c?.name||'', firstTee:F.firstTee, groups:+F.groups||6, interval:+F.interval||8, greenFee:num(F.greenFee), notes:F.notes.trim(), deadlineMs:defaultDeadline(date), payByMs:defaultPayBy(date), status:S.rounds[date]?.status || 'open' };
    try{ await save('rounds/'+date, v); location.hash = '#round/'+date; }catch(err){ say('rMsg', noWrite); }
  }
});

/* ---- history import (quotas, standings, recent results from the old app) ---- */
let HIMP = null;
document.addEventListener('change', async e => {
  if (e.target.id !== 'histFile') return;
  try{ const d = JSON.parse(await e.target.files[0].text()); if (d.kind !== 'fpg-history') throw new Error('This isn’t an FPG history file.');
    HIMP = d; $('#histPrev').innerHTML = `<p class="small">${d.quotas.length} quotas · ${d.standings.rows.length} standings rows · ${d.potm ? d.potm.winners.length + ' Players of the Month · ' : ''}${d.rounds.length} past rounds (${d.rounds.map(r => fmtDay(r.date,{month:'short',day:'numeric'})).join(', ')})</p><button class="btn" id="impHist">Import history</button>`; }
  catch(err){ say('histMsg', err.message || 'Couldn’t read that file.'); }
});
async function importHistory(){
  if (!HIMP) return; say('histMsg','Importing…');
  try{
    const b = writeBatch(fs), by = shortName(S.me) || 'Ray Elmore', at = now();
    HIMP.quotas.forEach(q => b.set(doc(fs, 'members/'+q.pid), { quota:q.quota, recent:q.recent, by, at }, { merge:true }));
    b.set(doc(fs, 'settings/standings'), clean({ ...HIMP.standings, by, at }));
    if (HIMP.potm) b.set(doc(fs, 'settings/potm'), clean({ ...HIMP.potm, by, at }));
    HIMP.rounds.forEach(r => b.set(doc(fs, 'history/'+r.date), clean({ ...r, by, at })));
    await b.commit(); logChange('history', null, { imported: HIMP.rounds.length });
    say('histMsg', 'History imported.'); $('#histPrev').innerHTML = '';
  }catch(err){ say('histMsg', 'Import failed: ' + (err?.code || err?.message || 'error')); }
}
setInterval(() => { if (S.view === 'home' && !document.hidden) render(); }, 60000);

/* ---------- router + render ---------- */
const TABS = [['home','Home','M3 11l9-8 9 8v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z'],['members','Members','M16 11a4 4 0 1 0-8 0 4 4 0 0 0 8 0zM4 21a8 8 0 0 1 16 0'],['schedule','Schedule','M4 5h16v15H4zM4 9h16M8 3v4M16 3v4'],['me','Me','M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-8 9a8 8 0 0 1 16 0'],['admin','Admin','M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm8-3 2-1-2-4-2 .5-1.5-1.2L16 4h-4l-.5 2.3L10 7.5 8 7 6 11l2 1-.2 1.5L6 15l2 4 2-.5 1.5 1.2.5 2.3h4l.5-2.3 1.5-1.2 2 .5 2-4-2-1.5z']];
const TAB_OF = { member:'members', course:'home', courses:'home', tees:'home', round:'schedule', signup:'schedule', manage:'schedule', pairings:'schedule', roundedit:'schedule', past:'schedule', payments:'admin', gc:'admin', import:'admin', history:'admin' };
function route(){ const h = location.hash.slice(1) || 'home'; const [v, ...rest] = h.split('/'); S.view = V[v] ? v : 'home'; S.arg = decodeURIComponent(rest.join('/')); }
window.addEventListener('hashchange', () => { route(); S.notes = {}; S.edit.courseForm = false; S.edit.cTees = null; S.edit.tee = null; if (S.view !== 'history') S.audit = null; S.edit.games = null; S.edit.addGuest = false; S.edit.pair = null; render(); window.scrollTo(0,0); });
let rendering = false;
function render(){
  if (!S.user || rendering) return;
  const a = document.activeElement, keep = a && a.id === 'mq' ? { id:'mq', pos:a.selectionStart } : null;
  if (a && a.closest && a.closest('form') && a.tagName !== 'BUTTON' && !keep) return;   // don't redraw under someone typing in a form
  rendering = true;
  $('#view').innerHTML = V[S.view](S.arg);
  const cur = TAB_OF[S.view] || S.view;
  $('#tabs').innerHTML = `<div class="in">${TABS.filter(t => t[0] !== 'admin' || isLead()).map(([k,l,d]) => `<a href="#${k}"${cur===k?' aria-current="page"':''}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>${l}</a>`).join('')}</div>`;
  $('#tabs .in').style.gridTemplateColumns = `repeat(${isLead()?5:4},1fr)`;
  if (keep){ const el = document.getElementById('mq'); el.focus(); el.setSelectionRange(keep.pos, keep.pos); }
  rendering = false;
}
route();

/* ---------- actions ---------- */
const num = v => v === '' || v == null ? null : +String(v).replace(/[^\d.\-]/g,'');
const list18 = s => String(s||'').split(/[\s,]+/).filter(Boolean).map(Number);
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');

document.addEventListener('input', e => { if (e.target.id === 'mq'){ S.edit.mq = e.target.value; render(); } });

document.addEventListener('submit', async e => {
  const f = e.target; if (!f.id) return; e.preventDefault();
  const F = Object.fromEntries(new FormData(f));
  if (f.id === 'mForm'){
    let pid = f.dataset.pid;
    if (!F.first.trim() || !F.last.trim()){ say('mMsg','First and last name are required.'); return; }
    if (pid === 'new'){ pid = slug(F.first+' '+F.last); if (S.members[pid]){ say('mMsg','A member with that name already exists.'); return; } }
    const idx = num(F.index);
    if (idx != null && (isNaN(idx) || idx < -10 || idx > 54)){ say('mMsg','Handicap Index should be between +10 and 54.'); return; }
    const mem = { first:F.first.trim(), last:F.last.trim(), nick:F.nick.trim(), index:idx, ghin:F.ghin.trim(), gender:F.gender, teePref:F.teePref, active:F.active === '1' };
    const pv = { email:F.email.trim().toLowerCase(), phone:F.phone.trim(), payMethod:F.payMethod, payHandle:F.payHandle.trim() };
    if (/^\d{8,}$/.test(pv.payHandle.replace(/\D/g,'')) && pv.payHandle.replace(/\D/g,'').length > 11){ say('mMsg','That looks like an account number. Enter a Zelle phone or email, or a $cashtag, only.'); return; }
    say('mMsg','Saving…');
    try{ await save('members/'+pid, mem); await save('private/'+pid, pv); S.notes.m = 'Saved.'; if (f.dataset.pid === 'new') location.hash = '#member/'+pid; else say('mMsg','Saved.'); }
    catch(err){ say('mMsg', noWrite); }
  }
  if (f.id === 'meTee'){ try{ await setDoc(doc(fs,'members/'+S.prof.pid), { teePref:F.teePref, at:now() }, { merge:true }); say('meTeeMsg','Saved.'); }catch(err){ say('meTeeMsg', noWrite); } }
  if (f.id === 'mePay'){
    const h = F.payHandle.trim();
    if (h.replace(/\D/g,'').length > 11){ say('mePayMsg','That looks like an account number. Enter your Zelle phone or email, or your $cashtag, only.'); return; }
    try{ await setDoc(doc(fs,'private/'+S.prof.pid), { payMethod:F.payMethod, payHandle:h, at:now() }, { merge:true }); say('mePayMsg','Saved.'); }catch(err){ say('mePayMsg', noWrite); }
  }
  if (f.id === 'gcForm'){
    if (!F.date){ say('gcMsg','Add the round to the schedule first.'); return; }
    const label = `${fmtDay(F.date)} · ${S.rounds[F.date]?.courseName||''}`;
    if (!await ask(`Make ${shortName(S.members[F.pid])} Game Coordinator for ${label}? They’ll see leader tools and payment handles until it ends.`)) return;
    try{ await save('settings/gc', { pid:F.pid, date:F.date, label }); say('gcMsg','Done.'); }catch(err){ say('gcMsg', noWrite); }
  }
  if (f.id === 'cForm'){
    const key0 = f.dataset.key, name = F.name.trim(); if (!name){ say('cMsg','Course name is required.'); return; }
    const tees = []; const bad = [];
    S.edit.cTees.forEach((_, i) => {
      const t = { name:(F[`t${i}name`]||'').trim(), gender:F[`t${i}gender`], role:F[`t${i}role`], yards:num(F[`t${i}yards`]), rating:num(F[`t${i}rating`]), slope:num(F[`t${i}slope`]), par:num(F[`t${i}par`]), pars:list18(F[`t${i}pars`]), hcp:list18(F[`t${i}hcp`]) };
      if (!t.name) return;
      t.key = slug(t.name)+'-'+t.gender.toLowerCase();
      if (!(t.rating > 50 && t.rating < 85) || !(t.slope >= 55 && t.slope <= 155) || !(t.par >= 60 && t.par <= 80)) bad.push(`${t.name}: check rating, slope and par`);
      if (t.pars.length && (t.pars.length !== 18 || t.pars.reduce((a,b)=>a+b,0) !== t.par)) bad.push(`${t.name}: the 18 hole pars must add up to ${t.par}`);
      if (t.hcp.length && (t.hcp.length !== 18 || [...t.hcp].sort((a,b)=>a-b).join() !== Array.from({length:18},(_,j)=>j+1).join())) bad.push(`${t.name}: hole difficulty must use each number 1–18 once`);
      tees.push(t);
    });
    if (!tees.length) bad.push('Add at least one tee.');
    if (bad.length){ say('cMsg', bad.join('. ')+'.'); return; }
    const key = key0 || slug(name);
    if (!key0 && S.courses[key]){ say('cMsg','A course with that name already exists.'); return; }
    try{ await save('courses/'+key, { name, regular:F.regular === '1', ghinCourseId:num(F.ghinCourseId), tees, source:'Entered by '+(shortName(S.me)||'a leader') });
      S.edit.cTees = null; S.edit.courseForm = false; location.hash = '#course/'+key; render(); }
    catch(err){ say('cMsg', noWrite); }
  }
});

function grabTees(){
  const f = $('#cForm'); if (!f) return; const F = Object.fromEntries(new FormData(f));
  S.edit.cTees = S.edit.cTees.map((t,i) => ({ ...t, name:F[`t${i}name`], gender:F[`t${i}gender`], role:F[`t${i}role`], yards:F[`t${i}yards`], rating:F[`t${i}rating`], slope:F[`t${i}slope`], par:F[`t${i}par`], pars:list18(F[`t${i}pars`]), hcp:list18(F[`t${i}hcp`]) }));
}
const blurRender = () => { document.activeElement?.blur?.(); render(); };

document.addEventListener('click', async e => {
  const b = e.target.closest('button, .teepick'); if (!b) return;
  if (b.classList.contains('teepick')){ S.edit.tee = b.dataset.tee; render(); return; }
  if (b.classList.contains('copy')){ try{ await navigator.clipboard.writeText(b.dataset.copy); say('copyMsg', `Copied ${b.dataset.copy}`); }catch(_){ say('copyMsg', b.dataset.copy); } return; }
  switch (b.id){
    case 'signOut': await signOut(auth); return;
    case 'pwReset': try{ await sendReset(S.user.email); say('accMsg', `Sent to ${S.user.email}. Check spam too.`); }catch(err){ say('accMsg','Could not send. Try again later.'); } return;
    case 'histReload': S.audit = null; render(); return;
    case 'cEdit': S.edit.courseKey = b.dataset.key; S.edit.courseForm = true; S.edit.cTees = null; render(); return;
    case 'cAddTee': grabTees(); S.edit.cTees.push({ name:'', gender:'M', role:'alternate', pars:[], hcp:[] }); blurRender(); return;
    case 'cDel': if (await ask('Remove this course?')){ try{ await remove('courses/'+b.dataset.key); location.hash = '#courses'; }catch(err){ say('cMsg', noWrite); } } return;
    case 'gcOff': if (await ask('Remove the Game Coordinator now?')){ try{ await remove('settings/gc'); }catch(err){ alert(noWrite); } } return;
    case 'impCourses': return importCourses();
    case 'impGo': return importMembers();
    case 'luReset': try{ await sendReset(b.dataset.email); say('luMsg', `Password email sent to ${b.dataset.email}.`); }catch(err){ say('luMsg', `Could not send: ${err?.code||'error'}`); } return;
    case 'luSave': {
      const u = S.users[b.dataset.uid], r = $('#luRole').value;
      if (u.uid === S.user.uid && r !== 'admin' && !await ask('Remove your own administrator access?')) return;
      try{ const nd = { role:r, pid:u.pid, email:u.email, name:u.name||'' }; await save('users/'+u.uid, nd); say('luMsg','Role updated.'); }catch(err){ say('luMsg', noWrite); }
      return; }
    case 'luCreate': return createLogin(b);
  }
  if (b.dataset.rmtee != null){ grabTees(); S.edit.cTees.splice(+b.dataset.rmtee, 1); blurRender(); }
});

async function createLogin(b){
  const email = ($('#luEmail').value||'').trim().toLowerCase(), r = $('#luRole').value, pid = b.dataset.pid, m = S.members[pid];
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){ say('luMsg','Enter a valid email.'); return; }
  if (Object.values(S.users).some(u => u.email === email)){ say('luMsg','That email is already linked to a member.'); return; }
  b.disabled = true; say('luMsg','Creating login…'); let step = 'create';
  const note = t => { S.notes.lu = t; say('luMsg', t); };
  try{
    const pw = Array.from(crypto.getRandomValues(new Uint8Array(18)), x => ('0'+x.toString(16)).slice(-2)).join('') + 'Aa1!';
    const c = await createUserWithEmailAndPassword(auth2, email, pw); const uid = c.user.uid; try{ await signOut(auth2); }catch(_){}
    step = 'profile'; await save('users/'+uid, { role:r, pid, email, name:shortName(m) });
    step = 'email'; try{ await sendReset(email); }catch(e1){ await new Promise(res => setTimeout(res, 2000)); await sendReset(email); }
    note(`Done. ${email} was emailed a link to set a password (tell them to check spam).`);
  }catch(err){
    b.disabled = false; const code = err?.code || err?.message || 'error';
    if (step === 'create') note(code === 'auth/email-already-in-use' ? 'That email already has a login. Remove it in Firebase → Authentication → Users, then try again.' : `Step 1 of 3 (create login) failed: ${code}`);
    else if (step === 'profile') note(`The login was created, but linking it to ${shortName(m)} failed: ${code}.`);
    else note(`The login was created and linked, but the email didn’t send: ${code}. Tap “Resend password email”.`);
  }
}

async function importCourses(){
  say('impCMsg','Loading…');
  try{
    const list = await fetch('courses.json', { cache:'no-store' }).then(r => r.json());
    const batch = writeBatch(fs);
    list.forEach(c => { const { key, ...rest } = c; batch.set(doc(fs, 'courses/'+key), clean({ ...rest, by:shortName(S.me)||'Ray Elmore', at:now() })); });
    await batch.commit();
    logChange('courses', null, { loaded: list.map(c => c.name).join(', ') });
    say('impCMsg', `Loaded ${list.length} courses, ${list.reduce((a,c) => a + c.tees.length, 0)} tees.`);
  }catch(err){ say('impCMsg', 'Couldn’t load: ' + (err?.code || err?.message || 'error')); }
}
let IMP = null;
document.addEventListener('change', async e => {
  if (e.target.id !== 'impFile') return;
  const file = e.target.files[0]; if (!file) return;
  try{
    const data = JSON.parse(await file.text());
    if (data.kind !== 'fpg-members' || !Array.isArray(data.members)) throw new Error('This isn’t an FPG member import file.');
    IMP = data.members;
    const isNew = m => !S.members[m.pid];
    $('#impPrev').innerHTML = `<div class="tablewrap" style="margin:10px 0"><table><thead><tr><th>Member</th><th></th><th class="num">Index</th><th>Tees</th><th>Paid by</th></tr></thead><tbody>${IMP.map(m => `<tr><td>${esc(m.first+' '+m.last)}</td><td class="small">${isNew(m)?'<span class="pill good">New</span>':'<span class="pill neutral">Update</span>'}</td><td class="num">${fmtIdx(m.index)}</td><td>${m.gender==='F'?'Women':'Men'}</td><td class="small">${m.private?.payHandle ? esc(m.private.payMethod) : '<span class="down">none</span>'}</td></tr>`).join('')}</tbody></table></div>
      <p class="small">Check the <b>Tees</b> column: it decides whether each person plays men’s or women’s tees.</p>
      <button class="btn" id="impGo">Import ${IMP.length} members</button>`;
  }catch(err){ say('impMMsg', err.message || 'Couldn’t read that file.'); }
});
async function importMembers(){
  if (!IMP) return;
  say('impMMsg','Importing…');
  try{
    const batch = writeBatch(fs), by = shortName(S.me) || 'Ray Elmore', at = now();
    IMP.forEach(m => {
      const { pid, private: pv, role: _r, ...mem } = m;
      batch.set(doc(fs, 'members/'+pid), clean({ ...mem, by, at }), { merge:true });
      batch.set(doc(fs, 'private/'+pid), clean({ ...(pv||{}), by, at }), { merge:true });
    });
    await batch.commit();
    logChange('members', null, { imported: IMP.length });
    // link my own login to my member record if it isn't yet
    say('impMMsg', `Imported ${IMP.length} members. Next: open each leader’s page (Kelleye, Bridgette) and create their logins.`);
    $('#impPrev').innerHTML = '';
  }catch(err){ say('impMMsg', 'Import failed: ' + (err?.code || err?.message || 'error')); }
}
