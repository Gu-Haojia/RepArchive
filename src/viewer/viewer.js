'use strict';
(() => {
  const archive = window.__REPARCHIVE__ || window.__REPLIVE_ARCHIVE__;
  const $ = s => document.querySelector(s);
  const main = $('#main'), app = $('#app'), modal = $('#modal'), lightbox = $('#lightbox'), stage = $('#lightbox-stage');
  if (!archive) { main.textContent = 'アーカイブデータが見つかりません。'; return; }

  const VIEWS = ['chats', 'answers', 'people', 'saved'], NS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    star: 'm12 4 2.5 5.1 5.6.8-4 3.9.9 5.6-5-2.7-5 2.7.9-5.6-4-3.9 5.6-.8z',
    back: 'm15 5-7 7 7 7',
    down: 'M12 5v14m0 0-6-6m6 6 6-6',
    people: 'M12 20s-7-4.4-7-9.6A4 4 0 0 1 12 8a4 4 0 0 1 7 2.4C19 15.6 12 20 12 20z',
  };
  const loaded = {}, pending = {}, filters = {answers: '', people: '', saved: ''};
  let activeRoom = null, view = '', query = '', mode = 'messages', appliedHash = null;
  let pendingJump = null, hold = null, playingMedia = null, box = null, swipe = null, answerQuery = '', cardsMode = false;

  // ---- 部品 ----
  function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; }
  function button(label, fn, cls = '') { const b = el('button', cls, label); b.type = 'button'; b.onclick = fn; return b; }
  function icon(name) {
    const svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); path.setAttribute('d', ICONS[name]); svg.append(path); return svg;
  }
  const localURL = path => path.split('/').map(encodeURIComponent).join('/');
  function image(src, cls, alt = '') { const i = el('img', cls); i.src = localURL(src); i.alt = alt; i.loading = 'lazy'; return i; }
  function avatar(src, cls = 'avatar') { return src ? image(src, cls) : el('div', cls); }
  function person(uid) { return archive.people.find(p => p.id === uid) || {name: '', avatar: ''}; }
  function segmented(options, current, onChange) {
    const group = el('div', 'segmented');
    for (const [label, value] of options) {
      const b = button(label, () => { group.querySelectorAll('button').forEach(o => o.setAttribute('aria-pressed', String(o === b))); onChange(value); });
      b.setAttribute('aria-pressed', String(value === current)); group.append(b);
    }
    return group;
  }
  // 検索語を強調して表示する。
  function marked(tag, cls, text, term) {
    const node = el(tag, cls); if (!term) { node.textContent = text; return node; }
    const lower = text.toLowerCase(), needle = term.toLowerCase(); let from = 0, at;
    while ((at = lower.indexOf(needle, from)) !== -1) { node.append(text.slice(from, at), el('mark', '', text.slice(at, at + needle.length))); from = at + needle.length; }
    node.append(text.slice(from)); return node;
  }
  const day = m => m.date.slice(0, 10), clock = m => m.date.slice(11, 16);
  const formatDay = d => d.replaceAll('-', '/'), formatMonth = d => d.slice(0, 4) + '年' + Number(d.slice(5, 7)) + '月';
  const number = n => n.toLocaleString('ja-JP');
  const enc = encodeURIComponent, wide = () => matchMedia('(min-width:701px)').matches;

  // ---- テーマ：色と外観はこのブラウザに保存する ----
  const THEME_KEY = 'reparchive-theme', DEFAULT_ACCENT = '#ff4f84';
  const PRESETS = [['ピンク', '#ff4f84'], ['レッド', '#e5484d'], ['オレンジ', '#f76b15'], ['イエロー', '#e2a400'], ['グリーン', '#2f9e62'], ['ティール', '#12a594'], ['ブルー', '#3e7bfa'], ['パープル', '#8e4ec6'], ['グレー', '#6b6f7b']];
  let theme; try { theme = JSON.parse(localStorage.getItem(THEME_KEY)) || {}; } catch { theme = {}; }
  const accentColor = () => /^#[0-9a-f]{6}$/i.test(theme.accent || '') ? theme.accent.toLowerCase() : DEFAULT_ACCENT;
  const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const toHex = color => '#' + color.map(v => v.toString(16).padStart(2, '0')).join('');
  const blend = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
  function luminance(color) { const [r, g, b] = color.map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; }
  function contrast(a, b) { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + .05) / (lo + .05); }
  function applyTheme() {
    const root = document.documentElement, accent = rgb(accentColor());
    if (theme.mode === 'light' || theme.mode === 'dark') root.dataset.theme = theme.mode; else delete root.dataset.theme;
    const dark = theme.mode ? theme.mode === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    // 文字に使う色は、選んだ色を背景に対して読める濃さまで寄せる。
    const surface = dark ? [24, 24, 28] : [255, 255, 255], toward = dark ? [255, 255, 255] : [0, 0, 0];
    let ink = accent; for (let t = .05; contrast(ink, surface) < 4.5 && t <= 1; t += .05) ink = blend(accent, toward, t);
    root.style.setProperty('--accent', toHex(accent)); root.style.setProperty('--accent-ink', toHex(ink));
    root.style.setProperty('--on-accent', contrast(accent, [255, 255, 255]) >= 2.6 ? '#fff' : '#1f2026');
  }
  function setTheme(patch) {
    Object.assign(theme, patch); try { localStorage.setItem(THEME_KEY, JSON.stringify(theme)); } catch {}
    applyTheme(); syncThemeControls();
  }
  function syncThemeControls() {
    document.querySelectorAll('.swatch').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.color === accentColor())));
    const picker = $('.custom-color input'); if (picker) picker.value = accentColor();
  }
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  applyTheme();

  // ---- 再生は同時に一つだけ ----
  function stopPlayback() { if (playingMedia) { playingMedia.pause(); playingMedia = null; } }
  // Media events do not bubble. Capture them for inline, modal and lightbox players alike.
  document.addEventListener('play', e => { if (!(e.target instanceof HTMLMediaElement)) return; if (playingMedia !== e.target) stopPlayback(); playingMedia = e.target; }, true);

  // ---- お気に入り ----
  // Preserve favorites made with earlier generated pages.
  const legacyKey = 'replive-local-' + archive.rooms.map(r => r.id).join('-'), storageKey = 'reparchive-' + archive.rooms.map(r => r.id).join('-');
  let saved; try { saved = new Set(JSON.parse(localStorage.getItem(storageKey) || localStorage.getItem(legacyKey) || '[]')); } catch { saved = new Set(); }
  const persist = () => { try { localStorage.setItem(storageKey, JSON.stringify([...saved])); } catch {} };
  function favorite(key) {
    const sync = () => { b.classList.toggle('saved', saved.has(key)); b.setAttribute('aria-pressed', String(saved.has(key))); };
    const b = button('', () => { saved.has(key) ? saved.delete(key) : saved.add(key); persist(); sync(); if (view === 'saved') { renderSidebar(); renderSaved(); } }, 'star');
    b.append(icon('star')); b.setAttribute('aria-label', 'お気に入り'); sync(); return b;
  }

  // ---- ダイアログ ----
  function showModal(node) { modal.querySelectorAll('audio,video').forEach(v => v.pause()); $('#modal-body').replaceChildren(node); if (!modal.open) modal.showModal(); }
  function closeModal() { if (!modal.open) return; modal.querySelectorAll('audio,video').forEach(v => v.pause()); modal.close(); $('#modal-body').replaceChildren(); }
  $('.modal-close').onclick = closeModal;
  modal.addEventListener('click', e => { if (e.target === modal) closeModal(); });
  modal.addEventListener('cancel', e => { e.preventDefault(); closeModal(); });
  function videoPlayer(item) {
    const node = el('section'), v = el('video'); node.append(el('h3', '', person(item.user).name));
    v.controls = true; v.playsInline = true; v.preload = 'metadata'; v.src = localURL(item.video); if (item.poster) v.poster = localURL(item.poster);
    node.append(v);
    if (item.cues?.length) {
      const captions = v.addTextTrack('subtitles', '日本語', 'ja'); for (const cue of item.cues) captions.addCue(new VTTCue(...cue)); captions.mode = 'hidden';
      const toggle = button('字幕', () => { captions.mode = captions.mode === 'showing' ? 'hidden' : 'showing'; toggle.setAttribute('aria-pressed', String(captions.mode === 'showing')); }, 'pill');
      toggle.setAttribute('aria-pressed', 'false'); node.append(toggle);
    } else if (item.subtitles) { const track = el('track'); track.kind = 'subtitles'; track.srclang = 'ja'; track.label = '日本語'; track.src = localURL(item.subtitles); v.append(track); }
    const a = el('a', 'pill', '動画ファイルを開く'); a.href = localURL(item.video); a.target = '_blank'; a.rel = 'noopener';
    node.append(a, el('p', '', item.question || '')); showModal(node);
  }

  // ---- 写真・動画ビューア：前後に送れる全画面表示 ----
  const mediaOf = room => (loaded[room.id] || []).filter(m => m.image || m.video);
  function openMedia(room, id, items = mediaOf(room)) {
    const index = items.findIndex(m => m.id === id); if (index < 0) return;
    stopPlayback(); box = {room, items, index}; if (!lightbox.open) lightbox.showModal(); showMedia(true);
  }
  function showMedia(first = false) {
    const m = box.items[box.index]; let node;
    stage.querySelectorAll('video').forEach(v => v.pause());
    if (m.video) { node = el('video'); node.controls = true; node.playsInline = true; node.src = localURL(m.video); if (m.poster) node.poster = localURL(m.poster); node.autoplay = first; }
    else { node = image(m.image, '', '写真'); node.loading = 'eager'; }
    stage.replaceChildren(node);
    $('#lightbox-count').textContent = (box.index + 1) + ' / ' + box.items.length;
    $('#lightbox-date').textContent = formatDay(day(m)) + ' ' + clock(m); $('#lightbox-date').dateTime = m.date;
    $('#lightbox-open').href = localURL(m.video || m.image);
    $('#lightbox-prev').disabled = box.index === 0; $('#lightbox-next').disabled = box.index === box.items.length - 1;
    for (const near of [box.items[box.index + 1], box.items[box.index - 1]]) if (near?.image) new Image().src = localURL(near.image);
  }
  function stepMedia(delta) { if (!box) return; const next = box.index + delta; if (next < 0 || next >= box.items.length) return; box.index = next; showMedia(); }
  function closeLightbox() { if (!lightbox.open) return; stage.querySelectorAll('video').forEach(v => v.pause()); stage.replaceChildren(); lightbox.close(); box = null; }
  $('#lightbox-prev').onclick = () => stepMedia(-1); $('#lightbox-next').onclick = () => stepMedia(1); $('#lightbox-close').onclick = closeLightbox;
  $('#lightbox-context').onclick = () => { const {room, items, index} = box; closeLightbox(); openMessage(room, items[index].id); };
  lightbox.addEventListener('cancel', e => { e.preventDefault(); closeLightbox(); });
  lightbox.addEventListener('keydown', e => { if (e.key === 'ArrowLeft') stepMedia(-1); else if (e.key === 'ArrowRight') stepMedia(1); });
  stage.addEventListener('click', e => { if (e.target === stage) closeLightbox(); });
  stage.addEventListener('pointerdown', e => { swipe = e.pointerType === 'touch' && e.target.tagName !== 'VIDEO' ? {x: e.clientX, y: e.clientY} : null; });
  stage.addEventListener('pointercancel', () => { swipe = null; });
  stage.addEventListener('pointerup', e => {
    if (!swipe) return; const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y; swipe = null;
    if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.5) stepMedia(dx < 0 ? 1 : -1);
  });

  // ---- データ ----
  function loadRoom(room) {
    if (loaded[room.id]) return Promise.resolve(loaded[room.id]); if (pending[room.id]) return pending[room.id];
    pending[room.id] = new Promise((resolve, reject) => {
      const s = document.createElement('script'); s.src = localURL(room.data);
      s.onload = () => { delete pending[room.id]; loaded[room.id] ? resolve(loaded[room.id]) : reject(new Error('データを読み込めません')); };
      s.onerror = () => { delete pending[room.id]; s.remove(); reject(new Error('データが見つかりません')); }; document.head.append(s);
    });
    return pending[room.id];
  }
  window.RepArchive = window.RepliveArchive = {registerRoom(id, messages) { loaded[id] = messages; }};

  // ---- 画面遷移：現在地を URL の # に残し、再読み込みや「戻る」で復元する ----
  function go(hash, replace = false) { if (replace) history.replaceState(null, '', '#' + hash); else location.hash = hash; applyRoute(); }
  function applyRoute() {
    appliedHash = location.hash;
    const parts = location.hash.slice(1).split('/').map(part => { try { return decodeURIComponent(part); } catch { return part; } });
    const next = VIEWS.includes(parts[0]) ? parts[0] : 'chats', changed = next !== view;
    stopPlayback(); closeLightbox(); closeModal(); view = next;
    if (view === 'chats') {
      const room = archive.rooms.find(r => r.id === parts[1]) || null;
      // 広い画面では一覧と会話が並ぶので、未選択のままにしない。
      if (!room && wide() && archive.rooms.length) return go('chats/' + enc((activeRoom || archive.rooms[0]).id), true);
      if (room !== activeRoom) query = '';
      activeRoom = room; mode = parts[2] === 'media' ? 'media' : 'messages';
    } else filters[view] = archive.people.some(p => p.id === parts[1]) ? parts[1] : '';
    if (changed) $('#room-search').value = '';
    app.classList.toggle('mobile-detail', view === 'chats' && !!activeRoom); app.classList.toggle('mobile-other', view !== 'chats');
    document.querySelectorAll('#navigation button').forEach(b => b.dataset.view === view ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
    document.title = (view === 'chats' && activeRoom ? activeRoom.name + ' · ' : '') + 'RepArchive';
    renderSidebar(); renderView();
  }
  window.addEventListener('hashchange', () => { if (location.hash !== appliedHash) applyRoute(); });
  document.querySelectorAll('#navigation button').forEach(b => b.onclick = () => { const v = b.dataset.view; go(v + (filters[v] ? '/' + enc(filters[v]) : '')); });
  const selectRoom = room => go('chats/' + enc(room.id));
  const selectPerson = uid => go(view + (uid ? '/' + enc(uid) : ''));
  function openMessage(room, id) { pendingJump = id; query = ''; go('chats/' + enc(room.id)); }

  // ---- サイドバー ----
  function countFor(uid) {
    if (view === 'answers') return number(archive.answers.filter(a => !uid || a.user === uid).length) + ' リプライ';
    if (view === 'people') return number(archive.rooms.filter(r => !uid || r.user === uid).reduce((n, r) => n + r.count, 0)) + ' メッセージ';
    let count = archive.answers.filter(a => (!uid || a.user === uid) && saved.has('answer:' + a.id)).length;
    for (const r of archive.rooms.filter(r => !uid || r.user === uid)) count += (loaded[r.id] || []).filter(m => saved.has('message:' + r.id + ':' + m.id)).length;
    return number(count) + ' 件';
  }
  function renderSidebar() {
    $('#side-title').textContent = {chats: 'CHATS', answers: 'リプライ', people: '推し', saved: '保存'}[view];
    const target = $('#room-list'), filter = $('#room-search').value.toLowerCase(); target.replaceChildren();
    const entry = (active, onClick, cls = 'room') => { const b = button('', onClick, cls); b.classList.toggle('active', active); b.setAttribute('aria-pressed', String(active)); return b; };
    if (view === 'chats') {
      for (const r of archive.rooms.filter(r => r.name.toLowerCase().includes(filter))) {
        const b = entry(r.id === activeRoom?.id, () => selectRoom(r)), copy = el('div', 'room-copy');
        copy.append(el('strong', '', r.name), el('small', '', r.latest?.text || (r.latest?.image ? '写真' : r.latest?.video ? '動画' : 'メッセージ')));
        b.append(avatar(r.avatar), copy, el('time', '', r.latest?.date.slice(5, 10).replace('-', '/') || '')); target.append(b);
      }
    } else {
      const all = entry(!filters[view], () => selectPerson(''), 'room all-people'), mark = el('div', 'avatar'); mark.append(icon('people'));
      all.append(mark, el('strong', '', 'すべての推し'), el('span', 'count', countFor(''))); target.append(all);
      for (const p of archive.people.filter(p => p.name.toLowerCase().includes(filter))) {
        const b = entry(p.id === filters[view], () => selectPerson(p.id)), copy = el('div', 'room-copy');
        copy.append(el('strong', '', p.name), el('small', '', countFor(p.id))); b.append(avatar(p.avatar), copy); target.append(b);
      }
    }
    if (!target.querySelector('.room:not(.all-people)')) target.append(el('p', 'person-empty', '該当する推しはありません'));
  }
  $('#room-search').oninput = renderSidebar;

  function renderView() {
    if (view === 'answers') renderAnswers(); else if (view === 'people') renderPeople(); else if (view === 'saved') renderSaved();
    else if (activeRoom) openChat(); else main.replaceChildren(el('div', 'empty', 'チャットを選択してください'));
  }

  // ---- 会話 ----
  async function openChat() {
    const room = activeRoom, current = () => activeRoom === room && view === 'chats';
    if (!loaded[room.id]) {
      main.replaceChildren(el('div', 'empty', '読み込み中…'));
      try { await loadRoom(room); } catch (e) { if (current()) main.replaceChildren(el('div', 'empty', e.message)); return; }
    }
    if (current()) renderChat();
  }
  // 画像の読み込みで高さが変わっても、狙った位置を保つ。ユーザーが操作したら手放す。
  function keep(fn) { hold = fn; fn(); requestAnimationFrame(() => { if (hold === fn) fn(); }); }
  function renderChat() {
    const room = activeRoom, all = loaded[room.id]; stopPlayback(); hold = null; main.replaceChildren();
    const header = el('header', 'chat-header'), back = button('', () => go('chats'), 'back icon-button'), title = el('div', 'chat-title');
    const range = all.length ? formatDay(day(all[0])) + ' – ' + formatDay(day(all[all.length - 1])) : '';
    back.append(icon('back')); back.setAttribute('aria-label', '一覧に戻る');
    title.append(el('strong', '', room.name), el('small', '', number(all.length) + ' メッセージ' + (range ? ' · ' + range : '')));
    header.append(back, avatar(room.avatar), title, segmented([['チャット', 'messages'], ['写真・動画', 'media']], mode, value => go('chats/' + enc(room.id) + (value === 'media' ? '/media' : ''))));
    main.append(header);
    if (mode === 'media') { pendingJump = null; return renderGallery(room); }

    const toolbar = el('div', 'toolbar'), search = el('input'), count = el('span', 'result-count'), calendar = el('input'), conversation = el('div', 'conversation');
    const latest = button('', () => keep(() => { conversation.scrollTop = conversation.scrollHeight; }), 'to-latest');
    let beforeSearch = null;
    search.type = 'search'; search.placeholder = 'メッセージを検索'; search.setAttribute('aria-label', 'メッセージを検索'); search.value = query;
    search.oninput = () => {
      const was = query.trim(), now = search.value.trim(); if (!was && now) beforeSearch = conversation.scrollTop;
      query = search.value; if (was !== now) renderMessages(now ? null : beforeSearch === null ? 'latest' : {top: beforeSearch});
    };
    count.setAttribute('aria-live', 'polite');
    calendar.type = 'date'; calendar.title = '日付へ移動'; calendar.setAttribute('aria-label', '日付へ移動');
    if (all.length) { calendar.min = day(all[0]); calendar.max = day(all[all.length - 1]); }
    // 日付は絞り込みではなく移動：前後のメッセージはそのまま読める。
    calendar.onchange = () => { if (!calendar.value) return; query = ''; search.value = ''; renderMessages({date: calendar.value}); };
    latest.append(icon('down'), '最新へ'); latest.hidden = true;
    toolbar.append(search, count, calendar); main.append(toolbar, conversation, latest);
    conversation.addEventListener('load', e => { if (e.target.tagName === 'IMG' && hold) hold(); }, true);
    for (const type of ['wheel', 'touchmove', 'keydown', 'pointerdown']) conversation.addEventListener(type, () => { hold = null; }, {passive: true});
    conversation.onscroll = () => { latest.hidden = !!query.trim() || conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 900; };
    const jump = pendingJump; pendingJump = null;
    renderMessages(jump ? {message: jump} : query.trim() ? null : 'latest');
  }
  function messageNode(m, r, {context = false, term = ''} = {}) {
    const outgoing = m.outgoing === true, sender = m.sender || (outgoing ? 'あなた' : r.name);
    const row = el('article', outgoing ? 'message-row outgoing' : 'message-row'), body = el('div', 'message-body'), bubble = el('div', 'bubble'), meta = el('div', 'message-meta');
    row.dataset.message = m.id; row.setAttribute('aria-label', sender + 'のメッセージ');
    if (!outgoing && sender !== r.name) bubble.append(el('div', 'message-sender', sender));
    if (m.question) bubble.append(marked('p', 'question', m.question, term));
    if (m.text) bubble.append(marked('p', '', m.text, term));
    if (m.image) { bubble.classList.add('media'); const photo = button('', () => openMedia(r, m.id), 'photo'); photo.setAttribute('aria-label', '写真を拡大'); photo.append(image(m.image, '', '写真')); bubble.append(photo); }
    if (m.video) { bubble.classList.add('media'); const v = el('video'); v.controls = true; v.playsInline = true; v.preload = 'none'; v.src = localURL(m.video); if (m.poster) v.poster = localURL(m.poster); bubble.append(v); }
    if (!m.text && !m.image && !m.video) bubble.append(el('p', '', m.deleted ? '削除されたメッセージ' : '添付ファイル未保存'));
    body.append(bubble);
    // 検索結果とお気に入りは前後が見えないので、日付と元の会話への入口を付ける。
    if (context) body.append(button(formatDay(day(m)) + ' ' + clock(m) + ' · チャットで表示', () => openMessage(r, m.id), 'context-link'));
    else { const time = el('time', '', clock(m)); time.dateTime = m.date; meta.append(time); }
    meta.append(favorite('message:' + r.id + ':' + m.id));
    if (outgoing) row.append(meta, body); else row.append(avatar(m.senderAvatar === undefined ? r.avatar : m.senderAvatar), body, meta);
    return row;
  }
  // anchor: 'latest' | {message} | {date} | {top} | null（検索結果）
  function renderMessages(anchor) {
    const target = main.querySelector('.conversation'), count = main.querySelector('.result-count'); if (!target) return;
    const room = activeRoom, all = loaded[room.id] || [], term = query.trim(), needle = term.toLowerCase();
    stopPlayback(); hold = null; target.replaceChildren(); count.textContent = '';
    if (term) {
      // The entire room is already local, so search is a plain scan. Newest matches first.
      const hits = all.filter(m => (m.text + ' ' + m.question).toLowerCase().includes(needle)).reverse();
      count.textContent = number(hits.length) + ' 件';
      if (!hits.length) target.append(el('div', 'empty', '「' + term + '」に一致するメッセージはありません'));
      else target.append(...hits.map(m => messageNode(m, room, {context: true, term})));
      target.scrollTop = 0; return;
    }
    if (!all.length) { target.append(el('div', 'empty', 'メッセージはありません')); return; }
    // Render the history once; images remain lazy.
    const fragment = document.createDocumentFragment(); let last = '';
    for (const m of all) {
      if (day(m) !== last) { last = day(m); const divider = el('div', 'date-divider', formatDay(last)); divider.dataset.date = last; fragment.append(divider); }
      fragment.append(messageNode(m, room));
    }
    target.append(fragment);
    if (anchor?.message) {
      const row = [...target.querySelectorAll('.message-row')].find(node => node.dataset.message === anchor.message);
      // scrollIntoView は祖先までまとめて動かすので、会話の中だけを動かす。
      if (row) { keep(() => { target.scrollTop = row.offsetTop - (target.clientHeight - row.offsetHeight) / 2; }); row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 1700); return; }
    }
    if (anchor?.date) {
      const dividers = [...target.querySelectorAll('.date-divider')], divider = dividers.find(node => node.dataset.date >= anchor.date) || dividers[dividers.length - 1];
      // 日付ラベルは sticky で、通り過ぎた後は offsetTop が現在位置を返す。直後のメッセージを基準にする。
      const first = divider.nextElementSibling;
      keep(() => { target.scrollTop = first.offsetTop - divider.offsetHeight - 30; }); return;
    }
    if (anchor?.top !== undefined) { target.scrollTop = anchor.top; return; }
    keep(() => { target.scrollTop = target.scrollHeight; });
  }
  function renderGallery(room) {
    const gallery = el('div', 'gallery'), items = mediaOf(room).reverse(); main.append(gallery);   // 新しい順
    if (!items.length) { gallery.append(el('div', 'empty', '写真・動画はありません')); return; }
    let month = '', grid;
    for (const m of items) {
      if (m.date.slice(0, 7) !== month) { month = m.date.slice(0, 7); grid = el('div', 'thumbs'); gallery.append(el('h3', '', formatMonth(month)), grid); }
      const thumb = button('', () => openMedia(room, m.id, items), 'thumb'); thumb.setAttribute('aria-label', formatDay(day(m)) + (m.video ? ' の動画' : ' の写真'));
      if (m.image || m.poster) thumb.append(image(m.image || m.poster, '', ''));
      if (m.video) thumb.append(el('span', 'badge', '▶ 動画'));
      grid.append(thumb);
    }
  }

  // ---- リプライ・推し・保存 ----
  function viewFrame(title, description = '') {
    stopPlayback(); hold = null; main.replaceChildren();
    const header = el('header', 'view-header'), scroll = el('div', 'view-scroll'); header.append(el('h2', '', title), el('p', '', description)); main.append(header, scroll); return scroll;
  }
  function personSelect(cls = 'mobile-filter') {
    const select = el('select', cls), all = el('option', '', 'すべての推し'); select.setAttribute('aria-label', '推しで絞り込む'); all.value = ''; select.append(all);
    for (const p of archive.people) { const o = el('option', '', p.name); o.value = p.id; select.append(o); }
    select.value = filters[view]; select.onchange = () => selectPerson(select.value); return select;
  }
  function answerCard(a) {
    const card = el('article', 'video-card'), copy = el('div', 'card-copy'), name = person(a.user).name;
    const cover = button('', () => a.video ? videoPlayer(a) : showModal(el('p', '', '動画ファイル未保存')), 'cover'); cover.setAttribute('aria-label', name + 'のリプライを再生');
    if (a.poster) cover.append(image(a.poster, '', ''));
    cover.append(el('span', 'badge', '▶ ' + Math.floor(a.duration / 60) + ':' + String(Math.floor(a.duration % 60)).padStart(2, '0')));
    copy.append(el('strong', '', name), el('p', '', a.question), el('small', '', formatDay(a.date.slice(0, 10))), favorite('answer:' + a.id));
    card.append(cover, copy); return card;
  }
  function renderAnswers() {
    const scroll = viewFrame('リプライ', countFor(filters.answers)), toolbar = el('div', 'toolbar'), search = el('input'), grid = el('div', 'grid');
    const match = item => !filters.answers || item.user === filters.answers;
    const render = () => {
      const needle = answerQuery.trim().toLowerCase(); grid.replaceChildren();
      if (cardsMode) for (const c of archive.cards.filter(c => match(c) && c.text.toLowerCase().includes(needle))) {
        const card = el('article', 'video-card'), copy = el('div', 'card-copy'), answer = archive.answers.find(a => a.card === c.id);
        copy.append(el('strong', '', person(c.user).name), el('p', '', c.text), el('small', '', formatDay(c.date.slice(0, 10))));
        if (answer?.video) copy.append(button('回答を見る', () => videoPlayer(answer), 'pill'));
        card.append(copy); grid.append(card);
      } else grid.append(...archive.answers.filter(a => match(a) && a.question.toLowerCase().includes(needle)).map(answerCard));
      if (!grid.children.length) grid.append(el('p', 'empty', cardsMode ? 'カードはありません' : 'リプライはありません'));
    };
    search.type = 'search'; search.placeholder = '質問を検索'; search.setAttribute('aria-label', '質問を検索'); search.value = answerQuery;
    search.oninput = () => { answerQuery = search.value; render(); };
    toolbar.append(personSelect(), search, segmented([['リプライ', false], ['カード', true]], cardsMode, value => { cardsMode = value; render(); }));
    scroll.append(toolbar, grid); render();
  }
  function renderPeople() {
    const scroll = viewFrame('推し'), toolbar = el('div', 'toolbar people-toolbar'), grid = el('div', 'grid profile-grid'); toolbar.append(personSelect()); scroll.append(toolbar);
    for (const p of archive.people.filter(p => !filters.people || p.id === filters.people)) {
      const card = el('section', 'profile-card'), actions = el('div', 'profile-actions'), room = archive.rooms.find(r => r.user === p.id);
      card.append(p.background ? image(p.background, 'profile-bg', p.name + 'の背景') : el('div', 'profile-bg profile-bg-placeholder'), avatar(p.avatar), el('h3', '', p.name), el('p', '', '@' + (p.unique || '')));
      if (room) actions.append(button('CHATS', () => selectRoom(room), 'pill'));
      actions.append(button('リプライ', () => go('answers/' + enc(p.id)), 'pill')); card.append(actions); grid.append(card);
    }
    scroll.append(grid);
  }
  async function renderSaved() {
    const current = filters.saved, scroll = viewFrame('保存'), toolbar = el('div', 'toolbar people-toolbar'), content = el('div');
    toolbar.append(personSelect()); content.append(el('div', 'empty', '読み込み中…')); scroll.append(toolbar, content);
    try {
      await Promise.all(archive.rooms.map(loadRoom)); if (view !== 'saved' || filters.saved !== current || !scroll.isConnected) return;
      renderSidebar(); content.replaceChildren();
      const grid = el('div', 'grid'); grid.append(...archive.answers.filter(a => (!current || a.user === current) && saved.has('answer:' + a.id)).map(answerCard));
      let count = grid.children.length; if (count) content.append(grid);
      for (const r of archive.rooms.filter(r => !current || r.user === current)) {
        const messages = loaded[r.id].filter(m => saved.has('message:' + r.id + ':' + m.id)); if (!messages.length) continue;
        const group = el('div', 'conversation'); group.append(el('h3', 'group-title', r.name), ...messages.map(m => messageNode(m, r, {context: true})));
        content.append(group); count += messages.length;
      }
      if (!count) content.append(el('div', 'empty', 'お気に入りはまだありません。メッセージやリプライの ☆ を押すと、ここに集まります。'));
    } catch (e) { if (scroll.isConnected) content.replaceChildren(el('div', 'empty', e.message)); }
  }

  // ---- 表示設定とアーカイブ情報 ----
  $('#about').onclick = () => {
    const node = el('section', 'settings'), swatches = el('div', 'swatches'), custom = el('label', 'custom-color'), picker = el('input'), report = el('a', '', 'エクスポートレポート');
    for (const [name, color] of PRESETS) { const b = button('', () => setTheme({accent: color}), 'swatch'); b.style.background = color; b.dataset.color = color; b.title = name; b.setAttribute('aria-label', name); swatches.append(b); }
    picker.type = 'color'; picker.setAttribute('aria-label', 'カスタムカラー'); picker.oninput = () => setTheme({accent: picker.value}); custom.append(picker, 'カスタム'); swatches.append(custom);
    report.href = localURL('导出报告.json'); report.target = '_blank'; report.rel = 'noopener';
    node.append(el('h2', '', '表示設定'), el('h3', '', 'テーマカラー'), swatches, el('h3', '', '外観'),
      segmented([['自動', ''], ['ライト', 'light'], ['ダーク', 'dark']], theme.mode || '', value => setTheme({mode: value})),
      el('p', 'muted', '設定はこのブラウザに保存されます。'), el('h3', '', 'このアーカイブ'),
      el('p', 'muted', number(archive.rooms.length) + ' CHATS · ' + number(archive.rooms.reduce((s, r) => s + r.count, 0)) + ' メッセージ · ' + number(archive.answers.length) + ' リプライ · ' + formatDay(archive.created.slice(0, 10)) + ' に生成'), report);
    showModal(node); syncThemeControls();
  };

  if (!VIEWS.includes(location.hash.slice(1).split('/')[0])) history.replaceState(null, '', '#chats');
  applyRoute();
})();
