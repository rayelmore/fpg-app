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

V.home = () => {
  const m = S.me, reg = sortedCourses().filter(c => c.regular);
  const teeRows = reg.map(c => { const t = myTee(c, m); const n = t ? strokes(m?.index, t) : null;
    return `<tr><td class="wrap"><a href="#course/${esc(c.key)}">${esc(c.name)}</a></td><td>${t ? `<span class="teechip t-${esc(t.name.toLowerCase())}">${esc(t.name)}</span><div class="small muted">${t.yards.toLocaleString()} yd</div>` : '—'}</td><td class="num">${n ?? '—'}</td></tr>`; }).join('');
  return `<div class="hero"><div class="inner"><div class="logo"><img src="fpg-logo.jpg" alt="FPG shield"></div>
      <div class="htxt"><h1>Florida Players Group</h1><div class="tag">${MOTTO}</div><div class="welcome">Welcome back, ${esc(callName(m) || S.prof?.name || '')}!</div></div></div></div>
    <main>
      ${!m ? `<div class="banner">Your login isn’t linked to a member record yet. ${isAdmin() ? 'Load the member list under Admin → Import data.' : 'Ask Ray to finish setting up the member list.'}</div>` : ''}
      ${isGC() ? `<div class="banner good">You’re the Game Coordinator for ${esc(S.gc.label || 'this round')}. You can see payment handles until the round is finalized.</div>` : ''}
      ${card('Your tees', reg.length ? `<p class="small muted" style="margin-top:-6px">The tee you play at each FPG course, and your strokes there with a ${fmtIdx(m?.index)} Handicap Index (max 18).</p>
        <div class="tablewrap"><table><thead><tr><th>Course</th><th>Your tee</th><th class="num">Strokes</th></tr></thead><tbody>${teeRows}</tbody></table></div>
        <div class="small muted" style="margin-top:8px">Playing ${m?.teePref === 'alternate' ? 'alternate' : 'default'} tees. Change it under <a href="#me">Me</a>.</div>` : '<p class="muted">Courses haven’t been loaded yet.</p>')}
      ${card('Coming soon', `<p class="muted" style="margin:0">Round sign-up, pairings, live scoring, the six games and payouts arrive in the next phases.</p>`)}
    </main>`;
};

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
    ${isLeaderRole() ? tile('#courses','Courses','Tees and ratings') : ''}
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
      <label>Round (for example “Dec 19 · The River Club”)<input type="text" name="label" required></label>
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
      <div id="impPrev"></div><span class="small" id="impMMsg" role="status"></span></section></main>`;
};

V.history = () => {
  if (!isAdmin()) return `<main><p class="muted">Administrator only.</p></main>`;
  if (!S.hist){ S.hist = 'loading';
    getDocs(query(collection(fs, 'auditlog'), orderBy('at','desc'), limit(100))).then(s => { S.hist = s.docs.map(d => d.data()); render(); }, e => { S.hist = { err: e.code }; render(); }); }
  const H = Array.isArray(S.hist) ? S.hist : [];
  return `<main>${back('#admin','Admin')}<div class="pagehead"><h1>Change history</h1><button class="btn ghost" id="histReload">Refresh</button></div>
    ${S.hist === 'loading' ? '<p class="muted">Loading…</p>' : S.hist?.err ? `<p class="muted">Couldn’t load (${esc(S.hist.err)}).</p>` : ''}
    <section class="card list" style="padding:6px 18px">${H.map(h => `<div class="li" style="grid-template-columns:1fr"><div><b>${esc(h.name||h.email)}</b> · ${esc(h.action)} <span class="muted">${esc(h.path)}</span></div>
      <div class="small muted">${esc(new Date(h.at).toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}))}</div>
      ${(h.changes||[]).slice(0,6).map(c => `<div class="small">${esc(c.f)}: ${esc(c.from ?? '—')} → ${esc(c.to ?? '—')}</div>`).join('')}</div>`).join('') || (Array.isArray(S.hist) ? '<p class="muted">No changes yet.</p>' : '')}</section></main>`;
};

/* ---------- router + render ---------- */
const TABS = [['home','Home','M3 11l9-8 9 8v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z'],['members','Members','M16 11a4 4 0 1 0-8 0 4 4 0 0 0 8 0zM4 21a8 8 0 0 1 16 0'],['courses','Courses','M6 21V3l12 5-12 5'],['me','Me','M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-8 9a8 8 0 0 1 16 0'],['admin','Admin','M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm8-3 2-1-2-4-2 .5-1.5-1.2L16 4h-4l-.5 2.3L10 7.5 8 7 6 11l2 1-.2 1.5L6 15l2 4 2-.5 1.5 1.2.5 2.3h4l.5-2.3 1.5-1.2 2 .5 2-4-2-1.5z']];
const TAB_OF = { member:'members', course:'courses', payments:'admin', gc:'admin', import:'admin', history:'admin' };
function route(){ const h = location.hash.slice(1) || 'home'; const [v, ...rest] = h.split('/'); S.view = V[v] ? v : 'home'; S.arg = decodeURIComponent(rest.join('/')); }
window.addEventListener('hashchange', () => { route(); S.notes = {}; S.edit.courseForm = false; S.edit.cTees = null; S.edit.tee = null; if (S.view !== 'history') S.hist = null; render(); window.scrollTo(0,0); });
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
    if (!await ask(`Make ${shortName(S.members[F.pid])} Game Coordinator for ${F.label}? They’ll see leader tools and payment handles until it ends.`)) return;
    try{ await save('settings/gc', { pid:F.pid, label:F.label.trim() }); say('gcMsg','Done.'); }catch(err){ say('gcMsg', noWrite); }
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
    case 'histReload': S.hist = null; render(); return;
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
