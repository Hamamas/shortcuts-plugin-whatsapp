// Links this phone's app to WhatsApp as a linked device, with Baileys (unofficial): https://baileys.wiki
// The parameters and results of every action and trigger are in whatsapp.json; write names here as plain quoted text.
const fs = require('fs');
const path = require('path');

module.exports = async app => {
  const { default: makeWASocket, useMultiFileAuthState, makeCacheableSignalKeyStore, extractMessageContent, normalizeMessageContent, Browsers, BufferJSON, proto,
    jidNormalizedUser, downloadMediaMessage, getAggregateVotesInPollMessage, updateMessageWithPollUpdate, getInteractiveResponse } = await import('@whiskeysockets/baileys');
  const Kept = 1000; // messages remembered, to answer, forward, download…
  const inFolder = name => path.join(app.folder, name);
  const readJson = (name, none) => { try { return JSON.parse(fs.readFileSync(inFolder(name), 'utf8')); } catch { return none; } };
  const auth = inFolder('auth');
  let sock = null, open = false, linked = false, linking = null, wait = 2000, timer = null, status = '', qr = '';
  let groups = new Map(), mine = null; // group ID → what's known about it; and all of mine
  const names = new Map(); // person → name
  const seen = new Set(), ended = new Set(), presence = new Map(), onWhatsApp = new Map();
  const sentTimes = [];
  const { watched = [], labels = {} } = readJson('kept.json', {});
  const keepLists = () => fs.writeFileSync(inFolder('kept.json'), JSON.stringify({ watched, labels }));
  const cap = (m, most) => { while (m.size > most) m.delete(m.keys().next().value); };

  // --- The last messages, also after a restart ---

  const store = new Map();
  const file = inFolder('messages.jsonl');
  let lines = 0;
  const line = r => JSON.stringify({ ...r, message: Buffer.from(proto.Message.encode(r.message).finish()).toString('base64') }, BufferJSON.replacer) + '\n';
  const tidy = () => { fs.writeFileSync(file + '.part', [...store.values()].map(line).join('')); fs.renameSync(file + '.part', file); lines = store.size; };
  function save(r) {
    store.delete(r.key.id); store.set(r.key.id, r); cap(store, Kept);
    try { if (++lines > Kept * 3) tidy(); else fs.appendFileSync(file, line(r)); } catch (e) { console.error('A message was not saved: ' + e.message); }
  }
  for (const l of (() => { try { return fs.readFileSync(file, 'utf8').split('\n'); } catch { return []; } })()) {
    if (!l) continue;
    try { const r = JSON.parse(l, BufferJSON.reviver); r.message = proto.Message.decode(Buffer.from(r.message, 'base64')); store.delete(r.key.id); store.set(r.key.id, r); } catch {} // cut off when the app was closed
  }
  cap(store, Kept);
  if (store.size) tidy();

  const content = m => extractMessageContent(m) || {};
  function kind(message) {
    const c = content(message);
    return c.conversation || c.extendedTextMessage ? 'text' : c.imageMessage ? 'photo' : c.videoMessage || c.ptvMessage ? 'video' : c.audioMessage ? (c.audioMessage.ptt === false ? 'audio' : 'voice message')
      : c.documentMessage ? 'file' : c.stickerMessage ? 'sticker' : c.locationMessage || c.liveLocationMessage ? 'location' : c.contactMessage || c.contactsArrayMessage ? 'contact'
      : Object.keys(c).some(k => k.startsWith('pollCreationMessage') && c[k]) ? 'poll' : c.eventMessage ? 'event' : c.groupInviteMessage ? 'invite' : c.orderMessage ? 'order' : c.productMessage ? 'product'
      : c.buttonsMessage || c.listMessage || c.interactiveMessage || c.templateMessage ? 'buttons' : '';
  }
  function textOf(message) {
    const c = content(message), k = kind(message);
    const poll = Object.keys(c).find(x => x.startsWith('pollCreationMessage') && c[x]);
    return c.conversation || c.extendedTextMessage?.text || c.imageMessage?.caption || c.videoMessage?.caption || c.documentMessage?.caption
      || c.buttonsMessage?.contentText || c.listMessage?.description || c.interactiveMessage?.body?.text || c.templateMessage?.hydratedTemplate?.hydratedContentText
      || (poll && c[poll].name) || c.eventMessage?.name || (k && k !== 'text' ? `[${k}]` : '');
  }
  function remember(m, to) {
    const id = m?.key?.id;
    if (!id || !m.message || !kind(m.message)) return;
    if (store.has(id) && store.get(id).key.remoteJid !== m.key.remoteJid) return; // nobody takes another message's place
    save({ key: m.key, time: Number(m.messageTimestamp) || Math.floor(Date.now() / 1000), name: m.pushName || '', to, message: m.message });
  }
  const whole = r => ({ key: r.key, message: r.message, messageTimestamp: r.time, pushName: r.name, pollUpdates: r.polls });
  const inChat = jid => [...store.values()].reverse().filter(r => r.key.remoteJid === jid || r.key.remoteJidAlt === jid).sort((a, b) => b.time - a.time);
  function known(id) {
    const r = store.get(String(need(id, 'Message ID')).trim());
    if (!r) throw new Error(`That message isn't known: only the last ${Kept} are, since the plugin is on`);
    return r;
  }

  // --- The connection ---

  const quiet = { level: 'silent', child: () => quiet };
  for (const k of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) quiet[k] = () => {};
  function logger() {
    const l = { ...quiet, level: 'warn', child: () => l };
    for (const k of ['warn', 'error', 'fatal']) l[k] = (o, t) => console.error(k + ': ' + (t || (typeof o === 'string' ? o : o?.err?.message || o?.error?.message || o?.msg || '')));
    return l;
  }
  function say(s) {
    app.status(s);
    if (s !== status) { status = s; app.trigger('Connection Changed', { message: s, 'Connection State': s }); }
  }
  const drop = () => { clearTimeout(timer); const s = sock; sock = null; open = false; if (s) try { Promise.resolve(s.end(undefined)).catch(() => {}); } catch {} };
  const forget = () => {
    drop(); linked = false; qr = '';
    fs.rmSync(auth, { recursive: true, force: true });
    store.clear(); lines = 0; fs.rmSync(file, { force: true });
    watched.length = 0; for (const k in labels) delete labels[k]; keepLists();
    names.clear(); onWhatsApp.clear(); presence.clear();
  };

  async function connect() {
    drop();
    groups = new Map(); mine = null;
    const { state, saveCreds } = await useMultiFileAuthState(auth);
    linked = !!state.creds.account;
    if (!linked && !linking) return say('Not linked');
    if (!linking) say('Connecting');
    const set = readJson('settings.json', {});
    const number = (k, usual, least, most) => Number.isFinite(set[k]) ? Math.min(Math.max(set[k], least), most) : usual;
    const skip = Array.isArray(set.ignore) ? set.ignore : [];
    const log = set.log === true ? logger() : quiet;
    const more = {};
    if (set.history === true) more.shouldSyncHistoryMessage = () => true;
    if (skip.length) more.shouldIgnoreJid = j => !!j && (skip.includes('Groups') && j.endsWith('@g.us') || skip.includes('Channels') && j.endsWith('@newsletter') || skip.includes('Statuses') && j === 'status@broadcast');
    // Not shown as online unless asked: WhatsApp on the phone would stop showing notifications.
    const me = sock = makeWASocket({
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, log) }, logger: log,
      browser: (Browsers[{ Windows: 'windows', Linux: 'ubuntu' }[set.computer] || 'macOS'])(set.history === true ? 'Desktop' : ['Chrome', 'Firefox', 'Edge', 'Safari'].includes(set.browser) ? set.browser : 'Chrome'),
      markOnlineOnConnect: set.online === true, syncFullHistory: set.history === true, autoImportGroupHistory: set.groupHistory === true,
      connectTimeoutMs: number('connect', 20, 5, 120) * 1000, defaultQueryTimeoutMs: number('answer', 60, 10, 300) * 1000, keepAliveIntervalMs: number('alive', 30, 10, 60) * 1000,
      maxMsgRetryCount: number('retries', 5, 0, 10),
      getMessage: async k => store.get(k.id)?.message,
      cachedGroupMetadata: async id => groups.get(id),
      ...more,
    });
    const on = (event, f) => me.ev.on(event, async x => { if (me === sock) try { await f(x); } catch (e) { console.error(event + ': ' + (e?.message || e)); } });
    me.ev.on('creds.update', async () => { await saveCreds(); if (me === sock) linked = !!state.creds.account; });
    on('connection.update', async u => {
      if (u.qr && linking) {
        qr = u.qr;
        if (!linking.number) linking.done(qr);
        else if (!linking.asked) {
          linking.asked = true;
          try { const code = await me.requestPairingCode(linking.number); say('Enter the code in WhatsApp'); linking.done(code); }
          catch (e) { const l = linking; linking = null; forget(); say('Not linked'); l?.fail(e); return; }
        }
      }
      if (u.connection === 'open') {
        open = true; linking = null; qr = ''; wait = 2000; say('Linked');
        for (const w of watched) me.presenceSubscribe(w).catch(() => {});
      }
      if (u.connection !== 'close') return;
      open = false;
      const code = u.lastDisconnect?.error?.output?.statusCode;
      if (code === 401 || code === 403) { // unlinked in WhatsApp, or refused
        linking?.fail(new Error('WhatsApp refused to link'));
        linking = null; forget();
        return say(code === 403 ? 'WhatsApp blocked this link' : 'Not linked');
      }
      if (linking && code !== 515 && !state.creds.account) { // 515: linked, start again
        linking.fail(new Error('Not linked in time: try again'));
        linking = null; forget();
        return say('Not linked');
      }
      linking = null;
      say('Connecting');
      timer = setTimeout(() => connect().catch(e => say(String(e.message))), code === 515 ? 0 : code === 440 ? 120000 : wait);
      wait = Math.min(wait * 2, 300000);
    });
    listen(on, me);
  }

  /** The socket; just after the app started it may still be connecting. */
  async function ready() {
    for (let i = 0; i < 75 && !open && status === 'Connecting'; i++) await new Promise(r => setTimeout(r, 200));
    if (!open) throw new Error('WhatsApp isn\'t connected: see Settings → Plugins');
    return sock;
  }
  async function link(number) {
    if (open) throw new Error('Already linked');
    if (linked) throw new Error('Already linked: it\'s connecting');
    if (!number && linking && !linking.number && qr) return qr;
    linking?.fail(new Error('Asked again'));
    forget();
    const answer = new Promise((done, fail) => { linking = { number, done, fail }; });
    answer.catch(() => {}); // it may fail before anyone waits for it
    await connect();
    return answer;
  }
  function phone(x, what) {
    const n = digits(x);
    if (!/^[1-9]\d{7,14}$/.test(n)) throw new Error(what);
    return n;
  }
  async function unlink() { try { if (open) await sock.logout(); } finally { linking = null; forget(); say('Not linked'); } return 'Unlinked'; }

  // --- Who and where ---

  const digits = x => String(x ?? '').replace(/[\s()+-]/g, '');
  const short = jid => jid?.endsWith('@s.whatsapp.net') ? jid.split(/[@:]/)[0] : jid || '';
  function need(v, name) { if (v === null || v === undefined || (Array.isArray(v) ? !v.length : !String(v).trim())) throw new Error(`Write “${name}”`); return v; }
  function one(map, v, name) {
    const k = Object.keys(map).find(x => x.toLowerCase() === String(v ?? '').trim().toLowerCase());
    if (!k) throw new Error(`“${name}” should be one of: ${Object.keys(map).join(', ')}`);
    return map[k];
  }
  async function myGroups() {
    if (!mine || Date.now() - mine.at > 300000) mine = { at: Date.now(), list: Object.values(await (await ready()).groupFetchAllParticipating()) };
    return mine.list;
  }
  async function byName(name, community) {
    const found = (await myGroups()).filter(g => !!g.isCommunity === community && (g.subject || '').trim().toLowerCase() === name.toLowerCase());
    if (found.length > 1) throw new Error(`You have ${found.length} called “${name}”: use its ID, from ${community ? 'Get My Communities' : 'Get My Groups'}`);
    return found[0]?.id;
  }
  /** A chat's ID from a number, an ID or a group's name. */
  async function chat(x, name = 'To') {
    const s = String(need(x, name)).trim();
    if (s.includes('@')) {
      if (!/^[\w.:-]+@(s\.whatsapp\.net|lid|g\.us|newsletter|broadcast)$/.test(s) || s === 'status@broadcast') throw new Error('That isn\'t a chat');
      return s;
    }
    const n = digits(s);
    if (/^\d{8,15}$/.test(n)) {
      const jid = n + '@s.whatsapp.net';
      if (!onWhatsApp.has(n)) {
        const found = await (await ready()).onWhatsApp(jid);
        if (found && !found[0]?.exists) throw new Error(n + ' isn\'t on WhatsApp');
        onWhatsApp.set(n, true); cap(onWhatsApp, 500);
      }
      return jid;
    }
    const id = await byName(s, false);
    if (!id) throw new Error('Write the number with its country code, e.g. 212612345678, or the name of a group you\'re in');
    return id;
  }
  async function person(x, name = 'Person') {
    const jid = await chat(x, name);
    if (!/@(s\.whatsapp\.net|lid)$/.test(jid)) throw new Error(`“${name}” should be a person's number`);
    return jid;
  }
  async function people(list, name = 'People', most = 100) {
    need(list, name);
    if (list.length > most) throw new Error(`At most ${most} people at once`);
    const all = [];
    for (const x of list) all.push(await person(x, name));
    return [...new Set(all)];
  }
  async function group(x, name = 'Group') {
    const jid = await chat(x, name);
    if (!jid.endsWith('@g.us')) throw new Error(`“${name}” should be a group's name or ID`);
    return jid;
  }
  async function community(x) {
    const s = String(need(x, 'Community')).trim();
    const id = /^[\w-]+@g\.us$/.test(s) ? s : await byName(s, true);
    if (!id) throw new Error('You\'re in no community with that name');
    return id;
  }
  async function channel(x) {
    const s = String(need(x, 'Channel')).trim();
    if (/^\w+@newsletter$/.test(s)) return s;
    const code = s.match(/whatsapp\.com\/channel\/([\w-]+)/)?.[1];
    if (!code) throw new Error('Write the channel\'s link, or its ID like 123@newsletter');
    const m = await (await ready()).newsletterMetadata('invite', code);
    if (!m?.id) throw new Error('There\'s no channel at that link');
    return m.id;
  }
  async function details(id) {
    if (!groups.has(id)) { groups.set(id, await sock.groupMetadata(id)); cap(groups, 200); }
    return groups.get(id);
  }
  const groupName = async id => { try { return (await Promise.race([details(id), new Promise((_, no) => setTimeout(no, 5000))])).subject || ''; } catch { return ''; } };
  /** What a trigger says about a person: their name and number, when WhatsApp tells them. */
  async function who(...ids) {
    const all = ids.filter(Boolean).map(j => jidNormalizedUser(j));
    const lid = all.find(j => j.endsWith('@lid'));
    let pn = all.find(j => j.endsWith('@s.whatsapp.net'));
    if (!pn && lid) try { pn = await sock?.signalRepository?.lidMapping?.getPNForLID(lid); } catch {}
    const number = pn ? pn.split(/[@:]/)[0] : '';
    return { sender: names.get(lid) || names.get(pn && number + '@s.whatsapp.net') || number, number };
  }
  const called = (jid, name) => { if (jid && name) { names.set(jidNormalizedUser(jid), name); cap(names, 5000); } };

  // --- Sending ---

  /** Keeps two phones from answering each other forever, and the number from looking like a spammer's. */
  function spend(jid) {
    const now = Date.now();
    while (sentTimes.length && now - sentTimes[0].at > 600000) sentTimes.shift();
    if (jid && sentTimes.filter(s => s.jid === jid).length >= 10) throw new Error('Not sent: already 10 messages to this chat in 10 minutes');
    if (sentTimes.filter(s => now - s.at < 60000).length >= 10) throw new Error('Not sent: already 10 messages in a minute. WhatsApp blocks numbers that send too many');
    sentTimes.push({ at: now, jid });
  }
  async function post(jid, what, options = {}) {
    const s = await ready();
    spend(jid);
    const m = await s.sendMessage(jid, what, { ...(jid.endsWith('@broadcast') ? { broadcast: true } : {}), ...options });
    remember(m, options.statusJidList);
    return { 'Sent ID': m?.key?.id || '' };
  }
  /** Something about a message that's there already, like a reaction: only the limit of a minute counts. */
  async function about(r, what, options = {}) {
    const s = await ready();
    spend('');
    await s.sendMessage(r.key.remoteJid, what, { ...(r.to ? { statusJidList: r.to } : {}), ...options });
    return 'Done';
  }
  const Types = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', mov: 'video/quicktime', '3gp': 'video/3gpp', mkv: 'video/x-matroska', webm: 'video/webm',
    ogg: 'audio/ogg; codecs=opus', opus: 'audio/ogg; codecs=opus', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', amr: 'audio/amr', pdf: 'application/pdf', zip: 'application/zip', txt: 'text/plain', csv: 'text/csv',
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', vcf: 'text/vcard', apk: 'application/vnd.android.package-archive', json: 'application/json' };
  const nameOf = p => { try { return decodeURIComponent(path.basename(p.split(/[?#]/)[0])) || 'file'; } catch { return 'file'; } };
  const ending = p => path.extname(nameOf(p)).slice(1).toLowerCase();
  fs.rmSync(inFolder('files'), { recursive: true, force: true });
  const newFile = name => { fs.mkdirSync(inFolder('files'), { recursive: true }); return path.join(fs.mkdtempSync(inFolder('files/f')), name); }; // the app takes it from there
  const media = (p, name) => ({ url: need(p, name) });
  const sound = p => Types[ending(p)]?.startsWith('audio') ? Types[ending(p)] : 'audio/mp4';
  const isVideo = p => !!Types[ending(p)]?.startsWith('video');
  const caption = x => String(x ?? '').trim() ? { caption: String(x) } : {};
  const Spans = { Off: 0, '24 hours': 86400, '7 days': 604800, '30 days': 2592000, '90 days': 7776000 };
  const Whom = { Everyone: 'all', 'My contacts': 'contacts', 'My contacts except some': 'contact_blacklist', Nobody: 'none' };
  const pick = (map, ...keys) => Object.fromEntries(keys.map(k => [k, map[k]]));
  const span = (v, name, ...keys) => one(pick(Spans, ...keys), v, name);

  app.action('Send Message', async i => post(await chat(i.To), { text: String(need(i.Text, 'Text')) }));
  app.action('Reply to Message', async i => { const r = known(i['Message ID']); return post(r.key.remoteJid, { text: String(need(i.Text, 'Text')) }, { quoted: whole(r) }); });
  app.action('Send with Mentions', async i => post(await chat(i.To), { text: String(need(i.Text, 'Text')), ...(i.People?.length ? { mentions: await people(i.People) } : {}), ...(i['Mention Everyone'] ? { mentionAll: true } : {}) }));
  app.action('Send Disappearing Message', async i => post(await chat(i.To), { text: String(need(i.Text, 'Text')) }, { ephemeralExpiration: span(i.For, 'For', '24 hours', '7 days', '90 days') }));
  const own = r => { if (!r.key.fromMe) throw new Error('Only your own messages can be changed'); return r; };
  app.action('Edit Message', async i => { const r = own(known(i['Message ID'])); return about(r, { text: String(need(i.Text, 'Text')), edit: r.key }); });
  app.action('Delete for Everyone', async i => { const r = known(i['Message ID']); return about(r, { delete: r.key }); });
  app.action('Delete for Me', async i => { const r = known(i['Message ID']); await (await ready()).chatModify({ deleteForMe: { deleteMedia: false, key: r.key, timestamp: r.time } }, r.key.remoteJid); return 'Done'; });
  app.action('Forward Message', async i => { const r = known(i['Message ID']); return post(await chat(i.To), { forward: whole(r) }); });
  app.action('React to Message', async i => { const r = known(i['Message ID']); return about(r, { react: { text: String(need(i.Emoji, 'Emoji')).trim(), key: r.key } }); });
  app.action('Remove Reaction', async i => { const r = known(i['Message ID']); return about(r, { react: { text: '', key: r.key } }); });
  const star = async (id, on) => { const r = known(id); await (await ready()).star(r.key.remoteJid, [{ id: r.key.id, fromMe: !!r.key.fromMe }], on); return 'Done'; };
  app.action('Star Message', i => star(i['Message ID'], true));
  app.action('Unstar Message', i => star(i['Message ID'], false));
  app.action('Pin Message', async i => { const r = known(i['Message ID']); return about(r, { pin: r.key, type: 1, time: span(i.For, 'For', '24 hours', '7 days', '30 days') }); });
  app.action('Unpin Message', async i => { const r = known(i['Message ID']); return about(r, { pin: r.key, type: 2 }); });
  app.action('Mark Message as Read', async i => { const r = known(i['Message ID']); await (await ready()).readMessages([r.key]); return 'Done'; });
  app.action('Get Message', async i => {
    const r = known(i['Message ID']);
    const from = await who(r.key.participantAlt, r.key.participant, r.key.remoteJidAlt, r.key.remoteJid);
    return { 'Message Text': textOf(r.message), 'Message Kind': kind(r.message), 'Message From': r.key.fromMe ? '' : r.name || from.sender, 'Message Chat': r.key.remoteJid, 'Sent by Me': !!r.key.fromMe };
  });
  const many = (n, usual, most) => Math.min(Math.max(Math.round(n ?? usual), 1), most);
  app.action('Get Chat Messages', async i => {
    const l = inChat(await chat(i.Chat, 'Chat')).slice(0, many(i['How Many'], 20, 200)).reverse();
    return { 'Chat Messages': l.map(r => (r.key.fromMe ? 'Me' : r.name || names.get(r.key.participant || r.key.remoteJid) || 'Them') + ': ' + textOf(r.message)), 'Message IDs': l.map(r => r.key.id) };
  });
  app.action('Get Older Messages', async i => {
    const oldest = inChat(await chat(i.Chat, 'Chat')).at(-1);
    if (!oldest) throw new Error('The plugin has seen no message of this chat yet: it needs one to start from');
    await (await ready()).fetchMessageHistory(many(i['How Many'], 50, 50), oldest.key, oldest.time * 1000);
    return 'Asked';
  });

  const once = i => i['View Once'] ? { viewOnce: true } : {};
  app.action('Send Photo', async i => post(await chat(i.To), { image: media(i.Photo, 'Photo'), ...caption(i.Caption), ...once(i) }));
  app.action('Send Video', async i => post(await chat(i.To), { video: media(i.Video, 'Video'), ...caption(i.Caption), ...once(i) }));
  app.action('Send Video Note', async i => post(await chat(i.To), { video: media(i.Video, 'Video'), ptv: true }));
  app.action('Send GIF', async i => {
    if (ending(need(i.Video, 'Video')) === 'gif') throw new Error('WhatsApp needs a short MP4 video here, not a .gif file');
    return post(await chat(i.To), { video: media(i.Video, 'Video'), gifPlayback: true, ...caption(i.Caption) });
  });
  app.action('Send Voice Message', async i => post(await chat(i.To), { audio: media(i.Recording, 'Recording'), ptt: true, mimetype: sound(i.Recording) }));
  app.action('Send Audio', async i => post(await chat(i.To), { audio: media(i.Audio, 'Audio'), mimetype: sound(i.Audio) }));
  app.action('Send File', async i => post(await chat(i.To), { document: media(i.File, 'File'), fileName: nameOf(i.File), mimetype: Types[ending(i.File)] || 'application/octet-stream', ...caption(i.Caption) }));
  app.action('Send Sticker', async i => {
    if (ending(need(i.Sticker, 'Sticker')) !== 'webp') throw new Error('A sticker should be a .webp picture');
    return post(await chat(i.To), { sticker: media(i.Sticker, 'Sticker') });
  });
  app.action('Send Album', async i => {
    const all = need(i.Photos, 'Photos');
    if (all.length < 2 || all.length > 10) throw new Error('An album has 2 to 10 photos or videos');
    const jid = await chat(i.To), s = await ready();
    const videos = all.filter(isVideo).length;
    spend(jid); // the album counts as one
    const parent = await s.sendMessage(jid, { album: { expectedImageCount: all.length - videos, expectedVideoCount: videos } });
    let first = '';
    for (const p of all) {
      const m = await s.sendMessage(jid, { [isVideo(p) ? 'video' : 'image']: media(p, 'Photos'), ...(first ? {} : caption(i.Caption)), albumParentKey: parent.key });
      remember(m); first ||= m?.key?.id || '';
    }
    return { 'Sent ID': first };
  });
  app.action('Download Media', async i => {
    const r = known(i['Message ID']), s = await ready();
    const c = content(r.message);
    const m = c.imageMessage || c.videoMessage || c.ptvMessage || c.audioMessage || c.documentMessage || c.stickerMessage;
    if (!m) throw new Error('That message has no photo, video, recording or file');
    const type = (m.mimetype || '').split(';')[0].trim();
    const end = Object.keys(Types).find(k => Types[k].split(';')[0] === type) || 'bin';
    const clean = path.basename(m.fileName || '').replace(/[\u0000-\u001f\u007f\/\\:*?"<>|]/g, '_').replace(/^\.+/, '').slice(-80);
    const name = clean || `whatsapp_${r.time}.${end}`;
    const to = newFile(name);
    await require('stream/promises').pipeline(await downloadMediaMessage(whole(r), 'stream', {}, { logger: quiet, reuploadRequest: s.updateMediaMessage }), fs.createWriteStream(to));
    return { 'Downloaded File': to, 'Media Name': name };
  });

  app.action('Send Poll', async i => {
    const values = [...new Set(need(i.Answers, 'Answers'))];
    if (values.length < 2 || values.length > 12) throw new Error('A poll has 2 to 12 different answers');
    return post(await chat(i.To), { poll: { name: String(need(i.Question, 'Question')), values, selectableCount: i['Several Answers'] ? 0 : 1 } });
  });
  const votes = r => getAggregateVotesInPollMessage({ message: normalizeMessageContent(r.message), pollUpdates: r.polls }, sock?.user?.id).map(v => ({ name: v.name, count: v.voters.length }));
  app.action('Get Poll Results', i => {
    const r = known(i['Message ID']);
    if (kind(r.message) !== 'poll') throw new Error('That message isn\'t a poll');
    const v = votes(r).sort((a, b) => b.count - a.count);
    return { 'Poll Results': v.map(x => `${x.name}: ${x.count}`), 'Top Answer': v[0]?.count ? v[0].name : '', 'Vote Count': v.reduce((n, x) => n + x.count, 0) };
  });
  function date(x, name) {
    const s = String(x ?? '').trim(), m = s.match(/^(\d{4})-(\d\d?)-(\d\d?)(?:[ T]+(\d\d?):(\d\d))?$/); // this phone's time, not UTC
    const d = m && new Date(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
    if (!d || d.getMonth() !== m[2] - 1 || d.getDate() !== +m[3]) throw new Error(`“${name}” should be like 2027-01-31 18:30`);
    return d;
  }
  app.action('Send Event', async i => {
    const startDate = date(need(i.Starts, 'Starts'), 'Starts');
    const call = one({ None: '', Voice: 'audio', Video: 'video' }, i['Call Link'] || 'None', 'Call Link');
    return post(await chat(i.To), { event: { name: String(need(i.Name, 'Name')), description: i.Description || undefined, startDate, ...(i.Ends ? { endDate: date(i.Ends, 'Ends') } : {}), ...(i.Place ? { location: { name: i.Place } } : {}), ...(call ? { call } : {}) } });
  });
  app.action('Send Location', async i => {
    if (!(Math.abs(need(i.Latitude, 'Latitude')) <= 90) || !(Math.abs(need(i.Longitude, 'Longitude')) <= 180)) throw new Error('Latitude goes to 90, Longitude to 180');
    return post(await chat(i.To), { location: { degreesLatitude: i.Latitude, degreesLongitude: i.Longitude, name: i.Name || undefined, address: i.Address || undefined } });
  });
  app.action('Send Contact', async i => {
    const name = String(need(i.Name, 'Name')).replace(/[\r\n]+/g, ' ').trim(), n = phone(i.Number, 'Write the contact\'s number with its country code, e.g. 212612345678');
    const vcard = ['BEGIN:VCARD', 'VERSION:3.0', 'FN:' + name.replace(/([\;,])/g, '\\$1'), `TEL;type=CELL;type=VOICE;waid=${n}:+${n}`, 'END:VCARD'].join('\n');
    return post(await chat(i.To), { contacts: { displayName: name, contacts: [{ vcard }] } });
  });
  const buttons = async (i, list) => post(await chat(i.To), { interactive: { body: String(need(i.Text, 'Text')), ...(i.Footer ? { footer: i.Footer } : {}), nativeFlow: { buttons: list } } });
  app.action('Send Buttons', i => {
    const list = [...new Set(need(i.Buttons, 'Buttons'))];
    if (list.length > 10) throw new Error('At most 10 buttons');
    return buttons(i, list.map(b => ({ type: 'quick_reply', id: b, text: b })));
  });
  app.action('Send Link Button', i => buttons(i, [{ type: 'cta_url', text: need(i.Button, 'Button'), url: need(i.Link, 'Link') }]));
  app.action('Send Call Button', i => buttons(i, [{ type: 'cta_call', text: need(i.Button, 'Button'), phoneNumber: '+' + phone(i.Number, 'Write the number with its country code, e.g. 212612345678') }]));
  app.action('Send Copy Button', i => buttons(i, [{ type: 'cta_copy', text: need(i.Button, 'Button'), code: need(i.Code, 'Code') }]));
  app.action('Send List', async i => {
    const rows = need(i.Choices, 'Choices').map(x => { const [title, ...more] = x.split(' - '); return { id: title.trim(), title: title.trim(), ...(more.length ? { description: more.join(' - ').trim() } : {}) }; });
    return post(await chat(i.To), { list: { title: i.Title || '', body: String(need(i.Text, 'Text')), buttonText: i.Button || 'Choose', sections: [{ title: i.Title || 'Choose', rows }] } });
  });
  app.action('Send Carousel', async i => {
    const photos = need(i.Photos, 'Photos'), titles = need(i.Titles, 'Titles');
    if (photos.length !== titles.length || photos.length < 2 || photos.length > 10) throw new Error('Give 2 to 10 photos, and one title for each');
    return post(await chat(i.To), { interactive: { body: String(need(i.Text, 'Text')), carousel: { cards: photos.map((p, n) => ({ header: { image: media(p, 'Photos') }, body: titles[n], buttons: [{ type: 'quick_reply', id: titles[n], text: i.Button || 'Choose' }] })) } } });
  });
  app.action('Tap a Button', async i => {
    const r = known(i['Message ID']), c = content(r.message);
    const id = String(need(i['Button ID'] || i['Button Text'], 'Button ID')), text = i['Button Text'] || id;
    const flow = c.interactiveMessage?.nativeFlowMessage?.buttons || [];
    const index = Math.max(0, flow.findIndex(b => { try { const p = JSON.parse(b.buttonParamsJson); return p.id === id || p.display_text === text; } catch { return false; } }));
    return post(r.key.remoteJid, c.listMessage ? { listReply: { title: text, listType: proto.Message.ListResponseMessage.ListType.SINGLE_SELECT, singleSelectReply: { selectedRowId: id } } }
      : { buttonReply: { id, displayText: text, index }, type: c.buttonsMessage ? 'plain' : 'template' }, { quoted: whole(r) });
  });
  app.action('Ask for Phone Number', async i => post(await person(i.To, 'To'), { requestPhoneNumber: true }));
  app.action('Share My Number', async i => post(await person(i.To, 'To'), { sharePhoneNumber: true }));

  // A status goes only to the people listed.
  const statusPost = async (i, what, more = {}) => post('status@broadcast', what, { statusJidList: await people(i['Who Sees It'], 'Who Sees It', 250), broadcast: true, ...more });
  const color = x => { const s = String(x ?? '').trim(); if (s && !/^#[0-9a-f]{6}$/i.test(s)) throw new Error('“Color” should be like #1D6EF5'); return s ? { backgroundColor: s } : {}; };
  app.action('Post Text Status', i => statusPost(i, { text: String(need(i.Text, 'Text')) }, color(i.Color)));
  app.action('Post Photo Status', i => statusPost(i, { image: media(i.Photo, 'Photo'), ...caption(i.Caption) }));
  app.action('Post Video Status', i => statusPost(i, { video: media(i.Video, 'Video'), ...caption(i.Caption) }));
  app.action('Post Voice Status', i => statusPost(i, { audio: media(i.Recording, 'Recording'), ptt: true, mimetype: sound(i.Recording) }));
  app.action('Post Group Status', async i => post(await group(i.Group), { text: String(need(i.Text, 'Text')) }, { groupStatus: true, ...color(i.Color) }));

  // --- Chats ---

  async function modify(x, what) { const jid = await chat(x, 'Chat'); const s = await ready(); await s.chatModify(what, inChat(jid)[0]?.key.remoteJid || jid); return 'Done'; }
  /** For changes that name the chat's last message. A made-up one can log out every device, so without a real one it isn't done. */
  async function modifyFrom(x, what) {
    const last = inChat(await chat(x, 'Chat'))[0];
    if (!last) throw new Error('The plugin has seen no message of this chat yet: it works after one');
    const { remoteJid, id, fromMe, participant } = last.key;
    await (await ready()).chatModify({ ...what, lastMessages: [{ key: { remoteJid, id, fromMe: !!fromMe, ...(participant ? { participant } : {}) }, messageTimestamp: last.time }] }, remoteJid);
    return 'Done';
  }
  app.action('Archive Chat', i => modifyFrom(i.Chat, { archive: true }));
  app.action('Unarchive Chat', i => modifyFrom(i.Chat, { archive: false }));
  app.action('Mark Chat as Read', i => modifyFrom(i.Chat, { markRead: true }));
  app.action('Mark Chat as Unread', i => modifyFrom(i.Chat, { markRead: false }));
  app.action('Clear Chat', i => modifyFrom(i.Chat, { clear: true }));
  app.action('Delete Chat', i => modifyFrom(i.Chat, { delete: true }));
  app.action('Pin Chat', i => modify(i.Chat, { pin: true }));
  app.action('Unpin Chat', i => modify(i.Chat, { pin: false }));
  // The wiki writes a length, but the value goes out as the time it ends.
  app.action('Mute Chat', i => { const h = one({ '8 hours': 8, '1 week': 168, Always: -1 }, i.For, 'For'); return modify(i.Chat, { mute: h < 0 ? -1 : Date.now() + h * 3600000 }); });
  app.action('Unmute Chat', i => modify(i.Chat, { mute: null }));
  const control = async (jid, what) => { const s = await ready(); spend(''); await s.sendMessage(jid, what); return 'Done'; };
  app.action('Set Disappearing Messages', async i => { const t = span(i.After, 'After', 'Off', '24 hours', '7 days', '90 days'); return control(await chat(i.Chat, 'Chat'), { disappearingMessagesInChat: t || false }); });
  app.action('Set Advanced Chat Privacy', async i => control(await chat(i.Chat, 'Chat'), { limitSharing: !!i.On }));
  async function show(i, what) {
    const jid = await chat(i.Chat, 'Chat'), s = await ready();
    await s.sendPresenceUpdate(what, jid);
    await new Promise(r => setTimeout(r, many(i.Seconds, 3, 25) * 1000));
    await s.sendPresenceUpdate('paused', jid);
    return 'Done';
  }
  app.action('Show Typing', i => show(i, 'composing'));
  app.action('Show Recording', i => show(i, 'recording'));

  // --- People ---

  app.action('Check Number', async i => {
    const n = phone(i.Number, 'Write the number with its country code, e.g. 212612345678');
    const found = (await (await ready()).onWhatsApp(n + '@s.whatsapp.net'))?.[0];
    return { 'On WhatsApp': !!found?.exists, 'Person ID': found?.exists ? found.jid : '' };
  });
  app.action('Get Phone Number', async i => { await ready(); return { 'Phone Number': (await who(await person(i.Person))).number }; });
  app.action('Get Profile Photo', async i => {
    const jid = await chat(i.Person, 'Person');
    let url;
    try { url = await (await ready()).profilePictureUrl(jid, 'image'); } catch (e) { if (![401, 403, 404].includes(e?.output?.statusCode)) throw e; } // hidden, or none
    if (!url) return { 'Profile Photo': '' };
    const got = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!got.ok) throw new Error('Couldn\'t download the photo');
    const to = newFile(`profile_${jid.split('@')[0]}.jpg`);
    fs.writeFileSync(to, Buffer.from(await got.arrayBuffer()));
    return { 'Profile Photo': to };
  });
  app.action('Get About', async i => { const a = (await (await ready()).fetchStatus(await person(i.Person)))?.[0]?.status; return { About: (typeof a === 'object' ? a?.status : a) || '' }; });
  app.action('Get Business Profile', async i => {
    const b = await (await ready()).getBusinessProfile(await person(i.Person));
    if (!b) throw new Error('That isn\'t a business account');
    return { 'Business Description': b.description || '', 'Business Category': b.category || '', 'Business Email': b.email || '', 'Business Address': b.address || '', 'Business Websites': b.website || [] };
  });
  app.action('Watch Person', async i => { const jid = await person(i.Person); await (await ready()).presenceSubscribe(jid); if (!watched.includes(jid)) watched.push(jid); keepLists(); return 'Done'; });
  app.action('Stop Watching Person', async i => { const n = watched.indexOf(await person(i.Person)); if (n >= 0) watched.splice(n, 1); keepLists(); return 'Done'; });
  app.action('Block Person', async i => { await (await ready()).updateBlockStatus(await person(i.Person), 'block'); return 'Done'; });
  app.action('Unblock Person', async i => { await (await ready()).updateBlockStatus(await person(i.Person), 'unblock'); return 'Done'; });
  app.action('Get Blocked People', async () => ({ 'Blocked People': await Promise.all((await (await ready()).fetchBlocklist()).filter(Boolean).map(async j => (await who(j)).number || j)) }));
  app.action('Save Contact', async i => { const name = String(need(i.Name, 'Name')).trim(); await (await ready()).addOrEditContact(await person(i.Number, 'Number'), { fullName: name, firstName: name.split(/\s+/)[0] }); return 'Done'; });
  app.action('Remove Contact', async i => { await (await ready()).removeContact(await person(i.Number, 'Number')); return 'Done'; });
  app.action('Get AI Bots', async () => ({ 'Bot IDs': (await (await ready()).getBotListV2()).map(b => b.jid) }));

  // --- My profile and privacy ---

  const me = async () => jidNormalizedUser((await ready()).user.id);
  app.action('Set My Name', async i => { await (await ready()).updateProfileName(String(need(i.Name, 'Name')).trim()); return 'Done'; });
  app.action('Set My About', async i => { await (await ready()).updateProfileStatus(String(i.Text ?? '')); return 'Done'; });
  const picture = async (what, p) => {
    const at = media(p, 'Photo');
    try { await what(at); } catch (e) { throw /image processing library/.test(e?.message) ? new Error('Add the package jimp first: Settings → Plugins → WhatsApp → npm packages') : e; }
    return 'Done';
  };
  app.action('Set My Photo', async i => { const jid = await me(); return picture(p => sock.updateProfilePicture(jid, p), i.Photo); });
  app.action('Remove My Photo', async () => { const jid = await me(); await sock.removeProfilePicture(jid); return 'Done'; });
  app.action('Show Me Online', async () => { await (await ready()).sendPresenceUpdate('available'); return 'Done'; });
  app.action('Show Me Offline', async () => { await (await ready()).sendPresenceUpdate('unavailable'); return 'Done'; });
  app.action('Get Privacy Settings', async () => {
    const p = await (await ready()).fetchPrivacySettings(true);
    const say = v => ({ all: 'Everyone', contacts: 'My contacts', contact_blacklist: 'My contacts except some', none: 'Nobody', match_last_seen: 'Same as last seen', known: 'Known people' })[v] || v || '';
    return { 'Last Seen Privacy': say(p.last), 'Online Privacy': say(p.online), 'Photo Privacy': say(p.profile), 'About Privacy': say(p.status), 'Read Receipts': p.readreceipts === 'none' ? 'Off' : 'On', 'Groups Privacy': say(p.groupadd), 'Calls Privacy': say(p.calladd), 'Messages Privacy': say(p.messages) };
  });
  app.action('Set Last Seen Privacy', async i => { const v = one(Whom, i.Who, 'Who'); await (await ready()).updateLastSeenPrivacy(v); return 'Done'; });
  app.action('Set Online Privacy', async i => { const v = one({ Everyone: 'all', 'Same as last seen': 'match_last_seen' }, i.Who, 'Who'); await (await ready()).updateOnlinePrivacy(v); return 'Done'; });
  app.action('Set Photo Privacy', async i => { const v = one(Whom, i.Who, 'Who'); await (await ready()).updateProfilePicturePrivacy(v); return 'Done'; });
  app.action('Set About Privacy', async i => { const v = one(Whom, i.Who, 'Who'); await (await ready()).updateStatusPrivacy(v); return 'Done'; });
  app.action('Set Read Receipts', async i => { await (await ready()).updateReadReceiptsPrivacy(i.On ? 'all' : 'none'); return 'Done'; });
  app.action('Set Groups Privacy', async i => { const v = one(pick(Whom, 'Everyone', 'My contacts', 'My contacts except some'), i.Who, 'Who'); await (await ready()).updateGroupsAddPrivacy(v); return 'Done'; });
  app.action('Set Calls Privacy', async i => { const v = one({ Everyone: 'all', 'Known people': 'known' }, i.Who, 'Who'); await (await ready()).updateCallPrivacy(v); return 'Done'; });
  app.action('Set Messages Privacy', async i => { const v = one(pick(Whom, 'Everyone', 'My contacts'), i.Who, 'Who'); await (await ready()).updateMessagesPrivacy(v); return 'Done'; });
  app.action('Set Link Previews', async i => { await (await ready()).updateDisableLinkPreviewsPrivacy(!i.On); return 'Done'; });
  app.action('Set New Chats Disappearing', async i => { const v = span(i.After, 'After', 'Off', '24 hours', '7 days', '90 days'); await (await ready()).updateDefaultDisappearingMode(v); return 'Done'; });

  // --- Groups and communities: the same things, asked in two ways ---

  const changed = id => { groups.delete(id); mine = null; };
  const list = (names, ids, all) => ({ [names]: all.map(g => g.subject || g.id), [ids]: all.map(g => g.id) });
  const done = all => { const ok = r => String(r.status) === '200', id = r => short(r.phoneNumber || r.jid); return { 'Done For': all.filter(ok).map(id), 'Not Done For': all.filter(r => !ok(r)).map(id) }; };
  const everyone = (v, all, admins) => one({ Everyone: all, Admins: admins }, v, 'Who');
  const code = x => { const c = String(need(x, 'Link')).trim().match(/^(?:https?:\/\/)?(?:chat\.whatsapp\.com\/(?:invite\/)?)?([A-Za-z0-9]{10,40})(?:[/?#].*)?$/)?.[1]; if (!c) throw new Error('Write a link like https://chat.whatsapp.com/…'); return c; };
  const url = c => { if (!c) throw new Error('WhatsApp gave no link: are you an admin?'); return 'https://chat.whatsapp.com/' + c; };
  const requests = async all => ({ 'Join Requests': await Promise.all(all.map(async a => short(a.phone_number) || (await who(a.jid)).number || a.jid)) });
  const made = g => { if (!g?.id) throw new Error('WhatsApp didn\'t make it'); mine = null; return g.id; };
  // Adding many people looks like spam.
  const members = async (i, where, f, action) => { const who = await people(i.People, 'People', 20); if (action === 'add') spend(where + ' people'); const r = done(await f(where, who, action)); changed(where); return r; };

  app.action('Create Group', async i => { const s = await ready(), who = await people(i.People, 'People', 20); spend('new groups'); return { 'Group ID': made(await s.groupCreate(String(need(i.Name, 'Name')).trim(), who)) }; });
  app.action('Get My Groups', async () => list('Groups', 'Group IDs', (await myGroups()).filter(g => !g.isCommunity)));
  app.action('Get Group Info', async i => {
    const id = await group(i.Group); changed(id);
    const g = await details(id), p = g.participants || [], n = x => short(x.phoneNumber || x.id);
    return { 'Group ID': g.id, 'Group Name': g.subject || '', 'Group Description': g.desc || '', 'Group Owner': short(g.ownerPn || g.owner), 'Member Count': g.size ?? p.length, Members: p.map(n), Admins: p.filter(x => x.admin).map(n) };
  });
  app.action('Leave Group', async i => { const id = await group(i.Group); await sock.groupLeave(id); changed(id); return 'Done'; });
  app.action('Rename Group', async i => { const id = await group(i.Group); await (await ready()).groupUpdateSubject(id, String(need(i.Name, 'Name')).trim()); changed(id); return 'Done'; });
  app.action('Set Group Description', async i => { const id = await group(i.Group); await (await ready()).groupUpdateDescription(id, i.Text || undefined); changed(id); return 'Done'; });
  app.action('Set Group Photo', async i => { const id = await group(i.Group), s = await ready(); return picture(p => s.updateProfilePicture(id, p), i.Photo); });
  app.action('Remove Group Photo', async i => { const id = await group(i.Group); await (await ready()).removeProfilePicture(id); return 'Done'; });
  app.action('Add Group Members', async i => { const s = await ready(); return members(i, await group(i.Group), s.groupParticipantsUpdate, 'add'); });
  app.action('Remove Group Members', async i => { const s = await ready(); return members(i, await group(i.Group), s.groupParticipantsUpdate, 'remove'); });
  app.action('Make Group Admins', async i => { const s = await ready(); return members(i, await group(i.Group), s.groupParticipantsUpdate, 'promote'); });
  app.action('Remove Group Admins', async i => { const s = await ready(); return members(i, await group(i.Group), s.groupParticipantsUpdate, 'demote'); });
  app.action('Set Who Can Write', async i => { const v = everyone(i.Who, 'not_announcement', 'announcement'), id = await group(i.Group); await (await ready()).groupSettingUpdate(id, v); changed(id); return 'Done'; });
  app.action('Set Who Can Edit Group', async i => { const v = everyone(i.Who, 'unlocked', 'locked'), id = await group(i.Group); await (await ready()).groupSettingUpdate(id, v); changed(id); return 'Done'; });
  app.action('Set Who Can Add Members', async i => { const v = everyone(i.Who, 'all_member_add', 'admin_add'), id = await group(i.Group); await (await ready()).groupMemberAddMode(id, v); changed(id); return 'Done'; });
  app.action('Set Who Can Share History', async i => { const v = everyone(i.Who, 'all_member_share', 'admin_share'), id = await group(i.Group); await (await ready()).groupMemberShareHistoryMode(id, v); changed(id); return 'Done'; });
  app.action('Set Join Approval', async i => { const id = await group(i.Group); await (await ready()).groupJoinApprovalMode(id, i.On ? 'on' : 'off'); changed(id); return 'Done'; });
  app.action('Get Join Requests', async i => { const id = await group(i.Group); return requests(await (await ready()).groupRequestParticipantsList(id)); });
  app.action('Approve Join Requests', async i => { const s = await ready(); return members(i, await group(i.Group), s.groupRequestParticipantsUpdate, 'approve'); });
  app.action('Reject Join Requests', async i => { const s = await ready(); return members(i, await group(i.Group), s.groupRequestParticipantsUpdate, 'reject'); });
  app.action('Get Group Link', async i => { const id = await group(i.Group); return { 'Group Link': url(await (await ready()).groupInviteCode(id)) }; });
  app.action('Reset Group Link', async i => { const id = await group(i.Group); return { 'Group Link': url(await (await ready()).groupRevokeInvite(id)) }; });
  app.action('Get Group Link Info', async i => { const g = await (await ready()).groupGetInviteInfo(code(i.Link)); return { 'Group ID': g.id, 'Group Name': g.subject || '', 'Group Description': g.desc || '', 'Member Count': g.size ?? g.participants?.length ?? null }; });
  app.action('Join Group', async i => { const s = await ready(), c = code(i.Link); spend('joined groups'); mine = null; return { 'Group ID': await s.groupAcceptInvite(c) || '' }; });
  app.action('Accept Group Invite', async i => {
    const r = known(i['Message ID']), invite = content(r.message).groupInviteMessage;
    if (!invite) throw new Error('That message isn\'t an invitation to a group');
    await (await ready()).groupAcceptInviteV4(r.key, invite); mine = null;
    return { 'Group ID': invite.groupJid || '' };
  });
  app.action('Cancel Group Invite', async i => { const id = await group(i.Group); await (await ready()).groupRevokeInviteV4(id, await person(i.Person)); return 'Done'; });
  app.action('Set My Group Tag', async i => { const id = await group(i.Group); await (await ready()).updateMemberLabel(id, String(i.Tag ?? '').trim().slice(0, 30)); return 'Done'; });
  app.action('Share Group History', async i => {
    const id = await group(i.Group), s = await ready(), l = inChat(id).slice(0, many(i['How Many'], 100, 100)).map(whole);
    if (!l.length) throw new Error('The plugin has seen no message of this group yet');
    const who = await people(i.People, 'People', 20);
    spend(id);
    await s.sendGroupHistory(id, who, l);
    return 'Done';
  });

  app.action('Create Community', async i => { const s = await ready(); spend('new groups'); return { 'Community ID': made(await s.communityCreate(String(need(i.Name, 'Name')).trim(), i.Description || '')) }; });
  app.action('Get My Communities', async () => list('Communities', 'Community IDs', (await myGroups()).filter(g => g.isCommunity)));
  app.action('Get Community Info', async i => { const g = await (await ready()).communityMetadata(await community(i.Community)); return { 'Community Name': g.subject || '', 'Community Description': g.desc || '', 'Member Count': g.size ?? g.participants?.length ?? null }; });
  app.action('Get Community Groups', async i => list('Groups', 'Group IDs', (await (await ready()).communityFetchLinkedGroups(await community(i.Community))).linkedGroups.filter(g => g.id)));
  app.action('Create Community Group', async i => { const s = await ready(), id = await community(i.Community), who = await people(i.People, 'People', 20); spend('new groups'); return { 'Group ID': made(await s.communityCreateGroup(String(need(i.Name, 'Name')).trim(), who, id)) }; });
  app.action('Link Group to Community', async i => { await (await ready()).communityLinkGroup(await group(i.Group), await community(i.Community)); mine = null; return 'Done'; });
  app.action('Unlink Group from Community', async i => { await (await ready()).communityUnlinkGroup(await group(i.Group), await community(i.Community)); mine = null; return 'Done'; });
  app.action('Leave Community', async i => { await (await ready()).communityLeave(await community(i.Community)); mine = null; return 'Done'; });
  app.action('Rename Community', async i => { await (await ready()).communityUpdateSubject(await community(i.Community), String(need(i.Name, 'Name')).trim()); mine = null; return 'Done'; });
  app.action('Set Community Description', async i => { await (await ready()).communityUpdateDescription(await community(i.Community), i.Text || undefined); return 'Done'; });
  app.action('Add Community Members', async i => { const s = await ready(); return members(i, await community(i.Community), s.communityParticipantsUpdate, 'add'); });
  app.action('Remove Community Members', async i => { const s = await ready(); return members(i, await community(i.Community), s.communityParticipantsUpdate, 'remove'); });
  app.action('Make Community Admins', async i => { const s = await ready(); return members(i, await community(i.Community), s.communityParticipantsUpdate, 'promote'); });
  app.action('Remove Community Admins', async i => { const s = await ready(); return members(i, await community(i.Community), s.communityParticipantsUpdate, 'demote'); });
  app.action('Get Community Requests', async i => requests(await (await ready()).communityRequestParticipantsList(await community(i.Community))));
  app.action('Approve Community Requests', async i => { const s = await ready(); return members(i, await community(i.Community), s.communityRequestParticipantsUpdate, 'approve'); });
  app.action('Reject Community Requests', async i => { const s = await ready(); return members(i, await community(i.Community), s.communityRequestParticipantsUpdate, 'reject'); });
  app.action('Set Community Join Approval', async i => { await (await ready()).communityJoinApprovalMode(await community(i.Community), i.On ? 'on' : 'off'); return 'Done'; });
  app.action('Set Who Can Add to Community', async i => { const v = everyone(i.Who, 'all_member_add', 'admin_add'); await (await ready()).communityMemberAddMode(await community(i.Community), v); return 'Done'; });
  app.action('Get Community Link', async i => ({ 'Community Link': url(await (await ready()).communityInviteCode(await community(i.Community))) }));
  app.action('Reset Community Link', async i => ({ 'Community Link': url(await (await ready()).communityRevokeInvite(await community(i.Community))) }));
  app.action('Get Community Link Info', async i => { const g = await (await ready()).communityGetInviteInfo(code(i.Link)); return { 'Community ID': g.id, 'Community Name': g.subject || '', 'Community Description': g.desc || '', 'Member Count': g.size ?? g.participants?.length ?? null }; });
  app.action('Join Community', async i => { const s = await ready(), c = code(i.Link); spend('joined groups'); mine = null; return { 'Community ID': await s.communityAcceptInvite(c) || '' }; });

  // --- Channels ---

  app.action('Create Channel', async i => { const s = await ready(); spend('new groups'); return { 'Channel ID': (await s.newsletterCreate(String(need(i.Name, 'Name')).trim(), i.Description || undefined)).id }; });
  app.action('Get Channel Info', async i => {
    const m = await (await ready()).newsletterMetadata('jid', await channel(i.Channel));
    if (!m) throw new Error('WhatsApp knows no such channel');
    const t = m.thread_metadata || {}, text = v => (typeof v === 'object' ? v?.text : v) || '', invite = m.invite || t.invite;
    return { 'Channel ID': m.id, 'Channel Name': text(m.name || t.name), 'Channel Description': text(m.description || t.description), 'Follower Count': Number(m.subscribers ?? t.subscribers_count ?? 0), 'Channel Link': invite ? 'https://whatsapp.com/channel/' + invite : '' };
  });
  app.action('Get Channel Posts', async i => {
    const jid = await channel(i.Channel), answer = await (await ready()).newsletterFetchMessages(jid, many(i['How Many'], 20, 100));
    const posts = [];
    const look = n => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(look);
      if (n.tag !== 'message') return look(n.content);
      const body = Array.isArray(n.content) ? n.content.find(x => x.tag === 'plaintext')?.content : null;
      if (body && n.attrs?.server_id) try { posts.push({ id: n.attrs.server_id, text: textOf(proto.Message.decode(body)) }); } catch {}
    };
    look(answer);
    return { 'Channel Posts': posts.map(p => p.text), 'Post IDs': posts.map(p => p.id) };
  });
  app.action('React to Channel Post', async i => { const s = await ready(), id = await channel(i.Channel); spend(''); await s.newsletterReactMessage(id, String(need(i['Post ID'], 'Post ID')).trim(), String(i.Emoji ?? '').trim() || undefined); return 'Done'; });
  app.action('Follow Channel', async i => { await (await ready()).newsletterFollow(await channel(i.Channel)); return 'Done'; });
  app.action('Unfollow Channel', async i => { await (await ready()).newsletterUnfollow(await channel(i.Channel)); return 'Done'; });
  app.action('Mute Channel', async i => { await (await ready()).newsletterMute(await channel(i.Channel)); return 'Done'; });
  app.action('Unmute Channel', async i => { await (await ready()).newsletterUnmute(await channel(i.Channel)); return 'Done'; });
  app.action('Watch Channel', async i => { await (await ready()).subscribeNewsletterUpdates(await channel(i.Channel)); return 'Done'; });
  app.action('Rename Channel', async i => { await (await ready()).newsletterUpdateName(await channel(i.Channel), String(need(i.Name, 'Name')).trim()); return 'Done'; });
  app.action('Set Channel Description', async i => { await (await ready()).newsletterUpdateDescription(await channel(i.Channel), String(i.Text ?? '')); return 'Done'; });
  app.action('Set Channel Photo', async i => { const s = await ready(), id = await channel(i.Channel); return picture(p => s.newsletterUpdatePicture(id, p), i.Photo); });
  app.action('Remove Channel Photo', async i => { await (await ready()).newsletterRemovePicture(await channel(i.Channel)); return 'Done'; });
  app.action('Get Channel Admin Count', async i => ({ 'Admin Count': Number(await (await ready()).newsletterAdminCount(await channel(i.Channel))) }));
  app.action('Change Channel Owner', async i => { await (await ready()).newsletterChangeOwner(await channel(i.Channel), await person(i.Person)); return 'Done'; });
  app.action('Remove Channel Admin', async i => { await (await ready()).newsletterDemote(await channel(i.Channel), await person(i.Person)); return 'Done'; });
  app.action('Delete Channel', async i => { await (await ready()).newsletterDelete(await channel(i.Channel)); return 'Done'; });

  // --- Calls ---

  app.action('Reject Call', async i => { await (await ready()).rejectCall(String(need(i['Call ID'], 'Call ID')).trim(), await chat(i.Person, 'Person')); return 'Done'; });
  app.action('Create Call Link', async i => {
    const [type, where] = one({ Voice: ['audio', 'voice'], Video: ['video', 'video'] }, i.Kind, 'Kind');
    const token = await (await ready()).createCallLink(type);
    if (!token) throw new Error('WhatsApp gave no link');
    return { 'Call Link': `https://call.whatsapp.com/${where}/${token}` };
  });

  // --- Business accounts ---

  // WhatsApp counts prices in thousandths.
  const price = n => Number.isFinite(n) ? Math.round(n * 1000) : undefined;
  const shown = (n, currency) => Number.isFinite(Number(n)) ? ` - ${Number(n) / 1000} ${currency || ''}`.trimEnd() : '';
  const product = i => {
    need(i.Price, 'Price');
    return { name: String(need(i.Name, 'Name')), description: i.Description || '', price: price(i.Price), currency: String(need(i.Currency, 'Currency')).trim().toUpperCase(), images: need(i.Photos, 'Photos').map(p => media(p, 'Photos')), url: i.Link || undefined, retailerId: i['Product Code'] || undefined, isHidden: false };
  };
  app.action('Get Products', async i => {
    const jid = i.Person ? await person(i.Person) : undefined;
    const { products = [] } = await (await ready()).getCatalog({ jid, limit: many(i['How Many'], 20, 100) });
    return { Products: products.map(p => p.name + shown(p.price, p.currency)), 'Product IDs': products.map(p => p.id) };
  });
  app.action('Get Collections', async i => ({ Collections: ((await (await ready()).getCollections(i.Person ? await person(i.Person) : undefined)).collections || []).map(c => `${c.name}: ${c.products.map(p => p.name).join(', ')}`) }));
  app.action('Create Product', async i => ({ 'Product ID': (await (await ready()).productCreate({ ...product(i), originCountryCode: undefined })).id }));
  app.action('Update Product', async i => { await (await ready()).productUpdate(String(need(i['Product ID'], 'Product ID')).trim(), product(i)); return 'Done'; });
  app.action('Delete Product', async i => { await (await ready()).productDelete([String(need(i['Product ID'], 'Product ID')).trim()]); return 'Done'; });
  app.action('Send Product', async i => {
    const businessOwnerJid = await me();
    return post(await chat(i.To), { product: { productImage: media(i.Photo, 'Photo'), productId: need(i['Product ID'], 'Product ID'), title: need(i.Name, 'Name'), description: i.Description || '', currencyCode: String(need(i.Currency, 'Currency')).trim().toUpperCase(), priceAmount1000: price(need(i.Price, 'Price')), productImageCount: 1 }, businessOwnerJid });
  });
  app.action('Get Order', async i => {
    const o = content(known(i['Message ID']).message).orderMessage;
    if (!o) throw new Error('That message isn\'t an order');
    const d = await (await ready()).getOrderDetails(o.orderId, o.token);
    return { 'Order Total': d.price.total / 1000, 'Order Currency': d.price.currency || '', 'Order Items': d.products.map(p => `${p.quantity} × ${p.name}${shown(p.price, p.currency)}`) };
  });
  app.action('Set Business Profile', async i => {
    const p = { ...(i.Description ? { description: i.Description } : {}), ...(i.Address ? { address: i.Address } : {}), ...(i.Email ? { email: i.Email } : {}), ...(i.Websites?.length ? { websites: i.Websites } : {}) };
    if (!Object.keys(p).length) throw new Error('Fill in what should change');
    await (await ready()).updateBussinesProfile(p);
    return 'Done';
  });
  app.action('Set Cover Photo', async i => ({ 'Cover ID': String(await (await ready()).updateCoverPhoto(media(i.Photo, 'Photo'))) }));
  app.action('Remove Cover Photo', async i => { await (await ready()).removeCoverPhoto(String(need(i['Cover ID'], 'Cover ID')).trim()); return 'Done'; });
  const labelId = i => String(need(i['Label ID'], 'Label ID')).trim();
  app.action('Create Label', async i => {
    const name = String(need(i.Name, 'Name')).trim(), color = many((i.Color ?? 0) + 1, 1, 20) - 1;
    const id = String(1000 + require('crypto').randomInt(999000)); // a label with the same ID would be replaced
    await (await ready()).addLabel('', { id, name, color, deleted: false });
    labels[id] = name; keepLists();
    return { 'Label ID': id };
  });
  app.action('Delete Label', async i => { const id = labelId(i); await (await ready()).addLabel('', { id, name: labels[id] || '', deleted: true }); delete labels[id]; keepLists(); return 'Done'; });
  app.action('Get Labels', () => ({ Labels: Object.values(labels), 'Label IDs': Object.keys(labels) }));
  app.action('Label Chat', async i => { const id = labelId(i); await (await ready()).addChatLabel(await chat(i.Chat, 'Chat'), id); return 'Done'; });
  app.action('Unlabel Chat', async i => { const id = labelId(i); await (await ready()).removeChatLabel(await chat(i.Chat, 'Chat'), id); return 'Done'; });
  app.action('Label Message', async i => { const r = known(i['Message ID']); await (await ready()).addMessageLabel(r.key.remoteJid, r.key.id, labelId(i)); return 'Done'; });
  app.action('Unlabel Message', async i => { const r = known(i['Message ID']); await (await ready()).removeMessageLabel(r.key.remoteJid, r.key.id, labelId(i)); return 'Done'; });
  app.action('Add Quick Reply', async i => { const timestamp = String(Math.floor(Date.now() / 1000)); await (await ready()).addOrEditQuickReply({ shortcut: String(need(i.Shortcut, 'Shortcut')).trim().replace(/^\//, ''), message: String(need(i.Text, 'Text')), timestamp }); return { 'Quick Reply ID': timestamp }; });
  app.action('Delete Quick Reply', async i => { await (await ready()).removeQuickReply(String(need(i['Quick Reply ID'], 'Quick Reply ID')).trim()); return 'Done'; });
  app.action('Get Agents', async () => { const l = (await (await ready()).getAgents()).filter(a => !a.deleted); return { Agents: l.map(a => a.name), 'Agent IDs': l.map(a => a.id) }; });
  app.action('Assign Chat', async i => { await (await ready()).assignChat(await chat(i.Chat, 'Chat'), String(need(i['Agent ID'], 'Agent ID')).trim()); return 'Done'; });
  app.action('Unassign Chat', async i => { await (await ready()).unassignChat(await chat(i.Chat, 'Chat')); return 'Done'; });
  app.action('Get Chat Agent', async i => { const a = await (await ready()).getChatAssignment(await chat(i.Chat, 'Chat')); return { 'Agent Name': a?.name || '', 'Agent ID': a?.id || '' }; });
  app.action('Get Agent Chats', async i => ({ 'Agent Chats': (await (await ready()).getAssignedChats(String(need(i['Agent ID'], 'Agent ID')).trim())).map(short) }));

  // --- The connection, for shortcuts ---

  app.action('Get Connection', () => ({ 'Connection State': status, 'My Number': short(sock?.user?.id), 'My Name': sock?.user?.name || '' }));
  app.action('Reconnect', async () => {
    if (!linked) throw new Error('Not linked: link your number first in Settings → Plugins → WhatsApp');
    wait = 2000;
    await connect(); await ready();
    return { 'Connection State': status };
  });
  app.action('Disconnect', () => { if (linked) { drop(); say('Disconnected'); } return 'Done'; });
  app.action('Unlink', unlink);
  app.action('Get Link Code', async i => ({ 'Link Code': await link(phone(i.Number, 'Write your number with its country code, e.g. 212612345678')) }));
  app.action('Get Link QR Code', async () => ({ 'Link QR Text': await link('') }));
  app.action('Sync Again', async () => { await (await ready()).resyncAppState(['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'], false); return 'Done'; });
  app.action('Check Account Limits', async () => { const l = await (await ready()).fetchAccountReachoutTimelock(); return { 'Account Limited': !!l?.isActive, 'Limit Ends': l?.timeEnforcementEnds ? new Date(l.timeEnforcementEnds).toLocaleString() : '', 'Limit Reason': l?.isActive ? String(l.enforcementType || '') : '' }; });
  app.action('Get New Chat Limit', async () => { const l = await (await ready()).fetchNewChatMessageCap(); return { 'New Chats Allowed': l?.total_quota ?? null, 'New Chats Used': l?.used_quota ?? null }; });

  // --- What starts automations ---

  function listen(on, me) {
    const isChat = j => /@(s\.whatsapp\.net|lid|g\.us)$/.test(j || '');
    const few = l => l.length > 5 ? [] : l; // more at once is WhatsApp's first sync, not something that just happened
    /** Who did something to a message, and where. */
    const did = async (key, by = key) => { const chatId = key.remoteJid || '', group = chatId.endsWith('@g.us'); return { ...(await who(by.participantAlt, by.participant, ...(group ? [] : [by.remoteJidAlt, chatId]))), chatId, group, 'Message ID': key.id }; };
    const inGroup = async (id, ...person) => ({ ...(await who(...person)), chatId: id, 'Group Name': await groupName(id) });

    on('messages.upsert', async ({ messages, type }) => {
      for (const m of messages) {
        const jid = m.key.remoteJid || '';
        if (!m.message) continue;
        if (!m.key.fromMe) called(m.key.participant || jid, m.pushName);
        remember(m);
        if (type !== 'notify' || seen.has(m.key.id)) continue; // older ones, and what this app sent
        seen.add(m.key.id); cap(seen, 500);
        const c = content(m.message);
        const info = c[Object.keys(c).find(k => c[k]?.contextInfo)]?.contextInfo;
        const tap = getInteractiveResponse(m);
        const about = await did(m.key);
        about.sender = m.pushName || about.sender;
        if (tap && !m.key.fromMe) { app.trigger('Button Tapped', { ...about, message: tap.text || tap.title || tap.id || '', 'Button ID': tap.id || '', 'Button Text': tap.text || tap.title || '', 'Reply To ID': tap.quotedId || '' }); continue; }
        const message = textOf(m.message);
        if (!message) continue; // a reaction, a deleted message…
        if (jid === 'status@broadcast') { if (!m.key.fromMe) app.trigger('Status Posted', { ...about, message, 'Message Kind': kind(m.message) }); }
        else if (jid.endsWith('@newsletter')) { if (!m.key.fromMe) app.trigger('Channel Post', { ...about, message, 'Message Kind': kind(m.message), 'Post ID': m.key.server_id || '' }); }
        else if (isChat(jid)) {
          Object.assign(about, { 'Message Kind': kind(m.message), 'Reply To ID': info?.stanzaId || '', 'Group Name': about.group ? await groupName(jid) : '' });
          if (m.key.fromMe) app.trigger('Message Sent', { ...about, message, sender: '', number: '' }); // from the phone or another device
          else app.trigger('Message Received', { ...about, message });
        }
      }
    });

    on('messages.update', async all => {
      for (const { key, update } of all) {
        const r = store.get(key.id), was = r ? textOf(r.message) : '';
        const edited = update.message?.editedMessage?.message;
        if (edited) {
          const message = textOf(edited);
          if (r) save({ ...r, message: edited });
          if (!key.fromMe && message) app.trigger('Message Edited', { ...(await did(key)), message, 'Old Message': was });
        } else if (update.message === null) {
          if (!key.fromMe) app.trigger('Message Deleted', { ...(await did(key)), message: was, 'Message Kind': r ? kind(r.message) : '' });
        } else if (update.pollUpdates && r) {
          const m = whole(r);
          for (const v of update.pollUpdates) {
            updateMessageWithPollUpdate(m, v);
            r.polls = m.pollUpdates; save(r);
            if (v.pollUpdateMessageKey?.fromMe) continue;
            const chosen = getAggregateVotesInPollMessage({ message: normalizeMessageContent(r.message), pollUpdates: [v] }, me.user?.id).filter(x => x.voters.length).map(x => x.name);
            app.trigger('Poll Vote', { ...(await did(key, v.pollUpdateMessageKey)), message: was, Votes: chosen, 'Poll Results': votes(r).map(x => `${x.name}: ${x.count}`) });
          }
        } else if (update.eventResponses) {
          for (const v of update.eventResponses) if (!v.eventResponseMessageKey?.fromMe)
            app.trigger('Event Answer', { ...(await did(key, v.eventResponseMessageKey)), message: was, 'Event Reply': { 1: 'Going', 2: 'Not going', 3: 'Maybe' }[v.response?.response] || '' });
        } else if (key.fromMe && isChat(key.remoteJid) && !key.remoteJid.endsWith('@g.us')) {
          if (update.status === 3) app.trigger('Message Delivered', { ...(await did(key)), message: was });
          if (update.status === 4) app.trigger('Message Read', { ...(await did(key)), message: was });
        }
      }
    });
    on('message-receipt.update', async all => { // groups: one for each member
      for (const { key, receipt } of all) {
        if (!key.fromMe || !key.remoteJid?.endsWith('@g.us')) continue;
        const data = { ...(await did(key, { participant: receipt.userJid })), message: store.has(key.id) ? textOf(store.get(key.id).message) : '' };
        if (receipt.readTimestamp) app.trigger('Message Read', data); else if (receipt.receiptTimestamp) app.trigger('Message Delivered', data);
      }
    });
    on('messages.reaction', async all => {
      for (const { key, reaction } of all) {
        if (reaction.key?.fromMe) continue;
        const r = store.get(key.id), data = { ...(await did({ ...key, remoteJid: reaction.key?.remoteJid || key.remoteJid }, reaction.key || key)), message: r ? textOf(r.message) : '' };
        if (reaction.text) app.trigger('Reaction Added', { ...data, Emoji: reaction.text }); else app.trigger('Reaction Removed', data);
      }
    });

    on('presence.update', async ({ id, presences }) => {
      for (const [p, { lastKnownPresence: now }] of Object.entries(presences)) {
        const at = id + '|' + p, was = presence.get(at), w = await who(p);
        if (!watched.includes(id) && !watched.includes(p) && !watched.includes(w.number + '@s.whatsapp.net')) continue;
        presence.set(at, now); cap(presence, 500);
        if (now === was) continue;
        const data = { ...w, chatId: id, group: id.endsWith('@g.us') };
        if (now === 'composing') app.trigger('Typing Started', data);
        else if (now === 'recording') app.trigger('Recording Started', data);
        else if (now === 'available' && (!was || was === 'unavailable')) app.trigger('Came Online', data);
        else if (now === 'unavailable' && was) app.trigger('Went Offline', data);
      }
    });

    on('call', async calls => {
      for (const c of calls) {
        if (c.offline) continue; // it rang while this was off
        const data = { ...(await who(c.callerPn, c.from)), chatId: c.from, 'Call ID': c.id };
        if (c.status === 'offer') app.trigger('Call Received', { ...data, message: c.isVideo ? 'video call' : 'voice call', 'Video Call': !!c.isVideo, 'Group Call': !!c.isGroup });
        const result = { reject: 'Rejected', timeout: 'Missed', terminate: 'Ended' }[c.status];
        if (!result || ended.has(c.id)) continue;
        ended.add(c.id); cap(ended, 100);
        app.trigger('Call Ended', { ...data, message: result, 'Call Result': result });
      }
    });

    const place = async id => id.endsWith('@g.us') ? { sender: await groupName(id), number: '', chatId: id } : { ...(await who(id)), chatId: id };
    on('chats.upsert', async l => { for (const c of few(l)) if (isChat(c.id)) app.trigger('New Chat', await place(c.id)); });
    on('chats.update', async l => {
      for (const c of few(l)) {
        if (!isChat(c.id)) continue;
        const what = 'archived' in c ? (c.archived ? 'archived' : 'unarchived') : 'pinned' in c ? (c.pinned ? 'pinned' : 'unpinned') : 'muteEndTime' in c ? (c.muteEndTime ? 'muted' : 'unmuted')
          : 'ephemeralExpiration' in c ? (c.ephemeralExpiration ? 'disappearing messages on' : 'disappearing messages off') : '';
        if (what) app.trigger('Chat Changed', { ...(await place(c.id)), message: what, 'Chat Change': what });
      }
    });
    on('chats.lock', async c => { const what = c.locked ? 'locked' : 'unlocked'; app.trigger('Chat Changed', { ...(await place(c.id)), message: what, 'Chat Change': what }); });
    on('chats.delete', async l => { for (const id of few(l)) app.trigger('Chat Deleted', await place(id)); });
    on('contacts.upsert', async l => {
      for (const c of l) { called(c.id, c.name || c.notify || c.verifiedName); called(c.phoneNumber, c.name || c.notify); }
      for (const c of few(l)) if (c.name) app.trigger('Contact Saved', { ...(await who(c.phoneNumber, c.id)), chatId: c.id, message: c.name });
    });
    on('contacts.update', async l => {
      for (const c of l) {
        called(c.id, c.name || c.notify || c.verifiedName);
        if (l.length <= 5 && 'imgUrl' in c && c.id) app.trigger('Profile Photo Changed', { ...(await place(c.id)), message: c.imgUrl ? 'changed' : 'removed' });
      }
    });
    on('blocklist.update', async ({ blocklist, type }) => {
      for (const id of blocklist) { const data = { ...(await who(id)), chatId: id }; if (type === 'add') app.trigger('Contact Blocked', data); else app.trigger('Contact Unblocked', data); }
    });

    on('groups.upsert', async l => {
      mine = null;
      for (const g of few(l)) { groups.set(g.id, g); app.trigger('Added to Group', { ...(await who(g.authorPn, g.author, g.ownerPn, g.owner)), chatId: g.id, message: g.subject || '', 'Group Name': g.subject || '', 'Member Count': g.size ?? g.participants?.length ?? 0 }); }
    });
    on('groups.update', async l => {
      for (const g of l) {
        if (!g.id || g.participants) continue; // the whole list again, not a change
        changed(g.id);
        const what = 'subject' in g ? 'name: ' + g.subject : 'desc' in g ? 'description: ' + (g.desc || '') : 'announce' in g ? (g.announce ? 'only admins write' : 'everyone writes') : 'restrict' in g ? (g.restrict ? 'only admins edit it' : 'everyone edits it')
          : 'inviteCode' in g ? 'new link' : 'memberAddMode' in g ? (g.memberAddMode ? 'everyone adds members' : 'only admins add members') : 'joinApprovalMode' in g ? (g.joinApprovalMode ? 'admins approve new members' : 'nobody approves new members') : '';
        if (what) app.trigger('Group Changed', { ...(await inGroup(g.id, g.authorPn, g.author)), message: what, 'Group Change': what });
      }
    });
    on('group-participants.update', async u => {
      changed(u.id);
      const by = (await who(u.authorPn, u.author)).sender;
      for (const p of u.participants.slice(0, 20)) {
        const data = await inGroup(u.id, p.phoneNumber, p.id, p.lid); data.message = data.sender;
        if (u.action === 'add') app.trigger('Group Member Added', { ...data, 'Added By': by });
        if (u.action === 'remove') app.trigger('Group Member Left', { ...data, 'Removed By': by === data.sender ? '' : by });
        if (u.action === 'promote') app.trigger('Group Admin Added', { ...data, 'Changed By': by });
        if (u.action === 'demote') app.trigger('Group Admin Removed', { ...data, 'Changed By': by });
      }
    });
    on('group.join-request', async u => { const state = { created: 'asked', revoked: 'took it back', rejected: 'rejected' }[u.action] || u.action; app.trigger('Group Join Request', { ...(await inGroup(u.id, u.participantPn, u.participant)), message: state, 'Request State': state }); });
    on('group.member-tag.update', async u => app.trigger('Group Tag Changed', { ...(await inGroup(u.groupId, u.participantAlt, u.participant)), message: u.label, 'Member Tag': u.label }));

    on('newsletter.reaction', u => app.trigger('Channel Reaction', { chatId: u.id, message: u.reaction.code || '', 'Post ID': u.server_id, Emoji: u.reaction.code || '', 'Reaction Count': u.reaction.count ?? 0 }));
    on('newsletter.view', u => app.trigger('Channel Views', { chatId: u.id, message: String(u.count), 'Post ID': u.server_id, 'View Count': u.count }));
    on('newsletter-settings.update', u => { const what = JSON.stringify(u.update); app.trigger('Channel Changed', { chatId: u.id, message: what, 'Channel Change': what }); });
    on('newsletter-participants.update', async u => { const what = `${u.action}: ${u.new_role}`; app.trigger('Channel Changed', { ...(await who(u.user)), chatId: u.id, message: what, 'Channel Change': what }); });

    on('labels.edit', l => {
      const isNew = labels[l.id] !== (l.deleted ? undefined : l.name);
      if (l.deleted) delete labels[l.id]; else labels[l.id] = l.name;
      if (!isNew) return;
      keepLists();
      app.trigger('Label Changed', { message: l.name || '', 'Label ID': l.id, 'Label Name': l.name || '', 'Label Deleted': !!l.deleted });
    });
    on('labels.association', async ({ association: a, type }) => {
      const data = { ...(await place(a.chatId)), message: labels[a.labelId] || '', 'Label ID': a.labelId, 'Message ID': a.messageId || '' };
      if (type === 'add') app.trigger('Chat Labelled', data); else app.trigger('Chat Unlabelled', data);
    });
    on('chat-assignment.update', async u => { const a = u.agentId ? (await me.getAgents()).find(x => x.id === u.agentId) : null; app.trigger('Chat Assigned', { ...(await place(u.jid)), message: a?.name || '', 'Agent ID': u.agentId || '', 'Agent Name': a?.name || '' }); });
    on('agent.update', a => app.trigger('Agent Changed', { message: a.name || '', 'Agent ID': a.id, 'Agent Name': a.name || '', 'Agent Removed': !!(a.removed || a.deleted) }));

    on('messaging-history.set', ({ messages = [], contacts = [], syncType }) => {
      for (const c of contacts) called(c.id, c.name || c.notify);
      const asked = syncType === proto.HistorySync.HistorySyncType.ON_DEMAND;
      const have = new Set([...store.values()].map(r => r.key.remoteJid));
      let count = 0;
      // Newest first. Without asking, only each chat's last one: the rest would push newer ones out.
      for (const m of messages) if (m.message && (asked || !have.has(m.key.remoteJid))) { const before = store.size; remember(m); if (store.has(m.key.id)) have.add(m.key.remoteJid); count += store.size > before ? 1 : 0; }
      if (messages.length) app.trigger('History Received', { message: String(count), 'New Messages': count });
    });
    on('message-capping.update', u => app.trigger('New Chat Limit Changed', { message: `${u.used_quota ?? 0} / ${u.total_quota ?? 0}`, 'New Chats Allowed': u.total_quota ?? 0, 'New Chats Used': u.used_quota ?? 0 }));
    on('settings.update', u => { const v = typeof u.value === 'object' ? JSON.stringify(u.value) : String(u.value); app.trigger('WhatsApp Setting Changed', { message: `${u.setting}: ${v}`, 'Setting Name': u.setting, 'Setting Value': v }); });
  }

  // For the app's own page and the Send WhatsApp (Baileys) action.
  app.onMessage(async text => {
    const o = JSON.parse(text);
    if (o.op === 'send') { await post(await chat(o.to), { text: String(need(o.text, 'Text')) }); return 'Sent'; }
    if (o.op === 'link') return link(phone(o.number, 'Write your number with its country code, e.g. 212612345678'));
    if (o.op === 'qr') return link('');
    if (o.op === 'unlink') return unlink();
    if (o.op === 'reconnect') { wait = 2000; await connect(); return 'Done'; }
    throw new Error('Unknown request');
  });
  await connect();
};
