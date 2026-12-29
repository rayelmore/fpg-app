/**
 * FPG Scorecard Mailer
 * Emails each member their finished scorecard when a round is finalized in the FPG app.
 * Runs on Ray's Google Workspace account and sends from ray.elmore@powerflightgolf.com.
 *
 * Safety:
 *  - Only an FPG leader (role "admin" or "leader"), or the person who finalized that round
 *    (the Game Coordinator), can make it send. It checks their app login with Firestore itself.
 *  - Each round date is emailed once. Finalizing a round again does not send duplicates.
 *  - At most 40 emails per round.
 *  - It only emails a round that is finalized in the database, and only to members who played
 *    that round, at the email on record for them. Anything else is skipped, so an app login
 *    can't be used to send other email from Ray's address.
 *  - The subject line is set here, and any link in the card that doesn't point at the app is removed.
 *
 * To let a round be emailed again (for example after fixing a mistake), change the date in
 * allowResend() below, Run it, then finalize that round again in the app.
 */
const PROJECT_ID = 'fpg-app-f133d';
const SENDER_NAME = 'Florida Players Group';
const MAX_PER_ROUND = 40;
const APP_ORIGIN = 'https://fpg.powerflightgolf.com';
const FS_BASE = 'https://firestore.googleapis.com/v1/projects/' + PROJECT_ID + '/databases/(default)/documents/';

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    const user = lookupUser_(req.idToken);
    if (!user) return reply_({ ok: false, error: 'sign-in expired, sign out and back in' });
    const date = String(req.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return reply_({ ok: false, error: 'bad round date' });

    const props = PropertiesService.getScriptProperties();
    const key = 'sent_' + date;
    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      const prev = props.getProperty(key);
      if (prev) return reply_({ ok: true, already: true, sentAt: prev });

      // The round must be finalized; the caller must be a leader or the one who finalized it.
      const hist = readHistory_(date, req.idToken);
      if (!hist || !roundIsFinal_(date, req.idToken)) return reply_({ ok: false, error: 'that round isn\u2019t finalized yet' });
      const role = readRole_(user.localId, req.idToken);
      if (!(role === 'admin' || role === 'leader' || (hist.byUid && hist.byUid === user.localId))) return reply_({ ok: false, error: 'only leaders can send scorecards' });

      const allowed = allowedEmails_(hist.pids, req.idToken);   // email (lower case) -> true
      const seen = {}, skipped = [], cards = [];
      (req.cards || []).forEach(c => {
        const to = String((c && c.to) || '').trim().toLowerCase();
        if (!to || !allowed[to] || seen[to]) { if (c) skipped.push(String(c.name || c.to || '?')); return; }
        seen[to] = true; cards.push(c);
      });
      cards.splice(MAX_PER_ROUND);
      if (!cards.length) return reply_({ ok: false, error: 'no members of that round with an email on record', skipped: skipped });
      const subject = 'Your FPG scorecard \u00b7 ' + Utilities.formatDate(new Date(date + 'T12:00:00Z'), 'America/New_York', 'MMM d') +
        (hist.course ? ' \u00b7 ' + hist.course.slice(0, 60) : '');
      if (MailApp.getRemainingDailyQuota() < cards.length) return reply_({ ok: false, error: 'the daily email limit is used up, try again tomorrow' });
      let sent = 0; const failed = [];
      cards.forEach(c => {
        try {
          GmailApp.sendEmail(String(c.to).trim(), subject, String(c.text || '').slice(0, 20000), { htmlBody: cleanHtml_(c.html), name: SENDER_NAME });
          sent++;
        } catch (err) { failed.push(String(c.name || c.to)); }
      });
      props.setProperty(key, new Date().toISOString() + ' \u00b7 ' + sent + ' sent \u00b7 by ' + (user.email || user.localId));
      return reply_({ ok: true, sent: sent, failed: failed, skipped: skipped });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return reply_({ ok: false, error: String(err && err.message || err) });
  }
}

/** Reads the app login (a Firebase ID token): {localId, email} or null. Its signature is checked by
 *  Firestore on every read below (a forged or expired token can't read anything). */
function lookupUser_(idToken) {
  if (!idToken) return null;
  try {
    let part = String(idToken).split('.')[1] || '';
    part += '===='.slice((part.length % 4) || 4);
    const p = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(part)).getDataAsString());
    const now = Math.floor(Date.now() / 1000);
    if (p.aud !== PROJECT_ID || p.iss !== 'https://securetoken.google.com/' + PROJECT_ID) return null;
    if (!p.exp || p.exp < now) return null;
    const uid = p.user_id || p.sub;
    return uid ? { localId: uid, email: p.email || '' } : null;
  } catch (err) { return null; }
}

function get_(path, idToken) {
  const r = UrlFetchApp.fetch(FS_BASE + path, { headers: { Authorization: 'Bearer ' + idToken }, muteHttpExceptions: true });
  return r.getResponseCode() === 200 ? (JSON.parse(r.getContentText()).fields || {}) : null;
}

/** The caller's role from their own users/{uid} record. */
function readRole_(uid, idToken) {
  const f = get_('users/' + encodeURIComponent(uid), idToken);
  return (f && f.role && f.role.stringValue) || '';
}

function roundIsFinal_(date, idToken) {
  const f = get_('rounds/' + date, idToken);
  return !!(f && f.status && f.status.stringValue === 'final');
}

/** history/{date}: the course, who finalized it, and the members who played (guests left out). */
function readHistory_(date, idToken) {
  const f = get_('history/' + date, idToken);
  if (!f || !(f.final && f.final.booleanValue === true)) return null;
  const pids = {};
  ((f.players && f.players.arrayValue && f.players.arrayValue.values) || []).forEach(v => {
    const p = (v.mapValue && v.mapValue.fields) || {};
    const guest = p.guest && p.guest.booleanValue === true, pid = p.pid && p.pid.stringValue;
    if (pid && !guest) pids[pid] = true;
  });
  return { pids: pids, course: (f.course && f.course.stringValue) || '', byUid: (f.byUid && f.byUid.stringValue) || '' };
}

/** Emails on record (private/{pid}) for the members who played. */
function allowedEmails_(pids, idToken) {
  const ok = {};
  Object.keys(pids).slice(0, 60).forEach(pid => {
    const f = get_('private/' + encodeURIComponent(pid), idToken);
    const email = String((f && f.email && f.email.stringValue) || '').trim().toLowerCase();
    if (email) ok[email] = true;
  });
  return ok;
}

/** The card's HTML with scripts, forms and frames removed, and any link that doesn't go to the app replaced. */
function cleanHtml_(html) {
  return String(html || '').slice(0, 100000)
    .replace(/<\/?(script|iframe|form|input|button|object|embed)[^>]*>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/href\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, (m, v) => {
      const u = v.replace(/^["']|["']$/g, '');
      return (u === APP_ORIGIN || u.indexOf(APP_ORIGIN + '/') === 0) ? m : 'href="' + APP_ORIGIN + '/"';
    })
    .replace(/<img[^>]*>/gi, '');
}

function reply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** Run once from the editor (Run ▶) to give the script permission to send email. It sends you a test. */
function authorize() {
  GmailApp.sendEmail(Session.getActiveUser().getEmail(), 'FPG scorecard mailer is ready',
    'The FPG scorecard mailer can now send email. Emails left today: ' + MailApp.getRemainingDailyQuota(), { name: SENDER_NAME });
  UrlFetchApp.fetch('https://www.googleapis.com/discovery/v1/apis', { muteHttpExceptions: true });
}

/** Lets one round be emailed again. Change the date, Run ▶, then finalize that round again in the app. */
function allowResend() {
  PropertiesService.getScriptProperties().deleteProperty('sent_' + '2027-01-02');
}

/** Shows which rounds have been emailed (View ▸ Execution log). */
function listSent() {
  const all = PropertiesService.getScriptProperties().getProperties();
  Object.keys(all).filter(k => k.indexOf('sent_') === 0).sort().forEach(k => Logger.log(k.slice(5) + '  ' + all[k]));
}
