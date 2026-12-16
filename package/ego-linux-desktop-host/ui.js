const el = id => document.getElementById(id);

const copy = {
  zh: {
    spaces: '任务空间',
    overviewBtn: '总览',
    agent: 'Agent 控制中',
    human: '你正在控制',
    pending: '等待交还确认',
    take: '接管',
    release: '交还智能体',
    takeSpace: '接管任务空间',
    releaseSpace: '交还任务空间',
    desktopHint: '桌面仍由你控制；请在桌面面板确认交还',
    permHint: '请先处理权限请求',
    welcome: '独立任务空间，与智能体并肩浏览。',
    searchPlaceholder: '搜索或输入网址',
    welcomePlaceholder: '搜索或输入网址开始浏览…',
    findPlaceholder: '在页面中查找…',
    wc1Title: '独立任务空间',
    wc1Desc: '每个空间拥有独立持久存储与标签页，互不干扰。',
    wc2Title: '随时平滑接管',
    wc2Desc: '可随时接管页面处理登录或确认，完成后一键交还。',
    wc3Title: '快捷键高效操作',
    wc3Desc: 'Ctrl+L 地址栏 · Ctrl+T 新标签 · Ctrl+F 查找 · Ctrl+Shift+O 总览',
    helpMeta: 'ego-browser SDK 2.3.0 兼容宿主 · 独立 Linux 桌面实现',
    newSpace: '新空间',
    newTab: '新标签页',
    tls: '证书校验失败，请检查网站或系统信任链（未绕过校验）。',
    failed: '页面加载失败，请检查网址或网络连接。',
    retry: '重试',
    rename: '重命名空间',
    deleteSpace: '关闭空间',
    agentActivity: 'Agent 正在执行',
    downloadDone: '下载完成',
    downloadCanceled: '已取消',
    overviewTitle: '任务空间',
    overviewHelp: '点击任意卡片进入对应空间，保留当前页面与执行状态。',
    overviewNew: '新建空间',
    overviewBack: '返回浏览',
    running: '运行中',
    idle: '等待中',
    manual: '手动浏览',
    awaiting: '等待你操作',
    completed: '已完成',
    paused: '已暂停',
    tabs: '个标签',
    previewEmpty: '空白标签页',
  },
  en: {
    spaces: 'Spaces',
    overviewBtn: 'Spaces',
    agent: 'Agent active',
    human: 'You are in control',
    pending: 'Awaiting handback',
    take: 'Take over',
    release: 'Return to agent',
    takeSpace: 'Take over space',
    releaseSpace: 'Return space',
    desktopHint: 'You still control the desktop; confirm handback in the desktop panel',
    permHint: 'Resolve the permission request first',
    welcome: 'Isolated spaces for parallel human & agent browsing.',
    searchPlaceholder: 'Search or enter website name',
    welcomePlaceholder: 'Search or enter URL to start browsing…',
    findPlaceholder: 'Find in page…',
    wc1Title: 'Isolated Spaces',
    wc1Desc: 'Each space keeps its own persistent cookies, storage, and tabs.',
    wc2Title: 'Seamless Handoff',
    wc2Desc: 'Take control anytime for sign-ins or checks, then hand right back.',
    wc3Title: 'Keyboard First',
    wc3Desc: 'Ctrl+L Address · Ctrl+T New Tab · Ctrl+F Find · Ctrl+Shift+O Spaces',
    helpMeta: 'ego-browser SDK 2.3.0 compatible host · Independent Linux implementation',
    newSpace: 'New Space',
    newTab: 'New Tab',
    tls: 'Certificate verification failed. Check the site or trust store; verification stays enabled.',
    failed: 'Page failed to load. Check the address or network connection.',
    retry: 'Retry',
    rename: 'Rename space',
    deleteSpace: 'Close space',
    agentActivity: 'Agent activity',
    downloadDone: 'Completed',
    downloadCanceled: 'Canceled',
    overviewTitle: 'Spaces',
    overviewHelp: 'Select any space to resume its tabs and live state.',
    overviewNew: 'New Space',
    overviewBack: 'Back to page',
    running: 'Running',
    idle: 'Idle',
    manual: 'Manual',
    awaiting: 'Waiting for you',
    completed: 'Completed',
    paused: 'Paused',
    tabs: 'tabs',
    previewEmpty: 'Blank tab',
  },
};

let language = localStorage.getItem('ego-linux-language') || (navigator.language.startsWith('zh') ? 'zh' : 'en');
let current;
let editingSpaceId = null;
const cards = new Map();

const t = key => (copy[language] ?? copy.en)[key] ?? key;
const setHidden = (node, value) => { if (node) node.toggleAttribute('hidden', Boolean(value)); };
const displayTitle = (title, url) => {
  if (title && title !== 'about:blank') return title;
  if (url && url !== 'about:blank') return hostOf(url);
  return t('newTab');
};

function activity(space, state) {
  if (!space) return 'idle';
  if (state.permissionPending || space.permissionReason) return 'paused';
  if (state.desktopHuman) return state.desktopControlHeld && space.id === state.activeSpaceId ? 'human' : 'paused';
  if (space.running) return 'running';
  if (space.taskStatus === 'awaiting_user') return 'awaiting';
  if (space.taskStatus === 'completed') return 'completed';
  if (space.ownership === 'user') return 'manual';
  return 'idle';
}

function hostOf(url) {
  if (!url || url === 'about:blank') return 'ego lite';
  try { return new URL(url).host || url; } catch { return url; }
}

function formatBytes(bytes) {
  if (!bytes || bytes < 0) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function svgIcon(pathMarkup, viewBox = '0 0 16 16') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('fill', 'none');
  svg.innerHTML = pathMarkup;
  return svg;
}

const ICONS = {
  globe: '<circle cx="8" cy="8" r="5.6" stroke="currentColor" stroke-width="1.3"/><path d="M2.6 8h10.8M8 2.4c1.6 1.6 2.3 3.5 2.3 5.6S9.6 12 8 13.6C6.4 12 5.7 10.1 5.7 8S6.4 4 8 2.4Z" stroke="currentColor" stroke-width="1.15"/>',
  close: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="currentColor" stroke-width="1.55" stroke-linecap="round"/>',
  edit: '<path d="M11.2 2.8l2 2-7.6 7.6H3.6v-2l7.6-7.6Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/>',
  plus: '<path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  browser: '<rect x="2" y="3" width="12" height="10" rx="2" stroke="currentColor" stroke-width="1.3"/><path d="M2 6h12" stroke="currentColor" stroke-width="1.2"/>',
};

async function act(action, value) {
  try {
    await window.egoDesktop.act(action, value);
  } catch (error) {
    el('notice').hidden = false;
    el('notice-text').textContent = String(error.message).slice(0, 200);
  }
}

function renderSpacesSidebar(state) {
  const container = el('spaces');
  container.replaceChildren();
  for (const item of state.spaces) {
    const key = activity(item, state);
    const row = document.createElement('div');
    row.className = 'space-row' + (item.id === state.activeSpaceId ? ' active' : '');
    row.setAttribute('role', 'listitem');
    row.onclick = () => {
      if (editingSpaceId === item.id) return;
      void act('select-space', item.id);
    };

    const dot = document.createElement('span');
    dot.className = 'space-dot ' + key;

    const meta = document.createElement('div');
    meta.className = 'space-meta';

    if (editingSpaceId === item.id) {
      const input = document.createElement('input');
      input.className = 'space-rename-input';
      input.value = item.name;
      input.maxLength = 160;
      const commit = () => {
        const next = input.value.trim();
        editingSpaceId = null;
        if (next && next !== item.name) void act('rename-space', { id: item.id, name: next });
        else if (current) render(current);
      };
      input.onclick = event => event.stopPropagation();
      input.onkeydown = event => {
        if (event.key === 'Enter') { event.preventDefault(); commit(); }
        else if (event.key === 'Escape') { event.preventDefault(); editingSpaceId = null; if (current) render(current); }
      };
      input.onblur = commit;
      meta.append(input);
      requestAnimationFrame(() => { input.focus(); input.select(); });
    } else {
      const titleLine = document.createElement('div');
      titleLine.className = 'space-title-line';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'space-name-text';
      nameSpan.textContent = item.name;
      nameSpan.title = item.name;
      nameSpan.ondblclick = event => {
        event.stopPropagation();
        editingSpaceId = item.id;
        render(state);
      };
      titleLine.append(nameSpan);

      const sub = document.createElement('div');
      sub.className = 'space-sub';
      sub.textContent = `${t(key)} · ${item.tabs.length} ${t('tabs')}`;
      meta.append(titleLine, sub);
    }

    const actions = document.createElement('div');
    actions.className = 'space-row-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'space-mini-btn';
    editBtn.title = t('rename');
    editBtn.setAttribute('aria-label', t('rename'));
    editBtn.append(svgIcon(ICONS.edit));
    editBtn.onclick = event => {
      event.stopPropagation();
      editingSpaceId = item.id;
      render(state);
    };

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'space-mini-btn danger';
    closeBtn.title = t('deleteSpace');
    closeBtn.setAttribute('aria-label', t('deleteSpace'));
    closeBtn.append(svgIcon(ICONS.close));
    closeBtn.onclick = event => {
      event.stopPropagation();
      void act('close-space', item.id);
    };

    actions.append(editBtn, closeBtn);
    row.append(dot, meta, actions);
    container.append(row);
  }
}

function renderTabs(space) {
  const container = el('tabs');
  container.replaceChildren();
  for (const tab of space?.tabs ?? []) {
    const node = document.createElement('div');
    node.className = 'tab' + (tab.id === space.activeTabId ? ' active' : '');
    node.setAttribute('role', 'tab');
    node.setAttribute('aria-selected', String(tab.id === space.activeTabId));
    node.title = tab.title || tab.url || t('newTab');
    node.onclick = () => void act('select-tab', tab.id);
    node.onauxclick = event => {
      if (event.button === 1) { event.preventDefault(); void act('close-tab', tab.id); }
    };

    const iconWrap = document.createElement('span');
    iconWrap.className = 'tab-icon';
    if (tab.loading) {
      const spinner = document.createElement('span');
      spinner.className = 'tab-spinner';
      iconWrap.append(spinner);
    } else if (tab.favicon) {
      const img = document.createElement('img');
      img.src = tab.favicon;
      img.alt = '';
      img.onerror = () => { iconWrap.replaceChildren(svgIcon(ICONS.globe)); };
      iconWrap.append(img);
    } else {
      iconWrap.append(svgIcon(ICONS.globe));
    }

    const title = document.createElement('span');
    title.className = 'tab-title';
    title.textContent = displayTitle(tab.title, tab.url);

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'tab-close';
    close.setAttribute('aria-label', 'Close tab');
    close.append(svgIcon(ICONS.close));
    close.onclick = event => {
      event.stopPropagation();
      void act('close-tab', tab.id);
    };

    node.append(iconWrap, title, close);
    container.append(node);
  }
}

function renderOverview(state) {
  const count = String(state.spaces.length);
  el('spaces-count').textContent = count;
  el('spaces-count-compact').textContent = count;
  el('overview-count').textContent = count;
  el('spaces-toggle').setAttribute('aria-expanded', String(Boolean(state.overviewOpen)));
  document.body.classList.toggle('overview-open', Boolean(state.overviewOpen));
  el('overview').hidden = !state.overviewOpen;

  el('overview-title').textContent = t('overviewTitle');
  el('overview-help').textContent = t('overviewHelp');
  el('overview-new-space').textContent = t('overviewNew');
  el('overview-back').textContent = t('overviewBack');

  const ids = new Set(state.spaces.map(item => item.id));
  for (const [id, card] of cards) {
    if (!ids.has(id)) { card.node.remove(); cards.delete(id); }
  }

  const grid = el('space-grid');
  let position = 0;
  for (const space of state.spaces) {
    let card = cards.get(space.id);
    if (!card) {
      const node = document.createElement('div');
      node.className = 'space-card';
      node.tabIndex = 0;
      node.setAttribute('role', 'button');
      node.onclick = () => void act('select-space', space.id);
      node.onkeydown = event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void act('select-space', space.id); }
      };

      const chromeBar = document.createElement('div');
      chromeBar.className = 'card-chrome-bar';
      const dots = document.createElement('span');
      dots.className = 'traffic-dots';
      dots.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
      const host = document.createElement('span');
      host.className = 'card-host';
      chromeBar.append(dots, host);

      const preview = document.createElement('div');
      preview.className = 'space-preview';
      const image = document.createElement('img');
      image.hidden = true;
      const placeholder = document.createElement('div');
      placeholder.className = 'space-placeholder';
      placeholder.append(svgIcon(ICONS.browser));
      const placeholderText = document.createElement('span');
      placeholder.append(placeholderText);
      preview.append(image, placeholder);

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'card-delete-btn';
      deleteBtn.append(svgIcon(ICONS.close));
      deleteBtn.onclick = event => {
        event.stopPropagation();
        void act('close-space', space.id);
      };

      const caption = document.createElement('div');
      caption.className = 'space-caption';
      const capTop = document.createElement('div');
      capTop.className = 'space-caption-top';
      const title = document.createElement('strong');
      const badge = document.createElement('span');
      badge.className = 'activity-badge';
      capTop.append(title, badge);

      const capBottom = document.createElement('div');
      capBottom.className = 'space-caption-bottom';
      const detail = document.createElement('span');
      detail.className = 'space-page-title';
      const tabCount = document.createElement('span');
      tabCount.className = 'space-tab-count';
      capBottom.append(detail, tabCount);

      caption.append(capTop, capBottom);
      node.append(chromeBar, preview, deleteBtn, caption);
      card = { node, host, image, placeholder, placeholderText, deleteBtn, title, badge, detail, tabCount };
      cards.set(space.id, card);
    }

    const page = space.tabs.find(tab => tab.id === space.activeTabId);
    const key = activity(space, state);
    card.node.classList.toggle('selected', space.id === state.activeSpaceId);
    card.node.classList.toggle('running', key === 'running');
    card.node.setAttribute('aria-label', `${space.name} · ${t(key)} · ${displayTitle(page?.title, page?.url)}`);
    card.host.textContent = hostOf(page?.url);
    card.title.textContent = space.name;
    card.badge.textContent = t(key);
    card.badge.className = 'activity-badge ' + key;
    card.detail.textContent = displayTitle(page?.title, page?.url);
    card.tabCount.textContent = `${space.tabs.length} ${t('tabs')}`;
    card.deleteBtn.title = t('deleteSpace');
    card.deleteBtn.setAttribute('aria-label', t('deleteSpace'));
    card.image.alt = `${space.name} · ${displayTitle(page?.title, page?.url)}`;
    card.image.hidden = !space.preview;
    card.placeholder.hidden = Boolean(space.preview);
    card.placeholderText.textContent = page?.url && page.url !== 'about:blank' ? hostOf(page.url) : t('previewEmpty');
    if (space.preview && card.image.getAttribute('src') !== space.preview) card.image.src = space.preview;

    if (grid.children[position] !== card.node) grid.insertBefore(card.node, grid.children[position] ?? null);
    position++;
  }

  let add = el('add-space-card');
  if (!add) {
    add = document.createElement('button');
    add.type = 'button';
    add.id = 'add-space-card';
    add.className = 'add-space-card';
    add.append(svgIcon(ICONS.plus), document.createElement('span'));
    add.onclick = () => void act('new-space', `${t('newSpace')} ${(current?.spaces.length ?? 0) + 1}`);
  }
  add.lastElementChild.textContent = t('overviewNew');
  add.setAttribute('aria-label', t('overviewNew'));
  if (grid.lastElementChild !== add) grid.append(add);
}

function render(state) {
  current = state;
  const activeTheme = state.theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', activeTheme);
  setHidden(el('theme-icon-sun'), activeTheme === 'dark');
  setHidden(el('theme-icon-moon'), activeTheme !== 'dark');

  document.body.classList.toggle('sidebar-collapsed', Boolean(state.sidebarCollapsed));
  setHidden(el('collapsed-controls'), !state.sidebarCollapsed);

  const space = state.spaces.find(s => s.id === state.activeSpaceId);
  const page = space?.tabs.find(p => p.id === space.activeTabId);
  const key = activity(space, state);

  renderSpacesSidebar(state);
  renderTabs(space);
  renderOverview(state);

  // Static bilingual copy
  el('spaces-title').textContent = t('spaces');
  el('overview-btn-label').textContent = t('overviewBtn');
  el('language').textContent = language === 'zh' ? 'EN' : '中';
  el('address').placeholder = t('searchPlaceholder');
  el('welcome-input').placeholder = t('welcomePlaceholder');
  el('find-input').placeholder = t('findPlaceholder');
  el('welcome-text').textContent = t('welcome');
  el('welcome-help').textContent = t('helpMeta');
  el('wc-title-1').textContent = t('wc1Title');
  el('wc-desc-1').textContent = t('wc1Desc');
  el('wc-title-2').textContent = t('wc2Title');
  el('wc-desc-2').textContent = t('wc2Desc');
  el('wc-title-3').textContent = t('wc3Title');
  el('wc-desc-3').textContent = t('wc3Desc');
  el('notice-retry').textContent = t('retry');
  el('agent-activity-label').textContent = t('agentActivity');

  // Agent activity live card
  const hasActivity = Boolean(space?.action);
  el('agent-activity').hidden = !hasActivity;
  if (hasActivity) el('agent-activity-text').textContent = space.action;

  // Navigation & loading state
  const nav = state.navigation ?? {};
  el('back').disabled = !nav.canGoBack;
  el('forward').disabled = !nav.canGoForward;
  setHidden(el('icon-reload'), Boolean(nav.isLoading));
  setHidden(el('icon-stop'), !nav.isLoading);
  setHidden(el('loading-bar'), !nav.isLoading);

  // Zoom pill
  const zoom = nav.zoomFactor ?? 1;
  const showZoom = Math.abs(zoom - 1) >= 0.02;
  setHidden(el('zoom-pill'), !showZoom);
  if (showZoom) el('zoom-pill').textContent = `${Math.round(zoom * 100)}%`;

  // Address bar & security icon
  const url = page?.url ?? 'about:blank';
  const isBlank = !url || url === 'about:blank';
  if (document.activeElement !== el('address')) el('address').value = isBlank ? '' : url;
  const isHttps = url.startsWith('https://');
  el('security').classList.toggle('secure', isHttps);
  setHidden(el('icon-lock'), !isHttps);
  setHidden(el('icon-globe'), isHttps);

  // Control status & handoff button
  const statusChip = el('status-chip');
  statusChip.className = 'status-chip ' + key;
  const statusLabel = state.permissionPending
    ? t('paused')
    : state.desktopHuman && !state.desktopControlHeld
      ? t('pending')
      : (state.desktopHuman || space?.ownership === 'user')
        ? t('human')
        : space?.running
          ? t('agent')
          : t(key);
  el('status').textContent = statusLabel;

  const isUserOwned = space?.ownership === 'user';
  const controlBtn = el('control');
  setHidden(controlBtn, !space);
  controlBtn.textContent = state.desktopHuman
    ? t(isUserOwned ? 'releaseSpace' : 'takeSpace')
    : t(isUserOwned ? 'release' : 'take');
  controlBtn.classList.toggle('is-release', isUserOwned);
  controlBtn.disabled = Boolean(state.permissionPending) || !space;
  controlBtn.title = state.permissionPending
    ? t('permHint')
    : state.desktopHuman
      ? t('desktopHint')
      : '';

  // Find bar
  const find = state.find ?? { open: false, text: '', activeMatchOrdinal: 0, matches: 0 };
  el('find-bar').hidden = !find.open;
  if (find.open) {
    if (document.activeElement !== el('find-input') && el('find-input').value !== find.text) {
      el('find-input').value = find.text;
    }
    el('find-count').textContent = find.text ? `${find.activeMatchOrdinal} / ${find.matches}` : '';
  }

  // Error notice bar
  const hasError = Boolean(page?.error);
  el('notice').hidden = !hasError;
  if (hasError) {
    el('notice-text').textContent = page.error.includes('CERT') ? t('tls') : t('failed');
  }

  // Welcome screen
  el('welcome').hidden = !isBlank;

  // Download banner
  const dl = state.download;
  el('download-bar').hidden = !dl;
  if (dl) {
    el('download-name').textContent = dl.filename || 'download';
    const pct = dl.state === 'completed'
      ? 100
      : dl.totalBytes > 0
        ? Math.min(100, Math.round((dl.receivedBytes / dl.totalBytes) * 100))
        : 35;
    el('download-progress-fill').style.width = `${pct}%`;
    el('download-status').textContent = dl.state === 'completed'
      ? t('downloadDone')
      : dl.state === 'canceled'
        ? t('downloadCanceled')
        : dl.totalBytes > 0
          ? `${formatBytes(dl.receivedBytes)} / ${formatBytes(dl.totalBytes)}`
          : formatBytes(dl.receivedBytes);
  }
}

// Event bindings
el('new-space').onclick = () => void act('new-space', `${t('newSpace')} ${(current?.spaces.length ?? 0) + 1}`);
el('overview-new-space').onclick = () => void act('new-space', `${t('newSpace')} ${(current?.spaces.length ?? 0) + 1}`);
el('spaces-toggle').onclick = () => void act('overview');
el('spaces-toggle-compact').onclick = () => void act('overview');
el('overview-back').onclick = () => void act('close-overview');
el('sidebar-collapse').onclick = () => void act('toggle-sidebar');
el('sidebar-expand').onclick = () => void act('toggle-sidebar');
el('theme-toggle').onclick = () => void act('set-theme', current?.theme === 'dark' ? 'light' : 'dark');
el('new-tab').onclick = () => void act('new-tab');
el('control').onclick = () => void act('control');
el('back').onclick = () => void act('back');
el('forward').onclick = () => void act('forward');
el('reload').onclick = () => void act('reload');
el('notice-retry').onclick = () => void act('reload');
el('zoom-pill').onclick = () => void act('zoom-reset');
el('download-dismiss').onclick = () => void act('dismiss-download');

el('address-form').onsubmit = event => {
  event.preventDefault();
  void act('navigate', el('address').value);
  el('address').blur();
};

el('welcome-form').onsubmit = event => {
  event.preventDefault();
  const value = el('welcome-input').value.trim();
  if (!value) return;
  el('welcome-input').value = '';
  void act('navigate', value);
};

el('find-trigger').onclick = () => {
  if (current?.find?.open) {
    void act('find-close');
  } else {
    void act('find-open').then(() => { el('find-input').focus(); el('find-input').select(); });
  }
};
el('find-close').onclick = () => void act('find-close');
el('find-input').oninput = () => void act('find-query', { text: el('find-input').value, forward: true, findNext: false });
el('find-input').onkeydown = event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    void act('find-query', { text: el('find-input').value, forward: !event.shiftKey, findNext: true });
  } else if (event.key === 'Escape') {
    event.preventDefault();
    void act('find-close');
  }
};
el('find-next').onclick = () => void act('find-query', { text: el('find-input').value, forward: true, findNext: true });
el('find-prev').onclick = () => void act('find-query', { text: el('find-input').value, forward: false, findNext: true });

el('language').onclick = () => {
  language = language === 'zh' ? 'en' : 'zh';
  localStorage.setItem('ego-linux-language', language);
  if (current) render(current);
};

document.addEventListener('keydown', event => {
  const mod = event.ctrlKey || event.metaKey;
  if (event.key === 'Escape') {
    if (current?.overviewOpen) void act('close-overview');
    else if (current?.find?.open) void act('find-close');
  } else if (mod && event.key.toLowerCase() === 'l') {
    event.preventDefault();
    el('address').focus();
    el('address').select();
  } else if (mod && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    void act('find-open').then(() => { el('find-input').focus(); el('find-input').select(); });
  } else if (mod && event.shiftKey && event.key.toLowerCase() === 'o') {
    event.preventDefault();
    void act('overview');
  } else if (mod && event.shiftKey && event.key.toLowerCase() === 's') {
    event.preventDefault();
    void act('toggle-sidebar');
  }
});

window.egoDesktop.onCommand(command => {
  if (command?.type === 'focus-address') {
    el('address').focus();
    el('address').select();
  } else if (command?.type === 'focus-find') {
    el('find-input').focus();
    el('find-input').select();
  }
});

window.egoDesktop.onState(render);
window.egoDesktop.state().then(render);
