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
  let shownRange = null, found = null;   // 会話に出している範囲と、検索結果の表示状況
  const LOADING_AFTER = 250;   // この時間(ms)で読めなければ「読み込み中」を出す
  const SOON = 8;   // 最新側のこの件数は、開いたときに見えるので待たずに読み込む
  const WINDOW = 120, CHUNK = 80, LIMIT = 360, NEAR = 1500;   // 最初に描く件数、一度に足す件数、保つ上限、端とみなす距離(px)
  let pendingJump = null, hold = null, playingMedia = null, box = null, swipe = null, answerQuery = '', cardsMode = false;

  // ---- 部品 ----
  function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; }
  function button(label, fn, cls = '') { const b = el('button', cls, label); b.type = 'button'; b.onclick = fn; return b; }
  function icon(name) {
    const svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); path.setAttribute('d', ICONS[name]); svg.append(path); return svg;
  }
  const localURL = path => path.split('/').map(encodeURIComponent).join('/');
  // 写真は近づいてから読み込む（lazy）。loading は src より先に指定する：Safari は src を入れた時点で読み込みを始めるので、
  // 順序が逆だと遅延にならず、会話を開いただけで中の写真をすべて取得してしまう。
  // 一度読み込んだ画像と数の少ないアイコンは eager にする。ブラウザが持っている画像はその場で表示され、
  // 画面を切り替えるたびに一瞬空白になったり、高さが後から変わったりしない。
  const seen = new Set();
  document.addEventListener('load', e => { if (e.target.tagName === 'IMG') seen.add(e.target.getAttribute('src')); }, true);
  function image(src, cls, alt = '', eager = false) { const i = el('img', cls), url = localURL(src); i.loading = eager || seen.has(url) ? 'eager' : 'lazy'; i.alt = alt; i.src = url; return i; }
  // アイコンは小さく数も少ないので、復号も待たずにその場で描かせる（decoding=sync）。
  function avatar(src, cls = 'avatar') { if (!src) return el('div', cls); const i = image(src, cls, '', true); i.decoding = 'sync'; return i; }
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

  // ---- 表示設定：色・外観・自分のメッセージの表示はこのブラウザに保存する ----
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

  // ---- 自分が送ったメッセージ：隠すと、会話・検索・写真・保存・件数のすべてから外れる ----
  const hideOutgoing = () => theme.outgoing === 'hide';
  const shown = list => hideOutgoing() ? list.filter(m => m.outgoing !== true) : list;
  const messagesOf = room => shown(loaded[room.id] || []);
  // 一覧の件数と最新メッセージ。隠しているときは読み込んだ会話から数え直す。
  function summary(room) {
    if (!hideOutgoing()) return room;
    if (loaded[room.id]) { const list = messagesOf(room); return {count: list.length, latest: list[list.length - 1] || null}; }
    return {count: room.count, latest: room.latest?.outgoing ? null : room.latest};
  }
  function loadSummaries() { if (hideOutgoing()) Promise.all(archive.rooms.map(loadRoom)).then(renderSidebar, () => {}); }
  function setOutgoing(value) {
    // 会話を読んでいる途中なら、いま見えている相手のメッセージの位置を保つ。
    const target = view === 'chats' && mode === 'messages' && !query.trim() && main.querySelector('.conversation'), place = target && position(target);
    setTheme({outgoing: value});
    if (place) pendingJump = place;
    renderSidebar(); renderView(); loadSummaries();
  }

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
  const mediaOf = room => messagesOf(room).filter(m => m.image || m.video);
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
    if (view === 'people') return number(archive.rooms.filter(r => !uid || r.user === uid).reduce((n, r) => n + summary(r).count, 0)) + ' メッセージ';
    let count = archive.answers.filter(a => (!uid || a.user === uid) && saved.has('answer:' + a.id)).length;
    for (const r of archive.rooms.filter(r => !uid || r.user === uid)) count += messagesOf(r).filter(m => saved.has('message:' + r.id + ':' + m.id)).length;
    return number(count) + ' 件';
  }
  // 行は作り直さず、同じ要素を使い回して中身だけを更新する。アイコンの画像がその場に残るので、
  // 画面を切り替えるたびに描き直されてちらつくことがない。CHATS の行と推しの行も、同じ人なら同じ要素を使う。
  const sideRows = new Map(), sideEmpty = el('p', 'person-empty', '該当する推しはありません');
  const roomsOf = {}; for (const r of archive.rooms) (roomsOf[r.user] ||= []).push(r);
  const sideKey = r => { const p = person(r.user); return roomsOf[r.user].length === 1 && p.name === r.name && p.avatar === r.avatar ? r.user : 'room:' + r.id; };
  function sideRow(key, name, picture) {
    let row = sideRows.get(key);
    if (!row || row.name !== name || row.picture !== picture) {
      const node = button('', () => row.open(), 'room'), copy = el('div', 'room-copy'), small = el('small'), time = el('time');
      copy.append(el('strong', '', name), small); node.append(avatar(picture), copy, time);
      row = {name, picture, node, small, time}; sideRows.set(key, row);
    }
    return row;
  }
  // 推しの並びは CHATS と同じ順にする。同じ人が同じ位置に残り、行を動かさずに済む。
  const roomOrder = new Map(); archive.rooms.forEach((r, i) => { if (!roomOrder.has(r.user)) roomOrder.set(r.user, i); });
  const sidePeople = [...archive.people].sort((a, b) => (roomOrder.get(a.id) ?? Infinity) - (roomOrder.get(b.id) ?? Infinity));
  let sideAll = null;
  function renderSidebar() {
    $('#side-title').textContent = {chats: 'CHATS', answers: 'リプライ', people: '推し', saved: '保存'}[view];
    const target = $('#room-list'), filter = $('#room-search').value.toLowerCase(), list = [];
    const mark = (node, active) => { node.classList.toggle('active', active); node.setAttribute('aria-pressed', String(active)); list.push(node); };
    const show = (row, active, open, text, time = '') => { row.open = open; if (row.small.textContent !== text) row.small.textContent = text; if (row.time.textContent !== time) row.time.textContent = time; row.time.hidden = !time; mark(row.node, active); };
    if (view === 'chats') {
      for (const r of archive.rooms.filter(r => r.name.toLowerCase().includes(filter))) {
        const latest = summary(r).latest;
        show(sideRow(sideKey(r), r.name, r.avatar), r.id === activeRoom?.id, () => selectRoom(r),
          latest?.text || (latest?.image ? '写真' : latest?.video ? '動画' : 'メッセージ'), latest?.date.slice(5, 10).replace('-', '/') || '');
      }
    } else {
      if (!sideAll) {
        const node = button('', () => selectPerson(''), 'room all-people'), icon_ = el('div', 'avatar'), count = el('span', 'count');
        icon_.append(icon('people')); node.append(icon_, el('strong', '', 'すべての推し'), count); sideAll = {node, count};
      }
      sideAll.count.textContent = countFor(''); mark(sideAll.node, !filters[view]);
      for (const p of sidePeople.filter(p => p.name.toLowerCase().includes(filter))) show(sideRow(p.id, p.name, p.avatar), p.id === filters[view], () => selectPerson(p.id), countFor(p.id));
    }
    if (!list.some(node => !node.classList.contains('all-people'))) list.push(sideEmpty);
    // 並びが変わったところだけを動かす。
    list.forEach((node, i) => { if (target.children[i] !== node) target.insertBefore(node, target.children[i] || null); });
    while (target.children.length > list.length) target.lastElementChild.remove();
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
      // たいていすぐ読めるので、「読み込み中」は少し待ってから出す。切り替えのたびに一瞬だけ出て、ちらつくのを避ける。
      const waiting = setTimeout(() => { if (current()) main.replaceChildren(el('div', 'empty', '読み込み中…')); }, LOADING_AFTER);
      try { await loadRoom(room); } catch (e) { if (current()) main.replaceChildren(el('div', 'empty', e.message)); return; } finally { clearTimeout(waiting); }
    }
    if (current()) renderChat();
  }
  // 画像の読み込みで高さが変わっても、狙った位置を保つ。ユーザーが操作したら手放す。
  function keep(fn) { hold = fn; fn(); requestAnimationFrame(() => { if (hold === fn) fn(); }); }
  // いま見えている位置：先頭に見えている相手のメッセージと、そのずれ。描き直しても同じ場所に戻れる。
  function position(target) {
    const row = [...target.querySelectorAll('.message-row:not(.outgoing)')].find(node => node.offsetTop + node.offsetHeight > target.scrollTop);
    return row ? {message: row.dataset.message, offset: row.offsetTop - target.scrollTop} : null;
  }
  // 上にある行の高さが変わったら（写真の読み込みなど）、その分だけ送って見ている場所を保つ。
  // ブラウザ任せ（overflow-anchor）は Safari で効かない場面があるので CSS で切り、どのブラウザでも同じ方法で行う。
  const heights = new WeakMap();
  const anchoring = !window.ResizeObserver ? null : new ResizeObserver(entries => {
    const target = main.querySelector('.conversation'); let shift = 0;
    for (const entry of entries) {
      const height = entry.contentRect.height, before = heights.get(entry.target); heights.set(entry.target, height);
      if (target && before !== undefined && entry.target.isConnected && entry.target.offsetTop < target.scrollTop) shift += height - before;
    }
    // 最新や指定の場所に合わせている間は、その合わせ直しを描画の前に行う。
    if (hold) hold(); else if (shift) target.scrollTop += shift;
  });
  function resetConversation() { stopPlayback(); hold = null; shownRange = null; found = null; anchoring?.disconnect(); galleryWatch?.disconnect(); galleryWatch = null; }
  function renderChat() {
    const room = activeRoom, all = messagesOf(room); resetConversation(); main.replaceChildren();
    const header = el('header', 'chat-header'), back = button('', () => go('chats'), 'back icon-button'), title = el('div', 'chat-title');
    const range = all.length ? formatDay(day(all[0])) + ' – ' + formatDay(day(all[all.length - 1])) : '';
    back.append(icon('back')); back.setAttribute('aria-label', '一覧に戻る');
    title.append(el('strong', '', room.name), el('small', '', number(all.length) + ' メッセージ' + (range ? ' · ' + range : '')));
    header.append(back, avatar(room.avatar), title, segmented([['チャット', 'messages'], ['写真・動画', 'media']], mode, value => go('chats/' + enc(room.id) + (value === 'media' ? '/media' : ''))));
    main.append(header);
    if (mode === 'media') { pendingJump = null; return renderGallery(room); }

    const toolbar = el('div', 'toolbar'), search = el('input'), count = el('span', 'result-count'), calendar = el('input'), conversation = el('div', 'conversation');
    // 最新まで出ていればそこへ送るだけ。途中を見ているときは最新の部分を描き直す。
    const latest = button('', () => shownRange && shownRange.end < shownRange.all.length ? renderMessages('latest') : keep(() => { conversation.scrollTop = conversation.scrollHeight; }), 'to-latest');
    let beforeSearch = null;
    search.type = 'search'; search.placeholder = 'メッセージを検索'; search.setAttribute('aria-label', 'メッセージを検索'); search.value = query;
    search.oninput = () => {
      const was = query.trim(), now = search.value.trim(); if (!was && now) beforeSearch = position(conversation);
      query = search.value; if (was !== now) renderMessages(now ? null : beforeSearch || 'latest');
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
    conversation.onscroll = () => {
      const below = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight;
      // 端に近づいたら続きを足す。
      if (below < NEAR) found ? moreHits(conversation) : extend(conversation, false);
      if (conversation.scrollTop < NEAR) extend(conversation, true);
      latest.hidden = !!query.trim() || !shownRange || shownRange.end === shownRange.all.length && below < 900;
    };
    const jump = pendingJump; pendingJump = null;
    renderMessages(jump ? (typeof jump === 'string' ? {message: jump} : jump) : query.trim() ? null : 'latest');
  }
  // 大きさが分かっている写真と動画は、読み込む前から表示時の大きさで場所を取っておく（viewer.css の .sized）。
  // 後から出てきても前後のメッセージを押しのけない。
  function sized(node, size, limit) {
    if (!(size?.[0] > 0 && size[1] > 0)) return node;
    node.classList.add('sized'); node.style.setProperty('--ratio', size[0] / size[1]);
    if (limit) node.style.setProperty('--natural', size[0] + 'px');   // 写真は元の大きさより大きくしない
    return node;
  }
  function messageNode(m, r, {context = false, term = '', eager = false} = {}) {
    const outgoing = m.outgoing === true, sender = m.sender || (outgoing ? 'あなた' : r.name);
    const row = el('article', outgoing ? 'message-row outgoing' : 'message-row'), body = el('div', 'message-body'), bubble = el('div', 'bubble'), meta = el('div', 'message-meta');
    row.dataset.message = m.id; row.setAttribute('aria-label', sender + 'のメッセージ');
    if (!outgoing && sender !== r.name) bubble.append(el('div', 'message-sender', sender));
    if (m.question) bubble.append(marked('p', 'question', m.question, term));
    if (m.text) bubble.append(marked('p', '', m.text, term));
    if (m.image) { bubble.classList.add('media'); const photo = button('', () => openMedia(r, m.id), 'photo'); photo.setAttribute('aria-label', '写真を拡大'); photo.append(sized(image(m.image, '', '写真', eager), m.imageSize, true)); bubble.append(photo); }
    if (m.video) { bubble.classList.add('media'); const v = el('video'); v.controls = true; v.playsInline = true; v.preload = 'none'; v.src = localURL(m.video); if (m.poster) v.poster = localURL(m.poster); bubble.append(sized(v, m.posterSize)); }
    if (!m.text && !m.image && !m.video) bubble.append(el('p', '', m.deleted ? '削除されたメッセージ' : '添付ファイル未保存'));
    body.append(bubble);
    // 検索結果とお気に入りは前後が見えないので、日付と元の会話への入口を付ける。
    if (context) body.append(button(formatDay(day(m)) + ' ' + clock(m) + ' · チャットで表示', () => openMessage(r, m.id), 'context-link'));
    else { const time = el('time', '', clock(m)); time.dateTime = m.date; meta.append(time); }
    meta.append(favorite('message:' + r.id + ':' + m.id));
    if (outgoing) row.append(meta, body); else row.append(avatar(m.senderAvatar === undefined ? r.avatar : m.senderAvatar), body, meta);
    return row;
  }
  // ---- 会話は一度に全部は描かない：見ている場所の前後だけを出し、端に近づいたら足して、遠い側は外す ----
  // 数千件の会話でも開くのが速く、ブラウザが抱える行と写真の数も一定に収まる。
  function divider(date) { const node = el('div', 'date-divider', formatDay(date)); node.dataset.date = date; return node; }
  // all[from..to) の行。日付が変わるところ（と、頼まれれば先頭）に日付ラベルを入れる。
  function rows(room, all, from, to, top) {
    const fragment = document.createDocumentFragment();
    for (let i = from; i < to; i++) {
      if (i === from ? top || !i || day(all[i]) !== day(all[i - 1]) : day(all[i]) !== day(all[i - 1])) fragment.append(divider(day(all[i])));
      const row = messageNode(all[i], room, {eager: i >= all.length - SOON}); row.dataset.index = i; anchoring?.observe(row); fragment.append(row);
    }
    return fragment;
  }
  function extend(target, up) {
    const range = shownRange; if (!range) return;
    const {room, all} = range, top = target.scrollTop, before = target.scrollHeight;
    if (up) {
      if (!range.start) return;
      const from = Math.max(0, range.start - CHUNK), first = target.firstElementChild;
      // 同じ日の続きを上に足すなら、いまの先頭の日付ラベルは途中に残さない。
      if (day(all[range.start]) === day(all[range.start - 1]) && first?.classList.contains('date-divider')) first.remove();
      target.prepend(rows(room, all, from, range.start, true)); range.start = from;
      target.scrollTop = top + target.scrollHeight - before;   // 上に増えた分だけ送り、見ている場所を保つ
      // 遠くなった下側を外す。見ている場所より下なので位置は変わらない。
      for (let last; range.end - range.start > LIMIT && (last = target.lastElementChild); last.remove()) {
        if (!last.classList.contains('date-divider')) { anchoring?.unobserve(last); range.end = Number(last.dataset.index); }
      }
      while (target.lastElementChild?.classList.contains('date-divider')) target.lastElementChild.remove();
    } else {
      if (range.end === all.length) return;
      const to = Math.min(all.length, range.end + CHUNK);
      target.append(rows(room, all, range.end, to, false)); range.end = to;
      if (range.end - range.start > LIMIT) {
        // 遠くなった上側を外し、新しい先頭に日付ラベルを付け直して、減った分だけ戻す。
        const start = range.end - LIMIT, grown = target.scrollHeight;
        for (let first; (first = target.firstElementChild) && !(Number(first.dataset.index) >= start); first.remove()) anchoring?.unobserve(first);
        target.prepend(divider(day(all[start]))); range.start = start;
        target.scrollTop = top + target.scrollHeight - grown;
      }
    }
  }
  // anchor: 'latest' | {message} | {message, offset}（位置を保つ） | {date} | null（検索結果）
  function renderMessages(anchor) {
    const target = main.querySelector('.conversation'), count = main.querySelector('.result-count'); if (!target) return;
    const room = activeRoom, all = messagesOf(room), term = query.trim(), needle = term.toLowerCase();
    resetConversation(); target.replaceChildren(); count.textContent = '';
    if (term) {
      // The entire room is already local, so search is a plain scan. Newest matches first.
      const hits = all.filter(m => (m.text + ' ' + m.question).toLowerCase().includes(needle)).reverse();
      count.textContent = number(hits.length) + ' 件';
      if (!hits.length) target.append(el('div', 'empty', '「' + term + '」に一致するメッセージはありません'));
      else { found = {room, term, hits, shown: 0}; moreHits(target); }
      target.scrollTop = 0; return;
    }
    if (!all.length) { target.append(el('div', 'empty', 'メッセージはありません')); return; }
    // 中心にするメッセージを決め、その前後だけを描く。
    let center = all.length - 1;
    if (anchor?.message) { const at = all.findIndex(m => m.id === anchor.message); if (at < 0) anchor = 'latest'; else center = at; }
    else if (anchor?.date) { const at = all.findIndex(m => day(m) >= anchor.date), date = day(all[at < 0 ? all.length - 1 : at]); center = all.findIndex(m => day(m) === date); }
    const end = Math.min(all.length, Math.max(center + WINDOW / 2, WINDOW)), start = Math.max(0, end - WINDOW);
    shownRange = {room, all, start, end};
    target.append(rows(room, all, start, end, true));
    const row = anchor?.message || anchor?.date ? target.querySelector('.message-row[data-index="' + center + '"]') : null;
    if (anchor?.message && anchor.offset !== undefined) { keep(() => { target.scrollTop = row.offsetTop - anchor.offset; }); return; }
    // scrollIntoView は祖先までまとめて動かすので、会話の中だけを動かす。
    if (anchor?.message) { keep(() => { target.scrollTop = row.offsetTop - (target.clientHeight - row.offsetHeight) / 2; }); row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 1700); return; }
    if (anchor?.date) {
      // 日付ラベルは sticky で、通り過ぎた後は offsetTop が現在位置を返す。直後のメッセージを基準にする。
      const label = row.previousElementSibling;
      keep(() => { target.scrollTop = row.offsetTop - label.offsetHeight - 30; }); return;
    }
    keep(() => { target.scrollTop = target.scrollHeight; });
  }
  function moreHits(target) {
    if (!found || found.shown >= found.hits.length) return;
    const next = found.hits.slice(found.shown, found.shown + CHUNK); found.shown += next.length;
    target.append(...next.map(m => { const row = messageNode(m, found.room, {context: true, term: found.term}); anchoring?.observe(row); return row; }));
  }
  // ---- 写真・動画の一覧 ----
  // 元の写真は大きい（数 MB・千万画素級）。そのまま小さな枠に並べると、枠の数だけ原寸で復号することになり重い。
  // そこで小さな画像を一度だけ作って並べ、作ったものはこのブラウザに保存して次回から使う。元の写真を読むのは拡大したときだけ。
  // 作る処理は画面とは別のスレッド（Worker）で行う。同じことを画面側で行うと、Safari では一枚ごとに画面が止まる。
  // Worker から写真を読めない環境（file:// で開いたページや古いブラウザ）では作らず、元の写真をそのまま遅延読み込みで並べる。
  // どちらの場合も、一覧はスクロールに合わせて少しずつ足していく。
  const THUMB = 360, PAGE = 60, MAKERS = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));   // 小さな画像の幅(px)、一度に足す枠の数、同時に作る数
  const MAKER = `onmessage = async event => {
    const {url, width} = event.data;
    try {
      if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') return postMessage({error: 'unsupported'});
      let response; try { response = await fetch(url); } catch { return postMessage({error: 'unsupported'}); }
      if (!response.ok) return postMessage({error: 'image'});
      const picture = await createImageBitmap(await response.blob(), {resizeWidth: width, resizeQuality: 'high'});
      const canvas = new OffscreenCanvas(picture.width, picture.height); canvas.getContext('2d').drawImage(picture, 0, 0); picture.close();
      const blob = await canvas.convertToBlob({type: 'image/jpeg', quality: .82}), data = await blob.arrayBuffer();
      postMessage({type: blob.type, data}, [data]);
    } catch { postMessage({error: 'image'}); }
  };`;
  const thumbStore = (() => {
    let opened;
    try {
      opened = new Promise((resolve, reject) => {
        const request = indexedDB.open('reparchive-thumbnails', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('thumbnails');
        request.onsuccess = () => resolve(request.result); request.onerror = request.onblocked = () => reject(request.error);
      });
    } catch (e) { opened = Promise.reject(e); }
    // 保存できない環境（プライベートブラウズなど）では、その場かぎりで作って使う。
    const run = (mode, action) => opened.then(db => new Promise((resolve, reject) => {
      const request = action(db.transaction('thumbnails', mode).objectStore('thumbnails'));
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    })).catch(() => undefined);
    return {get: key => run('readonly', store => store.get(key)), put: (key, value) => run('readwrite', store => store.put(value, key))};
  })();
  const original = src => new URL(localURL(src), location.href).href, thumbKey = src => 'v1:' + THUMB + ':' + original(src);
  const thumbReady = new Map(), thumbJobs = new Map(), makeQueue = [];
  let makers = null, idleMakers = [], thumbsOff = false, galleryWatch = null;
  function pump() {
    if (!makers) {
      try {
        const source = URL.createObjectURL(new Blob([MAKER], {type: 'text/javascript'}));
        makers = Array.from({length: MAKERS}, () => { const maker = new Worker(source); maker.onmessage = e => finish(maker, e.data); maker.onerror = () => finish(maker, {error: 'unsupported'}); return maker; });
      } catch { makers = []; thumbsOff = true; }
      idleMakers = [...makers];
    }
    while (makeQueue.length && (thumbsOff || idleMakers.length)) {
      const job = makeQueue.pop();   // 後から頼まれたもの（いま見えているもの）を先に作る
      if (thumbsOff) job.reject(new Error('unsupported'));
      else if (!job.wanted()) job.reject(Object.assign(new Error('skipped'), {skipped: true}));   // もう近くにない枠の分は作らない
      else { const maker = idleMakers.pop(); maker.job = job; maker.postMessage({url: job.url, width: THUMB}); }
    }
  }
  function finish(maker, message) {
    const job = maker.job; maker.job = null; idleMakers.push(maker);
    if (message.error === 'unsupported') thumbsOff = true;
    if (job) message.error ? job.reject(new Error(message.error)) : job.resolve(message);
    pump();
  }
  function thumbnail(src, wanted) {
    const key = thumbKey(src);
    if (!thumbJobs.has(key)) thumbJobs.set(key, (async () => {
      let made = await thumbStore.get(key);
      if (!made) { made = await new Promise((resolve, reject) => { makeQueue.push({url: original(src), wanted, resolve, reject}); pump(); }); thumbStore.put(key, made); }
      const result = URL.createObjectURL(new Blob([made.data], {type: made.type}));
      thumbReady.set(key, result); return result;
    })().catch(e => { thumbJobs.delete(key); throw e; }));
    return thumbJobs.get(key);
  }
  function showThumb(tile, url) { const node = el('img'); node.decoding = 'sync'; node.alt = ''; node.src = url; tile.prepend(node); }
  function renderGallery(room) {
    const gallery = el('div', 'gallery'), items = mediaOf(room).reverse(); main.append(gallery);   // 新しい順
    if (!items.length) { gallery.append(el('div', 'empty', '写真・動画はありません')); return; }
    const waiting = new Map();   // まだ絵のない枠 → 元の写真
    const settle = (tile, fill) => { if (waiting.has(tile)) { const src = waiting.get(tile); waiting.delete(tile); watch.unobserve(tile); fill(src); } };
    const request = tile => thumbnail(waiting.get(tile), () => tile.near && tile.isConnected).then(
      url => settle(tile, () => showThumb(tile, url)),
      e => {
        if (!e.skipped) settle(tile, src => tile.prepend(image(src, '', '')));   // 作れなかったら元の写真をそのまま使う
        else if (tile.near && tile.isConnected && waiting.has(tile)) request(tile);
      });
    // 近づいた枠から作る。
    const watch = galleryWatch = new IntersectionObserver(entries => {
      for (const entry of entries) { entry.target.near = entry.isIntersecting; if (entry.isIntersecting && waiting.has(entry.target)) request(entry.target); }
    }, {root: gallery, rootMargin: '600px 0px'});
    let shown = 0, month = '', grid;
    const more = () => {
      for (const m of items.slice(shown, shown + PAGE)) {
        if (m.date.slice(0, 7) !== month) { month = m.date.slice(0, 7); grid = el('div', 'thumbs'); gallery.append(el('h3', '', formatMonth(month)), grid); }
        const tile = button('', () => openMedia(room, m.id, items), 'thumb'); tile.setAttribute('aria-label', formatDay(day(m)) + (m.video ? ' の動画' : ' の写真'));
        // 動画の表紙はもともと小さいのでそのまま使う。写真は小さな画像に置き換える。
        if (!m.image) { if (m.poster) tile.append(image(m.poster, '', '')); }
        else if (thumbsOff) tile.append(image(m.image, '', ''));
        else if (thumbReady.has(thumbKey(m.image))) showThumb(tile, thumbReady.get(thumbKey(m.image)));
        else { waiting.set(tile, m.image); watch.observe(tile); }
        if (m.video) tile.append(el('span', 'badge', '▶ 動画'));
        grid.append(tile);
      }
      shown = Math.min(items.length, shown + PAGE);
    };
    gallery.onscroll = () => { if (shown < items.length && gallery.scrollHeight - gallery.scrollTop - gallery.clientHeight < NEAR) more(); };
    more();
  }

  // ---- リプライ・推し・保存 ----
  function viewFrame(title, description = '') {
    resetConversation(); main.replaceChildren();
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
    toolbar.append(personSelect()); scroll.append(toolbar, content);
    const waiting = setTimeout(() => content.replaceChildren(el('div', 'empty', '読み込み中…')), LOADING_AFTER);
    try {
      await Promise.all(archive.rooms.map(loadRoom)).finally(() => clearTimeout(waiting)); if (view !== 'saved' || filters.saved !== current || !scroll.isConnected) return;
      renderSidebar(); content.replaceChildren();
      const grid = el('div', 'grid'); grid.append(...archive.answers.filter(a => (!current || a.user === current) && saved.has('answer:' + a.id)).map(answerCard));
      let count = grid.children.length; if (count) content.append(grid);
      for (const r of archive.rooms.filter(r => !current || r.user === current)) {
        const messages = messagesOf(r).filter(m => saved.has('message:' + r.id + ':' + m.id)); if (!messages.length) continue;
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
      el('h3', '', '自分が送ったメッセージ'), segmented([['表示', ''], ['非表示', 'hide']], hideOutgoing() ? 'hide' : '', setOutgoing),
      el('p', 'muted', '設定はこのブラウザに保存されます。'), el('h3', '', 'このアーカイブ'),
      el('p', 'muted', number(archive.rooms.length) + ' CHATS · ' + number(archive.rooms.reduce((s, r) => s + r.count, 0)) + ' メッセージ · ' + number(archive.answers.length) + ' リプライ · ' + formatDay(archive.created.slice(0, 10)) + ' に生成'), report);
    showModal(node); syncThemeControls();
  };

  if (!VIEWS.includes(location.hash.slice(1).split('/')[0])) history.replaceState(null, '', '#chats');
  applyRoute(); loadSummaries();
})();
