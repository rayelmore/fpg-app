/* ============================================================
   FPG App — Florida Players Group
   Sign-in, members, courses, sign-up, pairings, scoring, games, payouts
   ============================================================ */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, clearIndexedDbPersistence, terminate, collection, doc, onSnapshot, setDoc, deleteDoc, getDoc, getDocs, getDocFromCache, addDoc, query, orderBy, limit, writeBatch, increment } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut, sendPasswordResetEmail, createUserWithEmailAndPassword, sendEmailVerification } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { autoPair, checkPairs, cleanRules, matchRules } from './pairing.js?v=202612311100';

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
// Offline cache on the phone: reopening the app only downloads what changed, and scores entered with no signal
// are kept on the phone and sent when signal returns. Browsers without storage (private mode) fall back to memory.
let fs;
try{ fs = initializeFirestore(app, { ignoreUndefinedProperties: true, localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) }); }
catch(e){ fs = initializeFirestore(app, { ignoreUndefinedProperties: true }); }
const auth = getAuth(app);
// Sign out: also wipe this phone's saved copy of the club's data
async function signOutAndWipe(){ try{ await signOut(auth); }catch(e){}
  try{ await terminate(fs); await clearIndexedDbPersistence(fs); }catch(e){}
  location.hash = '#home'; location.reload(); }
// second instance so a leader can create someone else's login without being signed out
const auth2 = getAuth(initializeApp(firebaseConfig, 'invite'));

/* ---------- helpers ---------- */
// A save to the server, allowing for no signal. Resolves 'sent' once the server has it, or 'queued' if it's
// still on its way after a few seconds (kept on the phone). If the server later refuses it, a notice says so.
function queued(p, what = 'A save'){
  p.catch(err => toast(`${what} was refused by the server${err?.code === 'permission-denied' ? (/^Hole|card|Closest/.test(what) ? ' (no permission, e.g. someone else is scoring this group now)' : ' (no permission)') : ''}. Check it and try again.`, true));
  return Promise.race([p.then(() => 'sent'), new Promise(r => setTimeout(() => r('queued'), navigator.onLine ? 4000 : 300))]);
}
function toast(msg, bad){ const t = document.createElement('div'); t.className = 'toast' + (bad ? ' bad' : ''); t.setAttribute('role', 'alert'); t.textContent = msg; document.body.appendChild(t); setTimeout(() => t.remove(), bad ? 12000 : 4000); }
const offlineNote = 'Saved on this phone. It will send when you have signal.';
function netBanner(){ let b = document.getElementById('offBar');
  if (navigator.onLine){ if (b) b.remove(); return; }
  if (!b){ b = document.createElement('div'); b.id = 'offBar'; b.setAttribute('role', 'status'); b.textContent = 'No signal. Scores you enter are kept on this phone and sent when signal comes back.'; document.body.appendChild(b); } }
addEventListener('online', () => { netBanner(); toast('Back online. Sending anything saved on this phone.'); });
addEventListener('offline', netBanner);
setTimeout(netBanner, 500);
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
// Leader powers on one round: leaders on every round, the Game Coordinator only on the round they were assigned
const leadOn = date => isLeaderRole() || (isGC() && S.gc?.date === date);
const roleName = r => ({admin:'Administrator', leader:'Leader', member:'Member', disabled:'Disabled'}[r] || r);

/* ---------- golf math ---------- */
// Strokes for a round: Index × Slope/113 + (Rating − Par), rounded, never more than 18 (one per hole) and never below 0
// A tee's numbers for a man or a woman. Each tee is stored for one gender; `other` holds GHIN's rating for the other gender
// (for example, men playing a women's tee). No rating for that gender → null, so the app never borrows the wrong one.
function rateFor(tee, gender){
  if (!tee) return null;
  if (!gender || (tee.gender || 'M') === gender) return tee;
  const o = tee.other;
  if (o && o.gender === gender && o.rating && o.slope)
    return { ...tee, gender, rating:o.rating, slope:o.slope, par:o.par || tee.par, pars:o.pars?.length ? o.pars : tee.pars, hcp:o.hcp?.length ? o.hcp : tee.hcp, crossRated:true };
  return null;
}
const otherG = g => g === 'F' ? 'M' : 'F';
function strokes(index, tee, gender){
  tee = rateFor(tee, gender);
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
  else if (t.id === 'gOut'){ await signOutAndWipe(); }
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
  SEEN = { uid:user.uid, pid:prof.pid, email:user.email || '', name:prof.name || '' }; setTimeout(markSeen, 1500);
  const sub = (q, fn) => unsubs.push(onSnapshot(q, fn, e => console.warn(e.code)));
  sub(collection(fs, 'members'), s => { S.members = {}; s.docs.forEach(d => S.members[d.id] = { pid:d.id, ...d.data() }); S.me = S.members[prof.pid] || null; render(); });
  sub(collection(fs, 'courses'), s => { S.courses = {}; s.docs.forEach(d => S.courses[d.id] = { key:d.id, ...d.data() }); render(); });
  sub(collection(fs, 'rounds'), s => { S.rounds = {}; s.docs.forEach(d => S.rounds[d.id] = { date:d.id, ...d.data() }); render(); });
  sub(collection(fs, 'history'), s => { S.hist = {}; s.docs.forEach(d => S.hist[d.id] = { date:d.id, ...d.data() }); render(); });
  sub(doc(fs, 'settings/standings'), s => { S.standings = s.exists() ? s.data() : null; render(); });
  sub(doc(fs, 'settings/potm'), s => { S.potm = s.exists() ? s.data() : null; render(); });
  S.photos = {}; sub(collection(fs, 'photos'), s => { S.photos = {}; s.docs.forEach(d => S.photos[d.id] = d.data()); render(); });
  sub(collection(fs, 'side'), s => { S.side = {}; s.docs.forEach(d => S.side[d.id] = { id:d.id, ...d.data() }); render(); });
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
  if (!want){ S.priv = S.prof ? { [S.prof.pid]: S.priv[S.prof.pid] } : {}; S.users = {}; S.pairRules = undefined; return; }
  // pairing rules: only leaders' screens load them. undefined = still loading, null = none saved yet
  leaderUnsubs.push(onSnapshot(doc(fs, 'settings/pairing'), s => { S.pairRules = s.exists() ? s.data() : null; S.pairRulesErr = false; render(); }, () => { S.pairRulesErr = true; render(); }));
  leaderUnsubs.push(onSnapshot(collection(fs, 'private'), s => { S.priv = {}; s.docs.forEach(d => S.priv[d.id] = d.data()); render(); }, () => {}));
  leaderUnsubs.push(onSnapshot(collection(fs, 'users'), s => { S.users = {}; s.docs.forEach(d => S.users[d.id] = { uid:d.id, ...d.data() }); render(); }, () => {}));
}
onAuthStateChanged(auth, start);

/* ---------- views ---------- */
const V = {};
const card = (title, body, cls='') => `<section class="card ${cls}">${title ? `<h2>${title}</h2>` : ''}${body}</section>`;
const back = (to='#home', label='Back') => `<a class="small" href="${to}">‹ ${label}</a>`;
// Profile photo (or initials when there isn't one)
const av = (m, big) => { const ph = m && S.photos?.[m.pid]?.img;
  return `<div class="av${big ? ' big' : ' sm'}" aria-hidden="true">${ph ? `<img src="${ph}" alt="">` : esc(m ? initials(m) : 'G')}</div>`; };
// Photo controls: the member themselves, or a leader for anyone
const photoCtl = pid => (S.prof?.pid === pid || isLeaderRole()) ? `<div class="row" style="margin-top:10px;gap:8px">
    <label class="btn ghost" style="cursor:pointer">${S.photos?.[pid]?.img ? 'Change photo' : 'Add a photo'}<input type="file" accept="image/*" class="photoIn" data-pid="${esc(pid)}" hidden></label>
    ${S.photos?.[pid]?.img ? `<button class="btn ghost danger" data-photodel="${esc(pid)}">Remove photo</button>` : ''}<span class="small" id="phMsg-${esc(pid)}" role="status"></span></div>` : '';
// Shrink a picture on the phone before saving: square crop, 320 × 320 JPEG (about 20–40 KB)
async function shrinkPhoto(file){
  let src; try{ src = await createImageBitmap(file, { imageOrientation:'from-image' }); }
  catch(e){ src = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = URL.createObjectURL(file); }); }
  const w = src.width, h = src.height, side = Math.min(w, h), N = 320, c = document.createElement('canvas'); c.width = c.height = N;
  const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(src, (w - side) / 2, (h - side) / 2, side, side, 0, 0, N, N);
  let q = .82, out = c.toDataURL('image/jpeg', q); while (out.length > 90000 && q > .4){ q -= .1; out = c.toDataURL('image/jpeg', q); }
  return out;
}
document.addEventListener('change', async e => {
  const t = e.target; if (!t.classList?.contains('photoIn') || !t.files?.[0]) return;
  const pid = t.dataset.pid, msg = m => { const el = document.getElementById('phMsg-' + pid); if (el) el.textContent = m; };
  msg('Saving…');
  try{ const img = await shrinkPhoto(t.files[0]); const st = await queued(setDoc(doc(fs, 'photos/' + pid), { img, by:shortName(S.me)||'', at:now() }), 'The photo');
    msg(st === 'queued' ? 'Saved on this phone. It will send when you have signal.' : 'Photo saved.'); }
  catch(err){ msg(err?.code === 'permission-denied' ? 'The database rules for photos aren’t published yet. Ray: publish the latest firestore.rules in Firebase, then try again.' : 'Couldn’t use that picture. Try a different one.'); }
});
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-photodel]'); if (!b) return;
  if (!await ask('Remove this profile photo?')) return;
  try{ await deleteDoc(doc(fs, 'photos/' + b.dataset.photodel)); }catch(err){ alert(noWrite); }
});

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
    return `<main>${back('#members','Members')}<section class="card"><div class="photobox">${av(m, true)}<div><h2 style="margin:0">${esc(fullName(m))}</h2><div class="muted">Handicap Index ${fmtIdx(m.index)}</div></div></div></section></main>`;
  }
  const u = Object.values(S.users).find(x => x.pid === pid);
  return `<main>${back('#members','Members')}
    <section class="card">${isNew ? '<h2>Add member</h2>' : `<div class="photobox">${av(m, true)}<h2 style="margin:0">${esc(fullName(m))}</h2></div>${photoCtl(pid)}`}
    <form class="form" id="mForm" data-pid="${esc(pid)}" style="margin-top:12px">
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
  const myG = S.me?.gender || 'M', rated = sel ? rateFor(sel, myG) : null, shown = rated || sel;
  const n = sel ? strokes(S.me?.index, sel, myG) : null, sh = rated && n ? strokeHoles(n, rated) : [];
  const holes = shown ? shown.pars.map((p,i) => ({ h:i+1, par:p, hcp:shown.hcp[i], st:sh.includes(i+1) })) : [];
  const gw = g => g === 'F' ? 'women' : 'men';
  const nineT = (a) => `<table class="card9"><thead><tr><th>Hole</th>${a.map(x=>`<th>${x.h}</th>`).join('')}</tr></thead><tbody>
    <tr><td>Par</td>${a.map(x=>`<td>${x.par}</td>`).join('')}</tr><tr><td>Hdcp</td>${a.map(x=>`<td>${x.hcp}</td>`).join('')}</tr>
    ${S.me ? `<tr><td>You</td>${a.map(x=>`<td>${x.st?'●':''}</td>`).join('')}</tr>` : ''}</tbody></table>`;
  return `<main>${back('#courses','Courses')}<div class="pagehead"><h1>${esc(c.name)}</h1>${isLeaderRole() ? `<button class="btn ghost" id="cEdit" data-key="${esc(key)}">Edit</button>` : ''}</div>
    <div class="small muted">${c.regular ? 'FPG course' : 'Special course'}${c.ghinCourseId ? ` · GHIN course ${esc(c.ghinCourseId)}` : ''}</div>
    <div class="tablewrap"><table><thead><tr><th>Tee</th><th></th><th class="num">Yards</th><th class="num">Rating</th><th class="num">Slope</th><th class="num">Par</th></tr></thead><tbody>
      ${tees.map(t => `<tr class="${sel && t.key===sel.key ? 'sel' : ''}"><td><button class="linkbtn teepick" data-tee="${esc(t.key)}"><span class="teechip t-${esc(t.name.toLowerCase())}">${esc(t.name)}</span></button></td><td class="small muted">${t.gender==='F'?'Women':'Men'} · ${t.role}${t.other?.rating ? `<div>${gw(t.other.gender)}: ${(+t.other.rating).toFixed(1)} / ${t.other.slope}</div>` : ''}</td><td class="num">${(+t.yards).toLocaleString()}</td><td class="num">${(+t.rating).toFixed(1)}</td><td class="num">${t.slope}</td><td class="num">${t.par}</td></tr>`).join('')}
    </tbody></table></div>
    ${sel ? `<section class="card"><h2>${esc(sel.name)} tee · ${sel.gender==='F'?'Women':'Men'}</h2>
      ${S.me && !rated ? `<p class="small down" style="margin-top:-6px">This tee has no ${gw(myG)}’s rating in the app yet, so your strokes can’t be figured from it. A leader can add GHIN’s ${gw(myG)}’s rating and slope under Edit.</p>`
        : S.me ? `<p class="small" style="margin-top:-6px">With your ${fmtIdx(S.me.index)} index you get <b>${n ?? '—'}</b> stroke${n===1?'':'s'} from this tee${rated.crossRated ? ` (${gw(myG)}’s rating ${(+rated.rating).toFixed(1)} / ${rated.slope})` : ''}${n ? ' (● holes)' : ''}.</p>` : ''}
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
        <div class="small muted">Optional: GHIN’s rating for the other gender from this tee (men on a women’s tee, or women on a men’s tee)</div>
        <div class="grid3"><label>Other rating<input type="text" inputmode="decimal" name="t${i}orating" value="${t.other?.rating??''}"></label><label>Other slope<input type="text" inputmode="numeric" name="t${i}oslope" value="${t.other?.slope??''}"></label><label>Other par<input type="text" inputmode="numeric" name="t${i}opar" value="${t.other?.par??''}" placeholder="same"></label></div>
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
    ${m ? `<section class="card"><div class="photobox">${av(m, true)}<div><h2 style="margin:0">${esc(fullName(m))}</h2><div class="muted">Handicap Index ${fmtIdx(m.index)} · ${roleName(role())}${isGC()?' · Game Coordinator':''}</div></div></div>${photoCtl(m.pid)}</section>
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

/* ---- Annual dues: leaders and admins only. Kept in dues/{year}, which members can't read.
   { amount, paid: { pid: { paid, how, by, at } } } ---- */
const duesW = {};
function watchDues(yr){ if (duesW[yr]) return; S.dues = S.dues || {};
  duesW[yr] = onSnapshot(doc(fs, `dues/${yr}`), s => { S.dues[yr] = s.exists() ? s.data() : { amount:50, paid:{} }; render(); }, () => { S.dues[yr] = { amount:50, paid:{}, err:true }; render(); }); }
const duesYear = () => S.edit.duesYr || +todayET().slice(0,4) + (+todayET().slice(5,7) === 12 ? 1 : 0);   // in December, show next year's dues
V.dues = () => {
  if (!isLeaderRole()) return `<main><p class="muted">Leaders only.</p></main>`;
  const yr = duesYear(); watchDues(yr);
  const D = S.dues?.[yr]; if (!D) return `<main>${back('#admin','Admin')}<p class="muted">Loading…</p></main>`;
  const amt = +D.amount || 50, P = D.paid || {}, M = sortedMembers().filter(m => m.active !== false || P[m.pid]?.paid);
  const isPaid = m => !!P[m.pid]?.paid, paid = M.filter(isPaid), owe = M.filter(m => !isPaid(m)), f = S.edit.duesF || 'all';
  const show = f === 'owe' ? owe : f === 'paid' ? paid : M;
  const chip = (k, n) => `<button class="btn ${f === k ? '' : 'ghost'}" data-duesf="${k}" style="padding:8px 12px">${n}</button>`;
  return `<main>${back('#admin','Admin')}<div class="pagehead"><h1>${yr} Dues</h1></div>
    <div class="row" style="gap:6px"><button class="btn ghost" data-duesyr="${yr - 1}" style="padding:8px 12px">‹ ${yr - 1}</button><button class="btn ghost" data-duesyr="${yr + 1}" style="padding:8px 12px">${yr + 1} ›</button></div>
    ${D.err ? `<div class="banner">The dues list couldn’t load. Make sure the updated database rules are published.</div>` : ''}
    <div class="banner${owe.length ? '' : ' good'}" style="margin:10px 0"><b>${paid.length} of ${M.length} paid · ${money(paid.length * amt)} of ${money(M.length * amt)}.</b> ${owe.length ? `${owe.length} still owe ${money(amt)}.` : 'Everybody’s paid up. 🙌'}</div>
    <section class="card"><div class="row" style="justify-content:space-between;align-items:center"><h2 style="margin:0">Members</h2>
      <label class="small" style="display:flex;gap:6px;align-items:center">Dues $<input type="number" id="duesAmt" data-yr="${yr}" value="${amt}" min="0" style="width:72px"></label></div>
      <div class="row" style="gap:6px;margin:8px 0">${chip('all', `All ${M.length}`)}${chip('owe', `Owe ${owe.length}`)}${chip('paid', `Paid ${paid.length}`)}</div>
      <div class="tablewrap"><table class="compact"><thead><tr><th>Paid</th><th>Member</th><th>How</th></tr></thead><tbody>
      ${show.map(m => { const x = P[m.pid] || {}; return `<tr><td><input type="checkbox" class="duesbox" data-yr="${yr}" data-pid="${esc(m.pid)}"${x.paid ? ' checked' : ''} aria-label="Dues paid: ${esc(shortName(m))}" style="width:22px;height:22px"></td>
        <td class="wrap">${esc(shortName(m))}${x.paid && x.by ? `<div class="small muted">ticked by ${esc(x.by)}${x.at ? ' · ' + esc(String(x.at).slice(0,10)) : ''}</div>` : ''}</td>
        <td>${x.paid ? `<select class="dueshow" data-yr="${yr}" data-pid="${esc(m.pid)}" aria-label="How ${esc(shortName(m))} paid">${['Zelle','Cash'].map(h => `<option${(x.how || 'Zelle') === h ? ' selected' : ''}>${h}</option>`).join('')}</select>` : '<span class="small muted">—</span>'}</td></tr>`; }).join('') || '<tr><td colspan="3" class="muted">Nobody here.</td></tr>'}
      </tbody></table></div></section>
    ${owe.length ? `<section class="card"><h2>Nudge the stragglers</h2><p class="small muted" style="margin-top:-6px">A reminder for the WhatsApp group. Edit it before you send.</p>
      <pre id="duesTxt" style="white-space:pre-wrap;font:14px/1.45 Inter, sans-serif;background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:12px">${esc(duesNudge(yr, amt, owe))}</pre>
      <div class="row"><button class="btn gold" id="duesCopy">Copy for WhatsApp</button><span class="small" id="duesMsg" role="status"></span></div></section>` : ''}
    <p class="small muted">Only leaders and admins can see this page. Members never see who has or hasn’t paid.</p></main>`;
};
function duesNudge(yr, amt, owe){
  const lines = ['The tab is open and some of y’all are still on it. 👀', 'Friendly reminder from your favorite fish. 🐟', 'The FPG treasury is looking a little thin. 💸'];
  return `💰 *${yr} FPG Dues*\n\n${lines[yr % lines.length]} Dues are ${money(amt)}. If you’ve already Zelled, thank you and ignore me.\n\nStill waiting on ${owe.length}: ${owe.map(m => callName(m)).join(', ')}\n\nZelle ${money(amt)} to floridaplayersgroup@gmail.com. Don’t make me come find you. 😂\n\nGood Golf, Good Friends, Good Times\nSting Ray 🐟`;
}
document.addEventListener('change', async e => {
  const t = e.target;
  if (t.classList?.contains('duesbox')){ const yr = t.dataset.yr, pid = t.dataset.pid, cur = S.dues?.[yr]?.paid?.[pid] || {};
    const v = t.checked ? { paid:true, how:cur.how || 'Zelle', by:shortName(S.me) || '', at:now() } : { paid:false, by:shortName(S.me) || '', at:now() };
    try{ await setDoc(doc(fs, `dues/${yr}`), { paid:{ [pid]:v } }, { merge:true }); logChange(`dues/${yr}`, { [pid]:!!cur.paid }, { [pid]:t.checked }); }
    catch(err){ t.checked = !t.checked; alert(noWrite); } }
  else if (t.classList?.contains('dueshow')){ try{ await setDoc(doc(fs, `dues/${t.dataset.yr}`), { paid:{ [t.dataset.pid]:{ how:t.value } } }, { merge:true }); }catch(err){ alert(noWrite); } }
  else if (t.id === 'duesAmt'){ const n = Math.max(0, +t.value || 0); try{ await setDoc(doc(fs, `dues/${t.dataset.yr}`), { amount:n }, { merge:true }); logChange(`dues/${t.dataset.yr}`, null, { amount:n }); }catch(err){ alert(noWrite); } }
});
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-duesf],[data-duesyr],#duesCopy'); if (!b) return;
  if (b.dataset.duesf){ S.edit.duesF = b.dataset.duesf; render(); return; }
  if (b.dataset.duesyr){ S.edit.duesYr = +b.dataset.duesyr; render(); return; }
  const txt = document.getElementById('duesTxt')?.textContent || '';
  try{ await navigator.clipboard.writeText(txt); say('duesMsg', 'Copied. Paste it in the FPG WhatsApp.'); }catch(_){ say('duesMsg', 'Couldn’t copy. Press and hold the text to copy it.'); }
});

V.admin = () => {
  if (!isLead()) return `<main><p class="muted">Leaders only.</p></main>`;
  const tile = (href, t, s) => `<a class="tile" href="${href}"><b>${t}</b><span>${s}</span></a>`;
  return `<main><div class="pagehead"><h1>Admin</h1></div><div class="tiles">
    ${isLeaderRole() ? tile('#indexes','Handicap indexes','Update this week’s GHIN indexes') : ''}
    ${isLeaderRole() ? tile('#dues','Annual dues','Who has paid · leaders only') : ''}
    ${tile('#payments','Payment handles','Who gets paid where')}
    ${isAdmin() ? tile('#gc','Game Coordinator','Assign or remove') : ''}
    ${isLeaderRole() ? tile('#members','Members','Add, edit, logins') : ''}
    ${tile('#courses','Courses','Tees and ratings')}
    ${isLeaderRole() ? tile('#roundedit/new','Add a round','Schedule a game day') : ''}
    ${isAdmin() ? tile('#import','Import data','Members and courses') : ''}
    ${isLeaderRole() ? tile('#archive','Season archive','Back up a year, then clear it') : ''}
    ${isAdmin() ? tile('#binvite','Bulk invite','Logins for everyone with no login') : ''}
    ${isAdmin() ? tile('#activity','App activity','Who has opened the app · only you see this') : ''}
    ${isAdmin() ? tile('#history','Change history','Every leader save') : ''}
  </div>
  ${practiceCard()}
  <section class="card"><h2>Leaders</h2>${Object.values(S.users).filter(u => ['admin','leader'].includes(u.role)).map(u => `<div>${esc(shortName(S.members[u.pid]) || u.name || u.email)} · <span class="muted">${roleName(u.role)}</span></div>`).join('') || '<p class="muted">None yet.</p>'}
    ${S.gc?.pid ? `<div style="margin-top:6px">${esc(shortName(S.members[S.gc.pid]))} · <span class="muted">Game Coordinator (${esc(S.gc.label||'')})</span></div>` : ''}</section></main>`;
};

V.indexes = () => {
  if (!isLeaderRole()) return `<main><p class="muted">Leaders only.</p></main>`;
  const M = Object.entries(S.members).filter(([,m]) => m.active !== false).sort((a,b) => (a[1].last||'').localeCompare(b[1].last||''));
  return `<main>${back('#admin','Admin')}<div class="pagehead"><h1>Handicap indexes</h1></div>
    <p class="small">GHIN is the source of truth. Type each member’s current Handicap Index and tap Save. Strokes everywhere update straight away for rounds that haven’t started. Once a player’s first hole is saved, that round keeps the index it started with, so later changes never alter a round in progress or a past result.</p>
    <form id="idxForm" class="form"><div class="tablewrap"><table class="compact"><thead><tr><th>Member</th><th>GHIN #</th><th class="num">Index</th><th>Updated</th></tr></thead><tbody>
    ${M.map(([pid,m]) => `<tr><td class="wrap">${esc(shortName(m))}</td><td class="small">${m.ghin ? esc(m.ghin) : '<span class="muted">—</span>'}</td>
      <td class="num"><input name="${esc(pid)}" type="text" inputmode="decimal" value="${m.index ?? ''}" style="width:70px;text-align:right" aria-label="${esc(shortName(m))} index"></td><td class="small muted">${m.indexAt ? fmtDay(m.indexAt.slice(0,10)) : ''}</td></tr>`).join('')}
    </tbody></table></div><div class="row"><button class="btn" type="submit">Save changes</button><span class="small" id="idxMsg" role="status"></span></div></form></main>`;
};
document.addEventListener('submit', async e => {
  if (e.target.id !== 'idxForm') return; e.preventDefault();
  const f = new FormData(e.target), b = writeBatch(fs), by = shortName(S.me)||'', at = now(); let n = 0, bad = [];
  for (const [pid, raw] of f.entries()){ const m = S.members[pid]; if (!m) continue; const v = String(raw).trim().replace('+','-');
    if (v === '' ) continue; const x = +v; if (isNaN(x) || x < -10 || x > 54){ bad.push(shortName(m)); continue; }
    const val = Math.round(x * 10) / 10; if (val === m.index) continue;
    b.set(doc(fs, 'members/'+pid), { index:val, indexAt:at, by, at }, { merge:true }); logChange('members/'+pid, { index:m.index }, { index:val }); n++; }
  if (bad.length){ say('idxMsg', 'Check: ' + bad.join(', ')); return; }
  try{ await b.commit(); say('idxMsg', n ? `Saved ${n} change${n>1?'s':''}.` : 'No changes.'); }catch(err){ say('idxMsg', noWrite); }
});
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
    <section class="card"><h2>More courses (from the Triple-G app)</h2><p class="small">Adds 20 more Tampa Bay courses for side rounds, copied from the 3G app: one men’s tee each, with par, stroke index, rating and slope. They’re listed as special courses, not on the Saturday list. Courses FPG already has are left alone. Women’s and other tees get added from GHIN later.</p>
      <div class="row"><button class="btn" id="impCourses3g">Add the 20 courses</button><span class="small" id="impC3Msg" role="status"></span></div></section>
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
  { k:'birdie', n:'Birdie Pot',          fee:10, cash:true }   // collected in cash at the course; leaders tick it off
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
const isPractice = d => String(d || '').includes('-practice');
const fmtDay = (date, o = { weekday:'short', month:'short', day:'numeric' }) => new Date(String(date).slice(0,10) + 'T12:00:00').toLocaleDateString('en-US', o);
const fmtWhen = ms => new Date(ms).toLocaleString('en-US', { timeZone:TZ, weekday:'short', hour:'numeric', minute:'2-digit' }).replace(':00','');
const fmtTime = t => { if (!t) return ''; const [h,m] = t.split(':').map(Number); return `${(h % 12) || 12}:${String(m).padStart(2,'0')} ${h < 12 ? 'AM' : 'PM'}`; };
const addMin = (t, n) => { let [h,m] = (t || '09:00').split(':').map(Number); m += n; h += Math.floor(m/60); m %= 60; return `${String(h % 24).padStart(2,'0')}:${String(m).padStart(2,'0')}`; };
const teeTimes = (r, cnt) => { const out = []; if (!r?.firstTee) return out; let [h,m] = r.firstTee.split(':').map(Number);
  for (let i = 0; i < (cnt || r.groups || 6); i++){ out.push(`${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`); m += (r.interval || 8); h += Math.floor(m/60); m %= 60; } return out; };
const roundsSorted = () => Object.values(S.rounds).filter(r => !isPractice(r.date)).sort((a,b) => a.date.localeCompare(b.date));
// done = finalized here, or its results were imported from the old app (those have no `final` flag; a reopened round does)
const roundDone = r => r.status === 'final' || (!!S.hist[r.date] && !S.hist[r.date].final);
const nextRound = () => roundsSorted().find(r => !isPractice(r.date) && r.date >= todayET() && !roundDone(r));
const isOpen = r => r && Date.now() < (r.deadlineMs || defaultDeadline(r.date));
const courseOf = r => S.courses[r?.courseKey] || null;

// live sign-ups and pairings for the rounds being looked at
const watched = {};
function watchRound(date){
  if (!date || watched[date] || date === 'try-practice') return;
  S.su[date] = S.su[date] || { players:{}, guests:{}, wait:{} };
  watched[date] = [
    onSnapshot(collection(fs, `signups/${date}/wait`), s => { S.su[date].wait = {}; s.docs.forEach(d => S.su[date].wait[d.id] = { pid:d.id, ...d.data() }); render(); }, () => {}),
    onSnapshot(collection(fs, `signups/${date}/players`), s => { S.su[date].players = {}; s.docs.forEach(d => S.su[date].players[d.id] = { pid:d.id, ...d.data() }); render(); }, () => {}),
    onSnapshot(collection(fs, `signups/${date}/guests`), s => { S.su[date].guests = {}; s.docs.forEach(d => S.su[date].guests[d.id] = { id:d.id, ...d.data() }); render(); }, () => {}),
    onSnapshot(doc(fs, `pairings/${date}`), s => { S.pair[date] = s.exists() ? s.data() : null; render(); }, () => {})
  ];
}
const suOf = date => { const x = S.su[date] || { players:{}, guests:{} }; if (!x.wait) x.wait = {}; return x; };
// spots: the round's player limit (Max players, or 4 per tee time); members and guests both take a spot
const capOf = r => +r?.maxPlayers || (r?.groups || 6) * 4;
const countIn = date => { const su = suOf(date); return Object.keys(su.players).length + Object.keys(su.guests).length; };
const spotsLeft = r => capOf(r) - countIn(r.date);
const waitList = date => Object.values(suOf(date).wait).sort((a,b) => String(a.at).localeCompare(String(b.at)));
const waitPos = (date, pid) => waitList(date).findIndex(w => w.pid === pid) + 1;   // 0 = not on the list
const myTurn = (r, pid) => { const n = waitPos(r.date, pid); return n > 0 && n <= spotsLeft(r); };   // a spot is open for them
function spotsLine(r, light){
  const cap = capOf(r), n = countIn(r.date), left = cap - n, w = waitList(r.date).length, pct = Math.min(100, Math.round(n / cap * 100));
  const col = light ? 'rgba(255,255,255,.9)' : 'var(--muted)', track = light ? 'rgba(255,255,255,.25)' : '#e3e6dd', fill = left > 0 ? (light ? '#C9A84C' : 'var(--green)') : '#b3261e';
  return `<div class="spots" style="margin-top:10px"><div style="height:8px;border-radius:4px;background:${track};overflow:hidden"><div style="height:100%;width:${pct}%;background:${fill}"></div></div>
    <div class="small" style="margin-top:4px;color:${col}">${left > 0 ? `<b>${left} spot${left === 1 ? '' : 's'} open</b>` : '<b>Full</b>'}${w ? ` · ${w} on the waiting list` : ''}</div></div>`;
}
const nameOf = id => { const m = S.members[id]; if (m) return callName(m) === m.first ? shortName(m) : `${m.first} ‘${m.nick}’ ${m.last}`; const g = Object.values(S.su).map(x => x.guests[id]).find(Boolean); return g ? `${g.first} ${g.last} (guest)` : id; };
const shortOf = id => { const m = S.members[id]; if (m) return m.nick || `${m.first} ${(m.last||'')[0]||''}.`; const g = Object.values(S.su).map(x => x.guests[id]).find(Boolean); return g ? `${g.first} ${(g.last||'')[0]||''}. (G)` : id; };
// who's in, with their tee and strokes for that round
function lineup(r){
  const su = suOf(r.date), c = courseOf(r), out = [];
  const LC = (S.live && S.live[r.date]?.cards) || {}, idxOf = (id, cur) => LC[id]?.idx ?? cur;   // index is frozen on the card at the first saved hole
  Object.values(su.players).forEach(p => { const m = S.members[p.pid] || {}; const t = c ? (teesFor(c, m.gender||'M').find(x => x.key === p.tee) || myTee(c, { ...m, teePref:p.teeRole })) : null;
    out.push({ id:p.pid, guest:false, name:nameOf(p.pid), tee:t, index:idxOf(p.pid, m.index), strokes:strokes(idxOf(p.pid, m.index), t, m.gender||'M'), games:p.games||{}, paid:!!p.paid, cashPaid:!!p.cashPaid, at:p.at, host:null }); });
  Object.values(su.guests).forEach(g => { const gg = g.gender||'M', t0 = c ? (c.tees||[]).find(x => x.key === g.tee) || teesFor(c, gg)[0] : null, t = rateFor(t0, gg) || t0;   // a guest may play any tee, rated for the guest's own gender
    out.push({ id:g.id, guest:true, name:`${g.first} ${g.last}`, tee:t, index:idxOf(g.id, g.index), strokes:strokes(idxOf(g.id, g.index), t0, gg), games:g.games||{}, paid:!!g.paid, cashPaid:!!g.cashPaid, at:g.at, host:g.host }); });
  return out.sort((a,b) => (a.at||'').localeCompare(b.at||''));
}
const avatarRow = ids => `<div class="avatars">${ids.map(id => { const m = S.members[id]; return `<div class="avwrap">${av(m)}<span>${esc(shortOf(id))}</span></div>`; }).join('')}</div>`;

/* ---- Home: cards with the critical information ---- */
V.home = () => {
  const m = S.me, r = nextRound();
  if (r) watchRound(r.date);
  const hero = `<div class="hero"><div class="inner"><div class="logo"><img src="fpg-logo.jpg" alt="FPG shield"></div>
    <div class="htxt"><h1>Florida Players Group</h1><div class="tag">${MOTTO}</div><div class="welcome">Welcome back, ${esc(callName(m) || S.prof?.name || '')}!</div></div></div></div>`;
  let h = hero + '<main class="homemain">';
  if (!m) h += `<div class="banner">Your login isn’t linked to a member record yet. ${isAdmin() ? 'Load the member list under Admin → Import data.' : 'Ask Ray to finish setting up the member list.'}</div>`;
  if (isGC()) h += `<div class="banner good">You’re the Game Coordinator for ${esc(S.gc.label || 'this round')}. <a href="#manage/${esc(S.gc.date || r?.date || '')}">Check in payments</a></div>`;
  h += sideTodayCard() + nextCard(r) + playingCard(r) + homeDock(r);
  return h + '</main>';
};
// The rest of Home as small tiles, two across; tapping one opens its full card below (one at a time), so Home fits on one screen
function homeDock(r){
  const me = S.prof?.pid, mon = m => new Date(m + '-15T12:00:00').toLocaleDateString('en-US', { month:'long' });
  const H = Object.values(S.hist).sort((a,b) => b.date.localeCompare(a.date))[0], mine = H?.players?.find(x => x.pid === me);
  const topL = H ? (H.players || []).filter(x => !x.guest).sort((a,b) => b.diff - a.diff)[0] : null;
  const st = S.standings, lead = st ? [...(st.rows || [])].filter(x => x.rounds >= 3).sort((a,b) => b.over - a.over)[0] : null;
  const P = S.potm, fin = P ? [...new Set((P.winners || []).map(w => w.pid))].length : 0;
  const nxt = roundsSorted().filter(x => x.date >= todayET() && !roundDone(x) && x.date !== r?.date)[0];
  const sg = v => (v > 0 ? '+' : '') + v;
  const T = [
    H && ['last', 'Last round', mine ? `${fmtDay(H.date,{month:'short',day:'numeric'})} · You ${sg(mine.diff)}` : topL ? `${fmtDay(H.date,{month:'short',day:'numeric'})} · ${shortOf(topL.pid)} ${sg(topL.diff)}` : fmtDay(H.date,{month:'short',day:'numeric'}), lastCard],
    st && (st.rows || []).length && ['month', 'Player of the Month', lead ? `${mon(st.month)} · ${shortOf(lead.pid)} ${sg(lead.over)}` : mon(st.month), standingsCard],
    P && fin && ['poy', 'Player of the Year', `${fin} finalists from ${P.year}`, potmCard],
    ['sched', 'Schedule', nxt ? `${fmtDay(nxt.date,{month:'short',day:'numeric'})} · ${nxt.courseName}` : 'Nothing else yet', () => scheduleCard(r)],
    S.me && ['tees', 'My tees', `Tees & strokes by course`, () => card('Your tees', `<p class="small muted" style="margin-top:-6px">Your tee at each FPG course and your strokes there with a ${fmtIdx(S.me.index)} index (max 18).</p>${teesTable(sortedCourses().filter(c => c.regular))}<div class="small muted" style="margin-top:8px">Playing ${S.me.teePref === 'alternate' ? 'alternate' : 'default'} tees. Change it under <a href="#me">Me</a>.</div>`)],
    ['try', 'Try scoring', 'Practice on your phone', null]
  ].filter(Boolean);
  const open = T.find(t => t[0] === S.edit.dock);
  return `<div class="dock">${T.map(([k, t, sub, fn]) => fn
      ? `<button class="dtile${open?.[0] === k ? ' on' : ''}" data-dock="${k}" aria-expanded="${open?.[0] === k}"><b>${esc(t)}</b><span>${esc(sub)}</span></button>`
      : `<a class="dtile" href="#try"><b>${esc(t)}</b><span>${esc(sub)}</span></a>`).join('')}</div>
    ${open ? `<div class="dockopen">${open[3]()}</div>` : ''}`;
}
function nextCard(r){
  if (!r) return card('Next round', `<p class="muted" style="margin:0">No rounds on the schedule yet.</p>${isLeaderRole() ? '<a class="btn" href="#roundedit/new" style="margin-top:10px">Add a round</a>' : ''}`);
  const c = courseOf(r), me = S.prof?.pid, su = suOf(r.date), mine = su.players[me], open = isOpen(r);
  const myGuests = Object.values(su.guests).filter(g => g.host === me);
  const t = c ? ((mine && teesFor(c, S.me?.gender||'M').find(x => x.key === mine.tee)) || myTee(c, mine ? { ...S.me, teePref:mine.teeRole } : S.me)) : null;
  const n = strokes(S.me?.index, t, S.me?.gender||'M');
  const days = Math.max(0, Math.ceil((etMs(r.date, 0, 0) - Date.now()) / 864e5));
  const z = mine ? zelleDue(mine.games) + myGuests.reduce((a,g) => a + zelleDue(g.games), 0) : 0, cash = mine ? cashDue(mine.games) + myGuests.reduce((a,g) => a + cashDue(g.games), 0) : 0;
  const wpos = !mine ? waitPos(r.date, me) : 0, turn = wpos && myTurn(r, me), full = !mine && spotsLeft(r) <= 0;
  const status = !mine && turn && open ? `<div class="instat"><b>A spot opened up for you!</b> Claim it before sign-up closes ${fmtWhen(r.deadlineMs || defaultDeadline(r.date))}.</div>`
    : !mine && wpos ? `<div class="instat">You’re <b>#${wpos} on the waiting list</b>. If a spot opens for you, it shows here.${!open ? ' Sign-up has closed, so a leader will move you in if a spot opens.' : ''}</div>`
    : !mine && full && open ? `<div class="instat"><b>This round is full.</b> Join the waiting list and you’ll see it here if a spot opens.</div>`
    : mine
    ? `<div class="instat"><b>You’re in</b> · ${t ? `<span class="teechip t-${esc(t.name.toLowerCase())}">${esc(t.name)}</span> ${n ?? '—'} strokes` : ''}${myGuests.length ? ` · ${myGuests.length} guest${myGuests.length>1?'s':''}` : ''}
       <div class="small">${z ? `Zelle ${money(z)} to floridaplayersgroup@gmail.com by ${fmtWhen(r.payByMs || defaultPayBy(r.date))}` : 'No Zelle games'}${mine.paid ? ' · <b>Paid ✓</b>' : ''}${cash ? ` · ${money(cash)} cash for the Birdie Pot${mine.cashPaid ? ' <b>✓</b>' : ''}` : ''}</div></div>`
    : open ? `<div class="instat">Sign up by <b>${fmtWhen(r.deadlineMs || defaultDeadline(r.date))}</b>${t ? ` · your tee: <span class="teechip t-${esc(t.name.toLowerCase())}">${esc(t.name)}</span> ${n ?? '—'} strokes` : ''}</div>`
    : `<div class="instat">Sign-up closed ${fmtWhen(r.deadlineMs || defaultDeadline(r.date))}. Ask a leader to add you.</div>`;
  return `<section class="card next"><div class="kicker">Next round${r.champIds?.length ? ' · 🏆 Championship' : ''}</div>
    <div class="body"><div class="datebox"><b>${fmtDay(r.date,{day:'numeric'})}</b><span>${fmtDay(r.date,{month:'short'}).toUpperCase()}</span></div>
    <div><div class="course">${esc(r.courseName || c?.name || '')}</div><div class="meta">${fmtDay(r.date,{weekday:'long'})} · ${fmtTime(r.firstTee)}${r.greenFee ? ` · Green fee ${money(+r.greenFee)}` : ''}</div>
    <div class="meta small">${days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : `${days} days away`}</div></div></div>
    ${r.notes ? `<div class="note">${esc(r.notes)}</div>` : ''}
    ${spotsLine(r, true)}
    ${status}
    ${isRoundDay(r) && pubGroups(r.date).length ? `<div class="row" style="margin-top:12px">${groupOf(r.date, me) >= 0 || leadOn(r.date) ? `<a class="btn gold" href="#score/${r.date}">Score my group</a>` : ''}<a class="btn ghostw" href="#live/${r.date}">Live leaderboard</a></div>`
      : `<div class="row" style="margin-top:12px">${open || leadOn(r.date) ? `<a class="btn gold" href="#signup/${r.date}">${mine ? 'Change my sign-up' : turn ? 'Claim my spot' : wpos ? 'My waiting-list spot' : full ? 'Join the waiting list' : 'Sign up'}</a>` : ''}<a class="btn ghostw" href="#round/${r.date}">Round details</a></div>`}</section>`;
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
  const up = roundsSorted().filter(x => x.date >= todayET() && !roundDone(x) && x.date !== r?.date).slice(0, 4);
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
  const li = (x,i) => `<a class="li" href="#pmonth/${esc(x.pid)}"${x.rounds<3?' style="opacity:.7"':''}><span class="medal">${i+1}</span><div class="name">${esc(x.pid ? nameOf(x.pid) : x.name)}</div><span class="small muted">${x.rounds} rd${x.rounds>1?'s':''}</span><span class="${x.over>=0?'up':'down'}" style="min-width:34px;text-align:right">${x.over>0?'+':''}${x.over}</span></a>`;
  return card(`Player of the Month · ${label}`, `<div class="list">${rows.slice(0,5).map(li).join('')}</div>
    ${mi >= 5 ? `<div class="small" style="margin-top:6px">You: ${mi+1}th · ${rows[mi].over>0?'+':''}${rows[mi].over} · ${rows[mi].rounds} rd${rows[mi].rounds>1?'s':''}</div>` : ''}
    <div class="small muted" style="margin-top:6px">Total over quota for the month. Members need 3 rounds to win. ${lead ? `Leading with 3+: <b>${esc(lead.pid ? nameOf(lead.pid) : lead.name)}</b> ${lead.over>0?'+':''}${lead.over}.` : 'Nobody has 3 rounds yet.'}</div>
    <a class="btn ghost" href="#standings" style="margin-top:10px">Full standings &amp; scorecards</a>`, 'stand');
}
function sideTodayCard(){
  const me = S.prof?.pid, T = sideList().filter(r => r.date === todayET()); if (!T.length) return '';
  return card('Side rounds today', `<div class="list">${T.map(r => `<a class="li" href="#sround/${esc(r.id)}"><div class="name">${esc(r.courseName)}<div class="small muted">${r.time ? fmtTime(r.time) + ' · ' : ''}${r.net ? 'Net' : 'Gross'}</div></div><span class="chev">›</span></a>`).join('')}</div>`, 'side');
}
function potmCard(){
  const p = S.potm; if (!p || !(p.winners||[]).length) return '';
  const mon = m => new Date(m + '-15T12:00:00').toLocaleDateString('en-US', { month:'short' });
  const poy = p.poy?.month ? new Date(p.poy.month + '-15T12:00:00').toLocaleDateString('en-US', { month:'long', year:'numeric' }) : '';
  return card(`${p.year} Players of the Month`, `<div class="muted small" style="margin-top:-6px">Each winner plays in the Player of the Year tournament${poy ? ` (${poy})` : ''}.</div>
    <div class="list">${p.winners.map(w => `<div class="li"><span class="small muted" style="min-width:34px">${mon(w.month)}</span><div class="name">${esc(w.pid ? nameOf(w.pid) : w.name)}</div><span class="${w.over >= 0 ? 'up' : 'down'}">${w.over > 0 ? '+' : ''}${w.over}</span></div>`).join('')}</div>`, 'potm');
}
function teesCard(){
  const reg = sortedCourses().filter(c => c.regular); if (!reg.length || !S.me) return '';
  const open = !!S.edit.teesOpen;
  return `<section class="card"><button class="cardtoggle" id="teesToggle" aria-expanded="${open}"><h2 style="margin:0">Your tees</h2><span class="muted">${open ? 'Hide' : `${reg.length} courses ›`}</span></button>
    ${open ? `<p class="small muted">Your tee at each FPG course and your strokes there with a ${fmtIdx(S.me.index)} index (max 18).</p>${teesTable(reg)}<div class="small muted" style="margin-top:8px">Playing ${S.me.teePref === 'alternate' ? 'alternate' : 'default'} tees. Change it under <a href="#me">Me</a>.</div>` : ''}</section>`;
}
function teesTable(reg){
  return `<div class="tablewrap"><table><thead><tr><th>Course</th><th>Your tee</th><th class="num">Strokes</th></tr></thead><tbody>${reg.map(c => { const t = myTee(c, S.me), n = t ? strokes(S.me?.index, t, S.me?.gender||'M') : null;
    return `<tr><td class="wrap"><a href="#course/${esc(c.key)}">${esc(c.name)}</a></td><td>${t ? `<span class="teechip t-${esc(t.name.toLowerCase())}">${esc(t.name)}</span><div class="small muted">${t.yards.toLocaleString()} yd</div>` : '—'}</td><td class="num">${n ?? '—'}</td></tr>`; }).join('')}</tbody></table></div>`;
}

/* ---- Schedule ---- */
V.schedule = () => {
  const all = roundsSorted().filter(r => !isPractice(r.date)), t = todayET();
  const up = all.filter(r => r.date >= t && !roundDone(r)), past = all.filter(r => !(r.date >= t && !roundDone(r))).reverse();
  const row = r => `<a class="li li2" href="#round/${r.date}"><div class="sdate"><b>${fmtDay(r.date,{day:'numeric'})}</b><span>${fmtDay(r.date,{month:'short'})}</span></div><div><div class="name">${esc(r.courseName)}</div><div class="small muted">${fmtDay(r.date,{weekday:'long'})} · ${fmtTime(r.firstTee)}${r.greenFee ? ` · ${money(+r.greenFee)}` : ''}</div></div><span class="muted">›</span></a>`;
  const hist = Object.values(S.hist).sort((a,b) => b.date.localeCompare(a.date));
  const sT = sideList().filter(r => r.date >= todayET()).length;
  return `<main><div class="pagehead"><h1>Schedule</h1>${isLeaderRole() ? '<a class="btn ghost" href="#roundedit/new">Add round</a>' : ''}</div>
    <a class="btn gold" href="#side" style="margin:0 0 12px">Side rounds${sT ? ` <span class="pill" style="margin-left:6px">${sT} coming up</span>` : ''}</a>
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
      ${spotsLine(r)}
      <div class="row" style="margin-top:10px">${open || leadOn(date) ? `<a class="btn gold" href="#signup/${date}">${suOf(date).players[S.prof?.pid] ? 'Change my sign-up' : myTurn(r, S.prof?.pid) ? 'Claim my spot' : waitPos(date, S.prof?.pid) ? 'My waiting-list spot' : spotsLeft(r) <= 0 ? 'Join the waiting list' : 'Sign up'}</a>` : ''}
      ${leadOn(date) ? `<a class="btn ghost" href="#manage/${date}">Pots &amp; payments</a><a class="btn ghost" href="#pairings/${date}">Pairings</a>` : ''}</div>
      ${pubGroups(date).length && (isRoundDay(r) || r.status === 'final' || leadOn(date)) ? `<div class="row" style="margin-top:10px">${r.status !== 'final' ? `<a class="btn" href="#score/${date}">Score</a>` : ''}<a class="btn ghost" href="#live/${date}">${r.status === 'final' ? 'Results' : 'Leaderboard'}</a>${r.status === 'final' ? `<a class="btn ghost" href="#report/${date}">Round report</a>` : ''}</div>` : ''}</section>
    ${p && p.status === 'published' ? card('Pairings', `<div class="pgroups">${p.groups.map((g,i) => `<div class="pg${g.ids.includes(S.prof?.pid)?' mine':''}"><div class="pgt"><b>${fmtTime(g.time)}</b> · Group ${i+1}</div>${g.ids.map(id => `<div>${esc(nameOf(id))}</div>`).join('')}</div>`).join('')}</div>`) : ''}
    ${card(`Who’s playing · ${L.length}`, L.length ? `<div class="tablewrap"><table><thead><tr><th>Player</th><th>Tee</th><th class="num">Strokes</th></tr></thead><tbody>${L.map(x => `<tr><td class="wrap">${esc(x.name)}${x.guest ? `<div class="small muted">guest of ${esc(shortOf(x.host))}</div>` : ''}</td><td>${x.tee ? `<span class="teechip t-${esc(x.tee.name.toLowerCase())}">${esc(x.tee.name)}</span>` : '—'}</td><td class="num">${x.strokes ?? '—'}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted" style="margin:0">No one yet.</p>')}
    ${waitList(date).length ? card(`Waiting list · ${waitList(date).length}`, `<ol class="small" style="margin:0;padding-left:20px">${waitList(date).map(w => `<li>${esc(nameOf(w.pid))}</li>`).join('')}</ol><p class="small muted" style="margin-bottom:0">When a spot opens, the next person on the list sees it on Home and can claim it.</p>`) : ''}</main>`;
};

/* ---- Sign up (me and my guests) ---- */
V.signup = arg => {
  const [date, forPid] = arg.split('/'), r = S.rounds[date]; if (!r) return `<main>${back()}<p class="muted">Round not found.</p></main>`;
  watchRound(date);
  const pid = (leadOn(date) && forPid) ? forPid : S.prof?.pid, m = S.members[pid], c = courseOf(r);
  if (!m) return `<main>${rback(date)}<p class="muted">Member not found.</p></main>`;
  const open = isOpen(r), cur = suOf(date).players[pid];
  if (!open && !leadOn(date)) return `<main>${rback(date)}<div class="banner">Sign-up closed ${fmtWhen(r.deadlineMs || defaultDeadline(date))}. Ask a leader to add you.</div></main>`;
  const tees = c ? teesFor(c, m.gender||'M') : [];
  const wcur = !cur ? suOf(date).wait[pid] : null, turn = !cur && myTurn(r, pid), lead = leadOn(date);
  const toWait = !cur && !turn && !lead && (wcur || spotsLeft(r) <= 0), overCap = !cur && lead && spotsLeft(r) <= 0;
  const curTee = cur?.tee || wcur?.tee || (c && myTee(c, m)?.key);
  const g = S.edit.games || cur?.games || wcur?.games || Object.fromEntries(GAMES.map(x => [x.k, !(x.members && !hasQuota(m))]));
  S.edit.games = g;
  const guests = Object.values(suOf(date).guests).filter(x => x.host === pid);
  const gameBoxes = (gm, isGuest, idp) => GAMES.map(x => { const dis = x.members && (isGuest || !hasQuota(m));
    return `<label class="chk"><input type="checkbox" name="${idp}${x.k}"${gm?.[x.k] && !dis ? ' checked' : ''}${dis ? ' disabled' : ''}> <span>${x.n} · ${money(x.fee)}${x.cash ? ' cash' : ''}${dis ? ` <span class="muted small">${isGuest ? '(members only)' : '(needs 3 FPG rounds)'}</span>` : ''}</span></label>`; }).join('');
  return `<main>${rback(date)}<div class="pagehead"><h1>${pid === S.prof?.pid ? 'Sign up' : esc(shortName(m))}</h1></div>
    <div class="muted">${fmtDay(date,{weekday:'long',month:'short',day:'numeric'})} · ${esc(r.courseName)} · ${fmtTime(r.firstTee)}</div>
    ${!open ? '<div class="banner">Sign-up is closed; you’re changing this as a leader.</div>' : ''}
    ${spotsLine(r)}
    ${turn ? '<div class="banner good"><b>A spot opened up for you.</b> Check your tee and games, then tap Claim my spot.</div>' : ''}
    ${toWait ? `<div class="banner">${wcur ? `You’re <b>#${waitPos(date, pid)} on the waiting list</b>. If a spot opens for you, it shows on Home and here, and you can claim it. You can update your tee and games below.` : '<b>This round is full.</b> Join the waiting list with your tee and games. If a spot opens for you, it shows on Home and here, and you can claim it.'}</div>` : ''}
    ${overCap ? `<div class="banner">The round is full (${countIn(date)} of ${capOf(r)}). As a leader you can still add ${pid === S.prof?.pid ? 'yourself' : esc(shortName(m))}, which goes over the limit.${waitPos(date, pid) ? ` They’re #${waitPos(date, pid)} on the waiting list.` : ''}</div>` : ''}
    <section class="card"><form class="form" id="suForm" data-date="${date}" data-pid="${esc(pid)}"${toWait ? ' data-wait="1"' : ''}>
      <fieldset style="border:0;padding:0;margin:0"><legend><b>Tee box</b> <span class="small muted">· pick where you’re playing from</span></legend>
        ${tees.length ? `<div class="teepick">${tees.map(t => { const n = strokes(m.index, t, m.gender||'M'), usual = t.key === (c && myTee(c, m)?.key);
          return `<label class="teeopt"><input type="radio" name="tee" value="${esc(t.key)}"${t.key===curTee?' checked':''} required><span class="teechip t-${esc(t.name.toLowerCase().split(' ')[0])}">${esc(t.name)}</span>
            <div><div><b>${t.yards.toLocaleString()} yd</b>${t.role === 'alternate' ? '<span class="teetag">Alternate</span>' : ''}${usual ? '<span class="teetag">Your usual</span>' : ''}</div><div class="tmeta">Rating ${(+t.rating).toFixed(1)} · Slope ${t.slope} · Par ${t.par}</div></div>
            <div class="tstk">${n ?? '—'}<small>strokes</small></div></label>`; }).join('')}</div>` : '<p class="small muted">This course’s tees aren’t set up yet.</p>'}
      </fieldset>
      <div><div class="row" style="justify-content:space-between"><b>Games</b><button type="button" class="linkbtn" id="suAll" style="margin:0">All in</button></div>${gameBoxes(g, false, 'g_')}</div>
      <div class="small" id="suTotal"></div>
      <div class="row"><button class="btn" type="submit">${cur ? 'Save changes' : turn ? 'Claim my spot' : toWait ? (wcur ? 'Update my waiting-list spot' : 'Join the waiting list') : 'Sign me up'}</button>${cur ? `<button type="button" class="btn ghost danger" id="suOut" data-date="${date}" data-pid="${esc(pid)}">Withdraw</button>` : ''}${wcur ? `<button type="button" class="btn ghost danger" id="wOut" data-date="${date}" data-pid="${esc(pid)}">Leave the waiting list</button>` : ''}<span class="small" id="suMsg" role="status"></span></div>
    </form></section>
    <section class="card"><h2>Guests</h2>${guests.map(x => `<div class="li" style="grid-template-columns:1fr auto"><div><b>${esc(x.first)} ${esc(x.last)}</b><div class="small muted">Index ${fmtIdx(x.index)} · ${esc(gameList(x.games))}</div></div><button class="linkbtn danger" data-rmguest="${esc(x.id)}" data-date="${date}">Remove</button></div>`).join('') || '<p class="muted small">No guests.</p>'}
      ${S.edit.addGuest ? `<form class="form" id="gForm2" data-date="${date}" data-host="${esc(pid)}" style="margin-top:10px">
        <div class="grid2"><label>First name<input type="text" name="first" required></label><label>Last name<input type="text" name="last" required></label></div>
        <div class="grid2"><label>GHIN number<input type="text" inputmode="numeric" name="ghin"></label><label>Handicap Index<input type="text" inputmode="decimal" name="index" required></label></div>
        <div class="grid2"><label>Guest is<select name="gender"><option value="M">Male</option><option value="F">Female</option></select></label>
          <label>Tee<select name="tee">${c ? [...teesFor(c,'M'), ...teesFor(c,'F')].map(t => `<option value="${esc(t.key)}">${esc(t.name)} · ${(+t.yards).toLocaleString()} yd</option>`).join('') : ''}</select></label></div>
        <div><b>Games</b>${gameBoxes(Object.fromEntries(GAMES.map(x => [x.k, !x.members])), true, 'gg_')}</div>
        <div class="row"><button class="btn" type="submit">Add guest</button><button type="button" class="linkbtn" id="gCancel">Cancel</button><span class="small" id="gMsg2" role="status"></span></div></form>`
      : !lead && spotsLeft(r) <= 0 ? '<p class="small muted" style="margin-top:8px">The round is full, so guests can’t be added. Ask a leader if you need to bring someone.</p>' : !cur && !lead ? '<p class="small muted" style="margin-top:8px">Sign up first, then add a guest.</p>' : `<button class="btn ghost" id="gAdd" style="margin-top:8px">Add a guest</button>`}
      <p class="small muted">Guests play every game except Quota. Their winnings go to you unless they have their own Zelle.</p></section></main>`;
};
function suTotal(){
  const f = $('#suForm'); if (!f) return;
  const g = Object.fromEntries(GAMES.map(x => [x.k, !!f.querySelector(`[name=g_${x.k}]`)?.checked]));
  say('suTotal', `Zelle ${money(zelleDue(g))}${cashDue(g) ? ` + ${money(cashDue(g))} cash for the Birdie Pot` : ''}`);
}

/* ---- Leaders: what's in each pot from the sign-ups, what's been collected, and how each pot pays out ---- */
function potsHTML(r, L){
  const tee = L.find(x => x.tee)?.tee, p3 = (tee?.pars || []).filter(p => p === 3).length || 4;
  const rows = GAMES.map(gm => { const ins = L.filter(x => x.games?.[gm.k]), n = ins.length, pot = gm.fee * n, got = gm.fee * ins.filter(x => gm.cash ? x.cashPaid : x.paid).length;
    let pays = '';
    if (!n) pays = 'Nobody in';
    else if (gm.k === 'skins') pays = 'Split by skins won (net, par or better, ties carry over)';
    else if (gm.k === 'champ') pays = `Winner takes ${money(pot)}`;
    else if (gm.k === 'quota') { const pc = pctOf(n); pays = pc.map((x, i) => `${i + 1}${['st','nd','rd','th'][Math.min(i,3)]} ${money(pot * x / 100)}`).join(' · '); }
    else if (gm.k === 'ctp') pays = `${money(pot / p3)} per par 3 if all ${p3} are won (par or better). Unwon holes roll to the rest`;
    else if (gm.k === 'blind') pays = `${Math.floor(n / 2)} draw${Math.floor(n / 2) === 1 ? '' : 's'} at $10${n % 2 ? ' + Blind Squirrel $5' : ''} · one win per player`;
    else if (gm.k === 'birdie') pays = `Cash. ${money(pot)} ÷ natural birdies (gross, no strokes). e.g. 5 birdies = ${money(pot / 5)} each`;
    return { gm, n, pot, got, pays }; });
  const tot = rows.reduce((a, x) => a + x.pot, 0), got = rows.reduce((a, x) => a + x.got, 0);
  return `<section class="card"><h2>Pots · ${money(tot)}</h2><div class="small muted" style="margin-top:-6px">From the sign-ups. Paid counts Zelle ticks, and cash ticks for the Birdie Pot. Guests count too.</div>
    <div class="tablewrap"><table class="compact"><thead><tr><th>Pot</th><th class="num">In</th><th class="num">Pot</th><th class="num">Paid</th></tr></thead><tbody>
    ${rows.map(x => `<tr><td class="wrap"><b>${x.gm.n}</b> <span class="small muted">${money(x.gm.fee)}</span><div class="small muted">${x.pays}</div></td><td class="num">${x.n}</td><td class="num"><b>${money(x.pot)}</b></td><td class="num${x.n && x.got < x.pot ? ' down' : ''}">${money(x.got)}</td></tr>`).join('')}
    <tr><td><b>Total</b></td><td></td><td class="num"><b>${money(tot)}</b></td><td class="num"><b>${money(got)}</b></td></tr></tbody></table></div>
    <p class="small muted" style="margin-bottom:0">Final payouts are worked out from the scores on the Finalize page: Zelle for the Zelle games, cash for the Birdie Pot.</p></section>`;
}
/* ---- Leaders: sign-ups & payment check-off ---- */
V.manage = date => {
  if (!leadOn(date)) return `<main><p class="muted">Leaders only.</p></main>`;
  const r = S.rounds[date]; if (!r) return `<main>${back('#schedule','Schedule')}<p class="muted">Round not found.</p></main>`;
  watchRound(date);
  const L = lineup(r), z = L.reduce((a,x) => a + zelleDue(x.games), 0), paid = L.filter(x => x.paid).reduce((a,x) => a + zelleDue(x.games), 0);
  const notIn = sortedMembers().filter(m => m.active !== false && !suOf(date).players[m.pid]), WL = waitList(date);
  const unpaid = L.filter(x => !x.paid && zelleDue(x.games) > 0), bIn = L.filter(x => cashDue(x.games) > 0), cOwe = bIn.filter(x => !x.cashPaid);
  const cTot = bIn.reduce((a,x) => a + cashDue(x.games), 0), cGot = bIn.filter(x => x.cashPaid).reduce((a,x) => a + cashDue(x.games), 0), nmx = x => esc(x.guest ? x.name.replace(/ \(guest\)$/,'') : shortOf(x.id));
  return `<main>${rback(date)}<div class="pagehead"><h1>Sign-ups & pots</h1></div>
    <div class="muted">${fmtDay(date)} · ${esc(r.courseName)} · ${L.length} players</div>
    ${spotsLine(r)}
    ${potsHTML(r, L)}
    <div class="banner${unpaid.length ? '' : ' good'}" style="margin:10px 0"><b>Zelle ${money(paid)} of ${money(z)} in.</b> ${unpaid.length ? `${money(z - paid)} still owed by ${unpaid.length} (${unpaid.map(x => esc(x.guest ? x.name.replace(/ \(guest\)$/,'') : shortOf(x.id))).join(', ')}). Tick each player when their Zelle lands.` : 'Everyone’s paid. 🙌'}</div>
    ${bIn.length ? `<div class="banner${cOwe.length ? '' : ' good'}" style="margin:10px 0"><b>Birdie Pot cash ${money(cGot)} of ${money(cTot)} collected.</b> ${cOwe.length ? `Still to collect from ${cOwe.length} (${cOwe.map(nmx).join(', ')}). Tick Cash when you have it in hand.` : 'All cash in. 💵'}</div>` : ''}
    ${WL.length ? `<section class="card"><h2>Waiting list · ${WL.length}</h2>${spotsLeft(r) > 0 ? `<div class="banner good" style="margin:0 0 8px">${spotsLeft(r)} spot${spotsLeft(r) === 1 ? '' : 's'} open. The next ${Math.min(spotsLeft(r), WL.length) === 1 ? 'person sees' : Math.min(spotsLeft(r), WL.length) + ' people see'} it on Home and can claim it${isOpen(r) ? '' : ', but sign-up has closed, so move them in yourself'}.</div>` : ''}
      ${WL.map((w, i) => `<div class="li" style="display:grid;grid-template-columns:auto 1fr auto;gap:10px;align-items:center;padding:6px 0"><b>#${i + 1}</b><div>${esc(nameOf(w.pid))}<div class="small muted">${esc(gameList(w.games || {}))}</div></div><button class="btn ghost" id="wMove" data-date="${date}" data-pid="${esc(w.pid)}">Move in</button></div>`).join('')}
      <p class="small muted" style="margin-bottom:0">Moving someone in puts them in the round with the tee and games they picked. Let them know by text.</p></section>` : ''}
    <div class="tablewrap"><table><thead><tr><th>Zelle</th><th>Cash</th><th>Player</th><th>Games</th><th class="num">Owes</th></tr></thead><tbody>
    ${L.map(x => `<tr><td><input type="checkbox" class="paidbox" data-date="${date}" data-id="${esc(x.id)}" data-guest="${x.guest?1:0}"${x.paid?' checked':''} aria-label="Zelle paid: ${esc(x.name)}"></td>
      <td>${cashDue(x.games) ? `<input type="checkbox" class="paidbox" data-cash="1" data-date="${date}" data-id="${esc(x.id)}" data-guest="${x.guest?1:0}"${x.cashPaid?' checked':''} aria-label="Birdie Pot cash paid: ${esc(x.name)}">` : '<span class="small muted">—</span>'}</td>
      <td class="wrap">${x.guest ? esc(x.name) : `<a href="#signup/${date}/${esc(x.id)}">${esc(x.name)}</a>`}${x.guest ? `<div class="small muted">guest of ${esc(shortOf(x.host))}</div>` : ''}</td>
      <td class="wrap small">${esc(GAMES.filter(g => x.games[g.k]).map(g => g.k === 'champ' ? 'COD' : g.k === 'ctp' ? 'CTP' : g.n.split(' ')[0]).join(', '))}</td><td class="num">${money(zelleDue(x.games))}<div class="small muted">Zelle</div>${cashDue(x.games) ? `<div class="small muted">+${money(cashDue(x.games))} cash</div>` : ''}</td></tr>`).join('')}
    </tbody></table></div>
    ${leadOn(date) && notIn.length ? `<section class="card"><h2>Add a member</h2><div class="row"><select id="addPid" aria-label="Member">${notIn.map(m => `<option value="${esc(m.pid)}">${esc(shortName(m))}</option>`).join('')}</select><button class="btn" id="addGo" data-date="${date}">Add</button></div><p class="small muted">Opens their sign-up so you can pick tee and games. Works after the deadline.</p></section>` : ''}</main>`;
};

/* ---- Leaders: pairing rules (settings/pairing). The admin edits them; leaders and the Game Coordinator see them. ---- */
const pairRules = () => cleanRules(S.pairRules, id => !!S.members[id]);
function rulesCard(){
  const D = isAdmin() ? S.edit.prules : null, R = D || pairRules(), nm = id => esc(nameOf(id));
  const msg = `<div class="small" id="prMsg" role="status" style="margin-top:8px">${esc(S.notes.pr || '')}</div>`;
  const head = `<div class="row" style="justify-content:space-between"><h2 style="margin:0">Pairing rules</h2>${isAdmin() && !D && S.pairRules !== undefined ? '<button class="btn ghost" id="prEdit" style="padding:8px 14px">Edit</button>' : ''}</div>
    <p class="small muted" style="margin:6px 0 0">Auto-pair follows these every time. Guests stay with the member who brought them. Everyone else is random.</p>`;
  const sub = t => `<h3 class="small" style="margin:14px 0 4px">${t}</h3>`;
  if (!D){
    if (S.pairRules === undefined) return `<section class="card">${head}<p class="small muted">${S.pairRulesErr ? 'Couldn’t load the rules. Check your connection and reopen the app.' : 'Loading…'}</p></section>`;
    return `<section class="card">${head}
      ${sub('Keep together')}${R.sets.map(s => `<div style="padding:6px 0;border-bottom:1px solid var(--line)">${s.ids.map(nm).join(' · ')}</div>`).join('') || '<p class="small muted" style="margin:0">No sets yet.</p>'}
      ${sub('Always in the first group')}${R.first.map(id => `<div style="padding:6px 0">${nm(id)}</div>`).join('') || '<p class="small muted" style="margin:0">Nobody yet.</p>'}${msg}</section>`;
  }
  const inSet = new Set(D.sets.flatMap(s => s.ids)), act = sortedMembers().filter(m => m.active !== false);
  const chip = (id, attr) => `<span class="pill neutral" style="display:inline-flex;align-items:center;gap:2px;padding:3px 4px 3px 11px;font-size:14px;color:var(--ink);border-color:var(--line)">${nm(id)}<button class="xbtn" ${attr} aria-label="Remove ${nm(id)}">×</button></span>`;
  const pick = (k, label, list) => `<select class="prAdd" data-k="${k}" aria-label="${label}" style="margin-top:8px;width:100%"><option value="">+ Add a player</option>${list.map(m => `<option value="${esc(m.pid)}">${esc(shortName(m))}</option>`).join('')}</select>`;
  const free = act.filter(m => !inSet.has(m.pid));
  return `<section class="card">${head}
    ${sub('Keep together')}${D.sets.map((s, i) => `<div style="padding:10px 0;border-bottom:1px solid var(--line)"><div class="row" style="gap:6px">${s.ids.map(id => chip(id, `data-prrm="${i}" data-id="${esc(id)}"`)).join('') || '<span class="small muted">New set: add two or more players</span>'}</div>
      ${pick(i, `Add a player to set ${i + 1}`, free)}<button class="linkbtn danger" data-prdel="${i}" style="margin:8px 0 0">Remove this set</button></div>`).join('')}
    <button class="btn ghost" id="prNew" style="margin-top:10px">Add a set</button>
    ${sub('Always in the first group')}<div class="row" style="gap:6px">${D.first.map(id => chip(id, `data-prrm="first" data-id="${esc(id)}"`)).join('') || '<span class="small muted">Nobody yet.</span>'}</div>
    ${pick('first', 'Add a player to the first group', act.filter(m => !D.first.includes(m.pid)))}
    <div class="row" style="margin-top:14px"><button class="btn" id="prSave">Save rules</button><button class="btn ghost" id="prCancel">Cancel</button>
      <label class="linkbtn" style="margin:0">Load from a file<input type="file" id="prFile" accept=".json,application/json" hidden></label></div>${msg}</section>`;
}
document.addEventListener('change', async e => {
  const t = e.target, D = S.edit.prules; if (!D || !isAdmin()) return;
  if (t.classList.contains('prAdd') && t.value){ const list = t.dataset.k === 'first' ? D.first : D.sets[+t.dataset.k]?.ids; if (list && !list.includes(t.value)) list.push(t.value); S.notes.pr = ''; render(); }
  if (t.id === 'prFile' && t.files[0]){
    try{ const { rules, missing } = matchRules(JSON.parse(await t.files[0].text()), Object.values(S.members)); S.edit.prules = rules;
      S.notes.pr = (missing.length ? `Couldn’t match ${missing.join(', ')}. Add them by hand. ` : '') + 'Check the list, then tap Save rules.'; }
    catch(err){ S.notes.pr = err instanceof SyntaxError ? 'Couldn’t read that file.' : err.message; }
    render(); }
});
document.addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b || !isAdmin()) return; const D = S.edit.prules;
  if (b.id === 'prEdit'){ S.edit.prules = clean(pairRules()); S.notes.pr = ''; render(); return; }
  if (!D) return;
  if (b.id === 'prNew') D.sets.push({ ids:[] });
  else if (b.id === 'prCancel') S.edit.prules = null;
  else if (b.dataset.prdel != null) D.sets.splice(+b.dataset.prdel, 1);
  else if (b.dataset.prrm != null){ const o = b.dataset.prrm === 'first' ? D.first : D.sets[+b.dataset.prrm].ids; o.splice(o.indexOf(b.dataset.id), 1); }
  else if (b.id === 'prSave'){
    if (D.sets.some(s => s.ids.length === 1)){ S.notes.pr = 'A set needs at least two players. Add someone or remove the set.'; render(); return; }
    const v = cleanRules(D); say('prMsg', 'Saving…');
    try{ await save('settings/pairing', v); S.pairRules = v; S.edit.prules = null; S.notes.pr = 'Rules saved.'; }catch(err){ S.notes.pr = noWrite; }
    render(); return;
  } else return;
  S.notes.pr = ''; render();
});

/* ---- Leaders: pairings ---- */
V.pairings = date => {
  if (!leadOn(date)) return `<main><p class="muted">Leaders only.</p></main>`;
  const r = S.rounds[date]; if (!r) return `<main>${back('#schedule','Schedule')}<p class="muted">Round not found.</p></main>`;
  watchRound(date);
  // wait for the saved pairings: starting a blank draft before they arrive would hide them, and saving it would erase them
  if (watched[date] && S.pair[date] === undefined) return `<main>${rback(date)}<div class="pagehead"><h1>Pairings</h1></div><p class="muted">Loading…</p></main>`;
  const L = lineup(r), times = teeTimes(r);
  const saved = S.pair[date];
  const P = S.edit.pair && S.edit.pairDate === date ? S.edit.pair : (saved ? clean(saved) : { status:'draft', groups: times.map(t => ({ time:t, ids:[] })) });
  S.edit.pair = P; S.edit.pairDate = date;
  const placed = new Set(P.groups.flatMap(g => g.ids)), unplaced = L.filter(x => !placed.has(x.id));
  const warn = checkPairs(P.groups.map(g => g.ids), L, pairRules(), nameOf);
  const sel = (id, gi) => `<select class="pmove" data-id="${esc(id)}" aria-label="Group for ${esc(nameOf(id))}"><option value="-1">—</option>${P.groups.map((g,i) => `<option value="${i}"${i===gi?' selected':''}>G${i+1} · ${fmtTime(g.time)}</option>`).join('')}</select>`;
  return `<main>${rback(date)}<div class="pagehead"><h1>Pairings</h1><span class="pill ${saved?.status==='published'?'good':'neutral'}">${saved?.status==='published'?'Published':'Draft'}</span></div>
    <div class="muted">${fmtDay(date)} · ${esc(r.courseName)} · ${L.length} players · ${P.groups.length} tee times</div>
    <div class="row"><button class="btn ghost" id="pAuto">Auto-pair</button><button class="btn ghost" id="pClear">Clear</button><button class="btn ghost" id="pAddTime">Add tee time</button></div>
    <div class="small" id="pAutoMsg" role="status"></div>
    ${rulesCard()}
    ${warn.length ? `<div class="banner" id="pWarn" role="alert"><b>Check these before you publish</b>${warn.map(w => `<div class="small" style="margin-top:4px">${esc(w)}</div>`).join('')}</div>` : ''}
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
      <div class="grid2"><label>Green fee ($)<input type="text" inputmode="decimal" name="greenFee" value="${esc(r.greenFee)}"></label>
        <label>Max players<input type="number" name="maxPlayers" value="${esc(r.maxPlayers || '')}" min="1" max="80" placeholder="${(r.groups || 6) * 4} (4 per tee time)"></label></div>
      <p class="small muted" style="margin-top:-4px">Leave Max players blank to use 4 per tee time. Guests take a spot too. When the round is full, new sign-ups go on a waiting list.</p>
      <label>Notes for members<textarea name="notes">${esc(r.notes)}</textarea></label>
      ${(() => { const yr = r.date ? +r.date.slice(0,4) - 1 : null, fin = r.champIds?.length ? r.champIds : yr ? champYearFinalists(yr) : [];
        return `<label style="display:flex;gap:8px;align-items:center;font-weight:600"><input type="checkbox" name="champ"${r.champIds?.length ? ' checked' : ''} style="width:20px;height:20px"> 🏆 Player of the Year championship</label>
        <p class="small muted" style="margin-top:-4px">Adds a Championship tab to this round’s leaderboard ranking the ${yr || 'previous year’s'} Players of the Month by points over their quota. Everyone else plays as usual.${fin.length ? ` Finalists: ${fin.map(id => esc(shortOf(id))).join(', ')}.` : ''}</p>`; })()}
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
    ${P.map(x => `<tr data-sco="${esc(x.pid || x.name)}" data-scod="${date}" tabindex="0" style="cursor:pointer"${x.pid===S.prof?.pid?' class="sel"':''}><td class="wrap">${esc(x.pid ? nameOf(x.pid) : x.name)}${x.guest ? ' <span class="small muted">(guest)</span>' : ''}</td><td class="num">${x.pts}</td><td class="num">${x.guest ? '—' : x.quota}</td><td class="num ${x.diff>=0?'up':'down'}">${x.guest ? '' : (x.diff>0?'+':'')+x.diff}</td><td class="num">${x.won ? money(x.won) : ''}</td></tr>`).join('')}
    </tbody></table></div><p class="small muted">Tap a player for their scorecard.</p></main>`;
};
V.tees = () => `<main>${back()}<div class="pagehead"><h1>Your tees</h1></div>${S.me ? teesTable(sortedCourses().filter(c => c.regular)) : ''}</main>`;


/* ---- Player scorecard pop-up (leaderboard, results, standings) — like the 3G app ---- */
S.scOpen = null;
function scData(date, id){
  if (String(date).startsWith('side:')){ const sid = date.slice(5), sr = S.side[sid], x = sr && sideRows(sid).find(q => q.id === id); if (!x) return null;
    return { name:x.name, course:sr.courseName, tee:x.tee?.name, strokes: sr.net ? x.strokes : null, index:null, H:x.H.map(h => ({ par:h.par, g:h.g, p:null, s:h.s })), pts:null, gross:x.gross, quota:null, diff:null, group:null, thru:x.thru, side:true, toPar:x.toPar, netPar:sr.net ? x.netPar : null }; }
  const r = S.rounds[date], LV = S.live?.[date];
  if (r && LV && LV.cards?.[id]?.holes && Object.keys(LV.cards[id].holes).length){
    const RG = roundGames(date), p = RG.by[id]; if (p) return { name:nameOf(id), course:r.courseName, tee:p.tee?.name, strokes:p.strokes, index:p.index,
      H:p.H.map(x => ({ par:x.par, g:x.g, p:x.p, s:x.s })), pts:p.pts, gross:p.gross, quota:p.quota, diff:p.diff, group:p.group+1, thru:p.thru };
  }
  const h = S.hist[date], x = h && (h.players||[]).find(q => (q.pid || q.name) === id || q.pid === id);
  if (!x) return null;
  let pars = x.pars;
  if (!pars){ const c = Object.values(S.courses).find(c => c.name === h.course || (h.course||'').startsWith(c.name.split(' ')[0])); const m = S.members[x.pid] || {};
    const t = c && (x.tee ? (c.tees||[]).find(t => t.name === x.tee && (t.gender||'M') === (m.gender||'M')) : null) || (c && myTee(c, m)); pars = t?.pars; }
  const H = (x.holes || []).map((v,i) => ({ par:pars?.[i], g:v?.g ?? null, p:v?.p ?? null, s:v?.s || 0 }));
  return { name: x.pid ? nameOf(x.pid) : x.name, course:h.course, tee:x.tee, strokes:x.strokes, index:x.index, H, pts:x.pts, gross:x.gross ?? (H.length ? H.reduce((a,b) => a + (b.g||0), 0) : null), quota:x.quota, diff:x.diff, group:x.group, thru:H.filter(q => q.g != null).length };
}
function scModal(){
  const o = S.scOpen; if (!o) return '';
  const d = scData(o.d, o.id); if (!d) return '';
  const tile = (l,v,st='') => `<div><span>${l}</span><b style="${st}">${v}</b></div>`;
  const has = d.H.length && d.H.some(x => x.g != null);
  // colour by net result; points say it directly (4 eagle, 3 birdie, 2 par, 1 bogey, 0 double+)
  const cls = x => { if (x.g == null) return ''; const dd = x.p != null ? 2 - x.p : x.par ? x.g - (x.s||0) - x.par : null; if (dd == null) return ''; return dd <= -2 ? 's-eag' : dd === -1 ? 's-bir' : dd === 1 ? 's-bog' : dd >= 2 ? 's-dbl' : ''; };
  const cell = (x,i) => `<div>H${i+1}${x.par ? ` · P${x.par}` : ''}<b class="${cls(x)}">${x.g ?? '·'}${x.s ? '<sup>•</sup>' : ''}</b><em>${x.p != null ? x.p + (x.p === 1 ? ' pt' : ' pts') : ''}</em></div>`;
  const nine = (a,b) => { const S9 = d.H.slice(a,b); const pr = S9.reduce((t,x) => t + (x.par||0), 0), g = S9.reduce((t,x) => t + (x.g||0), 0), pt = S9.reduce((t,x) => t + (x.p||0), 0);
    return `<div class="sum">${a ? 'IN' : 'OUT'}${pr ? ` · P${pr}` : ''}<b>${g || '·'}</b><em>${d.side ? '' : pt + ' pts'}</em></div>`; };
  const parTot = d.H.reduce((t,x) => t + (x.par||0), 0);
  return `<div class="scm" id="scm" role="dialog" aria-modal="true" aria-label="${esc(d.name)} scorecard"><div class="box">
    <div class="hd"><div><b>${esc(d.name)}</b><small>${fmtDay(String(o.d).startsWith('side:') ? S.side[o.d.slice(5)]?.date : o.d,{weekday:'short',month:'short',day:'numeric',year:'numeric'})} · ${esc(d.course||'')}${d.tee ? ` · ${esc(d.tee)}` : ''}</small></div><button class="x" id="scmX" aria-label="Close">×</button></div>
    <div class="tl">${d.side ? `${tile('Gross', d.gross || '—')}${tile('To par', d.thru ? parStr(d.toPar) : '—')}${d.netPar != null ? tile('Net', d.thru ? parStr(d.netPar) : '—') : ''}${tile('Holes', d.thru)}</div><div style="display:none">` : ''}${tile('Points', d.pts ?? '—')}${tile('Gross', d.gross || '—')}${tile('Quota', d.quota ?? '—')}${tile('+/− Quota', d.diff == null ? '—' : (d.diff > 0 ? '+' : '') + d.diff, d.diff == null ? '' : `color:${d.diff < 0 ? '#c62828' : 'var(--green-2)'}`)}${tile('Group', d.group ?? '—')}</div>
    ${d.index != null || d.strokes != null ? `<div class="small muted" style="padding:6px 16px 0">${d.index != null ? `Index ${d.index}` : ''}${d.strokes != null ? ` · ${d.strokes} strokes (• stroke hole)` : ''}</div>` : ''}
    ${has ? `<div class="small" style="padding:8px 16px 4px;font-weight:800;color:var(--muted)">HOLE BY HOLE</div>
      <div class="hg">${d.H.slice(0,9).map((x,i) => cell(x,i)).join('')}${nine(0,9)}${d.H.slice(9).map((x,i) => cell(x,i+9)).join('')}${nine(9,18)}</div>
      <div class="tot"><span>TOTAL${parTot ? ` · Par ${parTot}` : ''}</span><b>${d.gross} <small>gross</small> · ${d.side ? `${parStr(d.toPar)}${d.netPar != null ? ` <small>net ${parStr(d.netPar)}</small>` : ''}` : `${d.pts} <small>pts</small>`}</b></div>
      ${parTot ? '' : '<div class="small muted" style="padding:6px 16px">This course’s pars aren’t in the app yet, so par and colors aren’t shown.</div>'}`
      : '<div class="small muted" style="padding:12px 16px">Hole-by-hole scores weren’t kept for this round. Only the totals came over from the old app.</div>'}
    <div style="height:14px"></div></div></div>`;
}
document.addEventListener('click', e => {
  const r = e.target.closest('[data-sco]'); if (r){ S.scOpen = { d:r.dataset.scod, id:r.dataset.sco }; render(); return; }
  if (S.scOpen && (e.target.id === 'scm' || e.target.closest('#scmX'))){ S.scOpen = null; render(); }
});
document.addEventListener('keydown', e => { if (S.scOpen && e.key === 'Escape'){ S.scOpen = null; render(); }
  else if (e.key === 'Enter' && e.target.dataset?.sco) e.target.click(); });
addEventListener('hashchange', () => { S.scOpen = null; });

/* ---- Player of the Month: full standings, and each player's rounds this month ---- */
const monthRounds = (month, pid) => Object.values(S.hist).filter(h => h.date.startsWith(month)).map(h => ({ date:h.date, course:h.course, x:(h.players||[]).find(q => q.pid === pid) })).filter(r => r.x).sort((a,b) => a.date.localeCompare(b.date));
V.standings = () => {
  const s = S.standings; if (!s) return `<main>${back()}<p class="muted">No standings yet.</p></main>`;
  const rows = [...(s.rows||[])].sort((a,b) => b.over - a.over || b.rounds - a.rounds), label = new Date(s.month + '-15T12:00:00').toLocaleDateString('en-US', { month:'long', year:'numeric' });
  return `<main>${back()}<div class="pagehead"><h1>Player of the Month</h1></div><div class="muted">${label} · total over quota · 3 rounds to win</div>
    <section class="card list" style="padding:6px 14px">${rows.map((x,i) => `<a class="li" href="#pmonth/${esc(x.pid)}"${x.rounds<3?' style="opacity:.7"':''}><span class="medal">${i+1}</span><div class="name">${esc(nameOf(x.pid))}</div><span class="small muted">${x.rounds} rd${x.rounds>1?'s':''}</span><span class="${x.over>=0?'up':'down'}" style="min-width:34px;text-align:right">${x.over>0?'+':''}${x.over}</span></a>`).join('')}</section>
    <p class="small muted">Tap a player to see their rounds and scorecards.</p></main>`;
};
V.pmonth = pid => {
  const s = S.standings, month = s?.month || todayET().slice(0,7), R = monthRounds(month, pid), row = (s?.rows||[]).find(x => x.pid === pid);
  const label = new Date(month + '-15T12:00:00').toLocaleDateString('en-US', { month:'long' });
  return `<main>${back('#standings','Standings')}<div class="pagehead"><h1>${esc(nameOf(pid))}</h1></div><div class="muted">${label}${row ? ` · ${row.over>0?'+':''}${row.over} over quota · ${row.rounds} round${row.rounds>1?'s':''}` : ''}</div>
    <section class="card list" style="padding:6px 14px">${R.map(r => `<button class="li" data-sco="${esc(pid)}" data-scod="${r.date}" style="width:100%;text-align:left;background:none;border:0;cursor:pointer;color:inherit"><div class="sdate"><b>${fmtDay(r.date,{day:'numeric'})}</b><span>${fmtDay(r.date,{month:'short'})}</span></div><div class="name">${esc(r.course)}<div class="small muted">${r.x.pts} pts · quota ${r.x.quota ?? '—'}</div></div><span class="${r.x.diff>=0?'up':'down'}">${r.x.diff == null ? '' : (r.x.diff>0?'+':'') + r.x.diff}</span></button>`).join('') || '<p class="muted small">No rounds on file this month.</p>'}</section>
    ${row && R.length && R.reduce((a,r) => a + (r.x.diff||0), 0) !== row.over ? '<p class="small muted">Some of this month’s rounds came over from the old app as totals only, so the list may not add up to the standings exactly.</p>' : ''}
    <p class="small muted">Tap a round to see the scorecard.</p></main>`;
};

/* ---- Practice round: try scoring with made-up players, nothing real changes ---- */
const practiceKey = () => todayET() + '-practice-' + Date.now().toString(36);   // a fresh key every time, so an old practice round can never leak in
function practiceCard(){
  if (!isLeaderRole()) return '';
  const pr = Object.values(S.rounds).find(r => isPractice(r.date) && !isTry(r.date));
  if (pr) return `<section class="card"><h2>Practice round</h2><p class="small">${esc(pr.courseName)} · ${pr.status === 'final' ? 'finalized' : 'in progress'}. Nothing in it counts.</p>
    <div class="row"><a class="btn" href="#score/${pr.date}">Score</a><a class="btn ghost" href="#live/${pr.date}">Leaderboard</a><a class="btn ghost" href="#round/${pr.date}">Round page</a><button class="btn ghost danger" id="pracDel" data-date="${pr.date}">Delete practice round</button></div><div class="small" id="pracMsg" role="status"></div></section>`;
  return `<section class="card"><h2>Practice round</h2><p class="small">Try scoring, the leaderboard, finalizing and the report with made-up results. It signs up 8 members and a guest with every game, puts you in Group 1 as the app scorer, and publishes the pairings. Members don’t see it, and nothing touches quotas, standings, history or payments.</p>
    <div class="row"><select id="pracCourse">${sortedCourses().filter(c => c.regular).map(c => `<option value="${esc(c.key)}">${esc(c.name)}</option>`).join('')}</select><button class="btn" id="pracGo">Start practice round</button></div><div class="small" id="pracMsg" role="status"></div></section>`;
}
async function startPractice(){
  // clear out any earlier practice rounds first
  for (const r of Object.values(S.rounds).filter(r => isPractice(r.date) && !isTry(r.date))){ try{ await deletePractice(r.date); }catch(e){} }
  S.edit.hole = null; S.edit.draft = null; S.edit.scoreG = null; S.edit.scoreAs = null;
  const key = practiceKey(), c = S.courses[$('#pracCourse').value], me = S.prof?.pid, by = shortName(S.me)||'', at = now();
  const others = Object.keys(S.members).filter(id => id !== me && S.members[id].active !== false).sort(() => Math.random() - .5).slice(0, 7);
  const ids = [me, ...others].filter(Boolean), all = { skins:true, champ:true, quota:true, ctp:true, blind:true, birdie:true };
  const b = writeBatch(fs);
  b.set(doc(fs, 'rounds/'+key), { courseKey:c.key, courseName:c.name, firstTee:'09:00', groups:3, interval:8, greenFee:'', notes:'Practice round', deadlineMs:Date.now() + 864e5, payByMs:Date.now() + 864e5, status:'open', practice:true, by, at });
  ids.forEach(id => b.set(doc(fs, `signups/${key}/players/${id}`), { pid:id, tee:'', teeRole:'default', games:all, at, by }));
  b.set(doc(fs, `signups/${key}/guests/practice-guest`), { host:me, first:'Pat', last:'Practice', index:15.0, gender:'M', tee:'', games:{ skins:true, champ:true, ctp:true, blind:true, birdie:true }, at, by });
  const order = [me, others[0], 'practice-guest', others[1], ...others.slice(2)].filter(Boolean);
  b.set(doc(fs, 'pairings/'+key), { status:'published', groups:[{ time:'09:00', ids:order.slice(0,4) }, { time:'09:08', ids:order.slice(4,7) }, { time:'09:16', ids:order.slice(7) }], by, at });
  b.set(doc(fs, `live/${key}/groups/0`), { scorer:me, by, at });
  await b.commit();
  location.hash = '#score/'+key;
}
async function fillPractice(date){
  const RG = roundGames(date), b = writeBatch(fs), roll = () => [-1,0,0,0,1,1,1,2][Math.floor(Math.random()*8)];
  RG.P.forEach(p => { const holes = {}; p.H.forEach(x => { if (x.g == null) holes[x.h] = Math.max(2, Math.min(maxGross(x.par, x.s), x.par + x.s + roll())); });
    if (Object.keys(holes).length) b.set(doc(fs, `live/${date}/cards/${p.id}`), clean({ holes, group:p.group, v9:true, final:true, idx: liveOf(date).cards[p.id]?.idx ?? (p.index != null ? +p.index : undefined) }), { merge:true }); });
  await b.commit();
}
async function deletePractice(date){
  const b = writeBatch(fs), paths = new Set();
  for (const c of [`signups/${date}/players`, `signups/${date}/guests`, `live/${date}/cards`, `live/${date}/groups`]){
    const q = await getDocs(collection(fs, c)); q.docs.forEach(d => paths.add(`${c}/${d.id}`));
    // also anything already loaded here
    const known = c.includes('players') ? suOf(date).players : c.includes('guests') ? suOf(date).guests : c.includes('cards') ? liveOf(date).cards : liveOf(date).groups;
    Object.keys(known || {}).forEach(id => paths.add(`${c}/${id}`));
  }
  ['live/'+date, 'pairings/'+date, 'rounds/'+date].forEach(p => paths.add(p));
  paths.forEach(p => b.delete(doc(fs, p)));
  await b.commit(); delete S.rounds[date];
}
document.addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.id === 'pracGo'){ say('pracMsg','Setting up…'); try{ await startPractice(); }catch(err){ say('pracMsg', 'Couldn’t start: ' + (err?.code || err?.message)); } }
  if (b.id === 'pracFill'){ try{ await fillPractice(b.dataset.date); }catch(err){ alert('Couldn’t fill: ' + (err?.code || err?.message)); } }
  if (b.id === 'pracDel'){ if (!await ask('Delete the practice round and everything in it?')) return; watchLive(b.dataset.date);
    try{ await deletePractice(b.dataset.date); say('pracMsg','Deleted.'); render(); }catch(err){ say('pracMsg', 'Couldn’t delete: ' + (err?.code || err?.message)); } }
});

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
  const fk = b.dataset.cash ? 'cashPaid' : 'paid', rec = b.dataset.cash ? { cashPaid:b.checked, cashBy:shortName(S.me)||'', cashAt:now() } : { paid:b.checked, paidBy:shortName(S.me)||'', paidAt:now() };
  try{ await setDoc(doc(fs, path), rec, { merge:true });
    logChange(path, { [fk]:!b.checked }, { [fk]:b.checked }); }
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
    case 'wOut': if (await ask('Leave the waiting list for this round?')){ try{ await deleteDoc(doc(fs, `signups/${b.dataset.date}/wait/${b.dataset.pid}`)); location.hash = '#round/'+b.dataset.date; }catch(err){ say('suMsg', noWrite); } } return;
    case 'wMove': { const d = b.dataset.date, w = suOf(d).wait[b.dataset.pid]; if (!w) return;
      if (!await ask(`Move ${shortName(S.members[w.pid])} from the waiting list into the round?${spotsLeft(S.rounds[d]) <= 0 ? ' The round is full, so this goes over the limit.' : ''}`)) return;
      try{ const { pid, tee, teeRole, games } = w; const v = { pid, tee:tee||'', teeRole:teeRole||'default', games:games||{}, at:now(), by:shortName(S.me)||'' };
        await setDoc(doc(fs, `signups/${d}/players/${pid}`), v, { merge:true }); await deleteDoc(doc(fs, `signups/${d}/wait/${pid}`)); logChange(`signups/${d}/players/${pid}`, null, v); toast(`${shortName(S.members[pid])} is in. Let them know!`); }
      catch(err){ alert(noWrite); } return; }
    case 'pClear': { const r = S.rounds[S.edit.pairDate];   // back to the round's own tee times, all empty
      P.groups = teeTimes(r).map(t => ({ time:t, ids:[] })); render();
      say('pMsg', S.pair[S.edit.pairDate] ? 'Cleared here. Tap Save draft (or Republish) to clear it for everyone.' : 'Cleared.'); return; }
    case 'pAddTime': { const last = P.groups[P.groups.length-1]?.time || S.rounds[S.edit.pairDate].firstTee; let [h,m] = last.split(':').map(Number); m += S.rounds[S.edit.pairDate].interval || 8; h += Math.floor(m/60); m %= 60;
      P.groups.push({ time:`${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`, ids:[] }); render(); return; }
    case 'pAuto': { const r = S.rounds[S.edit.pairDate], L = lineup(r);
      if (S.pairRules === undefined){ say('pAutoMsg', S.pairRulesErr ? 'The pairing rules couldn’t load, so Auto-pair is off. Check your connection and reopen the app.' : 'Still loading the pairing rules. Try again in a second.'); return; }
      // first-group players, then sets with their guests, then everyone else at random (pairing.js)
      const G = autoPair(L, pairRules(), { maxGroups: +r.groups || 6 }), need = Math.max(1, Math.ceil(L.length / 4));
      // timed from the first tee at the round's interval (never repeating a time)
      P.groups = teeTimes(r, G.length).map((t, i) => ({ time:t, ids:G[i] }));
      render(); say('pAutoMsg', (S.edit.prules ? 'Used the saved rules, not the changes you haven’t saved yet. ' : '') + (G.length > need ? `Used ${G.length} tee times instead of ${need} to keep everyone together.` : '')); return; }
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
    const cur = suOf(date).players[pid], r0 = S.rounds[date], wcur = suOf(date).wait[pid];
    const toWait = f.dataset.wait === '1' || (!cur && !leadOn(date) && !myTurn(r0, pid) && spotsLeft(r0) <= 0);
    if (toWait){
      const w = { pid, tee:F.tee||'', teeRole:t?.role||'default', games, at:wcur?.at || now(), by:shortName(S.me)||'' };
      try{ await setDoc(doc(fs, `signups/${date}/wait/${pid}`), w, { merge:true }); S.edit.games = null; location.hash = '#round/'+date;
        toast(wcur ? 'Waiting-list spot updated.' : `You’re on the waiting list (#${waitList(date).length + 1}). If a spot opens for you, it shows on Home.`); }
      catch(err){ say('suMsg', err?.code === 'permission-denied' ? 'Sign-up is closed for this round. Ask a leader.' : noWrite); }
      return;
    }
    const v = { pid, tee:F.tee||'', teeRole:t?.role||'default', games, at:cur?.at || now(), by:shortName(S.me)||'' };
    try{ await setDoc(doc(fs, `signups/${date}/players/${pid}`), v, { merge:true }); if (wcur) deleteDoc(doc(fs, `signups/${date}/wait/${pid}`)).catch(() => {}); if (isLead() && pid !== S.prof?.pid) logChange(`signups/${date}/players/${pid}`, cur || null, v);
      S.edit.games = null; say('suMsg', 'Saved.'); location.hash = '#round/'+date; }
    catch(err){ say('suMsg', err?.code === 'permission-denied' ? 'Sign-up is closed for this round. Ask a leader to add you.' : noWrite); }
  }
  if (f.id === 'gForm2'){
    const idx = num(F.index); if (idx == null || isNaN(idx)){ say('gMsg2','Enter the guest’s Handicap Index.'); return; }
    if (!leadOn(f.dataset.date) && spotsLeft(S.rounds[f.dataset.date]) <= 0){ say('gMsg2','The round is full, so guests can’t be added. Ask a leader.'); return; }
    const games = Object.fromEntries(GAMES.map(x => [x.k, !x.members && !!F['gg_'+x.k]]));
    const tee = F.tee, gender = F.gender === 'F' ? 'F' : 'M';   // the guest's own gender decides the rating, whichever tee they play
    const tt = (courseOf(S.rounds[f.dataset.date])?.tees || []).find(x => x.key === tee);
    if (tt && !rateFor(tt, gender)){ say('gMsg2', `The ${tt.name} tee has no ${gender === 'F' ? 'women' : 'men'}’s rating in the app yet. Pick another tee, or have a leader add it under Courses.`); return; }
    try{ await addDoc(collection(fs, `signups/${f.dataset.date}/guests`), { host:f.dataset.host, first:F.first.trim(), last:F.last.trim(), ghin:F.ghin.trim(), index:idx, gender, tee, games, at:now(), by:shortName(S.me)||'' });
      S.edit.addGuest = false; blurRender(); }
    catch(err){ say('gMsg2', err?.code === 'permission-denied' ? 'Sign-up is closed. Ask a leader to add your guest.' : noWrite); }
  }
  if (f.id === 'rForm'){
    const date = f.dataset.date || F.date; if (!date){ say('rMsg','Pick a date.'); return; }
    if (!f.dataset.date && S.rounds[date]){ say('rMsg','There’s already a round that day.'); return; }
    const c = S.courses[F.courseKey];
    const v = { date, courseKey:F.courseKey, courseName:c?.name||'', firstTee:F.firstTee, groups:+F.groups||6, interval:+F.interval||8, maxPlayers:num(F.maxPlayers) || null, greenFee:num(F.greenFee), notes:F.notes.trim(),
      champIds:F.champ ? (S.rounds[date]?.champIds?.length ? S.rounds[date].champIds : champYearFinalists(+date.slice(0,4) - 1)) : null, champYear:F.champ ? (S.rounds[date]?.champYear || +date.slice(0,4) - 1) : null, deadlineMs:defaultDeadline(date), payByMs:defaultPayBy(date), status:S.rounds[date]?.status || 'open' };
    if (F.champ && !v.champIds?.length){ say('rMsg', `No ${+date.slice(0,4) - 1} Players of the Month are in the app yet, so there are no finalists to add.`); return; }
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

/* ============================================================
   Phase 3: playing the round — scoring, live leaderboard, games,
   finalize, round report
   ============================================================ */
// Live data for a round: live/{date} (CTP, blind draw), live/{date}/groups/{g} (who keeps score in the app),
// live/{date}/cards/{id} (gross scores by hole, paper-card checks)
S.live = {};
const liveW = {};
function watchLive(date){
  if (isTry(date)) return;
  watchRound(date);
  if (!date || liveW[date]) return;
  S.live[date] = S.live[date] || { meta:{}, groups:{}, cards:{} };
  const L = S.live[date];
  liveW[date] = [
    onSnapshot(doc(fs, `live/${date}`), s => { L.meta = s.exists() ? s.data() : {}; render(); }, () => {}),
    onSnapshot(collection(fs, `live/${date}/groups`), s => { L.groups = {}; s.docs.forEach(d => L.groups[d.id] = d.data()); render(); }, () => {}),
    onSnapshot(collection(fs, `live/${date}/cards`), s => { L.cards = {}; s.docs.forEach(d => L.cards[d.id] = { id:d.id, ...d.data() }); render(); }, () => {})
  ];
}
const liveOf = date => S.live[date] || { meta:{}, groups:{}, cards:{} };
const isRoundDay = r => r && String(r.date).slice(0,10) === todayET();
const pubGroups = date => { const p = S.pair[date]; return p && p.status === 'published' ? (p.groups || []) : []; };
const groupOf = (date, id) => pubGroups(date).findIndex(g => g.ids.includes(id));

// Stableford on net score: eagle or better 4, birdie 3, par 2, bogey 1, double bogey or worse 0
const stbl = d => d <= -2 ? 4 : d === -1 ? 3 : d === 0 ? 2 : d === 1 ? 1 : 0;
const pctOf = n => n <= 4 ? [60,40] : n <= 8 ? [50,30,20] : [40,25,20,15];
const r2 = n => Math.round(n * 100) / 100;

// One player's round: per hole gross, strokes, net, points
function scoreOf(x, holes){
  const t = x.tee, pars = t?.pars || [], hcp = t?.hcp || [], n = x.strokes || 0, H = [];
  let pts = 0, gross = 0, thru = 0, f9 = 0, b9 = 0, g9 = 0, gb9 = 0;
  for (let i = 0; i < 18; i++){
    const par = pars[i], s = hcp[i] <= n ? 1 : 0, g = Number.isFinite(holes?.[i+1]) ? holes[i+1] : null;
    if (g == null || !par){ H.push({ h:i+1, par, s, g:null }); continue; }
    const net = g - s, p = stbl(net - par);
    H.push({ h:i+1, par, s, g, net, p, hcp:hcp[i] });
    pts += p; gross += g; thru++; if (i < 9){ f9 += p; g9 += g; } else { b9 += p; gb9 += g; }
  }
  return { H, pts, gross, thru, f9, b9, g9, gb9 };
}
const maxGross = (par, s) => par + 2 + s;   // net double bogey

// Everything about a round's games, computed from the scores so far
function roundGames(date){
  const r = S.rounds[date], L = lineup(r), LV = liveOf(date), cards = LV.cards || {};
  // once finalized, use each member's quota from before this round (finalizing updates it)
  const HP = S.hist[date]?.prev || {}, mq = id => HP[id] ? { ...S.members[id], ...HP[id] } : S.members[id];
  const P = L.map(x => { const m = mq(x.id); const sc = scoreOf(x, cards[x.id]?.holes);
    const quota = x.guest ? null : (m?.quota ?? null);
    return { ...x, ...sc, quota, diff: quota == null ? null : sc.pts - quota, done: sc.thru === 18, final: !!cards[x.id]?.final, group: groupOf(date, x.id) }; });
  const by = Object.fromEntries(P.map(p => [p.id, p]));
  const inG = k => P.filter(p => p.games?.[k] && !(k === 'quota' && (p.guest || !hasQuota(mq(p.id)))));
  const pay = {}; const add = (id, k, amt) => { if (!amt) return; pay[id] = pay[id] || {}; pay[id][k] = (pay[id][k] || 0) + amt; };
  const out = { P, by, pay, games:{} };

  // Skins: net, must be par or better, a tie kills the hole, value carries to the next hole; whole pot split by units won
  { const sp = inG('skins'), pot = 10 * sp.length, holes = []; let carry = 0, units = 0, open = false;
    for (let h = 1; h <= 18; h++){
      if (!sp.length || open || sp.some(p => p.H[h-1].g == null)){ open = true; holes.push({ h, pending:true, carry }); continue; }
      const sc = sp.map(p => ({ id:p.id, net:p.H[h-1].net, par:p.H[h-1].par })), lo = Math.min(...sc.map(x => x.net)), w = sc.filter(x => x.net === lo);
      if (w.length === 1 && lo <= w[0].par){ const u = 1 + carry; units += u; holes.push({ h, win:w[0].id, net:lo, u }); carry = 0; }
      else { carry++; holes.push({ h, tie: w.length > 1 ? w.map(x => x.id) : [], net:lo, over: w.length === 1 }); }
    }
    const per = units ? pot / units : 0, wins = {};
    holes.filter(x => x.win).forEach(x => { wins[x.win] = (wins[x.win] || 0) + x.u; });
    Object.entries(wins).forEach(([id,u]) => add(id, 'Skins', per * u));
    out.games.skins = { n:sp.length, pot, holes, units, per, wins, carry, done: !open && sp.length > 0 };
  }
  // Champion of the Day: most points; tie broken by points on the hardest hole, then the next hardest…
  { const cp = inG('champ'), pot = 5 * cp.length, done = cp.length > 0 && cp.every(p => p.done);
    const byHcp = p => [...p.H].filter(x => x.p != null).sort((a,b) => a.hcp - b.hcp).map(x => x.p);
    const sorted = [...cp].sort((a,b) => { if (b.pts !== a.pts) return b.pts - a.pts; const A = byHcp(a), B = byHcp(b); for (let i = 0; i < 18; i++){ if ((B[i]||0) !== (A[i]||0)) return (B[i]||0) - (A[i]||0); } return 0; });
    let winners = [];
    if (sorted.length){ const top = sorted[0]; winners = sorted.filter(p => p.pts === top.pts && JSON.stringify(byHcp(p)) === JSON.stringify(byHcp(top))).map(p => p.id); }
    const tiedPts = sorted.length > 1 && sorted[1].pts === sorted[0].pts;
    if (done) winners.forEach(id => add(id, 'Champion', pot / winners.length));
    out.games.champ = { n:cp.length, pot, sorted, winners, tiedPts, done };
  }
  // Quota: highest over quota; 1–4 players 60/40, 5–8 50/30/20, 9–12+ 40/25/20/15; ties share the places they cover
  { const qp = inG('quota'), pot = 5 * qp.length, pc = pctOf(qp.length), done = qp.length > 0 && qp.every(p => p.done);
    const sorted = [...qp].sort((a,b) => b.diff - a.diff), places = [];
    let i = 0; while (i < sorted.length && i < pc.length){ const tie = sorted.filter(p => p.diff === sorted[i].diff); const share = pc.slice(i, i + tie.length).reduce((a,b) => a + b, 0);
      places.push({ place:i+1, ids:tie.map(p => p.id), diff:sorted[i].diff, pct:share, each: pot * share / 100 / tie.length }); i += tie.length; }
    if (done) places.forEach(pl => pl.ids.forEach(id => add(id, 'Quota', pl.each)));
    out.games.quota = { n:qp.length, pot, pc, sorted, places, done };
  }
  // Closest to the Pin: one winner per par 3 (par or better); pot split across the par 3s that have a winner
  { const cp = inG('ctp'), pot = 5 * cp.length, ref = P.find(p => p.tee)?.tee, p3 = (ref?.pars || []).map((p,i) => p === 3 ? i+1 : 0).filter(Boolean);
    const W = LV.meta?.ctp || {}, won = p3.filter(h => W[h]?.id), each = won.length ? pot / won.length : 0;
    won.forEach(h => add(W[h].id, 'CTP', each));
    out.games.ctp = { n:cp.length, pot, p3, W, won, each };
  }
  // Blind Draw: one $10 draw per two players; an odd player makes a $5 Blind Squirrel draw
  { const bp = inG('blind'), n = bp.length, draws = [];
    for (let i = 0; i < Math.floor(n/2); i++) draws.push({ k:'d'+(i+1), label:`Draw ${i+1}`, amt:10 });
    if (n % 2) draws.push({ k:'sq', label:'Blind Squirrel', amt:5 });
    const W = LV.meta?.blind || {};
    draws.forEach(d => { if (W[d.k]) add(W[d.k], 'Blind Draw', d.amt); });
    out.games.blind = { n, pot:5*n, draws, W, players:bp };
  }
  // Birdie Pot: natural birdies or better on the GROSS score (strokes never count); pot split per birdie. Collected and paid out in cash.
  { const bp = inG('birdie'), pot = 10 * bp.length, list = [];
    bp.forEach(p => p.H.forEach(x => { if (x.g != null && x.g <= x.par - 1) list.push({ id:p.id, h:x.h, g:x.g, par:x.par }); }));
    list.sort((a,b) => a.h - b.h);
    const each = list.length ? pot / list.length : 0, done = bp.length > 0 && bp.every(p => p.done);
    if (done) list.forEach(b => add(b.id, 'Birdie Pot (cash)', each));
    out.games.birdie = { n:bp.length, pot, list, each, done };
  }
  // Who gets paid: guests' winnings go to the member who brought them
  out.payTo = id => { const p = by[id]; return p?.guest ? p.host : id; };
  // round down to the cent so payouts never exceed the pots
  const fl = n => Math.floor(n * 100 + 1e-6) / 100;
  Object.values(pay).forEach(g => Object.keys(g).forEach(k => g[k] = fl(g[k])));
  out.totals = Object.entries(pay).map(([id, g]) => ({ id, g, zelle: r2(Object.entries(g).filter(([k]) => !k.includes('cash')).reduce((a,[,v]) => a + v, 0)), cash: r2(g['Birdie Pot (cash)'] || 0) })).sort((a,b) => (b.zelle + b.cash) - (a.zelle + a.cash));
  return out;
}

const practiceNote = date => isTry(date) ? `<div class="banner" style="background:#fff4d6;color:#5a4300;border-color:#e8c66a"><b>Practice.</b> This stays on your phone. Nothing is saved and nobody else sees it.</div>` : isPractice(date) ? `<div class="banner" style="background:#fff4d6;color:#5a4300;border-color:#e8c66a"><b>Practice round.</b> Nothing here touches real quotas, standings, history or payments. Delete it from Admin → Practice round when you’re done.</div>` : '';
/* ---- Score (the group's app scorer) ---- */
/* ---- Try scoring: any member practices on the real scoring screens with three made-up players.
   It all stays on this phone: nothing is written to the database, nobody else sees it, and it resets on Start over. ---- */
const TRY = 'try-practice', isTry = d => d === TRY;
const TRY_GUESTS = [['try-g1','Pat','Practice',12.4], ['try-g2','Chris','Sample',18.0], ['try-g3','Sam','Demo',23.6]];
const TRY_GAMES = { skins:true, champ:true, quota:true, ctp:true, blind:true, birdie:true };
function ensureTry(){
  const T = S.tryR, me = S.prof?.pid; if (!T || !me) return false;
  const c = S.courses[T.courseKey]; if (!c) return false;
  S.rounds[TRY] = { date:TRY, courseKey:c.key, courseName:c.name, firstTee:'09:00', groups:1, interval:8, status:'open', notes:'Try scoring' };
  S.su[TRY] = { players:{ [me]:{ pid:me, tee:'', games:{ ...TRY_GAMES }, at:'1' } },
    guests:Object.fromEntries(TRY_GUESTS.map(([id, first, last, index], i) => [id, { id, host:me, first, last, index, gender:'M', tee:'', games:{ ...TRY_GAMES, quota:false }, at:String(i + 2) }])) };
  S.pair[TRY] = { status:'published', groups:[{ ids:[me, ...TRY_GUESTS.map(x => x[0])], time:'09:00' }] };
  S.live[TRY] = S.live[TRY] || { meta:{}, groups:{}, cards:{} };
  return true;
}
const tryGone = () => `<main>${back('#try','Try scoring')}<div class="banner">This practice round has ended. Start a new one from Try scoring.</div><a class="btn" href="#try">Try scoring</a></main>`;
const rback = d => isTry(d) ? back('#try','Try scoring') : back('#round/'+d,'Round');
V.try = () => {
  const T = S.tryR, regs = sortedCourses().filter(c => c.regular && (c.tees||[]).length), c = T && S.courses[T.courseKey];
  const done = T ? Object.values(S.live[TRY]?.cards || {}).reduce((n, x) => Math.max(n, Object.keys(x.holes || {}).length), 0) : 0;
  return `<main>${back('#home','Home')}<div class="pagehead"><h1>Try scoring</h1></div>
    <p>Practice scoring a round before you play. You and three made-up players on a real FPG course, using the same screens you’ll use on game day.</p>
    <div class="banner good">Practice only. It stays on this phone, nothing is saved, and nobody else sees it.</div>
    ${T && c ? `<section class="card"><h2>Your practice round</h2><p class="small" style="margin-top:-4px">${esc(c.name)} · ${done} of 18 holes scored</p>
      <div class="row"><a class="btn" href="#score/${TRY}">Keep scoring</a><a class="btn ghost" href="#live/${TRY}">Leaderboard</a><button class="btn ghost" id="tryReset">Start over</button></div></section>` : ''}
    <section class="card"><h2>${T ? 'Start a new practice round' : 'Start practicing'}</h2>
      <label class="form" style="display:grid;gap:4px;font-weight:600;font-size:14px">Course<select id="tryCourse">${regs.map(x => `<option value="${esc(x.key)}"${(T ? T.courseKey : nextRound()?.courseKey) === x.key ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
      <div class="row" style="margin-top:12px"><button class="btn big" id="tryGo"${regs.length ? '' : ' disabled'}>Start practice</button></div></section>
    <section class="card"><h2>How scoring works</h2><ol class="small" style="margin:0;padding-left:20px;display:grid;gap:8px">
      <li>At the course, your group picks two scorers: one keeps the paper card, one uses the app.</li>
      <li>The app scorer opens <b>Score</b> and taps <b>I’m scoring in the app</b>.</li>
      <li>After each hole, set each player’s strokes with <b>−</b> and <b>+</b>, then tap <b>Save</b>. Enter the strokes they actually took. The app adds handicap strokes for you.</li>
      <li>On a par 3, pick who’s closest to the pin. They need par or better.</li>
      <li>After 9 holes, check the app against the paper card. Tap any wrong number to fix it.</li>
      <li>After 18, check the back 9 and save the round. Hand the paper card to the Game Coordinator.</li></ol></section></main>`;
};
// Scoring buttons in a practice round change only this phone's copy
async function tryAction(b){
  const LV = S.live[TRY], me = S.prof?.pid;
  switch (b.id){
    case 'claimScore': LV.groups[0] = { scorer:me }; S.edit.scoreG = 0; render(); return;
    case 'scSave': { const D = S.edit.draft; if (!D) return;
      Object.entries(D.v).forEach(([id, v]) => { const c = LV.cards[id] = LV.cards[id] || { id }, old = c.holes?.[D.h];
        c.holes = { ...(c.holes || {}), [D.h]:v }; c.group = 0; if (old !== v){ if (D.h <= 9 && c.v9) c.v9 = false; if (c.final) c.final = false; } });
      const h = D.h, RG = roundGames(TRY), par3 = RG.by[Object.keys(D.v)[0]]?.H[h-1]?.par === 3;
      if (!par3 && h < 18) S.edit.hole = h + 1; S.edit.draft = null; render(); const m = `Hole ${h} saved.${par3 ? ' Closest to the pin below.' : ''}`; say('scMsg', m); setTimeout(() => say('scMsg', m), 400); return; }
    case 'okF9': case 'okB9': Object.keys(LV.cards).forEach(id => { LV.cards[id].v9 = true; if (b.id === 'okB9'){ LV.cards[id].final = true; LV.cards[id].finalBy = shortName(S.me) || ''; } });
      if (b.id === 'okF9') S.edit.hole = 10; else S.edit.fixing = false; render(); return;
    case 'reopen': Object.values(LV.cards).forEach(c => c.final = false); render(); return;
    case 'ctpSet': { const id = $('#ctpWho').value, h = b.dataset.h, cur = LV.meta.ctp?.[h];
      if (cur && cur.id !== id && !await ask(`Replace ${shortOf(cur.id)} as closest on hole ${h}?`)) return;
      LV.meta.ctp = { ...(LV.meta.ctp || {}), [h]:{ id, g:0 } }; if (+h < 18){ S.edit.hole = +h + 1; S.edit.draft = null; } render();
      const m = `${shortOf(id)} is closest on hole ${h}.${+h < 18 ? ` Now on hole ${+h + 1}.` : ''}`; say('scMsg', m); setTimeout(() => say('scMsg', m), 400); return; }
    case 'ctpClr': { const m = { ...(LV.meta.ctp || {}) }; delete m[b.dataset.h]; LV.meta.ctp = m; render(); return; }
    default: toast('That’s not part of practice. On game day, a leader does it.'); return;
  }
}
const TRY_LOCAL = new Set(['claimScore','scSave','okF9','okB9','reopen','ctpSet','ctpClr','finGo','unfinal','pracFill']);
document.addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (b?.id === 'tryGo'){ S.tryR = { courseKey:$('#tryCourse').value }; S.live[TRY] = { meta:{}, groups:{}, cards:{} }; S.edit.scoreG = null; S.edit.hole = null; S.edit.draft = null; S.edit.fixing = false; location.hash = '#score/' + TRY; return; }
  if (b?.id === 'tryReset'){ if (!await ask('Start over? This practice round is cleared from this phone.')) return;
    S.tryR = null; delete S.live[TRY]; delete S.rounds[TRY]; delete S.su[TRY]; delete S.pair[TRY]; S.edit.scoreG = null; S.edit.hole = null; S.edit.draft = null; render(); return; }
  if (!b || !TRY_LOCAL.has(b.id) || !isTry(b.dataset.date || S.arg.split('/')[0])) return;
  e.stopImmediatePropagation(); e.preventDefault(); if (ensureTry()) tryAction(b);
}, true);
const tryCard = () => `<section class="card"><h2>New to scoring in the app?</h2><p class="small" style="margin-top:-4px">Practice a round with made-up players. It stays on your phone and nothing is saved.</p><a class="btn ghost" href="#try">Try scoring</a></section>`;

V.score = date => {
  if (isTry(date) && !ensureTry()) return tryGone();
  const r = S.rounds[date]; if (!r) return `<main>${back()}<p class="muted">Round not found.</p></main>`;
  watchLive(date);
  const G = pubGroups(date), LV = liveOf(date), me = S.prof?.pid;
  if (!G.length) return `<main>${rback(date)}<div class="banner">Pairings aren’t published yet. Scoring opens once a leader publishes the groups.</div></main>`;
  let gi = S.edit.scoreG ?? groupOf(date, me);
  if (gi < 0 && !leadOn(date)) return `<main>${rback(date)}<div class="banner">You’re not in a group for this round. Ask a leader or the Game Coordinator.</div><a class="btn ghost" href="#live/${date}">Leaderboard</a></main>`;
  if (gi < 0 || gi >= G.length){ return `<main>${rback(date)}<div class="pagehead"><h1>Which group?</h1></div>
    <div class="pgroups">${G.map((g,i) => `<button class="pg" data-pickg="${i}" style="text-align:left;cursor:pointer"><div class="pgt"><b>${fmtTime(g.time)}</b> · Group ${i+1}</div>${g.ids.map(id => `<div>${esc(shortOf(id))}</div>`).join('')}</button>`).join('')}</div></main>`; }
  const grp = G[gi], who = LV.groups[gi]?.scorer, mine = who === me;
  const RG = roundGames(date), ids = grp.ids.filter(id => RG.by[id]);
  const head = `${rback(date)}${practiceNote(date)}<div class="pagehead"><h1>Group ${gi+1}</h1><a class="btn ghost" href="#live/${date}">Leaderboard</a></div>
    <div class="muted">${esc(r.courseName)} · ${fmtTime(grp.time)} · ${ids.map(id => esc(shortOf(id))).join(', ')}</div>`;
  if (!mine && !(leadOn(date) && S.edit.scoreAs === gi)){
    return `<main>${head}<section class="card"><h2>Who’s keeping score in the app?</h2>
      ${who ? `<p><b>${esc(nameOf(who))}</b> is scoring this group in the app.</p>` : '<p class="muted">Nobody yet. Your group picks two scorers at the course: one keeps the paper card, one uses the app.</p>'}
      <div class="row"><button class="btn" id="claimScore" data-date="${date}" data-g="${gi}">${who ? 'Take over scoring' : 'I’m scoring in the app'}</button>${leadOn(date) && who ? `<button class="btn ghost" id="leadScore" data-g="${gi}">Fix scores as a leader</button>` : ''}</div>
      <p class="small muted">The other scorer keeps the paper card. After 9 and 18 holes you’ll check the app against it.</p></section>
      ${leadOn(date) && S.edit.scoreG != null ? '<button class="linkbtn" id="otherG">Pick another group</button>' : ''}</main>`;
  }
  const P = ids.map(id => RG.by[id]), cards = LV.cards;
  const hole = S.edit.hole || Math.min(18, (Math.min(...P.map(p => p.thru)) || 0) + 1);
  const par = P[0]?.H[hole-1]?.par, D = S.edit.draft && S.edit.draft.h === hole && S.edit.draft.d === date ? S.edit.draft : (S.edit.draft = { d:date, h:hole, v:Object.fromEntries(P.map(p => [p.id, p.H[hole-1].g ?? p.H[hole-1].par])) });
  P.forEach(p => { if (!Number.isFinite(D.v[p.id])) D.v[p.id] = p.H[hole-1].g ?? p.H[hole-1].par; });
  const allIn = n0 => P.every(p => p.H.slice(n0, n0 + 9).every(x => x.g != null));
  const needF = allIn(0) && P.some(p => !cards[p.id]?.v9), needB = !needF && allIn(9) && P.some(p => !cards[p.id]?.final);
  const isFinal = P.every(p => cards[p.id]?.final);
  const check = which => { const n0 = which === 'f' ? 0 : 9, hs = Array.from({length:9}, (_,i) => n0 + i);
    return `<section class="card" style="border:2px solid var(--gold)"><h2>Check the ${which === 'f' ? 'front 9' : 'back 9'} against the paper card</h2>
    <table class="chk9"><thead><tr><th scope="col" class="sr">Hole</th>${hs.map(i => `<th scope="col">${i+1}</th>`).join('')}<th scope="col">${which === 'f' ? 'Out' : 'In'}</th></tr>
      <tr class="parrow"><th scope="row" class="sr">Par</th>${hs.map(i => `<td>${P[0].H[i].par}</td>`).join('')}<td>${hs.reduce((t,i) => t + P[0].H[i].par, 0)}</td></tr></thead><tbody>
    ${P.map(p => `<tr class="pname"><th colspan="11" scope="rowgroup">${esc(shortOf(p.id))}</th></tr><tr><td class="sr"></td>${hs.map(i => `<td><button class="chkcell ${(d => d <= -2 ? 's-eag' : d === -1 ? 's-bir' : d === 1 ? 's-bog' : d >= 2 ? 's-dbl' : '')(p.H[i].g - p.H[i].par)}" data-goto="${i+1}" aria-label="${esc(shortOf(p.id))} hole ${i+1}: ${p.H[i].g}. Tap to fix">${p.H[i].g}</button></td>`).join('')}<td><b>${which === 'f' ? p.g9 : p.gb9}</b></td></tr>`).join('')}</tbody></table>
    <p class="small">Par row in grey. Red birdie, blue eagle, orange bogey, light blue double or worse, plain par. Compare every player’s strokes on each hole with the paper card. If one is wrong, tap that number to go to the hole and fix it.</p>
    <div class="row"><button class="btn" id="${which === 'f' ? 'okF9' : 'okB9'}" data-date="${date}">${which === 'f' ? 'Front 9 matches ✓' : 'Back 9 matches. Save the round ✓'}</button></div></section>`; };
  const ctpW = LV.meta?.ctp?.[hole];
  if (isFinal && !S.edit.fixing){
    // Round done: show the group's results and where to go next, not the scoring controls
    const allG = pubGroups(date), doneG = allG.filter(g => g.ids.every(id => cards[id]?.final)).length, all = doneG === allG.length;
    const mine = P.slice().sort((a,b) => b.pts - a.pts);
    const myCtp = Object.entries(LV.meta?.ctp || {}).filter(([,w]) => w.g === gi);
    return `<main>${head}
      <section class="card" style="border:2px solid var(--green)"><h2>Group ${gi+1} is done ✓</h2><p class="small" style="margin-top:-4px">All 18 holes checked against the paper card and saved. Hand the paper card to the Game Coordinator.</p>
        <table class="compact" style="width:100%;margin-top:8px"><thead><tr><th>Player</th><th class="num">Gross</th><th class="num">Pts</th><th class="num">+/− Q</th></tr></thead><tbody>
        ${mine.map(p => `<tr data-sco="${esc(p.id)}" data-scod="${date}" tabindex="0" style="cursor:pointer"><td>${esc(shortOf(p.id))}</td><td class="num">${p.gross}</td><td class="num"><b>${p.pts}</b></td><td class="num ${p.diff == null ? '' : p.diff >= 0 ? 'up' : 'down'}">${p.diff == null ? '—' : (p.diff > 0 ? '+' : '') + p.diff}</td></tr>`).join('')}</tbody></table>
        ${myCtp.length ? `<p class="small">Closest to the pin from your group: ${myCtp.map(([h,w]) => `hole ${h} ${esc(shortOf(w.id))}`).join(', ')}</p>` : ''}
        <p class="small muted">Tap a player for their scorecard.</p></section>
      <section class="card"><h2>What’s next</h2>
        <p class="small" style="margin-top:-4px"><b>${doneG} of ${allG.length}</b> groups finished.${all ? ' Everyone’s in. The Game Coordinator can do the blind draw and finalize.' : ' Results and payouts are final once every group is in and the Game Coordinator finalizes.'}</p>
        <div class="row"><a class="btn" href="#live/${date}" data-lbtab-go="board">Live leaderboard</a><a class="btn ghost" href="#live/${date}" data-lbtab-go="games">See the games</a></div>
        ${isTry(date) ? `<p class="small">That’s the whole round. On game day you’d hand the paper card to the Game Coordinator. <a href="#try">Back to Try scoring</a></p>` : ''}
        ${leadOn(date) && !isTry(date) ? `<div class="row" style="margin-top:8px">${all ? `<a class="btn gold" href="#finalize/${date}">Blind draw &amp; finalize</a>` : ''}<button class="btn ghost" id="otherG">Score another group</button></div>` : ''}
      </section>
      <div class="row" style="justify-content:center"><button class="linkbtn" id="fixScore">Found a mistake? Reopen to fix a score</button></div></main>`;
  }
  return `<main>${head}
    ${isFinal ? `<section class="card"><h2>Fixing a saved card</h2><p class="small">Pick the hole, fix it and save. Then check the nine again against the paper card.</p><div class="row"><button class="btn ghost" id="reopen" data-date="${date}">Reopen the card</button><button class="btn ghost" id="doneFix">Back to summary</button></div></section>` : ''}
    ${!isFinal && needF ? check('f') : ''}${!isFinal && needB ? check('b') : ''}
    <div class="row" style="justify-content:center"><label for="holeSel"><b>Hole</b></label><select id="holeSel">${P[0].H.map(x => `<option value="${x.h}"${x.h === hole ? ' selected' : ''}>${x.h} · par ${x.par}${P.every(p => p.H[x.h-1].g != null) ? ' ✓' : ''}</option>`).join('')}</select></div>
    <div class="steps">${P.map((p,i) => { const x = p.H[hole-1], v = D.v[p.id], dd = v - x.par;   // scorer sees plain gross vs par; strokes are applied behind the scenes
      return `<div class="st ${i%2?'':'alt'}"><div><b>${esc(shortOf(p.id))}</b><div class="small muted">${p.thru ? `${p.pts} pts thru ${p.thru}` : 'No holes yet'}${p.quota != null ? ` · quota ${p.quota}` : ''}</div></div>
        <div class="stepper"><button data-inc="${p.id}" data-by="-1" aria-label="${esc(shortOf(p.id))} one less"${v <= 1 ? ' disabled' : ''}>−</button><output class="${dd <= -2 ? 's-eag' : dd === -1 ? 's-bir' : dd === 1 ? 's-bog' : dd >= 2 ? 's-dbl' : ''}">${v}</output><button data-inc="${p.id}" data-by="1" aria-label="${esc(shortOf(p.id))} one more"${v >= maxGross(x.par, x.s) ? ' disabled' : ''}>+</button></div></div>`; }).join('')}</div>
    <div class="small muted" style="text-align:center">Enter the strokes each player actually took. Handicap strokes are applied automatically.</div>
    <div class="row" style="justify-content:center"><button class="btn big" id="scSave" data-date="${date}">Save hole ${hole}</button></div>
    <div class="small" id="scMsg" role="status" style="text-align:center"></div>
    ${par === 3 ? `<section class="card" style="border:2px solid var(--gold)"><h2>Closest to the Pin · Hole ${hole}</h2>
      <p class="small">${ctpW ? `Now closest: <b>${esc(nameOf(ctpW.id))}</b> (set by Group ${ctpW.g+1})` : 'Nobody yet.'}</p>
      ${(() => { const el = P.filter(p => p.games?.ctp && p.H[hole-1].g != null && p.H[hole-1].g <= par);
        return el.length ? `<div class="row"><select id="ctpWho">${el.map(p => `<option value="${esc(p.id)}">${esc(shortOf(p.id))} (${p.H[hole-1].g})</option>`).join('')}</select><button class="btn gold" id="ctpSet" data-date="${date}" data-h="${hole}" data-g="${gi}">Our player is closest</button>${ctpW && ctpW.g === gi ? `<button class="linkbtn danger" id="ctpClr" data-date="${date}" data-h="${hole}">Clear</button>` : ''}</div>`
          : '<p class="small muted">Save this hole first. Only players in the CTP game who made par or better can win it.</p>'; })()}
      <p class="small muted">Tap only if your player’s ball is closer than the current marker. It replaces the earlier group’s winner.</p>
      ${hole < 18 && P.every(p => p.H[hole-1].g != null) ? `<button class="btn ghost" id="ctpNext" data-h="${hole}">Nobody closer · go to hole ${hole + 1}</button>` : ''}</section>` : ''}
    ${leadOn(date) ? '<button class="linkbtn" id="otherG">Score another group</button>' : ''}</main>`;
};

/* ---- Live leaderboard: every game ---- */
/* ---- Player of the Year championship: a contest inside a normal round. The finalists (that year's Players of the Month)
   are saved on the round, ranked by Stableford points, ties broken the same way as Champion of the Day. Read-only. ---- */
const champYearFinalists = yr => S.potm && +S.potm.year === yr ? [...new Set((S.potm.winners || []).map(w => w.pid).filter(Boolean))] : [];
function champHTML(RG, r){
  const ids = r.champIds || [], byHcp = p => [...p.H].filter(x => x.p != null).sort((a,b) => a.hcp - b.hcp).map(x => x.p);
  const dv = p => p.diff ?? -999;
  const cmp = (a,b) => { if (dv(b) !== dv(a)) return dv(b) - dv(a); const A = byHcp(a), B = byHcp(b); for (let i = 0; i < 18; i++){ if ((B[i]||0) !== (A[i]||0)) return (B[i]||0) - (A[i]||0); } return (b.thru||0) - (a.thru||0); };
  const inR = RG.P.filter(p => ids.includes(p.id)).sort(cmp), out = ids.filter(id => !inR.some(p => p.id === id));
  const done = inR.length > 0 && (r.status === 'final' || inR.every(p => p.done)), top = inR[0];
  const tied = top && inR.filter(p => dv(p) === dv(top)).length > 1, sg = d => d == null ? '—' : (d > 0 ? '+' : '') + d;
  const banner = done && top ? `<div class="card" style="background:linear-gradient(135deg,#0f3d22,#1A6B3A);color:#fff;border:2px solid #C9A84C;text-align:center">
      <div style="font:400 15px var(--display);letter-spacing:1px;color:#C9A84C">${esc(r.champYear || '')} FPG PLAYER OF THE YEAR</div><div style="font-size:34px;margin:4px 0">🏆</div>
      <div style="font:400 30px/1.1 var(--display)">${esc(nameOf(top.id))}</div><div class="small" style="opacity:.9;margin-top:4px">${sg(top.diff)} over quota (${top.pts} pts on a ${top.quota ?? '—'} quota)${tied ? ' · tie broken by the hardest holes' : ''}</div></div>` : '';
  return `${banner}<section class="card"><h2>Championship standings</h2><div class="small muted" style="margin-top:-6px">${esc(r.champYear ? r.champYear + ' ' : '')}Players of the Month · most points over your quota wins · ties broken like Champion of the Day</div>
    <div class="tablewrap"><table class="compact"><thead><tr><th>#</th><th>Finalist</th><th class="num">Thru</th><th class="num">Pts</th><th class="num">+/−</th></tr></thead><tbody>
    ${inR.map((p,i) => `<tr data-sco="${esc(p.id)}" data-scod="${r.date}" tabindex="0" style="cursor:pointer"${i === 0 && done ? ' class="sel"' : ''}><td>${i === 0 && done ? '🏆' : i+1}</td><td class="wrap">${esc(shortOf(p.id))}${p.final ? ' ✓' : ''}<div class="small muted">G${p.group+1} · quota ${p.quota ?? '—'}</div></td><td class="num">${p.thru === 18 ? 'F' : p.thru || '—'}</td><td class="num">${p.pts}</td><td class="num"><b>${sg(p.diff)}</b></td></tr>`).join('') || '<tr><td colspan="5" class="muted">No finalists have teed off yet.</td></tr>'}</tbody></table></div>
    ${out.length ? `<p class="small muted">Not in this round: ${out.map(id => esc(shortOf(id))).join(', ')}</p>` : ''}
    <p class="small muted" style="margin-bottom:0">Everyone else plays the usual games. This tab just ranks the finalists. Tap a finalist for their card.</p></section>`;
}

/* ---- WhatsApp recap: the round's winners, payouts and what's next, with a little Sting Ray sass ---- */
function recapText(date, extra){
  const r = S.rounds[date], RG = roundGames(date), g = RG.games, P = RG.P;
  const nn = id => { const m = S.members[id]; if (m) return callName(m); const p = P.find(x => x.id === id); return p?.name ? String(p.name).replace(/ \(guest\)$/, '') : shortOf(id); };
  let seed = [...date].reduce((a, ch) => a * 31 + ch.charCodeAt(0) >>> 0, 7);
  const pick = arr => arr[(seed = (seed * 1103515245 + 12345) >>> 0) % arr.length];
  const day = fmtDay(date, { weekday:'long', month:'long', day:'numeric' }), L = [];
  L.push(`⛳ *FPG Recap · ${r.courseName}*`, `_${day}_`, '');
  L.push(pick([`${P.length} brave souls teed it up. Here’s who went home happy and who went home quiet. 😏`, `${P.length} players, 18 holes, and more excuses than birdies. Here’s how it shook out:`, `The scores are in, the egos are bruised, and the Zelle notifications are about to go off. ${P.length} played:`, `${P.length} of us showed up. Some of us showed off. Here’s the damage:`]), '');
  if (r.champIds?.length){ const fz = P.filter(p => r.champIds.includes(p.id) && p.diff != null).sort((a,b) => b.diff - a.diff);
    if (fz[0]){ const t = fz[0], tie = fz.filter(p => p.diff === t.diff).length > 1;
      L.push(`👑 *${r.champYear || ''} FPG PLAYER OF THE YEAR: ${nn(t.id).toUpperCase()}* 👑`, `   ${t.diff > 0 ? '+' : ''}${t.diff} over quota${tie ? ' and won the tiebreak on the hardest holes' : ''}. ${r.champIds.length} of the best came to play and one walked off with the crown. ${pick(['The rest of y’all have 12 months to get right. 😤', 'Bow down and pass the Gatorade. 🏆', 'Tell your grandkids you were there.'])}`);
      if (fz.length > 1) L.push(`   Runners-up: ${fz.slice(1, 3).map(p => `${nn(p.id)} (${p.diff > 0 ? '+' : ''}${p.diff})`).join(', ')}`); L.push(''); } }
  const c = g.champ;
  if (c.winners?.length) L.push(`🏆 *Champion of the Day:* ${c.winners.map(nn).join(' & ')} with ${c.sorted[0]?.pts} points${c.tiedPts ? ' (won the tiebreak on the hardest holes, ice cold 🥶)' : ''} · ${money(c.pot / c.winners.length)}${c.winners.length > 1 ? ' each' : ''}`,
    `   ${pick(['Somebody check that scorecard twice. 👀', 'Drinks are on them. We don’t make the rules. Okay, we do.', 'Frame it. It may not happen again. 😂', 'Bow down, peasants. 👑'])}`, '');
  const q = g.quota;
  if (q.places?.length){ L.push('📈 *Quota*'); q.places.forEach(pl => L.push(`   ${pl.place}. ${pl.ids.map(nn).join(', ')} (${pl.diff > 0 ? '+' : ''}${pl.diff}) · ${money(pl.each)}${pl.ids.length > 1 ? ' each' : ''}`)); L.push(''); }
  const k = g.skins, sk = Object.entries(k.wins || {});
  if (sk.length){ L.push(`💰 *Skins* (${money(k.per)} each)`); sk.sort((a,b) => b[1] - a[1]).forEach(([id,u]) => { const hs = k.holes.filter(x => x.win === id).map(x => x.h); L.push(`   ${nn(id)} · ${u} skin${u > 1 ? 's' : ''} (hole${hs.length > 1 ? 's' : ''} ${hs.join(', ')}) · ${money(k.per * u)}`); });
    if (sk.length === 1) L.push(`   ${pick(['Greedy. We love to see it. 🐷', 'One player, all the skins. The rest of us just walked.'])}`); L.push(''); }
  else if (k.n) L.push(`💰 *Skins:* Nobody. Not one. The skins pot is still laughing at us. 🤡`, '');
  const ct = g.ctp, cw = Object.entries(ct.W || {}).filter(([, v]) => v?.id);
  if (cw.length){ L.push(`🎯 *Closest to the Pin*`); cw.forEach(([h, v]) => L.push(`   Hole ${h}: ${nn(v.id)} · ${money(ct.each)}`)); L.push(''); }
  else if (ct.n) L.push(`🎯 *Closest to the Pin:* Nobody hit it close enough to brag about. Shocking. 🙄`, '');
  const bd = g.birdie;
  if (bd.list?.length){ L.push(`🐦 *Birdie Pot* (${money(bd.each)} a bird)`); const by = {}; bd.list.forEach(b => (by[b.id] = by[b.id] || []).push(b)); Object.entries(by).forEach(([id, bs]) => L.push(`   ${nn(id)} · ${bs.map(b => `#${b.h}${b.g - b.par <= -2 ? ' (EAGLE! 🦅)' : ''}`).join(', ')} · ${money(bd.each * bs.length)}`)); L.push(''); }
  const bl = g.blind, bw = (bl.draws || []).filter(d => bl.W?.[d.k]);
  if (bw.length){ L.push(`🎲 *Blind Draw*`); bw.forEach(d => L.push(`   ${nn(bl.W[d.k])} · ${money(d.amt)}${/squirrel/i.test(d.label) ? ' (the Blind Squirrel found a nut 🐿️)' : ''}`)); L.push(''); }
  const mem = P.filter(p => !p.guest && p.diff != null).sort((a,b) => b.diff - a.diff);
  if (mem.length > 2){ const hot = mem[0]; L.push(`🔥 *Hot hand:* ${nn(hot.id)} went ${hot.diff > 0 ? '+' : ''}${hot.diff} on quota. ${pick(['Handicap committee has been notified. 🚨', 'Sandbagger? We’re just asking questions. 🤔', 'Somebody’s been practicing. Or lying. 🤷🏾‍♂️'])}`, ''); }
  const nx = roundsSorted().filter(x => x.date > date && !isPractice(x.date) && !x.cancelled)[0];
  if (nx) L.push(`📅 *Next up:* ${fmtDay(nx.date, { weekday:'long', month:'short', day:'numeric' })} at ${nx.courseName}, first tee ${fmtTime(nx.firstTee)}.${nx.champIds?.length ? ' 🏆 It’s the Championship!' : ''} Sign up in the app by ${fmtWhen(nx.deadlineMs || defaultDeadline(nx.date))}.`, `   ${pick(['Redemption awaits. Bring your A game, or at least your wallet. 💸', 'Come get your money back. Or donate more. Either way. 😂', 'Fresh week, fresh excuses.'])}`, '');
  if (String(extra || '').trim()) L.push(`📣 ${String(extra).trim()}`, '');
  L.push(`Payouts go out by Zelle${g.birdie.list?.length ? ', Birdie Pot in cash' : ''}. Holler at me if something looks off.`, '', 'Good Golf, Good Friends, Good Times', 'Sting Ray 🐟');
  return L.join('\n');
}
function recapCard(date){
  if (!leadOn(date) || isPractice(date)) return '';
  const extra = S.edit.recapX?.[date] || '';
  return `<section class="card noprint"><h2>WhatsApp recap</h2><p class="small muted" style="margin-top:-6px">Winners, payouts and the next round, with some attitude. Add any news, then copy it into the group chat.</p>
    <label class="form" style="display:grid;gap:4px;font-weight:600;font-size:14px">Announcements (optional)<textarea id="recapX" data-date="${date}" rows="2" placeholder="Dues are open: Zelle $50 to floridaplayersgroup@gmail.com by Jan 31">${esc(extra)}</textarea></label>
    <pre id="recapTxt" style="white-space:pre-wrap;font:14px/1.45 var(--body, Inter, sans-serif);background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:12px;margin:10px 0;max-height:320px;overflow:auto">${esc(recapText(date, extra))}</pre>
    <div class="row"><button class="btn gold" id="recapCopy" data-date="${date}">Copy for WhatsApp</button>${navigator.share ? `<button class="btn ghost" id="recapShare" data-date="${date}">Share…</button>` : ''}<span class="small" id="recapMsg" role="status"></span></div></section>`;
}
document.addEventListener('input', e => { if (e.target.id !== 'recapX') return; const d = e.target.dataset.date; S.edit.recapX = { ...(S.edit.recapX || {}), [d]:e.target.value }; const t = document.getElementById('recapTxt'); if (t) t.textContent = recapText(d, e.target.value); });
document.addEventListener('click', async e => { const b = e.target.closest('#recapCopy,#recapShare'); if (!b) return; const d = b.dataset.date, txt = recapText(d, S.edit.recapX?.[d] || '');
  if (b.id === 'recapShare'){ try{ await navigator.share({ text:txt }); }catch(_){} return; }
  try{ await navigator.clipboard.writeText(txt); say('recapMsg', 'Copied. Paste it in the FPG WhatsApp.'); }catch(_){ const t = document.getElementById('recapTxt'); const rg = document.createRange(); rg.selectNodeContents(t); const s = getSelection(); s.removeAllRanges(); s.addRange(rg); say('recapMsg', 'Selected. Tap Copy.'); } });

V.live = date => {
  if (isTry(date) && !ensureTry()) return tryGone();
  const r = S.rounds[date]; if (!r) return `<main>${back()}<p class="muted">Round not found.</p></main>`;
  watchLive(date);
  const RG = roundGames(date), g = RG.games, me = S.prof?.pid, final = r.status === 'final';
  const P = [...RG.P].sort((a,b) => b.pts - a.pts || b.thru - a.thru);
  const tab = S.edit.lbTab || (r.champIds?.length ? 'champ' : 'board'), T = (k, n) => `<button class="tabbtn${tab === k ? ' on' : ''}" data-lbtab="${k}">${n}</button>`;
  let body = '';
  if (tab === 'board' && S.edit.lbMode === 'match') body = matchHTML(date, RG.P.map(p => ({ id:p.id, name:shortOf(p.id), tee:p.tee, H:p.H.map(x => ({ par:x.par, g:x.g })) })));
  else if (tab === 'board') body = `<div class="tablewrap"><table class="compact"><thead><tr><th>#</th><th>Player</th><th class="num">Thru</th><th class="num">Pts</th><th class="num">+/− Q</th></tr></thead><tbody>
    ${P.map((p,i) => `<tr data-sco="${esc(p.id)}" data-scod="${date}" tabindex="0" style="cursor:pointer"${p.id === me ? ' class="sel"' : ''}><td>${i+1}</td><td class="wrap">${esc(shortOf(p.id))}${p.final ? ' ✓' : ''}<div class="small muted">G${p.group+1} · ${p.tee ? esc(p.tee.name) : ''} · ${p.strokes ?? 0} str</div></td><td class="num">${p.thru === 18 ? 'F' : p.thru || '—'}</td><td class="num"><b>${p.pts}</b></td><td class="num ${p.diff == null ? '' : p.diff >= 0 ? 'up' : 'down'}">${p.diff == null ? '—' : (p.diff > 0 ? '+' : '') + p.diff}</td></tr>`).join('')}</tbody></table></div>
    <p class="small muted">+/− Q is points against quota so far. ✓ = card checked and saved. Tap a player for their scorecard.</p>`;
  if (tab === 'games') body = gamesHTML(RG, date);
  if (tab === 'card') body = cardsHTML(RG, date);
  if (tab === 'champ') body = r.champIds?.length ? champHTML(RG, r) : '';
  return `<main>${rback(date)}${practiceNote(date)}<div class="pagehead"><h1>${final ? 'Results' : 'Leaderboard'}</h1>${!final && groupOf(date, me) >= 0 || (!final && leadOn(date)) ? `<a class="btn" href="#score/${date}">Score</a>` : ''}</div>
    <div class="muted">${esc(r.courseName)} · ${isTry(date) ? 'Practice round' : fmtDay(date,{weekday:'long',month:'short',day:'numeric'})}${final ? ' · Final' : ''}</div>
    <div class="tabs2">${r.champIds?.length ? T('champ','🏆 Championship') : ''}${T('board','Leaderboard')}${T('games','Games')}${T('card','Scorecards')}</div>
    ${tab === 'board' ? `<div class="seg" role="group" aria-label="Show"><button data-lbm="all" aria-pressed="${S.edit.lbMode !== 'match'}">Everyone</button><button data-lbm="match" aria-pressed="${S.edit.lbMode === 'match'}">My match</button></div>` : ''}${body}
    ${leadOn(date) && !final && isPractice(date) && !isTry(date) ? `<button class="btn ghost" id="pracFill" data-date="${date}" style="margin-top:12px">Practice: fill every unplayed hole with made-up scores</button>` : ''}
    ${leadOn(date) && !final && !isTry(date) ? `<a class="btn gold" href="#finalize/${date}" style="margin-top:12px">Blind draw &amp; finalize</a>` : ''}
    ${final ? `<div class="row" style="margin-top:12px"><a class="btn ghost" href="#report/${date}">Round report (PDF)</a>${leadOn(date) ? `<button class="btn ghost" id="unfinal" data-date="${date}">Reopen for corrections</button>` : ''}</div>` : ''}</main>`;
};
function gamesHTML(RG, date){
  const g = RG.games, nm = id => esc(shortOf(id)), sec = (t, sub, b) => `<section class="card"><h2>${t}</h2><div class="small muted" style="margin-top:-6px">${sub}</div>${b}</section>`;
  const k = g.skins, c = g.champ, q = g.quota, ct = g.ctp, bl = g.blind, bd = g.birdie;
  return sec('Skins', `${k.n} in · pot ${money(k.pot)} · net, par or better, ties carry over`,
      `<div class="list">${Object.entries(k.wins).map(([id,u]) => `<div class="li"><div class="name">${nm(id)}</div><span class="small muted">${u} skin${u>1?'s':''}</span><b>${money(k.per*u)}</b></div>`).join('') || '<div class="small muted">No skins won yet.</div>'}</div>
      <div class="small" style="margin-top:6px">${k.holes.filter(x => !x.pending).map(x => x.win ? `<b>${x.h}</b>: ${nm(x.win)}${x.u > 1 ? ` (${x.u})` : ''}` : `${x.h}: —`).join(' · ')}${k.carry && !k.done ? ` · carrying ${k.carry}` : ''}</div>`)
    + sec('Champion of the Day', `${c.n} in · pot ${money(c.pot)} · most points, winner takes all`,
      `<div class="list">${c.sorted.slice(0,3).map((p,i) => `<div class="li"><span class="medal">${i+1}</span><div class="name">${nm(p.id)}</div><span class="small muted">thru ${p.thru}</span><b>${p.pts}</b></div>`).join('') || '<div class="small muted">Nobody in yet.</div>'}</div>
      ${c.done && c.winners.length ? `<div class="small">Winner: <b>${c.winners.map(nm).join(' & ')}</b>${c.tiedPts ? ' (tie broken by the hardest holes)' : ''} · ${money(c.pot / c.winners.length)}</div>` : ''}`)
    + sec('Quota', `${q.n} in · pot ${money(q.pot)} · pays ${q.pc.join('/')}`,
      `<div class="list">${q.places.map(pl => `<div class="li"><span class="medal">${pl.place}</span><div class="name">${pl.ids.map(nm).join(', ')}</div><span class="${pl.diff>=0?'up':'down'}">${pl.diff>0?'+':''}${pl.diff}</span><b>${money(pl.each)}</b></div>`).join('') || '<div class="small muted">Nobody in yet.</div>'}</div>`)
    + sec('Closest to the Pin', `${ct.n} in · pot ${money(ct.pot)} · par or better · split across par 3s won`,
      `<div class="list">${ct.p3.map(h => `<div class="li"><span class="small muted">Hole ${h}</span><div class="name">${ct.W[h] ? nm(ct.W[h].id) : '—'}</div><b>${ct.W[h] ? money(ct.each) : ''}</b></div>`).join('')}</div>`)
    + sec('Blind Draw', `${bl.n} in · pot ${money(bl.pot)} · drawn with chips`,
      `<div class="list">${bl.draws.map(d => `<div class="li"><span class="small muted">${d.label}</span><div class="name">${bl.W[d.k] ? nm(bl.W[d.k]) : '—'}</div><b>${money(d.amt)}</b></div>`).join('') || '<div class="small muted">Nobody in.</div>'}</div>`)
    + sec('Birdie Pot (cash)', `${bd.n} in · pot ${money(bd.pot)} · natural birdies or better, gross score (no strokes)`,
      `<div class="list">${bd.list.map(b => `<div class="li"><span class="small muted">Hole ${b.h}</span><div class="name">${nm(b.id)}</div><span class="small">${b.g - b.par <= -2 ? 'eagle' : 'birdie'}</span></div>`).join('') || '<div class="small muted">No natural birdies yet.</div>'}</div>
      ${bd.list.length ? `<div class="small">${bd.list.length} birdie${bd.list.length>1?'s':''} · ${money(bd.each)} each${bd.done ? '' : ' so far'}</div>` : ''}`);
}
function cardsHTML(RG, date){
  const G = pubGroups(date);
  return G.map((grp, gi) => { const P = grp.ids.map(id => RG.by[id]).filter(Boolean); if (!P.length) return '';
    const pars = P[0].H.map(x => x.par);
    const row = (lab, f, cls='') => `<tr class="${cls}"><th>${lab}</th>${[0,1].map(n => P[0].H.slice(n*9, n*9+9).map((x,i) => `<td>${f(n*9+i)}</td>`).join('') + `<td><b>${n ? '' : ''}</b></td>`).join('')}</tr>`;
    return `<section class="card" style="padding:12px"><h2>Group ${gi+1} · ${fmtTime(grp.time)}</h2><div class="tablewrap"><table class="card9"><thead><tr><th>Hole</th>${Array.from({length:18},(_,i) => `<th>${i+1}</th>${i === 8 ? '<th>Out</th>' : ''}`).join('')}<th>In</th><th>Pts</th></tr></thead><tbody>
      <tr><th>Par</th>${pars.map((p,i) => `<td>${p}</td>${i === 8 ? `<td>${pars.slice(0,9).reduce((a,b)=>a+b,0)}</td>` : ''}`).join('')}<td>${pars.slice(9).reduce((a,b)=>a+b,0)}</td><td></td></tr>
      ${P.map(p => `<tr><th class="wrap">${esc(shortOf(p.id))}</th>${p.H.map((x,i) => { const dd = x.g == null ? null : x.net - x.par; return `<td class="${dd == null ? '' : dd <= -2 ? 's-eag' : dd === -1 ? 's-bir' : dd === 1 ? 's-bog' : dd >= 2 ? 's-dbl' : ''}">${x.g ?? ''}${x.s ? '<sup>•</sup>' : ''}</td>${i === 8 ? `<td>${p.g9 || ''}</td>` : ''}`; }).join('')}<td>${p.gb9 || ''}</td><td><b>${p.pts}</b></td></tr>`).join('')}
      </tbody></table></div><div class="small muted">• stroke hole · colors show net score</div></section>`; }).join('') || '<p class="muted">Pairings aren’t published.</p>';
}

/* ---- Finalize (leaders and the Game Coordinator) ---- */
V.finalize = date => {
  if (!leadOn(date)) return `<main><p class="muted">Leaders only.</p></main>`;
  const r = S.rounds[date]; if (!r) return `<main>${back()}<p class="muted">Round not found.</p></main>`;
  watchLive(date);
  const RG = roundGames(date), g = RG.games, bl = g.blind, LV = liveOf(date);
  const notDone = RG.P.filter(p => !p.done), notChecked = RG.P.filter(p => p.done && !p.final);
  // one win per player: anyone already drawn in another draw is left off the list
  const BW = LV.meta?.blind || {};
  const opts = (sel, k) => { const taken = new Set(Object.entries(BW).filter(([kk,v]) => kk !== k && v && bl.draws.some(d => d.k === kk)).map(([,v]) => v));
    return `<option value="">— pick —</option>` + bl.players.filter(p => !taken.has(p.id) || p.id === sel).map(p => `<option value="${esc(p.id)}"${sel === p.id ? ' selected' : ''}>${esc(shortOf(p.id))}</option>`).join(''); };
  const dupes = bl.draws.map(d => BW[d.k]).filter(Boolean).filter((v,i,a) => a.indexOf(v) !== i);
  return `<main>${back('#live/'+date,'Leaderboard')}${practiceNote(date)}<div class="pagehead"><h1>Finalize</h1></div><div class="muted">${esc(r.courseName)} · ${fmtDay(date)}</div>
    ${r.status === 'final' ? `<div class="banner">This round was finalized${r.finalBy ? ` by ${esc(r.finalBy)}` : ''}. Finalizing again replaces the results.</div>` : ''}
    <section class="card"><h2>Blind Draw</h2><div class="small muted" style="margin-top:-6px">${bl.n} players · ${bl.draws.filter(d=>d.amt===10).length} draws at $10${bl.draws.some(d=>d.k==='sq') ? ' + Blind Squirrel at $5' : ''} · one win per player</div>
      ${dupes.length ? `<div class="banner">${dupes.map(id => esc(shortOf(id))).join(', ')} won more than one draw. Each player can win only once. Fix the draws before finalizing.</div>` : ''}
      ${bl.draws.length ? `<div class="blindList">${bl.draws.map(d => `<label class="blindRow"><span><b>${d.label}</b><small>${money(d.amt)}</small></span><select class="blindSel" data-date="${date}" data-k="${d.k}">${opts(BW[d.k], d.k)}</select></label>`).join('')}</div>` : '<p class="small muted">Nobody signed up for the Blind Draw.</p>'}</section>
    ${notDone.length ? `<div class="banner">Not finished: ${notDone.map(p => `${esc(shortOf(p.id))} (thru ${p.thru})`).join(', ')}. Finish or fix their scores first.</div>` : ''}
    ${notChecked.length ? `<div class="banner">Not checked against the paper card: ${notChecked.map(p => esc(shortOf(p.id))).join(', ')}.</div>` : ''}
    ${payoutsHTML(RG)}
    <section class="card"><h2>Finalize the round</h2><p class="small">${isPractice(date) ? '<b>Practice:</b> marks the round final and opens the report. Nothing real is updated. ' : ''}Saves the results to history, updates everyone’s quota (average of their last 3 rounds) and the Player of the Month race${S.gc?.pid ? ', and ends the Game Coordinator role' : ''}.</p>
      <div class="row"><button class="btn" id="finGo" data-date="${date}"${notDone.length || dupes.length ? ' disabled' : ''}>Finalize round</button><span class="small" id="finMsg" role="status"></span></div></section></main>`;
};
function payoutsHTML(RG){
  const T = RG.totals, nm = id => esc(nameOf(id)), toId = RG.payTo;
  const handle = id => { const p = S.priv[id]; return p?.payHandle ? `${esc(p.payMethod || 'Zelle')} ${esc(p.payHandle)}` : ''; };
  const sum = T.reduce((a,x) => a + x.zelle, 0), cash = T.reduce((a,x) => a + x.cash, 0);
  return `<section class="card"><h2>Payouts</h2><div class="small muted" style="margin-top:-6px">Zelle ${money(sum)}${cash ? ` · cash ${money(cash)}` : ''}. Guest winnings go to the member who brought them.</div>
    <div class="tablewrap"><table class="compact"><thead><tr><th>Player</th><th>Games</th><th class="num">Zelle</th>${cash ? '<th class="num">Cash</th>' : ''}</tr></thead><tbody>
    ${T.map(x => { const to = toId(x.id); return `<tr><td class="wrap">${nm(x.id)}${to !== x.id ? `<div class="small muted">pay ${esc(shortOf(to))}</div>` : ''}${isLead() && handle(to) ? `<div class="small muted">${handle(to)}</div>` : ''}</td><td class="wrap small">${Object.entries(x.g).map(([k,v]) => `${k.replace(' (cash)','')} ${money(v)}`).join(', ')}</td><td class="num">${x.zelle ? money(x.zelle) : ''}</td>${cash ? `<td class="num">${x.cash ? money(x.cash) : ''}</td>` : ''}</tr>`; }).join('') || '<tr><td colspan="4" class="muted">No winnings yet.</td></tr>'}
    </tbody></table></div></section>`;
}
/* ---- Post-round scorecard email: when a round is finalized, each member who played gets their card by email.
   Sent by a small Google Apps Script on Ray's Workspace account (apps-script/Scorecard-Mailer.gs), from ray.elmore@powerflightgolf.com.
   Members with an email on record only: guests are skipped. Saturday rounds only, never practice or side rounds.
   The script emails each round once; finalizing again doesn't send duplicates. ---- */
const SCORECARD_MAIL_URL = 'https://script.google.com/macros/s/AKfycbyIFL8JM8Ne_J4wTDzjMSi0fWej4SxVCLhymP4Xq-9KmumBFMp_pjlBWT5BuzADWprOng/exec';   // paste the Apps Script web app address here (ends in /exec). Blank = scorecard emails off.
const GAME_NAME = { skins:'Skins', champ:'Champion of the Day', quota:'Quota', ctp:'Closest to the Pin', blind:'Blind Draw', birdie:'Birdie Pot' };
function mailCell(g, par, s){
  if (!g) return '<td style="padding:4px 0;text-align:center;color:#9a9a9a;border:1px solid #e3e3e3">·</td>';
  const d = g - par, st = d <= -2 ? 'background:#C9A84C;color:#1c1c1c;font-weight:800' : d === -1 ? 'background:#c62828;color:#fff;font-weight:800'
    : d === 0 ? 'color:#1c1c1c' : d === 1 ? 'background:#dbe7f5;color:#1c1c1c' : 'background:#9fb9d8;color:#1c1c1c';
  return `<td style="padding:4px 0;text-align:center;border:1px solid #e3e3e3;${st}">${g}${s ? `<sup style="font-size:9px;color:${d === -1 ? '#fff' : '#1A6B3A'}">${'•'.repeat(s)}</sup>` : ''}</td>`;
}
function mailCard(date, H, x, nextQ){
  const m = S.members[x.pid] || {}, nm = shortName(m) || x.name || '', when = fmtDay(date, { weekday:'long', month:'long', day:'numeric', year:'numeric' }), course = H.course || '';
  const pars = x.pars || [], holes = x.holes || [], has = holes.some(h => h && h.g);
  const sign = v => v == null ? '—' : (v > 0 ? '+' : '') + v;
  const tile = (l, v) => `<td style="padding:8px 4px;text-align:center;border:1px solid #e3e3e3;width:25%"><div style="font-size:11px;color:#6b6b6b;text-transform:uppercase;letter-spacing:.5px">${l}</div><div style="font-size:20px;font-weight:800;color:#1A6B3A">${v}</div></td>`;
  const c = 'padding:4px 0;text-align:center;border:1px solid #e3e3e3';
  const nine = a => { const hs = Array.from({ length:9 }, (_, i) => a + i); let g = 0, pp = 0, pr = 0, n = 0;
    hs.forEach(h => { const v = holes[h-1] || {}; pr += pars[h-1] || 0; if (v.g){ g += v.g; pp += v.p || 0; n++; } });
    return `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:13px;margin-top:8px">
      <tr style="background:#1A6B3A;color:#fff;font-weight:700"><td style="${c};text-align:left;padding-left:6px;width:52px">Hole</td>${hs.map(h => `<td style="${c}">${h}</td>`).join('')}<td style="${c};width:40px">${a === 1 ? 'Out' : 'In'}</td></tr>
      <tr style="color:#6b6b6b"><td style="${c};text-align:left;padding-left:6px">Par</td>${hs.map(h => `<td style="${c}">${pars[h-1] ?? ''}</td>`).join('')}<td style="${c}">${pr}</td></tr>
      <tr><td style="${c};text-align:left;padding-left:6px;font-weight:700">Score</td>${hs.map(h => mailCell(holes[h-1]?.g, pars[h-1], holes[h-1]?.s)).join('')}<td style="${c};font-weight:800">${n ? g : '·'}</td></tr>
      <tr style="color:#1A6B3A"><td style="${c};text-align:left;padding-left:6px">Points</td>${hs.map(h => `<td style="${c}">${holes[h-1]?.g ? (holes[h-1].p ?? '') : ''}</td>`).join('')}<td style="${c};font-weight:800">${n ? pp : ''}</td></tr></table>`; };
  // what they won: their own games, plus anything their guests won that's paid to them
  const won = [];
  (H.payouts || []).filter(p => p.id === x.pid || (p.payTo === x.pid && p.id !== x.pid)).forEach(p => Object.entries(p.g || {}).filter(([, v]) => v > 0)
    .forEach(([k, v]) => won.push([`${GAME_NAME[k] || k}${p.id !== x.pid ? ` (your guest ${String(p.name || '').replace(/ \(guest\)$/, '')})` : ''}`, v])));
  const wonHTML = won.length ? `<div style="margin-top:16px;padding:12px 14px;background:#f6efd6;border-left:4px solid #C9A84C;border-radius:6px">
      <div style="font-weight:800;color:#1A6B3A;margin-bottom:4px">Your winnings</div>
      ${won.map(w => `<div style="font-size:14px;padding:2px 0">${esc(w[0])}: <b>${money(w[1])}</b></div>`).join('')}</div>` : '';
  const strokesLine = `${x.tee ? esc(x.tee) + ' tee · ' : ''}${x.strokes ?? 0} handicap stroke${x.strokes === 1 ? '' : 's'}${x.index != null ? ` (index ${fmtIdx(x.index)})` : ''}`;
  const html = `<div style="background:#f3f3f0;padding:16px 8px;font-family:Arial,Helvetica,sans-serif;color:#1c1c1c">
    <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;border:1px solid #e3e3e3">
    <div style="background:#1A6B3A;color:#fff;padding:16px 18px;border-bottom:4px solid #C9A84C">
      <div style="font-size:12px;letter-spacing:1px;color:#C9A84C;font-weight:700">FLORIDA PLAYERS GROUP</div>
      <div style="font-size:20px;font-weight:800;margin-top:2px">${esc(nm)}’s scorecard</div>
      <div style="font-size:13px;opacity:.9;margin-top:2px">${esc(when)}${course ? ' · ' + esc(course) : ''}</div>
      <div style="font-size:12px;opacity:.85;margin-top:2px">${strokesLine}</div></div>
    <div style="padding:16px 18px">
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse"><tr>
        ${tile('Points', x.pts ?? '—')}${tile('Strokes', x.gross || '—')}${tile('Quota', x.quota ?? '—')}${tile('+/− Quota', sign(x.diff))}</tr></table>
      ${has ? nine(1) + nine(10) + `<div style="margin-top:6px;font-size:12px;color:#6b6b6b">Scores are the strokes you took. A dot (•) marks a hole where you got a handicap stroke.</div>` : '<div style="margin-top:12px;font-size:13px;color:#6b6b6b">Hole-by-hole scores weren’t kept in the app for you this round, so only your totals are shown.</div>'}
      ${wonHTML}
      <div style="margin-top:16px;font-size:14px">${nextQ != null ? `Your quota for the next round: <b>${nextQ}</b>` : 'You need three FPG rounds to get a quota.'}</div>
      <div style="margin-top:16px;font-size:12px;color:#6b6b6b">This is your official card for the round, finalized by FPG. If something looks wrong, reply to this email.<br><a href="https://fpg.powerflightgolf.com/" style="color:#1A6B3A">Open the FPG app</a></div>
    </div></div></div>`;
  const text = [`${nm}'s FPG scorecard · ${when}${course ? ' · ' + course : ''}`, strokesLine.replace(/&[^;]+;/g, ''), '',
    `Points: ${x.pts ?? '—'}   Strokes: ${x.gross || '—'}   Quota: ${x.quota ?? '—'}   +/- Quota: ${sign(x.diff)}`,
    ...(has ? ['', 'Hole:  ' + Array.from({ length:18 }, (_, i) => String(i + 1).padStart(3)).join(''), 'Par:   ' + pars.map(v => String(v ?? '').padStart(3)).join(''),
      'Score: ' + Array.from({ length:18 }, (_, i) => String(holes[i]?.g || '-').padStart(3)).join(''), 'Pts:   ' + Array.from({ length:18 }, (_, i) => String(holes[i]?.g ? (holes[i].p ?? '') : '-').padStart(3)).join('')] : []),
    ...(won.length ? ['', 'Your winnings:', ...won.map(w => `  ${w[0]}: ${money(w[1])}`)] : []),
    '', nextQ != null ? `Your quota for the next round: ${nextQ}` : 'You need three FPG rounds to get a quota.', '', 'If something looks wrong, reply to this email.'].join('\n');
  return { to:String(S.priv[x.pid]?.email || '').trim(), name:nm, html, text };
}
async function mailScorecards(date, H, nextQ){
  if (!SCORECARD_MAIL_URL || isPractice(date) || isTry(date)) return null;
  const mem = (H.players || []).filter(x => !x.guest && x.pid && S.members[x.pid]);
  const cards = mem.filter(x => String(S.priv[x.pid]?.email || '').trim()).map(x => mailCard(date, H, x, nextQ[x.pid] ?? S.members[x.pid]?.quota ?? null));
  const noEmail = mem.filter(x => !String(S.priv[x.pid]?.email || '').trim()).map(x => shortName(S.members[x.pid]));
  if (!cards.length) return { sent:0, noEmail };
  const idToken = await S.user.getIdToken();
  const res = await fetch(SCORECARD_MAIL_URL, { method:'POST', headers:{ 'Content-Type':'text/plain;charset=utf-8' }, body:JSON.stringify({ idToken, date, cards }) });
  return { ...(await res.json()), noEmail };
}
const mailNote = r => !r ? '' : r.already ? 'Scorecards were already emailed for this round.' : r.ok ? `Scorecards emailed to ${r.sent} player${r.sent === 1 ? '' : 's'}.${r.noEmail?.length ? ` No email on record for ${r.noEmail.join(', ')}.` : ''}${r.failed?.length ? ` Couldn’t send to ${r.failed.join(', ')}.` : ''}` : `Scorecard emails didn’t send: ${r.error || 'unknown error'}.`;

async function finalizeRound(date){
  if (isPractice(date)){ await setDoc(doc(fs, 'rounds/'+date), { status:'final', finalBy:shortName(S.me)||'', finalAt:now() }, { merge:true }); return; }
  const r = S.rounds[date], RG = roundGames(date), by = shortName(S.me) || '', at = now(), month = date.slice(0,7);
  const prev = S.hist[date]?.prev || {};
  const b = writeBatch(fs);
  const players = RG.P.map(p => ({ pid: p.guest ? null : p.id, name: p.guest ? p.name : null, guest:p.guest, host:p.host || null, pts:p.pts, gross:p.gross, quota:p.quota, diff:p.diff, group:p.group+1, tee:p.tee?.name || null, index:p.index ?? null, strokes:p.strokes ?? 0, pars:p.H.map(x => x.par || null), holes:p.H.map(x => ({ g:x.g, p:x.p ?? null, s:x.s || 0 })), won:r2(RG.totals.find(t => t.id === p.id) ? RG.totals.find(t => t.id === p.id).zelle + RG.totals.find(t => t.id === p.id).cash : 0) }));
  // quotas: average of the last 3 rounds (keep what they were before, so finalizing twice is safe)
  const newPrev = {}, nextQ = {};
  RG.P.filter(p => !p.guest && S.members[p.id]).forEach(p => { const m = S.members[p.id], base = prev[p.id] || { recent:m.recent || [], quota:m.quota ?? null };
    newPrev[p.id] = base; const recent = [p.pts, ...(base.recent || [])].slice(0,3);
    const quota = recent.length >= 3 ? Math.round(recent.reduce((a,b) => a + b, 0) / 3) : base.quota;
    nextQ[p.id] = quota ?? null; b.set(doc(fs, 'members/'+p.id), { recent, quota, by, at }, { merge:true }); });
  const games = clean({ skins:{ pot:RG.games.skins.pot, holes:RG.games.skins.holes.filter(x => x.win).map(x => ({ h:x.h, id:x.win, u:x.u })), per:RG.games.skins.per },
    champ:{ pot:RG.games.champ.pot, winners:RG.games.champ.winners }, quota:{ pot:RG.games.quota.pot, places:RG.games.quota.places },
    ctp:{ pot:RG.games.ctp.pot, W:RG.games.ctp.W, each:RG.games.ctp.each }, blind:{ draws:RG.games.blind.draws, W:RG.games.blind.W },
    birdie:{ pot:RG.games.birdie.pot, list:RG.games.birdie.list, each:RG.games.birdie.each } });
  const payouts = RG.totals.map(t => ({ id:t.id, name:nameOf(t.id), payTo:RG.payTo(t.id), g:t.g, zelle:t.zelle, cash:t.cash }));
  b.set(doc(fs, 'history/'+date), clean({ course:r.courseName, players, games, payouts, prev:{ ...prev, ...newPrev }, final:true, by, byUid:S.user?.uid || null, at }));
  // Player of the Month race, rebuilt from this month's results (members only)
  // the month's race = what came over from the old app (base) + rounds finalized here
  const st = S.standings?.month === month ? S.standings : null, base = st ? (st.base || st.rows || []) : [];
  const rows = Object.fromEntries(base.map(x => [x.pid, { pid:x.pid, over:x.over, rounds:x.rounds }]));
  const H = { ...S.hist, [date]:{ date, players, final:true } };
  Object.values(H).filter(h => h.date.startsWith(month) && h.final).forEach(h => (h.players||[]).filter(x => !x.guest && x.pid && x.diff != null).forEach(x => { rows[x.pid] = rows[x.pid] || { pid:x.pid, over:0, rounds:0 }; rows[x.pid].over += x.diff; rows[x.pid].rounds++; }));
  b.set(doc(fs, 'settings/standings'), clean({ month, base, rows:Object.values(rows), by, at }));
  // Player of the Month: crowned when the month's last scheduled round is finalized,
  // or (if that was missed) when the first round of the next month is finalized
  const crown = (m, list) => { const el = list.filter(x => x.rounds >= 3); if (!el.length) return null;
    const top = Math.max(...el.map(x => x.over)); return { month:m, pids:el.filter(x => x.over === top).map(x => x.pid), over:top }; };
  const lastOfMonth = !Object.keys(S.rounds).some(d => d > date && d.startsWith(month));
  const wins = [];
  if (S.standings?.month && S.standings.month < month) wins.push(crown(S.standings.month, S.standings.rows || []));
  if (lastOfMonth) wins.push(crown(month, Object.values(rows)));
  const P0 = S.potm || { year:+month.slice(0,4), winners:[] };
  let potm = { ...P0, winners:[...(P0.winners || [])] };
  wins.filter(Boolean).forEach(w => { const yr = +w.month.slice(0,4);
    if (yr > (potm.year || 0)) potm = { year:yr, poy:{ month:`${yr+1}-01`, label:'Player of the Year tournament' }, winners:[] };
    potm.winners = potm.winners.filter(x => x.month !== w.month);
    w.pids.forEach(pid => potm.winners.push({ month:w.month, pid, over:w.over })); });
  potm.winners.sort((a,b) => a.month.localeCompare(b.month));
  if (wins.some(Boolean)) b.set(doc(fs, 'settings/potm'), clean({ ...potm, by, at }));
  b.set(doc(fs, 'rounds/'+date), { status:'final', finalBy:by, finalAt:at }, { merge:true });
  const endGC = !!S.gc?.pid;
  await b.commit();
  logChange('rounds/'+date, { status:r.status || 'open' }, { status:'final' });
  let mail = null;
  try{ mail = await mailScorecards(date, { course:r.courseName, players, payouts }, nextQ); }catch(err){ mail = { ok:false, error:'couldn’t reach the mailer' }; }
  if (endGC) await deleteDoc(doc(fs, 'settings/gc')).catch(() => {});
  return mail;
}

/* ---- Round report: print or save as PDF ---- */
V.report = date => {
  const r = S.rounds[date]; if (!r) return `<main>${back()}<p class="muted">Round not found.</p></main>`;
  watchLive(date);
  const RG = roundGames(date), P = [...RG.P].sort((a,b) => b.pts - a.pts);
  return `<main class="report">${back('#live/'+date,'Results')}${recapCard(date)}<div class="row noprint"><button class="btn" id="printRep">Save as PDF / Print</button></div>
    ${practiceNote(date)}<div class="rephead"><img src="fpg-logo.jpg" alt="" width="64" height="64"><div><h1>Florida Players Group · Round Report</h1><div>${esc(r.courseName)} · ${fmtDay(date,{weekday:'long',month:'long',day:'numeric',year:'numeric'})}</div><div class="small muted">${MOTTO}${r.finalBy ? ` · finalized by ${esc(r.finalBy)}` : ''}</div></div></div>
    <h2>Results</h2><table class="compact"><thead><tr><th>#</th><th>Player</th><th>Tee</th><th class="num">Gross</th><th class="num">Pts</th><th class="num">Quota</th><th class="num">+/−</th></tr></thead><tbody>
    ${P.map((p,i) => `<tr><td>${i+1}</td><td>${esc(nameOf(p.id))}</td><td>${p.tee ? esc(p.tee.name) : ''}</td><td class="num">${p.gross}</td><td class="num">${p.pts}</td><td class="num">${p.quota ?? '—'}</td><td class="num">${p.diff == null ? '' : (p.diff>0?'+':'') + p.diff}</td></tr>`).join('')}</tbody></table>
    <h2>Games</h2>${gamesHTML(RG, date)}
    ${payoutsHTML(RG)}</main>`;
};

/* ---- actions ---- */
document.addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  const date = b.dataset.date || S.arg.split('/')[0];
  if (b.dataset.pickg != null){ S.edit.scoreG = +b.dataset.pickg; S.edit.hole = null; S.edit.draft = null; render(); return; }
  if (b.dataset.lbtab){ S.edit.lbTab = b.dataset.lbtab; render(); return; }
  if (b.dataset.goto){ S.edit.hole = +b.dataset.goto; S.edit.draft = null; render(); document.getElementById('holeSel')?.scrollIntoView({ behavior:'smooth', block:'start' }); return; }
  if (b.dataset.inc){ const D = S.edit.draft; if (!D) return; const RG = roundGames(D.d), x = RG.by[b.dataset.inc].H[D.h-1];
    D.v[b.dataset.inc] = Math.max(1, Math.min(maxGross(x.par, x.s), D.v[b.dataset.inc] + +b.dataset.by)); render(); return; }
  switch (b.id){
    case 'claimScore': { const gi = +b.dataset.g, cur = liveOf(date).groups[gi]?.scorer;
      if (cur && cur !== S.prof?.pid && !await ask(`${nameOf(cur)} is scoring this group. Take over?`)) return;
      try{ await setDoc(doc(fs, `live/${date}/groups/${gi}`), { scorer:S.prof.pid, by:shortName(S.me)||'', at:now() }); S.edit.scoreG = gi; }catch(err){ alert(noWrite); } return; }
    case 'leadScore': S.edit.scoreAs = +b.dataset.g; render(); return;
    case 'fixScore': S.edit.fixing = true; render(); return;
    case 'doneFix': S.edit.fixing = false; render(); return;
    case 'otherG': S.edit.scoreG = -1; S.edit.scoreAs = null; S.edit.hole = null; S.edit.draft = null; render(); return;
    case 'scSave': { const D = S.edit.draft, LV = liveOf(date), gi = S.edit.scoreG ?? groupOf(date, S.prof?.pid); say('scMsg','Saving…');
      try{ const bt = writeBatch(fs);
        const RG0 = roundGames(date);
        Object.entries(D.v).forEach(([id, v]) => { const c = LV.cards[id] || {}, holes = { ...(c.holes||{}), [D.h]:v }, upd = { holes, group:gi, by:shortName(S.me)||'', at:now() };
          if (c.idx == null && RG0.by[id]?.index != null) upd.idx = +RG0.by[id].index;
          if (D.h <= 9 && c.v9 && c.holes?.[D.h] !== v) upd.v9 = false; if (c.final && c.holes?.[D.h] !== v) upd.final = false;
          bt.set(doc(fs, `live/${date}/cards/${id}`), upd, { merge:true }); });
        const st = await queued(bt.commit(), `Hole ${D.h}`); const h = D.h, RG = roundGames(date), par3 = RG.by[Object.keys(D.v)[0]].H[h-1].par === 3;
        if (!par3 && h < 18) S.edit.hole = h + 1; S.edit.draft = null; render(); const m = `Hole ${h} ${st === 'queued' ? 'saved on this phone. It will send when you have signal.' : 'saved.'}${par3 ? ' Closest to the pin below.' : ''}`; say('scMsg', m); setTimeout(() => say('scMsg', m), 400);
      }catch(err){ say('scMsg', err?.code === 'permission-denied' ? 'Only this group’s app scorer can save. Tap “Take over scoring” if that’s you now.' : noWrite); } return; }
    case 'okF9': case 'okB9': { const gi = S.edit.scoreG ?? groupOf(date, S.prof?.pid), ids = pubGroups(date)[gi].ids, bt = writeBatch(fs);
      ids.forEach(id => bt.set(doc(fs, `live/${date}/cards/${id}`), b.id === 'okF9' ? { v9:true } : { v9:true, final:true, finalBy:shortName(S.me)||'', finalAt:now() }, { merge:true }));
      try{ const st = await queued(bt.commit(), 'The card check'); if (b.id === 'okF9') S.edit.hole = 10; else S.edit.fixing = false; render(); if (st === 'queued') toast(offlineNote); }catch(err){ alert(noWrite); } return; }
    case 'reopen': { const gi = S.edit.scoreG ?? groupOf(date, S.prof?.pid), bt = writeBatch(fs);
      pubGroups(date)[gi].ids.forEach(id => bt.set(doc(fs, `live/${date}/cards/${id}`), { final:false }, { merge:true }));
      try{ await bt.commit(); }catch(err){ alert(noWrite); } return; }
    case 'ctpSet': { const id = $('#ctpWho').value, h = b.dataset.h, cur = liveOf(date).meta?.ctp?.[h];
      if (cur && cur.id !== id && !await ask(`Replace ${nameOf(cur.id)} as closest on hole ${h}?`)) return;
      try{ const st = await queued(setDoc(doc(fs, `live/${date}`), { ctp:{ [h]:{ id, g:+b.dataset.g, by:shortName(S.me)||'', at:now() } } }, { merge:true }), 'Closest to the pin'); if (st === 'queued') toast(offlineNote);
        if (+h < 18){ S.edit.hole = +h + 1; S.edit.draft = null; } render(); const m = `${shortOf(id)} is closest on hole ${h}.${+h < 18 ? ` Now on hole ${+h + 1}.` : ''}`; say('scMsg', m); setTimeout(() => say('scMsg', m), 400); }catch(err){ alert(noWrite); } return; }
    case 'ctpNext': { const h = +b.dataset.h; if (h < 18){ S.edit.hole = h + 1; S.edit.draft = null; } render(); return; }
    case 'ctpClr': { const m = { ...(liveOf(date).meta?.ctp || {}) }; delete m[b.dataset.h];
      try{ await setDoc(doc(fs, `live/${date}`), { ctp:m }, { mergeFields:['ctp'] }); }catch(err){ alert(noWrite); } return; }
    case 'finGo': if (!await ask('Finalize this round? Quotas and standings will update.')) return; say('finMsg','Finalizing…');
      try{ const mail = await finalizeRound(date); location.hash = '#report/'+date; if (mail) setTimeout(() => toast(mailNote(mail)), 400); }catch(err){ say('finMsg', 'Couldn’t finalize: ' + (err?.code || err?.message || 'error')); } return;
    case 'printRep': window.print(); return;
    case 'unfinal': if (!await ask('Reopen this round so scores can be fixed? Finalize it again when you’re done; the results, quotas and standings are then replaced, not added twice.')) return;
      try{ await setDoc(doc(fs, 'rounds/'+date), { status:'open', reopenedBy:shortName(S.me)||'', reopenedAt:now() }, { merge:true }); logChange('rounds/'+date, { status:'final' }, { status:'open' }); }catch(err){ alert(noWrite); } return;
  }
});
document.addEventListener('click', e => { const a = e.target.closest('a[data-lbtab-go]'); if (a) S.edit.lbTab = a.dataset.lbtabGo; }, true);
document.addEventListener('change', async e => {
  if (e.target.id === 'holeSel'){ S.edit.hole = +e.target.value; S.edit.draft = null; render(); return; }
  const s = e.target.closest('.blindSel'); if (!s || isTry(s.dataset.date)) return;
  try{ await setDoc(doc(fs, `live/${s.dataset.date}`), { blind:{ [s.dataset.k]: s.value || null } }, { merge:true }); }catch(err){ alert(noWrite); }
});


/* ---- New version check: phones keep old copies; offer a one-tap refresh ---- */
const MY_V = (document.querySelector('script[src*="app.js"]')?.getAttribute('src').match(/v=(\w+)/) || [])[1] || '';
async function checkVersion(){
  try{ const t = await (await fetch('index.html?_=' + Date.now(), { cache:'no-store' })).text(); const v = (t.match(/app\.js\?v=(\w+)/) || [])[1];
    if (v && MY_V && v !== MY_V && !document.getElementById('newV')){ const d = document.createElement('button'); d.id = 'newV'; d.className = 'btn gold';
      d.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:84px;z-index:50;box-shadow:0 6px 18px rgba(0,0,0,.3)';
      d.textContent = 'App updated · tap to refresh'; d.onclick = () => location.reload(); document.body.appendChild(d); } }catch(e){}
}
setTimeout(checkVersion, 3000); setInterval(checkVersion, 5 * 60 * 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });

/* ============================================================
   Side rounds (ad hoc rounds any member sets up) and My match
   Side rounds live only under side/{id} and side/{id}/players —
   never rounds/, live/, history/, quotas, standings or payments.
   ============================================================ */
S.side = S.side || {}; S.sideP = {}; const sideW = {};
function watchSide(id){
  if (!id || sideW[id]) return;
  sideW[id] = onSnapshot(collection(fs, `side/${id}/players`), s => { S.sideP[id] = {}; s.docs.forEach(d => S.sideP[id][d.id] = { id:d.id, ...d.data() }); render(); }, () => {});
}
const sideList = () => Object.values(S.side).filter(r => r && r.date).sort((a,b) => b.date.localeCompare(a.date) || String(b.time||'').localeCompare(String(a.time||'')));
const sideCan = r => isLeaderRole() || (r && r.byPid === S.prof?.pid);
const sideName = (id, sid) => { const p = S.sideP[sid]?.[id]; return p?.guest ? `${p.first} ${(p.last||'')[0]||''}. (G)` : shortOf(id); };
const sideCourse = r => S.courses[r.courseKey];
// Everyone in a side round, with tee, pars and the strokes they get (set per player; starts from the handicap when the round is net)
// Holes a side round plays: all 18, front 9 or back 9 (indexes 0–17)
const sideSpan = r => r?.nine === 'front' ? [0,1,2,3,4,5,6,7,8] : r?.nine === 'back' ? [9,10,11,12,13,14,15,16,17] : Array.from({length:18}, (_,i) => i);
const nineLabel = r => r?.nine === 'front' ? 'Front 9' : r?.nine === 'back' ? 'Back 9' : '18 holes';
function sideRows(sid){
  const r = S.side[sid], c = r && sideCourse(r), P = Object.values(S.sideP[sid] || {});
  return P.map(p => { const m = p.guest ? { gender:p.gender, index:p.index } : (S.members[p.id] || {});
    let t = (c?.tees||[]).find(t => t.key === p.tee) || (c ? myTee(c, m) : null) || c?.tees?.[0] || null;   // a course with only men's tees so far: everyone uses them
    const noOwn = !(c?.tees||[]).some(x => (x.gender||'M') === (m.gender||'M'));
    const span = sideSpan(r), nine = span.length === 9;
    const full = r?.net ? (strokes(m.index, t, m.gender||'M') ?? (noOwn ? strokes(m.index, t) : null) ?? 0) : 0;
    const auto = nine ? Math.round(full / 2) : full, n = p.strokes != null ? Math.min(p.strokes, span.length) : auto;   // nine holes: half the 18-hole strokes
    t = rateFor(t, m.gender||'M') || t;   // pars and hole difficulty for the player's gender
    const x = { ...p, name:sideName(p.id, sid), tee:t, strokes:n, autoStrokes:auto };
    // strokes go on the hardest holes of the holes being played: rank each hole's difficulty within the span
    const rank = i => 1 + span.filter(j => (t?.hcp?.[j] ?? 99) < (t?.hcp?.[i] ?? 99)).length;
    const H = []; let gross = 0, toPar = 0, net = 0, thru = 0;
    for (let i = 0; i < 18; i++){ const inS = span.includes(i), par = t?.pars?.[i], g0 = inS ? p.holes?.[i+1] : null, g = Number.isFinite(g0) ? g0 : null, s = r?.net && inS && t?.hcp?.[i] && rank(i) <= n ? 1 : 0;
      H.push({ h:i+1, par, g, s, net: g == null ? null : g - s, inS });
      if (g != null && par){ gross += g; toPar += g - par; net += g - s - par; thru++; } }
    return { ...x, H, gross, toPar, netPar:net, thru };
  });
}
const parStr = n => n === 0 ? 'E' : (n > 0 ? '+' : '') + n;
function sideGames(sid){
  const r = S.side[sid], R = sideRows(sid), pay = {}, add = (id, k, a) => { if (!a) return; pay[id] = pay[id] || {}; pay[id][k] = (pay[id][k]||0) + a; };
  // Skins: the 3G rule. Each hole on its own: one outright low score that is par or better wins a skin (net when the round is net).
  // A tie, or a low score over par, wins nothing and its money stays in the pot. The whole pot is split evenly across the skins won.
  const sp = R.filter(x => x.games?.skins), pot = (r?.skins || 0) * sp.length, holes = []; let open = false;
  for (const h of sideSpan(r).map(i => i + 1)){
    if (!sp.length || sp.some(x => x.H[h-1].g == null)){ open = true; holes.push({ h, pending:true }); continue; }
    const sc = sp.map(x => ({ id:x.id, v:x.H[h-1].net, par:x.H[h-1].par })), lo = Math.min(...sc.map(q => q.v)), w = sc.filter(q => q.v === lo);
    if (w.length === 1 && lo <= w[0].par) holes.push({ h, win:w[0].id, u:1 }); else holes.push({ h, tie:w.length > 1, over:w.length === 1 });
  }
  const carry = 0, units = holes.filter(x => x.win).length, per = units ? pot / units : 0, wins = {}; holes.filter(x => x.win).forEach(x => wins[x.win] = (wins[x.win]||0) + x.u);
  Object.entries(wins).forEach(([id,u]) => add(id, 'Skins', per * u));
  // CTP: par 3s, par or better, pot split across the par 3s won
  const cp = R.filter(x => x.games?.ctp), cpot = (r?.ctp || 0) * cp.length, ref = R.find(x => x.tee)?.tee, p3 = (ref?.pars||[]).map((p,i) => p === 3 && sideSpan(r).includes(i) ? i+1 : 0).filter(Boolean);
  const W = r?.ctpW || {}, won = p3.filter(h => W[h]), each = won.length ? cpot / won.length : 0; won.forEach(h => add(W[h], 'CTP', each));
  const fl = n => Math.floor(n * 100 + 1e-6) / 100; Object.values(pay).forEach(g => Object.keys(g).forEach(k => g[k] = fl(g[k])));
  return { R, skins:{ n:sp.length, pot, holes, per, wins, carry, units, done:!open && sp.length > 0 }, ctp:{ n:cp.length, pot:cpot, p3, W, each }, pay };
}

/* ---- list + new side round ---- */
V.side = () => {
  const t = todayET(), L = sideList(), up = L.filter(r => r.date >= t), past = L.filter(r => r.date < t).slice(0, 10);
  const row = r => `<a class="li" href="#sround/${esc(r.id)}"><div class="sdate"><b>${fmtDay(r.date,{day:'numeric'})}</b><span>${fmtDay(r.date,{month:'short'})}</span></div><div class="name">${esc(r.courseName)}<div class="small muted">${r.time ? fmtTime(r.time) + ' · ' : ''}${r.nine ? nineLabel(r) + ' · ' : ''}${r.net ? 'Net' : 'Gross'} · by ${esc(shortOf(r.byPid))}</div></div><span class="chev">›</span></a>`;
  const nf = S.edit.sideNew;
  return `<main>${back('#schedule','Schedule')}<div class="pagehead"><h1>Side rounds</h1>${!nf ? '<button class="btn" id="sideNew">New side round</button>' : ''}</div>
    <p class="small muted" style="margin-top:-6px">Extra rounds any member can set up: skins and closest to the pin, scored in the app. They never count toward quotas, standings or Player of the Month.</p>
    ${nf ? `<section class="card"><h2>New side round</h2><form id="sideForm" class="form">
      <label>Date<input type="date" name="date" value="${t}" required></label>
      <label>Tee time<input type="time" name="time" value="09:00"></label>
      <label>Course<select name="course" required>${sortedCourses().map(c => `<option value="${esc(c.key)}">${esc(c.name)}</option>`).join('')}</select></label>
      <fieldset style="border:0;padding:0;margin:6px 0"><legend><b>Holes</b></legend><div class="row">
        <label class="mtog"><input type="radio" name="nine" value="" checked><span><b>18 holes</b></span></label>
        <label class="mtog"><input type="radio" name="nine" value="front"><span><b>Front 9</b></span></label>
        <label class="mtog"><input type="radio" name="nine" value="back"><span><b>Back 9</b></span></label></div>
        <span class="small muted">On nine holes, net strokes start at half each player’s 18-hole strokes, on the hardest of those nine holes.</span></fieldset>
      <div class="row"><label style="flex:1">Skins buy-in ($)<input type="number" name="skins" min="0" max="100" value="10"></label><label style="flex:1">CTP buy-in ($)<input type="number" name="ctp" min="0" max="100" value="5"></label></div>
      <fieldset style="border:0;padding:0;margin:6px 0"><legend><b>Scoring</b></legend>
        <label class="mtog"><input type="radio" name="net" value="0" checked><span><b>Gross</b><br><span class="small muted">Everyone plays straight up, no strokes.</span></span></label>
        <label class="mtog"><input type="radio" name="net" value="1"><span><b>Net, with strokes</b><br><span class="small muted">Strokes start from each player’s handicap. The organizer can change who gets strokes and how many.</span></span></label></fieldset>
      <div class="row"><button class="btn" type="submit">Create</button><button class="btn ghost" type="button" id="sideCancel">Cancel</button><span class="small" id="sideMsg" role="status"></span></div></form></section>` : ''}
    <section class="card list" style="padding:6px 14px"><h2 style="margin:8px 0">Today &amp; upcoming</h2>${up.map(row).join('') || '<p class="small muted">None yet.</p>'}</section>
    ${past.length ? `<section class="card list" style="padding:6px 14px"><h2 style="margin:8px 0">Recent</h2>${past.map(row).join('')}</section>` : ''}</main>`;
};

/* ---- one side round: players, scoring, leaderboard, games ---- */
V.sround = sid => {
  const r = S.side[sid]; if (!r) return `<main>${back('#side','Side rounds')}<p class="muted">Side round not found.</p></main>`;
  watchSide(sid);
  const me = S.prof?.pid, P = S.sideP[sid] || {}, inIt = !!P[me], can = sideCan(r), c = sideCourse(r);
  const tab = S.edit.sTab || (inIt && r.date === todayET() ? 'score' : 'players'), T = (k, n) => `<button class="tabbtn${tab === k ? ' on' : ''}" data-stab="${k}">${n}</button>`;
  let body = '';
  if (tab === 'players') body = sidePlayersHTML(sid, r, P, can, me, c);
  if (tab === 'score') body = inIt || can ? sideScoreHTML(sid, r) : '<p class="muted">Join the round to keep score.</p>';
  if (tab === 'board') body = sideBoardHTML(sid, r);
  if (tab === 'games') body = sideGamesHTML(sid, r);
  return `<main>${back('#side','Side rounds')}<div class="pagehead"><h1>Side round</h1></div>
    <div class="muted">${esc(r.courseName)} · ${fmtDay(r.date,{weekday:'long',month:'short',day:'numeric'})}${r.time ? ' · ' + fmtTime(r.time) : ''} · ${nineLabel(r)} · ${r.net ? 'Net' : 'Gross'} · skins ${money(r.skins||0)}, CTP ${money(r.ctp||0)}</div>
    <div class="tabs2">${T('players','Players')}${T('score','Score')}${T('board','Leaderboard')}${T('games','Games')}</div>${body}</main>`;
};
function sidePlayersHTML(sid, r, P, can, me, c){
  const L = sideRows(sid), inIt = !!P[me];
  const teeOpts = (x) => { const g = x.guest ? x.gender : (S.members[x.id]?.gender || 'M'); const own = (c?.tees||[]).filter(t => (t.gender||'M') === g); return (own.length ? own : (c?.tees||[])).map(t => `<option value="${esc(t.key)}"${x.tee?.key === t.key ? ' selected' : ''}>${esc(t.name)} · ${t.yards} yd</option>`).join(''); };
  const mayEdit = x => can || x.id === me || x.host === me;
  return `<section class="card"><h2>Players (${L.length})</h2>
    ${L.length ? `<div class="list">${L.map(x => `<div class="sprow"><div class="name">${esc(x.name)}${x.id === r.byPid ? ' <span class="small muted">organizer</span>' : ''}
        <div class="small muted">${x.games?.skins ? 'Skins' : ''}${x.games?.skins && x.games?.ctp ? ' + ' : ''}${x.games?.ctp ? 'CTP' : ''}${!x.games?.skins && !x.games?.ctp ? 'No games' : ''}${r.net ? ` · ${x.strokes} stroke${x.strokes === 1 ? '' : 's'}${x.strokes !== x.autoStrokes ? ` (handicap ${x.autoStrokes})` : ''}` : ''}</div></div>
      <div class="spctl">${mayEdit(x) ? `<select class="sTee" data-sid="${esc(sid)}" data-id="${esc(x.id)}" aria-label="${esc(x.name)} tee">${teeOpts(x)}</select>` : `<span class="small">${esc(x.tee?.name || '')}</span>`}
      ${r.net && can ? `<label class="small" style="display:flex;align-items:center;gap:4px">Strokes<input class="sStk" data-sid="${esc(sid)}" data-id="${esc(x.id)}" type="number" min="0" max="${sideSpan(r).length}" value="${x.strokes}" style="width:56px"></label>` : ''}
      ${mayEdit(x) ? `<button class="linkbtn danger" data-sleave="${esc(x.id)}" data-sid="${esc(sid)}">${x.id === me ? 'Leave' : 'Remove'}</button>` : ''}</div></div>`).join('')}</div>` : '<p class="small muted">Nobody yet.</p>'}
    ${r.net ? `<p class="small muted">Net round: strokes start from each player’s handicap for their tee (${r.nine ? 'half the 18-hole strokes, max 9' : 'max 18'}, one per hole on the hardest holes).${can ? ' As organizer you can change anyone’s strokes, including 0.' : ' The organizer can change them.'}</p>` : ''}
    <div class="row" style="margin-top:10px">${!inIt ? `<button class="btn" id="sJoin" data-sid="${esc(sid)}">Join this round</button>` : ''}${inIt || can ? `<button class="btn ghost" id="sMemOpen">Add members</button><button class="btn ghost" id="sGuestOpen">Add a guest</button>` : ''}</div>
    ${S.edit.sMem ? (() => { const avail = sortedMembers().filter(m => m.active !== false && !P[m.pid]);
      return avail.length ? `<form id="sMemForm" class="form" data-sid="${esc(sid)}" style="margin-top:10px"><b>Add members</b> <span class="small muted">· each goes in skins and CTP from their usual tee; change it after</span>
        <div class="memchk">${avail.map(m => `<label class="chk"><input type="checkbox" name="pid" value="${esc(m.pid)}"> <span>${esc(shortName(m))}${m.nick ? ` <span class="muted small">${esc(m.nick)}</span>` : ''}</span></label>`).join('')}</div>
        <div class="row"><button class="btn" type="submit">Add selected</button><button class="btn ghost" type="button" id="sMemClose">Cancel</button><span class="small" id="sMemMsg" role="status"></span></div></form>`
      : '<p class="small muted">Every active member is already in this round.</p>'; })() : ''}
    ${S.edit.sGuest ? `<form id="sGuestForm" class="form" data-sid="${esc(sid)}" style="margin-top:10px"><div class="row"><label style="flex:1">First<input name="first" required></label><label style="flex:1">Last<input name="last"></label></div>
      <div class="row"><label style="flex:1">Handicap index<input name="index" inputmode="decimal" placeholder="e.g. 18.2"></label><label style="flex:1">Gender<select name="gender"><option value="M">M</option><option value="F">F</option></select></label></div>
      <div class="row"><button class="btn" type="submit">Add guest</button><button class="btn ghost" type="button" id="sGuestClose">Cancel</button></div></form>` : ''}
    ${!inIt ? `<p class="small muted">Joining puts you in skins and CTP. You can change that after.</p>` : `<div class="row" style="margin-top:10px"><label class="mtog"><input type="checkbox" class="sGame" data-sid="${esc(sid)}" data-g="skins"${P[me]?.games?.skins ? ' checked' : ''}><span>I’m in skins (${money(r.skins||0)})</span></label><label class="mtog"><input type="checkbox" class="sGame" data-sid="${esc(sid)}" data-g="ctp"${P[me]?.games?.ctp ? ' checked' : ''}><span>I’m in CTP (${money(r.ctp||0)})</span></label></div>`}
    </section>
    ${can ? `<section class="card"><h2>Organizer</h2><div class="row"><button class="btn ghost danger" id="sDel" data-sid="${esc(sid)}">Delete side round</button></div></section>` : ''}`;
}
// who this phone is scoring in a side round: the players picked, or everyone when 4 or fewer, or me and my guests
function sideMine(sid){ const L = sideRows(sid), me = S.prof?.pid; return S.edit.sPick?.[sid] || (L.length <= 4 ? L.map(x => x.id) : L.filter(x => x.id === me || x.host === me).map(x => x.id)); }
function sideScoreHTML(sid, r){
  const L = sideRows(sid); if (!L.length) return '<p class="muted">Add players first.</p>';
  const me = S.prof?.pid, pick = sideMine(sid);
  const mine = L.filter(x => pick.includes(x.id));
  const span = sideSpan(r).map(i => i + 1), firstOpen = span.find(h => mine.some(x => x.H[h-1].g == null));
  const hole = (S.edit.sHole && span.includes(S.edit.sHole) ? S.edit.sHole : null) || firstOpen || span[span.length-1], par = mine[0]?.H[hole-1]?.par;
  const D = S.edit.sDraft && S.edit.sDraft.sid === sid && S.edit.sDraft.h === hole ? S.edit.sDraft : (S.edit.sDraft = { sid, h:hole, v:Object.fromEntries(mine.map(x => [x.id, x.H[hole-1].g ?? x.H[hole-1].par])) });
  mine.forEach(x => { if (!Number.isFinite(D.v[x.id])) D.v[x.id] = Number.isFinite(x.H[hole-1].g) ? x.H[hole-1].g : (x.H[hole-1].par || 4); });
  const W = r.ctpW?.[hole];
  // Card checks, as in 3G: after the front 9 and after the back 9 (one check for a 9-hole round), the app is checked against the paper card
  const nines = span.length === 9 ? [span] : [span.slice(0, 9), span.slice(9)], one = nines.length === 1;
  const nineIn = hs => mine.length > 0 && mine.every(x => hs.every(h => x.H[h-1].g != null));
  const needF = !one && nineIn(nines[0]) && mine.some(x => !x.v9), needB = !needF && nineIn(nines[nines.length - 1]) && (one || mine.every(x => x.v9)) && mine.some(x => !x.final);
  const isFinal = mine.length > 0 && mine.every(x => x.final), blocked = needF && hole > nines[0][8];
  const check = (hs, last) => `<section class="card" style="border:2px solid var(--gold)"><h2>Check ${one ? 'the scores' : last ? 'the back 9' : 'the front 9'} against the paper card</h2>
    <table class="chk9"><thead><tr><th scope="col" class="sr">Hole</th>${hs.map(h => `<th scope="col">${h}</th>`).join('')}<th scope="col">${hs[0] === 1 ? 'Out' : 'In'}</th></tr>
      <tr class="parrow"><th scope="row" class="sr">Par</th>${hs.map(h => `<td>${mine[0].H[h-1].par ?? ''}</td>`).join('')}<td>${hs.reduce((t,h) => t + (mine[0].H[h-1].par || 0), 0)}</td></tr></thead><tbody>
    ${mine.map(x => `<tr class="pname"><th colspan="11" scope="rowgroup">${esc(x.name)}${last && !one ? ` <span class="small muted">· total ${x.gross}</span>` : ''}</th></tr><tr><td class="sr"></td>${hs.map(h => { const c = x.H[h-1], d = c.g - c.par;
      return `<td><button class="chkcell ${d <= -2 ? 's-eag' : d === -1 ? 's-bir' : d === 1 ? 's-bog' : d >= 2 ? 's-dbl' : ''}" data-sgoto="${h}" aria-label="${esc(x.name)} hole ${h}: ${c.g}. Tap to fix">${c.g}</button></td>`; }).join('')}<td><b>${hs.reduce((t,h) => t + x.H[h-1].g, 0)}</b></td></tr>`).join('')}</tbody></table>
    <p class="small">Compare every player’s strokes on each hole with the paper card. If one is wrong, tap that number to go to the hole and fix it.</p>
    <div class="row"><button class="btn${last ? ' gold' : ''}" id="${last ? 'sOkB' : 'sOkF'}" data-sid="${esc(sid)}">${last ? (one ? 'Scores match. Save the round ✓' : 'Back 9 matches. Save the round ✓') : 'Front 9 matches ✓'}</button></div>
    <div class="small" id="sValMsg" role="status"></div></section>`;
  const pickBox = `<details class="card" style="padding:10px 14px"${S.edit.sPickOpen ? ' open' : ''}><summary class="small"><b>Scoring for:</b> ${mine.map(x => esc(x.name)).join(', ') || 'nobody'} <span class="muted">(change)</span></summary>
      <div class="pick2" style="margin-top:8px">${L.map(x => `<label class="${pick.includes(x.id) ? 'on' : ''}"><input type="checkbox" data-spick="${esc(x.id)}" data-sid="${esc(sid)}"${pick.includes(x.id) ? ' checked' : ''}><span>${esc(x.name)}</span></label>`).join('')}</div></details>`;
  if (isFinal && !S.edit.sFix?.[sid]){
    const by = mine.find(x => x.finalBy)?.finalBy;
    return `${pickBox}<section class="card" style="border:2px solid var(--green)"><h2>Round saved ✓</h2><p class="small" style="margin-top:-4px">All ${span.length} holes were checked against the paper card and saved${by ? ` by ${esc(by)}` : ''}.</p>
      <table class="compact" style="width:100%;margin-top:8px"><thead><tr><th>Player</th><th class="num">Gross</th><th class="num">${r.net ? 'Net' : 'To par'}</th></tr></thead><tbody>
      ${[...mine].sort((a,b) => (r.net ? a.netPar - b.netPar : a.toPar - b.toPar)).map(x => `<tr><td>${esc(x.name)}</td><td class="num">${x.gross}</td><td class="num"><b>${parStr(r.net ? x.netPar : x.toPar)}</b></td></tr>`).join('')}</tbody></table>
      <div class="row" style="margin-top:10px"><button class="btn" data-stab="games">Skins &amp; payouts</button><button class="btn ghost" data-stab="board">Leaderboard</button></div>
      <div class="row" style="justify-content:center;margin-top:6px"><button class="linkbtn" id="sReopen" data-sid="${esc(sid)}">Found a mistake? Reopen to fix a score</button></div></section>`;
  }
  return `${!isFinal && needF ? check(nines[0], false) : ''}${!isFinal && needB ? check(nines[nines.length - 1], true) : ''}
    ${isFinal ? `<section class="card"><h2>Fixing a saved card</h2><p class="small">Pick the hole, fix it and save. Then check the scores again against the paper card.</p><div class="row"><button class="btn ghost" id="sDoneFix" data-sid="${esc(sid)}">Back to the summary</button></div></section>` : ''}
    ${!isFinal && !needF && !one && mine.length && mine.every(x => x.v9) && hole <= nines[0][8] ? '<div class="banner good">Front 9 checked ✓. Changing a front-nine score will ask you to check it again.</div>' : ''}
    <details class="card" style="padding:10px 14px"${S.edit.sPickOpen ? ' open' : ''}><summary class="small"><b>Scoring for:</b> ${mine.map(x => esc(x.name)).join(', ') || 'nobody'} <span class="muted">(change)</span></summary>
      <div class="pick2" style="margin-top:8px">${L.map(x => `<label class="${pick.includes(x.id) ? 'on' : ''}"><input type="checkbox" data-spick="${esc(x.id)}" data-sid="${esc(sid)}"${pick.includes(x.id) ? ' checked' : ''}><span>${esc(x.name)}</span></label>`).join('')}</div></details>
    <div class="row" style="justify-content:center"><label for="sHoleSel"><b>Hole</b></label><select id="sHoleSel">${span.map(h => h - 1).map(i => `<option value="${i+1}"${i+1 === hole ? ' selected' : ''}>${i+1} · par ${mine[0]?.H[i].par ?? ''}${mine.length && mine.every(x => x.H[i].g != null) ? ' ✓' : ''}</option>`).join('')}</select></div>
    <div class="steps">${mine.map((x,i) => { const v = D.v[x.id], dd = v - x.H[hole-1].par;
      return `<div class="st ${i%2?'':'alt'}"><div><b>${esc(x.name)}</b><div class="small muted">${x.thru ? `${x.gross} (${parStr(x.toPar)}) thru ${x.thru}` : 'No holes yet'}</div></div>
      <div class="stepper"><button data-sinc="${esc(x.id)}" data-by="-1" aria-label="${esc(x.name)} one less"${v <= 1 ? ' disabled' : ''}>−</button><output class="${dd <= -2 ? 's-eag' : dd === -1 ? 's-bir' : dd === 1 ? 's-bog' : dd >= 2 ? 's-dbl' : ''}">${v}</output><button data-sinc="${esc(x.id)}" data-by="1" aria-label="${esc(x.name)} one more"${v >= 15 ? ' disabled' : ''}>+</button></div></div>`; }).join('')}</div>
    <div class="small muted" style="text-align:center">Enter the strokes each player actually took.${r.net ? ' Handicap strokes are applied automatically.' : ''}</div>
    ${blocked ? '<div class="banner">Check the front 9 above before scoring the back 9.</div>' : ''}
    <div class="row" style="justify-content:center"><button class="btn big" id="sSave" data-sid="${esc(sid)}"${blocked ? ' disabled' : ''}>Save hole ${hole}</button></div><div class="small" id="sMsg" role="status" style="text-align:center"></div>
    ${par === 3 ? `<section class="card" style="border:2px solid var(--gold)"><h2>Closest to the Pin · Hole ${hole}</h2><p class="small">${W ? `Now closest: <b>${esc(sideName(W, sid))}</b>` : 'Nobody yet.'}</p>
      ${(() => { const el = mine.filter(x => x.games?.ctp && x.H[hole-1].g != null && x.H[hole-1].g <= 3); return el.length ? `<div class="row"><select id="sCtpWho">${el.map(x => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('')}</select><button class="btn gold" id="sCtpSet" data-sid="${esc(sid)}" data-h="${hole}">Closest</button></div>` : '<p class="small muted">Save the hole first. Par or better to win.</p>'; })()}
      ${hole < span[span.length-1] ? `<button class="btn ghost" id="sNext" data-h="${hole}">Go to hole ${hole + 1}</button>` : ''}</section>` : ''}`;
}
function sideBoardHTML(sid, r){
  const G = sideGames(sid), R = [...G.R].filter(x => x.thru).sort((a,b) => (r.net ? a.netPar - b.netPar : a.toPar - b.toPar) || b.thru - a.thru);
  const mode = S.edit.sLb || 'all';
  return `<div class="seg" role="group" aria-label="Show"><button data-slb="all" aria-pressed="${mode !== 'match'}">Everyone</button><button data-slb="match" aria-pressed="${mode === 'match'}">My match</button></div>
    ${mode === 'match' ? matchHTML('side:' + sid, G.R) : `<div class="tablewrap"><table class="compact"><thead><tr><th>#</th><th>Player</th><th class="num">Thru</th><th class="num">Gross</th><th class="num">${r.net ? 'Net' : 'To par'}</th></tr></thead><tbody>
    ${R.map((x,i) => `<tr data-sco="${esc(x.id)}" data-scod="side:${esc(sid)}" tabindex="0" style="cursor:pointer"><td>${i+1}</td><td>${esc(x.name)}${r.net ? `<div class="small muted">${x.strokes} str</div>` : ''}</td><td class="num">${x.thru === sideSpan(r).length ? 'F' : x.thru}</td><td class="num">${x.gross}</td><td class="num"><b>${parStr(r.net ? x.netPar : x.toPar)}</b></td></tr>`).join('') || '<tr><td colspan="5" class="muted">No scores yet.</td></tr>'}</tbody></table></div>
    <p class="small muted">Tap a player for their scorecard.</p>`}`;
}
function sideGamesHTML(sid, r){
  const G = sideGames(sid), k = G.skins, c = G.ctp, nm = id => esc(sideName(id, sid));
  const tot = Object.entries(G.pay).map(([id,g]) => ({ id, g, t:Object.values(g).reduce((a,b) => a + b, 0) })).sort((a,b) => b.t - a.t);
  return `<section class="card"><h2>Skins</h2><div class="small muted" style="margin-top:-6px">${k.n} in · pot ${money(k.pot)} · ${r.net ? 'net' : 'gross'} · ${k.units} won${k.units ? ` · ${money(k.per)} each` : ''}</div>
      <p class="small" style="margin:4px 0 8px">Par or better wins the hole outright. A tie wins nothing and that money stays in the pot. The pot is split evenly across all skins won.</p>
      <div class="list">${Object.entries(k.wins).map(([id,u]) => `<div class="li"><div class="name">${nm(id)}</div><span class="small muted">${u} skin${u>1?'s':''}</span><b>${money(k.per*u)}</b></div>`).join('') || '<div class="small muted">No skins won yet.</div>'}</div>
      <div class="small" style="margin-top:6px">${k.holes.filter(x => !x.pending).map(x => x.win ? `<b>${x.h}</b>: ${nm(x.win)}` : `${x.h}: ${x.tie ? 'tie' : 'over par'}`).join(' · ')}</div></section>
    <section class="card"><h2>Closest to the Pin</h2><div class="small muted" style="margin-top:-6px">${c.n} in · pot ${money(c.pot)} · split across par 3s won</div>
      <div class="list">${c.p3.map(h => `<div class="li"><span class="small muted">Hole ${h}</span><div class="name">${c.W[h] ? nm(c.W[h]) : '—'}</div><b>${c.W[h] ? money(c.each) : ''}</b></div>`).join('')}</div></section>
    <section class="card"><h2>Payouts</h2><div class="small muted" style="margin-top:-6px">Settle up among yourselves. Guest winnings go to the member who brought them.</div>
      <div class="list">${tot.map(x => `<div class="li"><div class="name">${nm(x.id)}<div class="small muted">${Object.entries(x.g).map(([k,v]) => `${k} ${money(v)}`).join(', ')}</div></div><b>${money(x.t)}</b></div>`).join('') || '<div class="small muted">No winnings yet.</div>'}</div></section>`;
}

/* ---- My match: a private head-to-head with up to 4 others, strokes you set, front / back / overall (on this phone only) ---- */
const MKEY = d => 'fpg-match-' + d;
const getMatch = d => { try{ return JSON.parse(localStorage.getItem(MKEY(d)) || 'null'); }catch(e){ return S['mt' + d] || null; } };
const setMatch = (d, v) => { S['mt' + d] = v; try{ v ? localStorage.setItem(MKEY(d), JSON.stringify(v)) : localStorage.removeItem(MKEY(d)); }catch(e){} };
// rows: [{id, name, tee, H:[{par,g}]}] for everyone in the round
function matchHTML(d, rows){
  const me = S.prof?.pid, M = getMatch(d), pool = rows.filter(x => x.id !== me);
  const editing = S.edit.mEdit === d || !M;
  if (editing){
    const sel = S.edit.mSel?.d === d ? S.edit.mSel : (S.edit.mSel = { d, ids:new Set(M?.ids || []), stk:{ ...(M?.stk || {}) }, skins:!!M?.skins });
    const ids = [...sel.ids];
    return `<section class="card"><h2>Set up your match</h2><p class="small muted" style="margin-top:-6px">Pick up to 4 players you have a bet with. You’re included. Then say who gets strokes and how many. Only you see this, on this phone.</p>
      <div class="pick2">${pool.map(x => `<label class="${sel.ids.has(x.id) ? 'on' : ''}"><input type="checkbox" data-mpk="${esc(x.id)}"${sel.ids.has(x.id) ? ' checked' : ''}${!sel.ids.has(x.id) && ids.length >= 4 ? ' disabled' : ''}><span>${esc(x.name)}</span></label>`).join('') || '<p class="small muted">Nobody else in this round yet.</p>'}</div>
      ${ids.length ? `<h3 style="margin:14px 0 4px;font-size:15px">Strokes</h3><p class="small muted" style="margin-top:0">Strokes go on the hardest holes for each player’s tee, one per hole (up to 18).</p>
        <div class="list">${[me, ...ids].filter(id => rows.some(x => x.id === id)).map(id => { const x = rows.find(q => q.id === id); return `<div class="li"><div class="name">${esc(x.name)}${id === me ? ' (you)' : ''}</div><label class="small" style="display:flex;gap:6px;align-items:center">gets<input type="number" min="0" max="18" data-mstk="${esc(id)}" value="${sel.stk[id] || 0}" style="width:60px" aria-label="${esc(x.name)} strokes">strokes</label></div>`; }).join('')}</div>` : ''}
      <label class="mtog" style="margin-top:10px"><input type="checkbox" id="mSk"${sel.skins ? ' checked' : ''}><span><b>We also play skins</b><br><span class="small muted">Lowest net score wins the hole outright, par or better. Ties mean no skin.</span></span></label>
      <div class="row" style="margin-top:10px"><button class="btn" id="mGo" data-d="${esc(d)}"${ids.length ? '' : ' disabled'}>Show my match</button>${M ? `<button class="btn ghost" id="mCancel">Back</button><button class="btn ghost danger" id="mEnd" data-d="${esc(d)}">End match</button>` : ''}</div></section>`;
  }
  const ids = [me, ...M.ids].filter(id => rows.some(x => x.id === id));
  const data = ids.map(id => { const x = rows.find(q => q.id === id), n = M.stk[id] || 0, hcp = x.tee?.hcp || [];
    const H = x.H.map((h,i) => ({ ...h, s: hcp[i] <= n ? 1 : 0 })), tot = hs => { let st = 0, tp = 0, k = 0; hs.forEach(i => { const q = H[i]; if (q.g != null && q.par){ st += q.g - q.s; tp += q.g - q.s - q.par; k++; } }); return { st, tp, k }; };
    const F = [0,1,2,3,4,5,6,7,8], B = [9,10,11,12,13,14,15,16,17];
    return { id, name:x.name, n, H, f:tot(F), b:tot(B), t:tot([...F, ...B]) }; });
  const lead = k => { const c = data.filter(x => x[k].k); if (c.length < 2) return new Set(); const lo = Math.min(...c.map(x => x[k].tp)); return new Set(c.filter(x => x[k].tp === lo).map(x => x.id)); };
  const LF = lead('f'), LB = lead('b'), LT = lead('t');
  const cell = (x,k,ls) => { const v = x[k], full = k === 't' ? 18 : 9; return v.k ? `<td class="${ls.has(x.id) ? 'lead' : ''}"><b>${v.st}</b><small>${parStr(v.tp)}${v.k < full ? ` · thru ${v.k}` : ''}</small></td>` : '<td class="muted">—</td>'; };
  let skN = {}, skW = [];
  if (M.skins){ data.forEach(x => skN[x.id] = 0);
    for (let h = 0; h < 18; h++){ if (data.some(x => x.H[h].g == null)) continue; const v = data.map(x => ({ id:x.id, v:x.H[h].g - x.H[h].s, par:x.H[h].par })), lo = Math.min(...v.map(q => q.v)), w = v.filter(q => q.v === lo);
      if (w.length === 1 && lo <= w[0].par){ skN[w[0].id]++; skW.push({ h:h+1, id:w[0].id }); } } }
  const order = [...data].sort((a,b) => (a.t.k ? a.t.tp : 999) - (b.t.k ? b.t.tp : 999));
  return `<section class="card"><div class="pagehead"><h2 style="margin:0">My match</h2><span class="row" style="gap:6px"><button class="btn ghost" id="mEdit" data-d="${esc(d)}" style="padding:6px 12px">Change</button><button class="btn ghost danger" id="mEnd" data-d="${esc(d)}" style="padding:6px 12px">End</button></span></div>
    <p class="small muted">Net scores after the strokes you set. Lowest wins each part; highlighted = ahead.</p>
    <table class="mt"><thead><tr><th>Player</th><th>Front</th><th>Back</th><th>Overall</th></tr></thead><tbody>
    ${order.map(x => `<tr><td>${esc(x.name)}${x.n ? `<div class="small muted">${x.n} str</div>` : ''}</td>${cell(x,'f',LF)}${cell(x,'b',LB)}${cell(x,'t',LT)}</tr>`).join('')}</tbody></table>
    ${M.skins ? `<h3 style="margin:14px 0 4px;font-size:15px">Skins</h3><div class="list">${[...data].sort((a,b) => skN[b.id] - skN[a.id]).map(x => `<div class="li"><div class="name">${esc(x.name)}</div><b>${skN[x.id]}</b></div>`).join('')}</div>
      ${skW.length ? `<p class="small">${skW.map(w => `Hole ${w.h}: ${esc(data.find(x => x.id === w.id).name)}`).join(' · ')}</p>` : '<p class="small muted">No skins yet.</p>'}` : ''}
    <p class="small muted">Private to you, on this phone.</p></section>`;
}

/* ---- actions ---- */
document.addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  const me = S.prof?.pid, by = shortName(S.me) || '', at = now();
  if (b.dataset.stab){ S.edit.sTab = b.dataset.stab; render(); return; }
  if (b.dataset.slb){ S.edit.sLb = b.dataset.slb; render(); return; }
  if (b.dataset.lbm){ S.edit.lbMode = b.dataset.lbm; render(); return; }
  if (b.dataset.sgoto){ S.edit.sHole = +b.dataset.sgoto; S.edit.sDraft = null; render(); document.getElementById('sHoleSel')?.scrollIntoView({ behavior:'smooth', block:'start' }); return; }
  if (b.dataset.sinc){ const D = S.edit.sDraft; if (!D) return; D.v[b.dataset.sinc] = Math.max(1, Math.min(15, (Number.isFinite(D.v[b.dataset.sinc]) ? D.v[b.dataset.sinc] : 4) + +b.dataset.by)); render(); return; }
  if (b.dataset.sleave){ const sid = b.dataset.sid, id = b.dataset.sleave; if (!await ask(id === me ? 'Leave this side round? Your scores in it are removed.' : `Remove ${sideName(id, sid)} and their scores?`)) return;
    try{ await deleteDoc(doc(fs, `side/${sid}/players/${id}`)); }catch(err){ alert(noWrite); } return; }
  switch (b.id){
    case 'sideNew': S.edit.sideNew = true; render(); return;
    case 'sideCancel': S.edit.sideNew = false; render(); return;
    case 'sJoin': { const sid = b.dataset.sid, r = S.side[sid], c = sideCourse(r), t = c ? myTee(c, S.members[me] || {}) : null;
      try{ await setDoc(doc(fs, `side/${sid}/players/${me}`), { pid:me, tee:t?.key || '', games:{ skins:true, ctp:true }, holes:{}, by, at }); S.edit.sTab = 'players'; }catch(err){ alert(noWrite); } return; }
    case 'sGuestOpen': S.edit.sGuest = true; S.edit.sMem = false; render(); return;
    case 'sMemOpen': S.edit.sMem = true; S.edit.sGuest = false; render(); return;
    case 'sMemClose': S.edit.sMem = false; render(); return;
    case 'sGuestClose': S.edit.sGuest = false; render(); return;
    case 'sDel': { const sid = b.dataset.sid; if (!await ask('Delete this side round and all its scores?')) return;
      try{ const q = await getDocs(collection(fs, `side/${sid}/players`)), bt = writeBatch(fs); const ids = new Set([...q.docs.map(d => d.id), ...Object.keys(S.sideP[sid] || {})]);
        ids.forEach(id => bt.delete(doc(fs, `side/${sid}/players/${id}`))); bt.delete(doc(fs, `side/${sid}`)); await bt.commit(); location.hash = '#side'; }catch(err){ alert(noWrite); } return; }
    case 'sSave': { const sid = b.dataset.sid, D = S.edit.sDraft; if (!D) return; say('sMsg', 'Saving…');
      try{ const bt = writeBatch(fs), sp9 = sideSpan(S.side[sid]), front = sp9.length === 18 && D.h <= 9;
        Object.entries(D.v).filter(([,v]) => Number.isFinite(v)).forEach(([id, v]) => { const c = S.sideP[sid]?.[id] || {}, upd = { holes:{ [D.h]:v }, by, at };
          if (c.holes?.[D.h] !== v){ if (front && c.v9) upd.v9 = false; if (c.final) upd.final = false; }
          bt.set(doc(fs, `side/${sid}/players/${id}`), upd, { merge:true }); });
        const st = await queued(bt.commit(), `Hole ${D.h}`); const h = D.h, L = sideRows(sid), par3 = L[0]?.H[h-1]?.par === 3; if (!par3 && h < 18) S.edit.sHole = h + 1; S.edit.sDraft = null; render();
        const m = `Hole ${h} ${st === 'queued' ? 'saved on this phone. It will send when you have signal.' : 'saved.'}`; say('sMsg', m); setTimeout(() => say('sMsg', m), 400);
        if (document.getElementById('sOkF') || document.getElementById('sOkB')){ scrollTo(0, 0); const v = document.getElementById('sOkF') ? 'Front 9 complete. Check the scores against the paper card.' : 'All holes in. Check the scores, then save the round.'; say('sValMsg', v); setTimeout(() => say('sValMsg', v), 400); } }catch(err){ say('sMsg', noWrite); } return; }
    case 'sCtpSet': { const sid = b.dataset.sid, h = b.dataset.h, id = $('#sCtpWho').value;
      try{ const st = await queued(setDoc(doc(fs, `side/${sid}`), { ctpW:{ [h]:id } }, { merge:true }), 'Closest to the pin'); if (st === 'queued') toast(offlineNote); if (+h < 18){ S.edit.sHole = +h + 1; S.edit.sDraft = null; } render(); }catch(err){ alert(noWrite); } return; }
    case 'sNext': S.edit.sHole = +b.dataset.h + 1; S.edit.sDraft = null; render(); return;
    case 'sOkF': case 'sOkB': { const sid = b.dataset.sid, ids = sideMine(sid), bt = writeBatch(fs);
      ids.forEach(id => bt.set(doc(fs, `side/${sid}/players/${id}`), b.id === 'sOkF' ? { v9:true } : { v9:true, final:true, finalBy:by, finalAt:at }, { merge:true }));
      try{ const st = await queued(bt.commit(), 'The card check'); if (b.id === 'sOkF'){ S.edit.sHole = 10; S.edit.sDraft = null; } else { S.edit.sFix = { ...(S.edit.sFix||{}), [sid]:false }; } render(); if (st === 'queued') toast(offlineNote); else if (b.id === 'sOkF') say('sMsg', 'Front 9 checked. On to hole 10.'); }catch(err){ alert(noWrite); } return; }
    case 'sReopen': { const sid = b.dataset.sid; if (!await ask('Reopen this card to fix a score? You’ll check the scores again afterward.')) return;
      S.edit.sFix = { ...(S.edit.sFix||{}), [sid]:true }; render(); return; }
    case 'sDoneFix': S.edit.sFix = { ...(S.edit.sFix||{}), [b.dataset.sid]:false }; render(); return;
    case 'mGo': { const sel = S.edit.mSel; setMatch(b.dataset.d, { ids:[...sel.ids], stk:sel.stk, skins:sel.skins }); S.edit.mEdit = null; S.edit.mSel = null; render(); return; }
    case 'mEdit': S.edit.mEdit = b.dataset.d; S.edit.mSel = null; render(); return;
    case 'mCancel': S.edit.mEdit = null; S.edit.mSel = null; render(); return;
    case 'mEnd': if (!await ask('End this match? Your match view clears. Scores are not affected.')) return; setMatch(b.dataset.d, null); S.edit.mEdit = null; S.edit.mSel = null; render(); return;
  }
});
document.addEventListener('change', async e => {
  const t = e.target, by = shortName(S.me) || '', at = now();
  if (t.id === 'sHoleSel'){ S.edit.sHole = +t.value; S.edit.sDraft = null; render(); return; }
  if (t.dataset.mpk){ const s = S.edit.mSel; t.checked ? s.ids.add(t.dataset.mpk) : s.ids.delete(t.dataset.mpk); render(); return; }
  if (t.dataset.mstk){ S.edit.mSel.stk[t.dataset.mstk] = Math.max(0, Math.min(18, +t.value || 0)); return; }
  if (t.id === 'mSk'){ S.edit.mSel.skins = t.checked; return; }
  if (t.dataset.spick){ const sid = t.dataset.sid, L = sideRows(sid), cur = S.edit.sPick?.[sid] || (L.length <= 4 ? L.map(x => x.id) : L.filter(x => x.id === S.prof?.pid || x.host === S.prof?.pid).map(x => x.id));
    const next = t.checked ? [...new Set([...cur, t.dataset.spick])] : cur.filter(x => x !== t.dataset.spick); S.edit.sPick = { ...(S.edit.sPick||{}), [sid]:next }; S.edit.sDraft = null; S.edit.sPickOpen = true; render(); return; }
  try{
    if (t.classList.contains('sTee')) await setDoc(doc(fs, `side/${t.dataset.sid}/players/${t.dataset.id}`), { tee:t.value, by, at }, { merge:true });
    if (t.classList.contains('sStk')) await setDoc(doc(fs, `side/${t.dataset.sid}/players/${t.dataset.id}`), { strokes:Math.max(0, Math.min(18, +t.value || 0)), by, at }, { merge:true });
    if (t.classList.contains('sGame')){ const sid = t.dataset.sid, me = S.prof?.pid, g = { ...(S.sideP[sid]?.[me]?.games || {}), [t.dataset.g]:t.checked };
      await setDoc(doc(fs, `side/${sid}/players/${me}`), { games:g, by, at }, { merge:true }); }
  }catch(err){ alert(noWrite); }
});
document.addEventListener('submit', async e => {
  const f = e.target, by = shortName(S.me) || '', at = now();
  if (f.id === 'sideForm'){ e.preventDefault(); const d = Object.fromEntries(new FormData(f)), c = S.courses[d.course], me = S.prof?.pid;
    const id = d.date + '-' + Math.random().toString(36).slice(2, 7), t = myTee(c, S.members[me] || {});
    try{ const bt = writeBatch(fs);
      bt.set(doc(fs, `side/${id}`), { date:d.date, time:d.time || '', courseKey:c.key, courseName:c.name, skins:+d.skins || 0, ctp:+d.ctp || 0, net:d.net === '1', nine:d.nine === 'front' || d.nine === 'back' ? d.nine : '', byPid:me, by, at });
      bt.set(doc(fs, `side/${id}/players/${me}`), { pid:me, tee:t?.key || '', games:{ skins:true, ctp:true }, holes:{}, by, at });
      await bt.commit(); S.edit.sideNew = false; location.hash = '#sround/' + id; }catch(err){ say('sideMsg', noWrite); } }
  if (f.id === 'sMemForm'){ e.preventDefault(); const sid = f.dataset.sid, c = sideCourse(S.side[sid]), pids = new FormData(f).getAll('pid');
    if (!pids.length){ say('sMemMsg', 'Tick at least one member.'); return; }
    try{ const bt = writeBatch(fs);
      pids.forEach(pid => { if (S.sideP[sid]?.[pid]) return; const t = c ? myTee(c, S.members[pid] || {}) : null;
        bt.set(doc(fs, `side/${sid}/players/${pid}`), { pid, tee:t?.key || '', games:{ skins:true, ctp:true }, holes:{}, addedBy:S.prof?.pid || '', by, at }); });
      await bt.commit(); S.edit.sMem = false; render(); }catch(err){ say('sMemMsg', noWrite); } }
  if (f.id === 'sGuestForm'){ e.preventDefault(); const d = Object.fromEntries(new FormData(f)), sid = f.dataset.sid, r = S.side[sid], c = sideCourse(r), me = S.prof?.pid;
    const idx = d.index === '' ? null : +String(d.index).replace('+','-'), t = c ? myTee(c, { gender:d.gender, index:idx }) : null, id = 'g-' + Math.random().toString(36).slice(2, 8);
    try{ await setDoc(doc(fs, `side/${sid}/players/${id}`), { pid:id, guest:true, host:me, first:d.first.trim(), last:(d.last||'').trim(), gender:d.gender, index:isNaN(idx) ? null : idx, tee:t?.key || '', games:{ skins:true, ctp:true }, holes:{}, by, at }); S.edit.sGuest = false; render(); }catch(err){ alert(noWrite); } }
});

/* ---------- router + render ---------- */
/* ---- Season archive: leaders save one season (Jan 1 – Dec 31) to an Excel file and a data file,
   then clear that season from the app. Members, logins, courses, quotas, photos and Change History stay. ---- */
S.arch = {};   // per year, this session: { xlsx:true, json:true, busy:'' }
async function loadXLSX(){
  if (window.XLSX && window.XLSX.utils) return window.XLSX;
  try{ window.XLSX = await import('https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs'); }
  catch(e){ window.XLSX = await import('https://cdn.jsdelivr.net/npm/xlsx@0.18.5/+esm'); }
  return window.XLSX;
}
const archYear = d => String(d || '').slice(0,4);
function archYears(){
  const ys = new Set();
  [...Object.keys(S.rounds), ...Object.keys(S.hist)].forEach(d => { const y = archYear(d); if (/^20\d\d$/.test(y)) ys.add(+y); });
  Object.values(S.side || {}).forEach(r => { const y = archYear(r?.date); if (/^20\d\d$/.test(y)) ys.add(+y); });
  if (S.potm?.year) ys.add(+S.potm.year);
  return [...ys].sort((a,b) => b - a);
}
// everything in the app that belongs to season Y, as { path: data }
async function archGather(Y, step){
  const y = String(Y), out = {}, miss = [];
  const put = (p, d) => { out[p] = clean(d); };
  const grab = async (path, fn) => { try{ (await getDocs(collection(fs, path))).docs.forEach(d => fn(d)); }catch(e){ miss.push(path); } };
  const dates = [...new Set([...Object.keys(S.rounds), ...Object.keys(S.hist)])].filter(d => archYear(d) === y).sort();
  for (const d of dates){
    step(`Gathering ${fmtDay(d.slice(0,10),{month:'short',day:'numeric'})}…`);
    if (S.rounds[d]){ const { date, ...r } = S.rounds[d]; put('rounds/'+d, r); }
    if (S.hist[d]){ const { date, ...h } = S.hist[d]; put('history/'+d, h); }
    try{ const p = await getDoc(doc(fs, 'pairings/'+d)); if (p.exists()) put('pairings/'+d, p.data()); }catch(e){ miss.push('pairings/'+d); }
    try{ const l = await getDoc(doc(fs, 'live/'+d)); if (l.exists()) put('live/'+d, l.data()); }catch(e){ miss.push('live/'+d); }
    await grab(`signups/${d}/players`, x => put(`signups/${d}/players/${x.id}`, x.data()));
    await grab(`signups/${d}/guests`, x => put(`signups/${d}/guests/${x.id}`, x.data()));
    await grab(`live/${d}/groups`, x => put(`live/${d}/groups/${x.id}`, x.data()));
    await grab(`live/${d}/cards`, x => put(`live/${d}/cards/${x.id}`, x.data()));
  }
  for (const r of Object.values(S.side || {}).filter(r => archYear(r?.date) === y)){
    step(`Gathering side round ${fmtDay(r.date,{month:'short',day:'numeric'})}…`);
    const { id, ...rest } = r; put('side/'+id, rest);
    await grab(`side/${id}/players`, x => put(`side/${id}/players/${x.id}`, x.data()));
  }
  if (S.standings?.month && archYear(S.standings.month) === y) put('settings/standings', S.standings);
  if (S.potm && String(S.potm.year) === y) put('settings/potm', S.potm);
  return { out, miss, dates };
}
function archNameFrom(id, extra){ if (!id) return extra || ''; const m = S.members[id]; if (m) return shortName(m) + (m.nick ? ` (${m.nick})` : ''); return extra || id; }
async function archExcel(Y, G){
  const X = await loadXLSX(), y = String(Y), O = G.out, sheets = [];
  const H = Object.entries(O).filter(([p]) => /^history\/[^/]+$/.test(p)).map(([p,h]) => ({ date:p.slice(8), ...h })).sort((a,b) => a.date.localeCompare(b.date));
  const R = Object.entries(O).filter(([p]) => /^rounds\/[^/]+$/.test(p)).map(([p,r]) => ({ date:p.slice(7), ...r })).filter(r => !isPractice(r.date)).sort((a,b) => a.date.localeCompare(b.date));
  const guestName = (d, id) => { const g = O[`signups/${d}/guests/${id}`]; return g ? `${g.first||''} ${g.last||''} (guest)`.trim() : ''; };
  const who = (d, x) => x.guest ? `${x.name || guestName(d, x.pid) || 'Guest'}${x.name ? ' (guest)' : ''}` : archNameFrom(x.pid, x.name);
  sheets.push(['Rounds', [['Date','Course','Status','Players scored','Notes'], ...R.map(r => [r.date, r.courseName || O['history/'+r.date]?.course || '', r.status || (O['history/'+r.date] ? 'final' : ''), (O['history/'+r.date]?.players || []).length || '', r.notes || ''])]]);
  const sc = [['Date','Course','Player','Member or guest','Group','Tee','Index','Strokes','Quota','Points','+/- quota','Gross','Won ($)', ...Array.from({length:18}, (_,i) => 'H'+(i+1))]];
  H.forEach(h => (h.players || []).slice().sort((a,b) => (b.diff ?? -99) - (a.diff ?? -99)).forEach(x => sc.push([h.date, h.course || '', who(h.date, x), x.guest ? 'Guest' : 'Member', x.group ?? '', x.tee || '', x.index ?? '', x.strokes ?? '', x.quota ?? '', x.pts ?? '', x.diff ?? '', x.gross ?? '', x.won || '', ...Array.from({length:18}, (_,i) => x.holes?.[i]?.g ?? '')])));
  sheets.push(['Scores', sc]);
  const po = [['Date','Course','Winner','Paid to','Games','Zelle ($)','Cash ($)']];
  H.forEach(h => (h.payouts || []).forEach(p => po.push([h.date, h.course || '', p.name || archNameFrom(p.id), p.payTo && p.payTo !== p.id ? archNameFrom(p.payTo) : '', Object.entries(p.g || {}).map(([k,v]) => `${k} $${v}`).join(', '), p.zelle || '', p.cash || ''])));
  sheets.push(['Payouts', po]);
  const pm = [['Month','Player','Over quota']], P = O['settings/potm'];
  (P?.winners || []).forEach(w => pm.push([new Date(w.month + '-15T12:00:00').toLocaleDateString('en-US',{month:'long', year:'numeric'}), archNameFrom(w.pid), w.over]));
  sheets.push(['Players of the Month', pm]);
  const st = O['settings/standings'], sr = [['Month','Player','Rounds','Over quota']];
  if (st) [...(st.rows || [])].sort((a,b) => b.over - a.over).forEach(x => sr.push([st.month, archNameFrom(x.pid), x.rounds, x.over]));
  sheets.push(['Last standings', sr]);
  const sd = [['Date','Course','Player','Member or guest','Tee','Strokes', ...Array.from({length:18}, (_,i) => 'H'+(i+1))]];
  Object.entries(O).filter(([p]) => /^side\/[^/]+$/.test(p)).sort((a,b) => String(a[1].date).localeCompare(String(b[1].date))).forEach(([p, r]) => {
    Object.entries(O).filter(([q]) => q.startsWith(p + '/players/')).forEach(([, x]) => sd.push([r.date, r.courseName || '', x.guest ? `${x.first||''} ${x.last||''} (guest)`.trim() : archNameFrom(x.pid), x.guest ? 'Guest' : 'Member', x.tee || '', x.strokes ?? '', ...Array.from({length:18}, (_,i) => x.holes?.[i+1] ?? '')])); });
  sheets.push(['Side rounds', sd]);
  const qu = [['Member','Quota now','Last 3 rounds (points)','Index now']];
  sortedMembers().forEach(m => qu.push([shortName(m) + (m.nick ? ` (${m.nick})` : ''), m.quota ?? '', (m.recent || []).join(', '), m.index ?? '']));
  sheets.push(['Quotas carried over', qu]);
  const sum = [[`Florida Players Group · Season ${Y} Backup`],[],['Season',`January 1 – December 31, ${Y}`],['Created', new Date().toLocaleString('en-US')],['Created by', shortName(S.me) || S.prof?.name || ''],
    ['Rounds', R.length],['Rounds with results', H.length],['Side rounds', sd.length > 1 ? new Set(sd.slice(1).map(r => r[0]+r[1])).size : 0],
    ['Note','Quotas carry over into the new season and stay in the app. Rounds brought over from the old app may have totals only, without hole-by-hole scores.'],
    ...(G.miss.length ? [['Warning', `${G.miss.length} part(s) couldn’t be read, so some details may be missing. Try again on a good connection.`]] : []),
    [],['Tabs in this file', sheets.map(s => s[0]).join(', ')],['Full data', `The matching file “FPG Season ${Y} Data.json” holds everything, so the season can be put back if ever needed.`]];
  const wb = X.utils.book_new();
  [['Summary', sum], ...sheets].forEach(([name, aoa]) => { const ws = X.utils.aoa_to_sheet(aoa);
    ws['!cols'] = name === 'Summary' ? [{wch:22},{wch:90}] : (aoa[0] || []).map((_,c) => ({ wch: Math.min(40, Math.max(5, ...aoa.slice(0,300).map(r => String(r[c] ?? '').length + 1))) }));
    X.utils.book_append_sheet(wb, ws, name); });
  X.writeFile(wb, `FPG Season ${Y} Backup (${todayET()}).xlsx`);
}
function archJSON(Y, G){
  const body = JSON.stringify({ app:'FPG', kind:'season-archive', season:+Y, range:`${Y}-01-01 to ${Y}-12-31`, created:now(), by:shortName(S.me) || S.prof?.name || '', docs:G.out }, null, 1);
  const url = URL.createObjectURL(new Blob([body], { type:'application/json' })), a = document.createElement('a');
  a.href = url; a.download = `FPG Season ${Y} Data (${todayET()}).json`; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
}
V.archive = () => {
  if (!isLeaderRole()) return `<main><p class="muted">Leaders only.</p></main>`;
  const cur = +todayET().slice(0,4), ys = archYears();
  const card = Y => { const a = S.arch[Y] || {}, past = Y < cur, both = a.xlsx && a.json;
    const nR = Object.keys(S.rounds).filter(d => archYear(d) === String(Y) && !isPractice(d)).length, nS = Object.values(S.side || {}).filter(r => archYear(r?.date) === String(Y)).length;
    return `<section class="card"><h2>Season ${Y}</h2><div class="small muted" style="margin-top:-6px">${past ? 'Closed' : 'In progress'} · ${nR} round${nR===1?'':'s'}${nS ? ` · ${nS} side round${nS===1?'':'s'}` : ''}</div>
      <p class="small"><b>Step 1.</b> Save both files to your phone or computer, then email them to yourself or put them in Google Drive.</p>
      <div class="row"><button class="btn ${a.xlsx?'ghost':'gold'}" data-arx="${Y}"${a.busy?' disabled':''}>${a.xlsx?'✓ ':''}Excel backup</button><button class="btn ${a.json?'ghost':'gold'}" data-arj="${Y}"${a.busy?' disabled':''}>${a.json?'✓ ':''}Full data file</button></div>
      <p class="small"><b>Step 2.</b> Clear ${Y} from the app: its rounds, sign-ups, pairings, scorecards, results, payouts, side rounds${S.standings?.month && archYear(S.standings.month) === String(Y) ? ', the standings' : ''}${String(S.potm?.year) === String(Y) ? ' and the Players of the Month' : ''}. Members, logins, courses, quotas and handicaps stay, so ${Y+1} starts where ${Y} left off.</p>
      ${past ? '' : `<p class="small muted">You can clear a season only after it ends.</p>`}
      ${past && !both ? `<p class="small muted">Download both files first.</p>` : ''}
      <div class="row"><button class="btn ghost danger" data-arclr="${Y}"${past && both && !a.busy ? '' : ' disabled'}>Clear ${Y} from the app</button></div>
      <div class="small" id="arMsg${Y}" role="status">${esc(a.busy || a.msg || '')}</div></section>`; };
  return `<main>${back('#admin','Admin')}<div class="pagehead"><h1>Season archive</h1></div>
    <p class="small">Each season runs January 1 – December 31. Save a season to files as a backup, then clear it from the app to start the new year clean.</p>
    ${S.potm?.year && +S.potm.year < cur ? `<div class="banner"><b>Play the Player of the Year round first.</b> It uses the ${S.potm.year} Players of the Month, which clearing ${S.potm.year} removes from the app.</div>` : ''}
    ${ys.map(card).join('') || '<p class="muted">No seasons yet.</p>'}</main>`;
};
async function archClear(Y, G){
  const paths = Object.keys(G.out).filter(p => p !== 'settings/standings' && p !== 'settings/potm');
  // children before parents; Firestore batches hold up to 500 changes
  paths.sort((a,b) => b.split('/').length - a.split('/').length);
  if (G.out['settings/standings']) paths.push('settings/standings');
  if (G.out['settings/potm']) paths.push('settings/potm');
  for (let i = 0; i < paths.length; i += 400){ const b = writeBatch(fs); paths.slice(i, i + 400).forEach(p => b.delete(doc(fs, p))); await b.commit(); }
  logChange(`season/${Y}`, { season:'in app' }, { season:`archived and cleared (${paths.length} records)` });
  return paths.length;
}
document.addEventListener('click', async e => {
  const b = e.target.closest('button[data-arx], button[data-arj], button[data-arclr]'); if (!b) return;
  const Y = +(b.dataset.arx || b.dataset.arj || b.dataset.arclr), a = S.arch[Y] = S.arch[Y] || {};
  const step = t => { a.busy = t; say('arMsg'+Y, t); };
  if (b.dataset.arclr){
    if (!(Y < +todayET().slice(0,4) && a.xlsx && a.json)) return;
    if (S.potm?.year && +S.potm.year === Y && !await ask(`Has the ${Y} Player of the Year round been played and finalized?\n\nClearing ${Y} removes its Players of the Month from the app.`)) return;
    if (!await ask(`Clear the ${Y} season from the app?\n\nThis can’t be undone in the app. Your two backup files are the only copy. Members, courses, quotas and handicaps stay.`)) return;
    a.msg = ''; step('Checking everything is in the backup…'); render();
    try{ const G = await archGather(Y, step);
      if (G.miss.length){ a.busy = ''; a.msg = 'Couldn’t read everything, so nothing was cleared. Try again on a good connection.'; render(); return; }
      step('Clearing…'); const n = await archClear(Y, G); a.busy = ''; a.msg = `Cleared ${Y}: ${n} records removed. Keep your backup files safe.`; }
    catch(err){ console.warn(err); a.busy = ''; a.msg = 'Clearing stopped partway (' + (err?.code || 'error') + '). Nothing is lost: your backup files have it all. Tap Clear again to finish.'; }
    render(); return; }
  a.msg = ''; step('Starting…'); render();
  try{ const G = await archGather(Y, step);
    if (b.dataset.arx){ step('Building the Excel file…'); await archExcel(Y, G); a.xlsx = true; } else { archJSON(Y, G); a.json = true; }
    a.busy = ''; a.msg = G.miss.length ? `Saved, but ${G.miss.length} part(s) couldn’t be read. Download again on a good connection.` : 'Saved. Check your downloads.';
    if (G.miss.length){ if (b.dataset.arx) a.xlsx = false; else a.json = false; } }
  catch(err){ console.warn(err); a.busy = ''; a.msg = 'Couldn’t build the file. Check your connection and try again.'; }
  render();
});

/* ---- App activity (Ray only): when each member last opened the app, and on what.
   Each phone notes its own visit (at most every 30 minutes, never waited on); only Ray can read the list. ---- */
let SEEN = null;
function markSeen(){
  if (!SEEN || document.visibilityState === 'hidden') return;
  const k = 'fpg_seen_' + SEEN.uid; let last = 0; try{ last = +localStorage.getItem(k) || 0; }catch(e){}
  if (Date.now() - last < 30 * 60 * 1000) return;
  try{ localStorage.setItem(k, String(Date.now())); }catch(e){}
  const ua = navigator.userAgent || '';
  const device = /iPhone|iPod/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad' : /Android/.test(ua) ? 'Android' : 'Computer';
  const how = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone ? 'home screen app' : 'browser';
  setDoc(doc(fs, 'seen/' + SEEN.uid), { uid:SEEN.uid, pid:SEEN.pid, email:SEEN.email, name:SEEN.name, at:now(), device, how, visits:increment(1) }, { merge:true }).catch(() => {});
}
document.addEventListener('visibilitychange', markSeen);
function actAgo(iso){
  const t = new Date(iso), n = new Date(), d0 = new Date(n.getFullYear(), n.getMonth(), n.getDate()), dt = new Date(t.getFullYear(), t.getMonth(), t.getDate());
  const days = Math.round((d0 - dt) / 864e5), tm = t.toLocaleTimeString('en-US', { hour:'numeric', minute:'2-digit' });
  return days <= 0 ? 'Today ' + tm : days === 1 ? 'Yesterday ' + tm : days < 7 ? t.toLocaleDateString('en-US', { weekday:'long' }) + ' ' + tm : t.toLocaleDateString('en-US', { month:'short', day:'numeric' }) + (t.getFullYear() !== n.getFullYear() ? ', ' + t.getFullYear() : '');
}
async function actLoad(){
  const st = S.act; if (!st || st.busy) return; st.busy = true;
  try{ const m = {}; (await getDocs(collection(fs, 'seen'))).docs.forEach(d => { const v = d.data(); if (v && v.pid && (!m[v.pid] || String(v.at) > String(m[v.pid].at))) m[v.pid] = v; }); st.seen = m; st.err = ''; }
  catch(err){ st.err = /permission/i.test(String(err?.code || err?.message)) ? 'perm' : 'net'; if (!st.seen) st.seen = {}; }
  st.busy = false; if (S.view === 'activity') render();
}
V.activity = () => {
  if (!isAdmin()) return `<main><p class="muted">Administrator only.</p></main>`;
  const st = S.act || (S.act = { seen:null, f:'all', busy:false, err:'' });
  if (!st.seen && !st.busy) setTimeout(actLoad, 0);
  const seen = st.seen || {}, wk = Date.now() - 7 * 864e5, two = Date.now() - 14 * 864e5;
  const rows = sortedMembers().filter(m => m.active !== false).map(m => { const u = Object.values(S.users).find(x => x.pid === m.pid), v = seen[m.pid], t = v ? +new Date(v.at) : 0;
    const k = !u ? 'nologin' : u.role === 'disabled' ? 'disabled' : !v ? 'never' : t >= wk ? 'week' : t >= two ? 'recent' : 'stale';
    return { m, u, v, t, k }; });
  const ORDER = { never:0, stale:1, nologin:2, recent:3, week:4, disabled:5 };
  rows.sort((a,b) => ORDER[a.k] - ORDER[b.k] || (a.t - b.t) || shortName(a.m).localeCompare(shortName(b.m)));
  const F = { all:['Everyone', () => true], quiet:['Not in 2+ weeks', r => r.k === 'stale'], never:['Never opened', r => r.k === 'never'], nologin:['No login', r => r.k === 'nologin'] };
  const shown = rows.filter(F[st.f]?.[1] || F.all[1]), opened = rows.filter(r => r.v).length, week = rows.filter(r => r.k === 'week').length;
  const PILL = { week:['good','This week'], recent:['good','Last week'], stale:['warn','2+ weeks'], never:['warn','Never opened'], nologin:['bad','No login'], disabled:['','Disabled'] };
  const pillCss = { good:'background:#e3f2e7;color:#1A6B3A', warn:'background:#fff4d6;color:#5a4300', bad:'background:#fde4e4;color:#8b1d1d', '':'background:#eceee8;color:#6a7262' };
  const list = shown.map(r => { const [pc, pl] = PILL[r.k];
    const how = r.v ? [actAgo(r.v.at), r.v.device, r.v.how, r.v.visits ? `${r.v.visits} visit${r.v.visits === 1 ? '' : 's'}` : ''].filter(Boolean).map(esc).join(' · ')
      : r.k === 'nologin' ? 'No app login yet. Create one on their member page.' : r.k === 'disabled' ? 'Login is disabled.' : `Has a login (${esc(r.u.email || '')}) but hasn’t opened the app yet.`;
    return `<div class="li" style="display:grid;grid-template-columns:auto 1fr auto;gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line)"><span style="transform:scale(.7);transform-origin:left center;width:42px">${av(r.m)}</span>
      <div><div class="name"><b>${esc(shortName(r.m))}</b>${r.m.nick ? ` <span class="small muted">${esc(r.m.nick)}</span>` : ''}</div><div class="small muted">${how}</div></div>
      <span class="small" style="${pillCss[pc]};padding:3px 9px;border-radius:999px;font-weight:700;white-space:nowrap">${pl}</span></div>`; }).join('');
  return `<main>${back('#admin','Admin')}<div class="pagehead"><h1>App activity</h1><button class="btn ghost" id="actRefresh"${st.busy ? ' disabled' : ''}>Refresh</button></div>
    <p class="small muted">When each member last opened the app, and on what. Use it to see who still needs help getting in. Only you can see this page. Tracking started with this update, so anyone who hasn’t opened the app since then shows as “Never opened”.</p>
    ${st.err === 'perm' ? '<div class="banner">The database isn’t letting this page read activity yet. Publish the updated rules in Firebase → Firestore Database → Rules, then tap Refresh.</div>' : st.err === 'net' ? '<div class="banner">Couldn’t load activity. Check your connection and tap Refresh.</div>' : ''}
    <section class="card"><div class="small" style="margin-bottom:8px"><b>${opened}</b> of ${rows.length} members have opened the app · <b>${week}</b> this week</div>
      <div class="seg" role="group" aria-label="Show">${Object.entries(F).map(([k, [l, fn]]) => `<button data-actf="${k}" aria-pressed="${st.f === k}">${l} (${rows.filter(fn).length})</button>`).join('')}</div>
      ${rows.some(r => r.k === 'nologin') ? `<div class="row" style="margin:10px 0 4px"><a class="btn ghost" href="#binvite">Invite everyone with no login (${rows.filter(r => r.k === 'nologin').length})</a></div>` : ''}
      <div class="list">${st.busy && !st.seen ? '<div class="small muted" style="padding:12px 0">Loading…</div>' : list || '<div class="small muted" style="padding:12px 0">Nobody in this list.</div>'}</div></section></main>`;
};
document.addEventListener('click', e => { const t = e.target.closest('[data-dock]'); if (!t) return; S.edit.dock = S.edit.dock === t.dataset.dock ? null : t.dataset.dock; render(); if (S.edit.dock) setTimeout(() => document.querySelector('.dockopen')?.scrollIntoView({ behavior:'smooth', block:'nearest' }), 50); });
document.addEventListener('click', e => { const b = e.target.closest('[data-actf],#actRefresh'); if (!b || !S.act) return;
  if (b.id === 'actRefresh'){ S.act.seen = null; S.act.err = ''; render(); } else { S.act.f = b.dataset.actf; render(); } });

/* ---- Bulk invite (Ray only): create logins and send the set-a-password email to every active member with no login ---- */
async function makeLogin(pid, email, role){
  const m = S.members[pid]; let step = 'create';
  try{
    const pw = Array.from(crypto.getRandomValues(new Uint8Array(18)), x => ('0'+x.toString(16)).slice(-2)).join('') + 'Aa1!';
    const c = await createUserWithEmailAndPassword(auth2, email, pw); const uid = c.user.uid; try{ await signOut(auth2); }catch(_){}
    step = 'profile'; await save('users/'+uid, { role, pid, email, name:shortName(m) });
    step = 'email'; try{ await sendReset(email); }catch(e1){ await new Promise(res => setTimeout(res, 2000)); await sendReset(email); }
    return { ok:true };
  }catch(err){
    const code = err?.code || err?.message || 'error';
    return { ok:false, step, code, msg: step === 'create' ? (code === 'auth/email-already-in-use' ? 'That email already has a login in Firebase.' : `Couldn’t create the login (${code}).`)
      : step === 'profile' ? `Login made, but linking it failed (${code}).` : 'Login made, but the email didn’t send. Use “Resend password email” on their page.' };
  }
}
const noLogin = () => sortedMembers().filter(m => m.active !== false && !Object.values(S.users).some(u => u.pid === m.pid));
const okEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
V.binvite = () => {
  if (!isAdmin()) return `<main><p class="muted">Administrator only.</p></main>`;
  const B = S.bi || (S.bi = { sel:{}, email:{}, res:{}, busy:false });
  const L = noLogin(), done = Object.entries(B.res).filter(([, r]) => r.ok).map(([pid]) => pid);
  const rows = [...L, ...done.filter(pid => !L.some(m => m.pid === pid)).map(pid => S.members[pid]).filter(Boolean)];
  const em = m => B.email[m.pid] ?? (S.priv[m.pid]?.email || ''), sel = m => B.sel[m.pid] ?? okEmail(em(m));
  const n = L.filter(m => sel(m) && okEmail(em(m).trim())).length;
  return `<main>${back('#admin','Admin')}<div class="pagehead"><h1>Bulk invite</h1></div>
    <p class="small muted">Every active member without an app login. Each one ticked gets a login and the “Reset your password for FPG App” email from you, the same as inviting them from their page. Fix or add an email right here. Emails typed here aren’t saved to their member record.</p>
    <section class="card"><div class="list">${rows.map(m => { const r = B.res[m.pid], e = em(m);
      return `<div class="li" style="display:grid;grid-template-columns:auto 1fr;gap:10px;align-items:start;padding:8px 0;border-bottom:1px solid var(--line)">
        <input type="checkbox" data-bisel="${esc(m.pid)}"${sel(m) && !r?.ok ? ' checked' : ''}${r?.ok || B.busy ? ' disabled' : ''} aria-label="Invite ${esc(shortName(m))}" style="margin-top:4px;width:20px;height:20px">
        <div><b>${esc(shortName(m))}</b>${m.nick ? ` <span class="small muted">${esc(m.nick)}</span>` : ''}
          ${r?.ok ? `<div class="small" style="color:var(--green)"><b>Invited ✓</b> ${esc(e)}</div>` : `<input type="email" data-biemail="${esc(m.pid)}" value="${esc(e)}" placeholder="their@email.com" aria-label="Email for ${esc(shortName(m))}" style="width:100%;margin-top:4px"${B.busy ? ' disabled' : ''}>
          ${r ? `<div class="small" style="color:#8b1d1d">${esc(r.msg)}</div>` : !okEmail(e.trim()) ? '<div class="small muted">Add an email to invite them.</div>' : ''}`}</div></div>`; }).join('') || '<p class="small muted">Everyone active has a login. 🎉</p>'}</div>
      ${L.length ? `<div class="row" style="margin-top:12px"><button class="btn gold" id="biGo"${n && !B.busy ? '' : ' disabled'}>${B.busy ? 'Sending…' : `Create logins &amp; send ${n} invite${n === 1 ? '' : 's'}`}</button></div>` : ''}
      <div class="small" id="biMsg" role="status">${esc(B.msg || '')}</div></section></main>`;
};
document.addEventListener('change', e => { const t = e.target; if (!S.bi) return;
  if (t.dataset.bisel){ S.bi.sel[t.dataset.bisel] = t.checked; render(); }
  else if (t.dataset.biemail){ S.bi.email[t.dataset.biemail] = t.value.trim(); S.bi.sel[t.dataset.biemail] = okEmail(t.value.trim()); document.activeElement?.blur?.(); render(); } });
document.addEventListener('click', async e => {
  const b = e.target.closest('#biGo'); if (!b || !S.bi || S.bi.busy || !isAdmin()) return;
  const B = S.bi, L = noLogin().filter(m => (B.sel[m.pid] ?? okEmail((B.email[m.pid] ?? S.priv[m.pid]?.email ?? '').trim())));
  const list = L.map(m => ({ m, email:String(B.email[m.pid] ?? S.priv[m.pid]?.email ?? '').trim().toLowerCase() })).filter(x => okEmail(x.email));
  const taken = new Set(Object.values(S.users).map(u => u.email)), seen = new Set();
  if (!list.length || !await ask(`Create logins and email ${list.length} member${list.length === 1 ? '' : 's'} a link to set their password?`)) return;
  B.busy = true; B.msg = ''; render(); let ok = 0;
  for (const [i, { m, email }] of list.entries()){
    say('biMsg', `Inviting ${i + 1} of ${list.length}: ${shortName(m)}…`);
    if (taken.has(email) || seen.has(email)){ B.res[m.pid] = { ok:false, msg:'That email is already used by another login.' }; continue; }
    seen.add(email); const r = await makeLogin(m.pid, email, 'member'); B.res[m.pid] = r; if (r.ok){ ok++; B.email[m.pid] = email; }
    await new Promise(res => setTimeout(res, 400));
  }
  B.busy = false; B.msg = `${ok} of ${list.length} invited. Tell them to check Spam or Junk for the email.`; render();
});

const TABS = [['home','Home','M3 11l9-8 9 8v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z'],['members','Members','M16 11a4 4 0 1 0-8 0 4 4 0 0 0 8 0zM4 21a8 8 0 0 1 16 0'],['schedule','Schedule','M4 5h16v15H4zM4 9h16M8 3v4M16 3v4'],['me','Me','M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-8 9a8 8 0 0 1 16 0'],['admin','Admin','M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm8-3 2-1-2-4-2 .5-1.5-1.2L16 4h-4l-.5 2.3L10 7.5 8 7 6 11l2 1-.2 1.5L6 15l2 4 2-.5 1.5 1.2.5 2.3h4l.5-2.3 1.5-1.2 2 .5 2-4-2-1.5z']];
const TAB_OF = { try:'home', activity:'admin', binvite:'admin', member:'members', course:'home', courses:'home', tees:'home', round:'schedule', signup:'schedule', manage:'schedule', pairings:'schedule', roundedit:'schedule', past:'schedule', side:'schedule', sround:'schedule', standings:'home', pmonth:'home', indexes:'admin', score:'schedule', live:'schedule', finalize:'schedule', report:'schedule', payments:'admin', gc:'admin', import:'admin', history:'admin', archive:'admin' };
function route(){ const h = location.hash.slice(1) || 'home'; const [v, ...rest] = h.split('/'); S.view = V[v] ? v : 'home'; S.arg = decodeURIComponent(rest.join('/')); }
window.addEventListener('hashchange', () => { route(); S.notes = {}; S.edit.courseForm = false; S.edit.cTees = null; S.edit.tee = null; if (S.view !== 'history') S.audit = null; S.edit.games = null; S.edit.addGuest = false; S.edit.pair = null; S.edit.prules = null; S.edit.hole = null; S.edit.draft = null; S.edit.scoreAs = null; S.edit.sHole = null; S.edit.sDraft = null; S.edit.sGuest = false; S.edit.sMem = false; S.edit.sideNew = false; S.edit.mEdit = null; S.edit.mSel = null; if (S.view !== 'sround') S.edit.sTab = null; render(); window.scrollTo(0,0); });
let rendering = false;
function render(){
  if (!S.user || rendering) return;
  const a = document.activeElement, keep = a && a.id === 'mq' ? { id:'mq', pos:a.selectionStart } : null;
  if (a && a.closest && a.closest('form') && a.tagName !== 'BUTTON' && !keep) return;   // don't redraw under someone typing in a form
  rendering = true;
  $('#view').innerHTML = V[S.view](S.arg) + scModal();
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
    try{ await save('members/'+pid, mem, { merge:true }); await save('private/'+pid, pv, { merge:true });   /* merge: keep quota, last 3 rounds and anything else not on this form */ S.notes.m = 'Saved.'; if (f.dataset.pid === 'new') location.hash = '#member/'+pid; else say('mMsg','Saved.'); }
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
      const oR = num(F[`t${i}orating`]), oS = num(F[`t${i}oslope`]), oP = num(F[`t${i}opar`]);
      if (oR != null || oS != null){
        if (!(oR > 50 && oR < 85) || !(oS >= 55 && oS <= 155) || (oP != null && !(oP >= 60 && oP <= 80))) bad.push(`${t.name}: check the other gender’s rating, slope and par`);
        const old = S.edit.cTees[i]?.other;
        t.other = { gender:otherG(t.gender), rating:oR, slope:oS, par:oP ?? t.par, ...(old?.gender === otherG(t.gender) && old.pars ? { pars:old.pars, hcp:old.hcp } : {}) };
      }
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
  S.edit.cTees = S.edit.cTees.map((t,i) => ({ ...t, name:F[`t${i}name`], gender:F[`t${i}gender`], role:F[`t${i}role`], yards:F[`t${i}yards`], rating:F[`t${i}rating`], slope:F[`t${i}slope`], par:F[`t${i}par`], pars:list18(F[`t${i}pars`]), hcp:list18(F[`t${i}hcp`]),
    other: (F[`t${i}orating`] || F[`t${i}oslope`] || F[`t${i}opar`]) ? { ...(t.other||{}), gender:otherG(F[`t${i}gender`]), rating:F[`t${i}orating`], slope:F[`t${i}oslope`], par:F[`t${i}opar`] } : null }));
}
const blurRender = () => { document.activeElement?.blur?.(); render(); };

document.addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;   // buttons only: a tap in the sign-up tee list must not redraw the form
  if (b.classList.contains('teepick')){ S.edit.tee = b.dataset.tee; render(); return; }
  if (b.classList.contains('copy')){ try{ await navigator.clipboard.writeText(b.dataset.copy); say('copyMsg', `Copied ${b.dataset.copy}`); }catch(_){ say('copyMsg', b.dataset.copy); } return; }
  switch (b.id){
    case 'signOut': await signOutAndWipe(); return;
    case 'pwReset': try{ await sendReset(S.user.email); say('accMsg', `Sent to ${S.user.email}. Check spam too.`); }catch(err){ say('accMsg','Could not send. Try again later.'); } return;
    case 'histReload': S.audit = null; render(); return;
    case 'cEdit': S.edit.courseKey = b.dataset.key; S.edit.courseForm = true; S.edit.cTees = null; render(); return;
    case 'cAddTee': grabTees(); S.edit.cTees.push({ name:'', gender:'M', role:'alternate', pars:[], hcp:[] }); blurRender(); return;
    case 'cDel': if (await ask('Remove this course?')){ try{ await remove('courses/'+b.dataset.key); location.hash = '#courses'; }catch(err){ say('cMsg', noWrite); } } return;
    case 'gcOff': if (await ask('Remove the Game Coordinator now?')){ try{ await remove('settings/gc'); }catch(err){ alert(noWrite); } } return;
    case 'impCourses': return importCourses();
    case 'impCourses3g': return importCourses3g();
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
async function importCourses3g(){
  say('impC3Msg','Loading…');
  try{
    const list = await fetch('courses-3g.json', { cache:'no-store' }).then(r => r.json());
    const have = new Set(Object.values(S.courses).map(c => c.name.toLowerCase())), add = list.filter(c => !S.courses[c.key] && !have.has(c.name.toLowerCase()));
    if (!add.length){ say('impC3Msg', 'Already added. Nothing new.'); return; }
    const batch = writeBatch(fs), by = shortName(S.me)||'Ray Elmore', at = now();
    add.forEach(c => { const { key, ...rest } = c; batch.set(doc(fs, 'courses/'+key), clean({ ...rest, by, at })); });
    await batch.commit(); logChange('courses', null, { added: add.map(c => c.name).join(', ') });
    say('impC3Msg', `Added ${add.length} course${add.length>1?'s':''}.${list.length - add.length ? ` ${list.length - add.length} already there.` : ''}`);
  }catch(err){ say('impC3Msg', 'Couldn’t add: ' + (err?.code || err?.message || 'error')); }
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
