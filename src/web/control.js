'use strict';
(() => {
  const $ = s => document.querySelector(s), $$ = s => document.querySelectorAll(s);
  const node = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  const setText = (element, text) => { if (element.textContent !== text) element.textContent = text; };
  const fmt = value => typeof value === 'number' ? value.toLocaleString('zh-CN') : '—';

  const kinds = {export: '更新资源', generate: '生成页面', verify: '资源校验', pack: '导出备份包', unpack: '导入备份包'};
  const states = {starting: '准备中', authenticating: '验证会话', exporting: '读取内容', downloading: '保存媒体', rendering: '生成页面', verifying: '校验媒体', packing: '写入备份包', unpacking: '解压备份包', complete: '完成', partial: '含未完成项', failed: '失败', cancelled: '已停止'};
  const tones = {complete: 'ok', partial: 'warn', failed: 'bad'};
  const pages = {
    export: ['导出任务', '选择保存位置，导出资源并生成浏览页面。'],
    library: ['备份库', '管理已导出的资源和页面。'],
    account: ['账号与设置', '登录 Replive 账号，设置默认保存位置。'],
  };
  const baseTitle = document.title, HISTORY_PREVIEW = 5;

  let state = null, csrf = '', busy = false, initialized = false, serverClosed = false, offline = false, failures = 0;
  let refreshTicket = 0, attempt = '', lastActiveJob = '', tab = 'export', showAllHistory = false, needsLogin = null;
  let lastHistory = '', lastLibrary = '', lastNotices = '', lastAccounts = '';

  // ---- 基础：请求、提示、确认 ----
  async function request(path, options) {
    let response;
    try { response = await fetch(path, options); } catch { throw Error('无法连接控制台服务，它可能已经关闭。'); }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(result.error || '操作失败');
    return result;
  }
  const post = (path, data = {}) => request(path, {method: 'POST', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': csrf}, body: JSON.stringify(data)});

  // 成功提示自动消失；错误保留到用户关闭，避免来不及看。
  function toast(text, tone = 'bad') {
    if (tone === true) tone = 'ok';
    const box = $('#toasts');
    // 模态对话框位于顶层，提示要放进去才不会被遮罩盖住。
    (document.querySelector('dialog[open]') || document.body).append(box);
    for (const old of [...box.children]) if (old.firstChild.textContent === text) old.remove();
    const item = node('div', 'toast ' + tone), close = node('button', '', '×');
    item.setAttribute('role', tone === 'bad' ? 'alert' : 'status');
    close.type = 'button'; close.setAttribute('aria-label', '关闭提示'); close.onclick = () => item.remove();
    item.append(node('span', '', text), close); box.append(item);
    while (box.children.length > 3) box.firstChild.remove();
    if (tone !== 'bad') setTimeout(() => item.remove(), 4500);
  }
  const clearToasts = () => $('#toasts').replaceChildren();
  $$('dialog').forEach(d => d.addEventListener('close', () => document.body.append($('#toasts'))));

  function confirmAction({title, body, label}) {
    const d = $('#confirm-dialog');
    $('#confirm-title').textContent = title; $('#confirm-body').textContent = body; $('#confirm-ok').textContent = label; d.returnValue = '';
    return new Promise(resolve => { d.addEventListener('close', () => resolve(d.returnValue === 'ok'), {once: true}); d.showModal(); });
  }

  function updateControls() {
    const locked = busy || serverClosed || state?.busy || state?.session.busy;
    $$('main button[type=submit], [data-provider], [data-auth], [data-job], [data-lock]').forEach(b => b.disabled = !!locked);
    $('#cancel').disabled = busy || serverClosed;
    $('#shutdown').disabled = busy || serverClosed;
    $('#clear-history').disabled = busy || serverClosed || !state?.history.length;
    $('#unified-clear').disabled = !!locked || !state?.unified?.cached;
  }
  async function action(fn) {
    if (busy || serverClosed) return;
    busy = true; updateControls();
    try { await fn(); } catch (e) { toast(e.message); }
    try { if (!serverClosed) await refresh(); } catch { /* 轮询会继续重试并提示离线 */ }
    busy = false; updateControls();
  }

  // ---- 外观：自动跟随系统，或固定为浅色 / 深色；选择保存在浏览器里 ----
  const THEME_KEY = 'reparchive-console-theme';
  function applyTheme(choice) {
    if (choice === 'light' || choice === 'dark') document.documentElement.dataset.theme = choice; else { choice = ''; delete document.documentElement.dataset.theme; }
    $$('[data-theme-choice]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.themeChoice === choice)));
  }
  $$('[data-theme-choice]').forEach(b => b.onclick = () => {
    const choice = b.dataset.themeChoice;
    try { if (choice) localStorage.setItem(THEME_KEY, choice); else localStorage.removeItem(THEME_KEY); } catch { /* 无法保存时仅本次生效 */ }
    applyTheme(choice);
  });
  applyTheme(document.documentElement.dataset.theme || '');

  // ---- 导航 ----
  function selectTab(name, remember = true) {
    if (serverClosed) return;
    tab = pages[name] ? name : 'export';
    $$('nav button').forEach(b => b.dataset.tab === tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
    $$('.tab').forEach(s => s.classList.toggle('active', s.id === 'tab-' + tab));
    [$('#page-title').textContent, $('#page-description').textContent] = pages[tab];
    if (remember) history.replaceState(null, '', tab === 'export' ? location.pathname : '#' + tab);
    renderNotices();
  }
  $$('nav button').forEach(b => b.onclick = () => selectTab(b.dataset.tab));
  $('#session-badge').onclick = () => selectTab('account');
  window.addEventListener('hashchange', () => selectTab(location.hash.slice(1), false));

  // ---- 格式化 ----
  function when(value) {
    const date = new Date(value); if (!value || Number.isNaN(date.getTime())) return '时间未记录';
    const pad = n => String(n).padStart(2, '0'), now = new Date(), midnight = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const days = Math.round((midnight(now) - midnight(date)) / 864e5), time = pad(date.getHours()) + ':' + pad(date.getMinutes());
    if (days === 0) return '今天 ' + time;
    if (days === 1) return '昨天 ' + time;
    return (date.getFullYear() === now.getFullYear() ? '' : date.getFullYear() + '年') + (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + time;
  }
  function timeNode(value) {
    const time = node('time', '', when(value));
    if (value) { time.dateTime = value; time.title = new Date(value).toLocaleString('zh-CN'); }
    return time;
  }
  function duration(job, running = false) {
    const start = Date.parse(job.started), end = job.finished ? Date.parse(job.finished) : running ? Date.now() : NaN;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '';
    let seconds = Math.floor((end - start) / 1000); if (!seconds) return '不足 1 秒';
    const hours = Math.floor(seconds / 3600); seconds %= 3600; const minutes = Math.floor(seconds / 60); seconds %= 60;
    return (hours ? hours + ' 小时 ' : '') + (minutes ? minutes + ' 分 ' : '') + seconds + ' 秒';
  }
  function size(bytes) {
    if (typeof bytes !== 'number') return '—';
    for (const [unit, scale] of [['GB', 2 ** 30], ['MB', 2 ** 20], ['KB', 2 ** 10]]) if (bytes >= scale) return (bytes / scale).toFixed(bytes >= scale * 100 ? 0 : 1) + ' ' + unit;
    return bytes + ' B';
  }

  // ---- 渲染 ----
  function renderNotices() {
    const items = [];
    if (serverClosed) { /* 已有专门的关闭页面 */ }
    else if (offline) items.push({tone: 'bad', text: '无法连接控制台服务，它可能已经关闭。重新运行启动脚本后，这个页面会自动恢复。'});
    else if (state) {
      if (state.environment?.https === false) items.push({tone: 'bad', text: '本机 Python 无法加载 SSL 模块，登录和导出等联网操作都会失败。请修复 Python 环境（例如装回它依赖的 OpenSSL），然后重新启动控制台。'});
      if (state.session.invalid) items.push({tone: 'warn', text: '登录会话已失效。重新登录后即可继续导出，已有的备份不受影响。', label: tab === 'account' ? '' : '重新登录'});
      else if (!state.session.saved && tab !== 'account') items.push({tone: '', text: '还没有登录 Replive 账号，登录后才能导出。', label: '去登录'});
    }
    const signature = JSON.stringify(items); if (signature === lastNotices) return; lastNotices = signature;
    $('#notices').replaceChildren(...items.map(item => {
      const box = node('div', 'notice ' + item.tone); box.setAttribute('role', 'status'); box.append(node('p', '', item.text));
      if (item.label) { const b = node('button', 'button', item.label); b.type = 'button'; b.onclick = () => selectTab('account'); box.append(b); }
      return box;
    }));
  }

  function renderSession() {
    const s = state.session, name = s.account?.display_name || '';
    setText($('#session-text'), s.invalid ? '会话已失效' : name ? '已登录 · ' + name : s.saved ? '已保存会话' : '尚未登录');
    $('#session-badge .dot').className = 'dot ' + (s.invalid ? 'warn' : s.saved ? 'ok' : '');
    setText($('#identity-name'), name || (s.saved ? '已保存的会话' : '尚未登录'));
    setText($('#identity-initial'), Array.from(name)[0] || '?');
    setText($('#auth-detail'), s.detail);
    $('#identity-actions').hidden = !s.saved;
    // 只在状态变化时调整折叠，避免覆盖用户自己展开或收起的选择。
    const required = !s.saved || !!s.invalid;
    if (required !== needsLogin) {
      needsLogin = required; $('#login-box').open = required; $('#login-box').classList.toggle('required', required);
      $('#login-summary').textContent = '重新登录，或登录另一个账号';
    }
    // 本机保存的其他账号：可以切换，或者只移除它的会话。
    const others = (s.accounts || []).filter(a => !a.active), signature = JSON.stringify(others);
    if (signature === lastAccounts) return; lastAccounts = signature;
    $('#accounts').hidden = !others.length;
    $('#account-list').replaceChildren(...others.map(a => {
      const label = a.display_name || '未命名账号', row = node('div', 'account-row'), use = node('button', 'button', '切换到此账号'), drop = node('button', 'text-button danger', '移除');
      use.type = drop.type = 'button'; use.dataset.lock = drop.dataset.lock = '';
      use.onclick = () => action(async () => { await post('/api/auth/switch', {user_id: a.user_id}); clearSNS(); toast('已切换到 ' + label + '。', true); });
      drop.onclick = async () => {
        if (!await confirmAction({title: `移除“${label}”的会话？`, body: '只删除本机保存的这个账号的登录会话，它的备份文件不受影响。以后需要更新它的备份时再重新登录。', label: '移除'})) return;
        action(async () => { await post('/api/auth/forget', {user_id: a.user_id}); toast('已移除该账号的会话。', true); });
      };
      row.append(node('span', 'avatar', Array.from(label)[0]), node('b', '', label));
      if (a.invalid) row.append(node('span', 'chip warn', '会话已失效'));
      row.append(use, drop); return row;
    }));
    updateControls();
  }

  function renderJob() {
    const running = !!(state?.busy && state.job);
    $('#current-task').hidden = !running;
    if (!running) { document.title = baseTitle; return; }
    const j = state.job, done = j.media_done || 0, total = j.media_total || 0, bar = $('#progress');
    // 文件计数只在保存或校验媒体时有意义；其他阶段的工作量未知，显示为进行中。
    const counting = total > 0 && ['downloading', 'verifying', 'packing', 'unpacking'].includes(j.state);
    const percent = counting ? Math.floor(done / total * 100) : null;
    setText($('#job-kind'), kinds[j.kind] || j.kind);
    setText($('#job-state'), states[j.state] || j.state);
    setText($('#job-detail'), j.detail || '');
    setText($('#job-path'), j.output);
    setText($('#job-account'), j.account ? '账号 ' + j.account : '');
    setText($('#job-count'), counting ? `${fmt(done)} / ${fmt(total)} 个文件（${percent}%）` : j.state === 'exporting' && j.pages ? `已读取 ${j.pages} 页` : '');
    setText($('#job-time'), '已运行 ' + (duration(j, true) || '—'));
    bar.classList.toggle('indeterminate', percent === null);
    bar.firstElementChild.style.width = percent === null ? '' : percent + '%';
    if (percent === null) bar.removeAttribute('aria-valuenow'); else bar.setAttribute('aria-valuenow', percent);
    document.title = (percent === null ? '进行中' : percent + '%') + ' · ' + baseTitle;
  }

  function renderHistory() {
    const signature = JSON.stringify(state.history) + showAllHistory; if (signature === lastHistory) return; lastHistory = signature;
    const list = $('#history'), jobs = [...state.history].reverse();
    list.replaceChildren();
    for (const j of showAllHistory ? jobs : jobs.slice(0, HISTORY_PREVIEW)) {
      const tone = tones[j.state] || '', row = node('div', 'history-row ' + tone), kind = node('div', 'history-kind'), copy = node('div', 'history-copy');
      const facts = [j.account && '账号 ' + j.account, j.summary ? `${fmt(j.summary.messages)} 条消息 · ${fmt(j.summary.mediaFiles)} 个媒体` : '', duration(j) && '耗时 ' + duration(j)].filter(Boolean);
      kind.append(node('b', '', kinds[j.kind] || j.kind), timeNode(j.started));
      copy.append(node('div', 'history-detail', j.detail), node('span', 'history-sub', facts.join(' · ')));
      row.append(kind, copy, node('span', 'chip ' + tone, states[j.state] || j.state)); list.append(row);
    }
    if (!jobs.length) list.append(node('p', 'empty', '还没有任务记录。完成一次导出后，结果会显示在这里。'));
    $('#history-more').hidden = jobs.length <= HISTORY_PREVIEW;
    $('#history-more').textContent = showAllHistory ? '收起' : `显示全部 ${jobs.length} 条`;
  }
  $('#history-more').onclick = () => { showAllHistory = !showAllHistory; renderHistory(); };

  const preview = (id, file = 'index.html') => '/preview/' + id + '/' + encodeURIComponent(file);
  function link(cls, label, href) { const a = node('a', cls, label); a.href = href; a.target = '_blank'; a.rel = 'noopener'; return a; }
  function libraryButton(label, kind, id, cls = 'button') {
    const b = node('button', cls, label); b.type = 'button'; b.dataset.job = kind; b.onclick = () => action(() => startJob({kind, library: id})); return b;
  }
  function renderLibraries() {
    const signature = JSON.stringify(state.libraries); if (signature === lastLibrary) return; lastLibrary = signature;
    const grid = $('#libraries'); grid.replaceChildren();
    for (const lib of state.libraries) {
      const card = node('article', 'panel library-card'), head = node('div', 'library-head'), stats = node('div', 'statistics'), actions = node('div', 'actions'), foot = node('div', 'library-foot');
      head.append(node('h3', '', lib.name));
      const remove = node('button', 'text-button danger', '从备份库移除'); remove.type = 'button'; remove.dataset.lock = '';
      remove.onclick = async () => {
        if (!await confirmAction({title: `移除“${lib.name}”？`, body: '只是不再显示在备份库里，磁盘上的文件会原样保留，以后可以用“添加已有备份”加回来。', label: '移除'})) return;
        action(async () => { await post('/api/libraries/remove', {library: lib.id}); toast('已从备份库移除，文件保留。', true); });
      };
      if (lib.verified) head.append(node('span', 'chip ' + (lib.verified.ok ? 'ok' : 'warn'), lib.verified.ok ? `校验通过 · ${fmt(lib.verified.media_files)} 个媒体` : '校验发现异常'));
      if (lib.summary.missing) head.append(node('span', 'chip warn', `${fmt(lib.summary.missing)} 项附件缺失`));
      for (const [value, label] of [[fmt(lib.summary.rooms), '聊天'], [fmt(lib.summary.messages), '消息'], [fmt(lib.summary.answers), '回答视频'], [size(lib.summary.mediaBytes), '媒体占用']]) {
        const block = node('div'); block.append(node('strong', '', value), node('small', '', label)); stats.append(block);
      }
      if (lib.generated) actions.append(link('button primary', '打开页面 ↗', preview(lib.id)));
      actions.append(libraryButton('更新资源', 'export', lib.id, lib.generated ? 'button' : 'button primary'), libraryButton('校验资源', 'verify', lib.id), libraryButton('生成页面', 'generate', lib.id));
      const pack = node('button', 'button', '导出备份包'); pack.type = 'button'; pack.dataset.lock = ''; pack.title = '打包成一个 zip 文件，可在另一台电脑导入';
      pack.onclick = () => action(() => openFolder('pack', lib)); actions.append(pack);
      if (lib.generated) for (const [file, label] of [['导出报告.json', '导出报告'], ['缺失资源.json', '缺失资源'], ['备份说明.md', '文件说明']]) foot.append(link('text-button', label, preview(lib.id, file)));
      if (lib.verified && !lib.verified.ok) foot.append(link('text-button', '校验报告', preview(lib.id, '校验报告.json')));
      foot.append(remove); card.append(head, node('div', 'library-path', lib.path));
      if (lib.account?.display_name) card.append(node('p', 'library-note', '账号：' + lib.account.display_name));
      card.append(stats, actions, foot); grid.append(card);
    }
    if (!state.libraries.length) grid.append(node('div', 'panel empty', '还没有备份。在“导出任务”里完成一次导出，或者点击“添加已有备份”登记已有的备份文件夹。'));
  }

  // 聚合页面：有两个以上已生成页面的备份时才出现入口；缓存可在设置里清除。
  function renderUnified() {
    const u = state.unified || {}, n = u.summary || {};
    $('#unified-open').hidden = !u.available;
    setText($('#unified-data'), u.cached ? `${fmt(n.backups)} 个备份 · ${fmt(n.messages)} 条消息 · ${size(u.bytes)}` : '暂无缓存');
  }
  $('#unified-clear').onclick = () => action(async () => { await post('/api/unified/clear'); toast('聚合页面缓存已清除，备份不受影响。', true); });

  function outputHint() {
    if (!state) return;
    const value = $('#output').value.trim().replace(/(.)[\\/]+$/, '$1'), known = state.libraries.find(lib => lib.path === value);
    const owner = known?.account, other = owner?.user_id && owner.user_id !== state.session.account?.user_id;
    setText($('#output-hint'), !value ? (state.session.saved ? '' : '登录后会自动填入这个账号的备份文件夹。') : other && state.session.accounts?.some(a => a.user_id === owner.user_id) ? `这个位置是账号“${owner.display_name}”的备份：会使用本机保存的该账号会话更新，只下载新增内容。`
      : other ? `这个位置是账号“${owner.display_name}”的备份。要为当前账号导出，请换一个新的文件夹。`
      : known ? '这个位置已有备份：只下载新增内容，已下载的资源直接复用。' : '将在这个位置保存备份；如果文件夹里已有备份，会在它的基础上更新。');
  }
  $('#output').addEventListener('input', outputHint);

  function renderClosed() {
    $$('.tab').forEach(s => s.classList.remove('active')); $$('nav button').forEach(b => { b.disabled = true; b.removeAttribute('aria-current'); });
    $('#current-task').hidden = true; $('#closed').hidden = false; $('#session-badge').disabled = true;
    $('#page-title').textContent = 'RepArchive'; $('#page-description').textContent = '';
    setText($('#session-text'), '服务已关闭'); $('#session-badge .dot').className = 'dot'; document.title = baseTitle; renderNotices();
  }

  // ---- 任务 ----
  async function startJob(data) {
    if (data.kind === 'export') {
      // 备份属于本机保存的另一个账号时，由那个账号的会话负责更新。
      const s = state.session, target = data.output ? trim(data.output.trim()) : '', lib = state.libraries.find(l => data.library ? l.id === data.library : l.path === target);
      const owner = lib?.account?.user_id, other = owner && owner !== s.account?.user_id ? (s.accounts || []).find(a => a.user_id === owner) : null;
      if (other ? other.invalid : !s.saved || s.invalid) {
        selectTab('account'); toast(other ? `账号“${other.display_name}”的会话已失效，请重新登录该账号。` : s.invalid ? '登录会话已失效，请先重新登录。' : '请先登录。'); return;
      }
    }
    const result = await post('/api/jobs', data);
    ++refreshTicket; state.job = result.job; state.busy = true; lastActiveJob = result.job.id; renderJob(); updateControls();
  }
  $('#export-form').onsubmit = e => { e.preventDefault(); action(() => startJob({kind: 'export', output: $('#output').value})); };
  $('#cancel').onclick = () => action(() => post('/api/jobs/cancel'));
  $('#clear-history').onclick = () => action(async () => { await post('/api/jobs/history/clear'); toast('任务记录已清除。', true); });

  // ---- 账号 ----
  function clearSNS() { attempt = ''; $('#sns-login').hidden = true; $('#sns-callback').value = ''; $('#sns-open').removeAttribute('href'); }
  $$('[data-provider]').forEach(b => b.onclick = () => action(async () => {
    clearSNS(); clearToasts();
    const result = await post('/api/auth/sns-start', {provider: b.dataset.provider}); attempt = result.attempt;
    $('#sns-title').textContent = (result.provider === 'google' ? 'Google' : 'X / Twitter') + ' 登录'; $('#sns-open').href = result.auth_url; $('#sns-login').hidden = false;
    $('#sns-instructions').textContent = result.automatic_callback ? '在系统浏览器完成登录，授权结果会自动返回。' : '此环境需要手动粘贴登录回调地址。';
    $('#sns-login details').open = !result.automatic_callback;
  }));
  $('#sns-system-open').onclick = () => action(() => post('/api/auth/sns-open', {attempt}));
  $('#sns-form').onsubmit = e => { e.preventDefault(); action(async () => { try { await post('/api/auth/sns-finish', {attempt, callback: $('#sns-callback').value}); clearSNS(); toast('登录成功。', true); } finally { $('#sns-callback').value = ''; } }); };
  $('#sns-cancel').onclick = () => action(async () => { await post('/api/auth/sns-cancel'); clearSNS(); });
  $('#sms-form').onsubmit = e => { e.preventDefault(); action(async () => { await post('/api/auth/send', {country: $('#country').value, phone: $('#phone').value}); clearSNS(); toast('验证码已发送，请查看短信。', true); $('#code').focus(); }); };
  $('#login-form').onsubmit = e => { e.preventDefault(); action(async () => { try { await post('/api/auth/login', {code: $('#code').value}); $('#phone').value = ''; clearSNS(); toast('登录成功。', true); } finally { $('#code').value = ''; } }); };
  $('#token-form').onsubmit = e => { e.preventDefault(); action(async () => { try { await post('/api/auth/token', {token: $('#token').value}); clearSNS(); toast('会话已导入。', true); } finally { $('#token').value = ''; } }); };
  const authDone = {check: '会话有效。', preflight: '短信接口可用。'};
  $$('[data-auth]').forEach(b => b.onclick = () => action(async () => { await post('/api/auth/' + b.dataset.auth); clearSNS(); toast(authDone[b.dataset.auth], true); }));
  $('#logout').onclick = async () => {
    if (!await confirmAction({title: '退出登录？', body: '会删除本机保存的 Replive 会话，下次导出前需要重新登录。已导出的文件不受影响。', label: '退出登录'})) return;
    action(async () => { await post('/api/auth/forget'); clearSNS(); toast('已退出登录。', true); });
  };

  // ---- 设置与服务 ----
  $('#settings-form').onsubmit = e => { e.preventDefault(); action(async () => { await post('/api/settings', {output: $('#default-output').value}); await refresh(); $('#default-output').value = state.settings.output; toast('默认保存位置已更新。', true); }); };
  $('#shutdown').onclick = async () => {
    const body = state?.busy ? '正在运行的任务会被停止，已保存的数据会保留，下次可以继续。' : '控制台会停止运行。登录会话和导出文件都会保留。';
    if (!await confirmAction({title: '关闭服务？', body, label: '关闭服务'})) return;
    action(async () => { await post('/api/shutdown'); serverClosed = true; clearToasts(); renderClosed(); });
  };

  // ---- 文件夹选择 ----
  const dialog = $('#folder-dialog'), trim = path => path.replace(/(.)[\\/]+$/, '$1');
  const folderModes = {
    output: {title: '选择保存位置', select: '使用此位置', field: '#output'},
    default: {title: '选择默认保存位置', select: '使用此位置', field: '#default-output', label: '文件夹名称', hint: '各账号的备份会保存在当前文件夹下这个名称的子文件夹里，每个账号再各占一个文件夹。要直接使用当前文件夹，请把名称留空。'},
    import: {title: '添加已有备份', select: '添加此文件夹', plain: true},
    pack: {title: '导出备份包', select: '保存到此文件夹', plain: true, outgoing: '备份包里将不含自己发出的消息及其图片、视频；这个备份本身不受影响。', hint: '会在这个文件夹里生成一个 .zip 备份包，包含这个备份的全部数据和媒体（不含登录会话和已生成的页面）。在另一台电脑的控制台里用“导入备份包”即可还原。'},
    package: {title: '导入备份包', select: '导入此备份包', plain: true, files: true, outgoing: '将不导入备份包里自己发出的消息及其图片、视频；备份包本身不受影响。', hint: '找到备份包（.zip 文件）并点选它。内容会解压到默认保存位置里的新文件夹，并自动生成页面。'},
  };
  let parent = '', current = '', chooseMode = 'output', packTarget = null, chosenFile = '', suggestedOutput = '';
  async function folders(path, fallback = false) {
    const files = !!folderModes[chooseMode].files;
    const v = await request('/api/folders?path=' + encodeURIComponent(path) + (fallback ? '&fallback=1' : '') + (files ? '&files=zip' : ''));
    current = v.path; parent = v.parent; $('#folder-path').value = v.path; $('#folder-up').disabled = v.parent === v.path;
    // 添加已有备份：只有当前文件夹本身是备份时才能添加。
    chosenFile = ''; $('#folder-select').disabled = files || chooseMode === 'import' && !v.backup;
    if (chooseMode === 'import') $('#folder-hint').textContent = v.backup ? '这个文件夹是一个备份，可以添加。' : '进入带有“备份”标记的文件夹，再点击“添加此文件夹”。';
    $('#folder-places').replaceChildren(...(v.places || []).map(place => {
      const b = node('button', '', place.name); b.type = 'button'; b.title = place.path; b.setAttribute('aria-current', String(place.path === v.path));
      b.onclick = () => action(() => folders(place.path)); return b;
    }));
    const list = $('#folder-list'); list.replaceChildren(); list.scrollTop = 0;
    for (const name of v.directories) {
      const b = node('button', '', name); b.type = 'button'; b.onclick = () => action(() => folders(trim(current) + '/' + name));
      if (v.backups?.includes(name)) b.append(node('span', 'chip ok', '备份'));
      list.append(b);
    }
    for (const name of v.files || []) {
      const b = node('button', 'file', name); b.type = 'button'; b.setAttribute('aria-pressed', 'false');
      b.onclick = () => { chosenFile = name; list.querySelectorAll('.file').forEach(x => x.setAttribute('aria-pressed', String(x === b))); $('#folder-select').disabled = false; };
      list.append(b);
    }
    if (!list.children.length) list.append(node('p', 'empty', files ? '这里没有子文件夹，也没有 .zip 备份包。' : '这里没有子文件夹。'));
  }
  async function openFolder(mode, lib = null) {
    chooseMode = mode; packTarget = lib; const m = folderModes[mode], start = trim((m.field && $(m.field).value.trim()) || state.export_default || state.settings.output + '/account');
    $('#folder-title').textContent = mode === 'pack' ? `导出“${lib.name}”的备份包` : m.title; $('#folder-select').textContent = m.select;
    $('#folder-hint').textContent = m.hint || '备份会保存在当前文件夹下这个名称的子文件夹里，不存在时自动创建。要直接使用当前文件夹，请把名称留空。';
    $('#folder-name-field').hidden = !!m.plain;
    // 是否带上自己发出的消息：每次打开都回到默认（带上）。
    $('#folder-outgoing-field').hidden = !m.outgoing; $('#folder-outgoing').checked = true;
    $('#folder-name').value = start.split(/[\\/]/).pop() || 'reparchive-backup'; $('label[for=folder-name]').textContent = m.label || '备份文件夹名称';
    // 只选文件夹的窗口从默认保存位置打开；要填名称的窗口从目标的上一级打开。
    await folders(m.plain ? trim(state.settings.output) : start.replace(/[\\/][^\\/]*$/, '') || '/', true); dialog.showModal();
  }
  $$('[data-browse]').forEach(b => b.onclick = () => action(() => openFolder(b.dataset.browse)));
  $('#import').onclick = () => action(() => openFolder('import'));
  $('#folder-close').onclick = () => dialog.close();
  $('#folder-up').onclick = () => action(() => folders(parent));
  $('#folder-path-form').onsubmit = e => { e.preventDefault(); action(() => folders($('#folder-path').value)); };
  $('#folder-select').onclick = () => action(async () => {
    const name = folderModes[chooseMode].plain ? '' : $('#folder-name').value.trim();
    if (/[\\/]/.test(name) || name === '..' || name === '.') throw Error('请填写单个文件夹名称。');
    const value = name ? trim(current) + '/' + name : current;
    if (chooseMode === 'import') { await post('/api/libraries/import', {path: value}); toast('备份已添加。', true); }
    else if (chooseMode === 'pack') await startJob({kind: 'pack', library: packTarget.id, output: current, outgoing: $('#folder-outgoing').checked});
    else if (chooseMode === 'package') { if (!chosenFile) throw Error('请先点选一个备份包。'); await startJob({kind: 'unpack', package: trim(current) + '/' + chosenFile, outgoing: $('#folder-outgoing').checked}); }
    else { $(folderModes[chooseMode].field).value = value; outputHint(); }
    dialog.close();
  });
  $('#import-package').onclick = () => action(() => openFolder('package'));
  $('#folder-outgoing').onchange = e => { const m = folderModes[chooseMode]; $('#folder-hint').textContent = e.target.checked ? m.hint : m.outgoing; };


  // ---- 状态轮询 ----
  async function refresh() {
    const ticket = ++refreshTicket, snapshot = await request('/api/status'); if (ticket !== refreshTicket) return;
    state = snapshot; csrf = state.csrf; offline = false; failures = 0;
    if (!initialized) { $('#default-output').value = state.settings.output; initialized = true; }
    // 保存位置跟着当前账号走：没有手动改过时，换账号或改默认位置后自动换成新账号的文件夹。
    if (state.export_default !== suggestedOutput) { if (['', suggestedOutput].includes($('#output').value.trim())) $('#output').value = state.export_default; suggestedOutput = state.export_default; }
    renderSession(); renderJob();
    if (state.busy && state.job) lastActiveJob = state.job.id;
    else if (lastActiveJob && state.job?.id === lastActiveJob && state.job.finished) {
      toast(state.job.detail, state.job.state === 'complete' ? 'ok' : state.job.state === 'cancelled' ? 'info' : 'bad'); lastActiveJob = '';
    }
    if (attempt && ['expired', 'failed', 'cancelled', 'complete'].includes(state.session.sns?.state)) { const result = state.session.sns; clearSNS(); toast(result.detail, result.state === 'complete'); }
    renderHistory(); renderLibraries(); renderUnified(); renderNotices(); outputHint(); updateControls();
  }
  function failed() { if (++failures >= 2 && !offline) { offline = true; renderNotices(); } }
  selectTab(location.hash.slice(1), false);
  refresh().catch(() => { failures = 1; failed(); });
  setInterval(() => { if (!serverClosed && !busy) refresh().catch(failed); }, 1500);
})();
