(() => {
  'use strict';

  const TOKEN_STORAGE_KEY = 'html-hosting-admin-token';

  const els = {
    toastRegion: document.getElementById('toast-region'),
    bootView: document.getElementById('boot-view'),
    loginView: document.getElementById('login-view'),
    loginForm: document.getElementById('login-form'),
    tokenInput: document.getElementById('token-input'),
    tokenToggle: document.getElementById('token-toggle'),
    loginError: document.getElementById('login-error'),
    loginNotice: document.getElementById('login-notice'),
    loginSubmit: document.getElementById('login-submit'),
    appView: document.getElementById('app-view'),
    connectionPill: document.getElementById('connection-pill'),
    logoutButton: document.getElementById('logout-button'),
    publishPanel: document.getElementById('publish-panel'),
    publishTitle: document.getElementById('publish-title'),
    publishTarget: document.getElementById('publish-target'),
    newSite: document.getElementById('new-site'),
    publishForm: document.getElementById('publish-form'),
    nameInput: document.getElementById('name-input'),
    fileInput: document.getElementById('file-input'),
    entryInput: document.getElementById('entry-input'),
    messageInput: document.getElementById('message-input'),
    publishSubmit: document.getElementById('publish-submit'),
    resultPanel: document.getElementById('result-panel'),
    resultSummary: document.getElementById('result-summary'),
    resultUrl: document.getElementById('result-url'),
    resultUrlCopy: document.getElementById('result-url-copy'),
    resultVersionUrl: document.getElementById('result-version-url'),
    resultVersionUrlCopy: document.getElementById('result-version-url-copy'),
    sitesSummary: document.getElementById('sites-summary'),
    sitesLoading: document.getElementById('sites-loading'),
    sitesError: document.getElementById('sites-error'),
    sitesErrorMessage: document.getElementById('sites-error-message'),
    sitesRetry: document.getElementById('sites-retry'),
    sitesEmpty: document.getElementById('sites-empty'),
    sitesList: document.getElementById('sites-list'),
    refreshSites: document.getElementById('refresh-sites'),
    versionsPanel: document.getElementById('versions-panel'),
    versionsSiteLabel: document.getElementById('versions-site-label'),
    versionsLoading: document.getElementById('versions-loading'),
    versionsError: document.getElementById('versions-error'),
    versionsErrorMessage: document.getElementById('versions-error-message'),
    versionsRetry: document.getElementById('versions-retry'),
    versionsEmpty: document.getElementById('versions-empty'),
    versionsTableWrap: document.getElementById('versions-table-wrap'),
    versionsBody: document.getElementById('versions-body'),
    deleteSite: document.getElementById('delete-site'),
  };

  let token = '';
  let sites = [];
  let selectedSlug = null;
  let busy = false;
  let loginBusy = false;
  let versionsRequestId = 0;

  class ApiError extends Error {
    constructor(message, status, code) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.code = code;
    }
  }

  function errorMessage(error, fallback) {
    if (error instanceof Error && error.message) return error.message;
    return fallback;
  }

  function isUnauthorized(error) {
    return error instanceof ApiError && error.status === 401;
  }

  function readStoredToken() {
    try {
      return sessionStorage.getItem(TOKEN_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  }

  function storeToken(value) {
    try {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, value);
    } catch {
      // Storage may be unavailable; keep the in-memory token for this page.
    }
  }

  function clearStoredToken() {
    try {
      sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // Ignore storage failures.
    }
  }

  function formatTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleString('zh-CN', { hour12: false });
  }

  function formatBytes(value) {
    if (!Number.isFinite(value) || value < 0) return '0 B';
    if (value < 1024) return `${value} B`;
    const units = ['KiB', 'MiB', 'GiB'];
    let size = value;
    let unit = -1;
    do {
      size /= 1024;
      unit += 1;
    } while (size >= 1024 && unit < units.length - 1);
    return `${size.toFixed(size >= 10 ? 1 : 2)} ${units[unit]}`;
  }

  /* ---------- Toasts ---------- */

  function showToast(message, kind = 'success') {
    while (els.toastRegion.children.length >= 3) {
      els.toastRegion.firstElementChild.remove();
    }
    const toast = document.createElement('div');
    toast.className = `toast toast-${kind}`;

    const text = document.createElement('span');
    text.className = 'toast-text';
    text.textContent = message;

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'toast-close';
    close.textContent = '×';
    close.setAttribute('aria-label', '关闭提示');
    close.addEventListener('click', () => toast.remove());

    toast.append(text, close);
    els.toastRegion.append(toast);
    window.setTimeout(() => toast.remove(), 4500);
  }

  /* ---------- Views and auth ---------- */

  function showView(name) {
    els.bootView.hidden = name !== 'boot';
    els.loginView.hidden = name !== 'login';
    els.appView.hidden = name !== 'app';
    document.body.dataset.view = name;
  }

  function updateConnectionPill() {
    const connected = token.length > 0;
    els.connectionPill.textContent = connected ? '已连接' : '未连接';
    els.connectionPill.className = connected ? 'pill pill-online' : 'pill pill-offline';
  }

  function clearLoginFeedback() {
    els.loginError.textContent = '';
    els.loginError.hidden = true;
    els.loginNotice.textContent = '';
    els.loginNotice.hidden = true;
  }

  function showLoginError(message) {
    els.loginNotice.hidden = true;
    els.loginNotice.textContent = '';
    els.loginError.textContent = message;
    els.loginError.hidden = false;
  }

  function showLoginNotice(message) {
    els.loginError.hidden = true;
    els.loginError.textContent = '';
    els.loginNotice.textContent = message;
    els.loginNotice.hidden = false;
  }

  function setTokenVisible(visible) {
    els.tokenInput.type = visible ? 'text' : 'password';
    els.tokenToggle.textContent = visible ? '隐藏' : '显示';
    els.tokenToggle.setAttribute('aria-pressed', visible ? 'true' : 'false');
    els.tokenToggle.setAttribute('aria-label', visible ? '隐藏 Token' : '显示 Token');
  }

  function showLogin(options = {}) {
    const { error = '', notice = '', prefill = '' } = options;
    clearLoginFeedback();
    if (error) showLoginError(error);
    if (notice) showLoginNotice(notice);
    els.tokenInput.value = prefill;
    els.tokenInput.setAttribute('aria-invalid', error ? 'true' : 'false');
    setTokenVisible(false);
    showView('login');
    els.tokenInput.focus();
  }

  async function verifyToken(candidate) {
    let response;
    try {
      response = await fetch('/admin/api/auth', {
        method: 'GET',
        headers: { Authorization: `Bearer ${candidate}` },
        cache: 'no-store',
      });
    } catch {
      throw new ApiError('无法连接到服务器，请确认服务已启动后重试。', 0, 'NETWORK');
    }
    if (response.status === 401) {
      throw new ApiError('Token 错误，请检查后重新输入。', 401, 'UNAUTHORIZED');
    }
    if (!response.ok) {
      throw new ApiError(await readApiError(response), response.status);
    }
    return true;
  }

  function expireSession(message = '登录已失效，请重新输入 Token。') {
    token = '';
    clearStoredToken();
    resetData();
    updateConnectionPill();
    showLogin({ error: message });
    showToast('登录已失效，请重新登录。', 'error');
  }

  async function boot() {
    const saved = readStoredToken();
    if (saved.length === 0) {
      showView('login');
      els.tokenInput.focus();
      return;
    }
    showView('boot');
    try {
      await verifyToken(saved);
      token = saved;
      resetData();
      updateConnectionPill();
      showView('app');
      await loadSites();
    } catch (error) {
      if (isUnauthorized(error)) {
        clearStoredToken();
        showLogin({ error: '上次的登录已失效，请重新输入 Token。' });
      } else {
        showLogin({
          error: errorMessage(error, '自动登录失败，请重试。'),
          prefill: saved,
        });
      }
    }
  }

  function logout() {
    token = '';
    clearStoredToken();
    resetData();
    updateConnectionPill();
    showLogin({ notice: '已退出登录。' });
  }

  /* ---------- API ---------- */

  async function readApiError(response) {
    try {
      const data = await response.json();
      if (data && data.error && typeof data.error.code === 'string') {
        const message = typeof data.error.message === 'string' ? data.error.message : '';
        return `${data.error.code}: ${message}`.trim();
      }
    } catch {
      // Fall through to the status-based message.
    }
    return `请求失败（HTTP ${response.status}）`;
  }

  async function apiFetch(path, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${token}`);
    let response;
    try {
      response = await fetch(path, { ...options, headers, cache: 'no-store' });
    } catch {
      throw new ApiError('网络请求失败，请检查服务是否可用。', 0, 'NETWORK');
    }
    if (response.status === 401) {
      expireSession();
      throw new ApiError('认证失败（401）', 401, 'UNAUTHORIZED');
    }
    return response;
  }

  /* ---------- Publishing state ---------- */

  function selectedSite() {
    return sites.find((site) => site.slug === selectedSlug) || null;
  }

  function updatePublishMode() {
    const site = selectedSite();
    if (selectedSlug !== null) {
      els.publishTitle.textContent = '发布新版本';
      els.publishTarget.textContent = site
        ? `目标站点：${site.name}（slug：${site.slug}）`
        : `目标站点：${selectedSlug}`;
      if (!els.publishSubmit.disabled) els.publishSubmit.textContent = '发布新版本';
    } else {
      els.publishTitle.textContent = '发布站点';
      els.publishTarget.textContent = '已有名称会发布新版本；新名称会创建站点并自动生成 slug。';
      if (!els.publishSubmit.disabled) els.publishSubmit.textContent = '发布站点';
    }
  }

  function resetPublishForm() {
    els.nameInput.value = '';
    els.fileInput.value = '';
    els.entryInput.value = '';
    els.messageInput.value = '';
  }

  function resetData() {
    sites = [];
    selectedSlug = null;
    versionsRequestId += 1;
    els.sitesList.replaceChildren();
    els.sitesSummary.textContent = '按最近发布时间排序';
    els.sitesEmpty.hidden = true;
    setSitesState('ready');
    els.versionsPanel.hidden = true;
    els.versionsSiteLabel.textContent = '';
    els.versionsBody.replaceChildren();
    setVersionsState('ready');
    els.resultPanel.hidden = true;
    els.resultSummary.textContent = '';
    els.resultUrl.removeAttribute('href');
    els.resultUrl.textContent = '';
    els.resultVersionUrl.removeAttribute('href');
    els.resultVersionUrl.textContent = '';
    resetPublishForm();
    updatePublishMode();
  }

  function resetToNewSite() {
    selectedSlug = null;
    versionsRequestId += 1;
    resetPublishForm();
    els.versionsPanel.hidden = true;
    els.versionsSiteLabel.textContent = '';
    els.versionsBody.replaceChildren();
    setVersionsState('ready');
    els.resultPanel.hidden = true;
    updatePublishMode();
    renderSites();
    els.nameInput.focus();
  }

  /* ---------- Sites ---------- */

  function setSitesState(state, message = '') {
    els.sitesLoading.hidden = state !== 'loading';
    els.sitesError.hidden = state !== 'error';
    if (state === 'error') els.sitesErrorMessage.textContent = message;
    if (state === 'loading' || state === 'error') {
      els.sitesEmpty.hidden = true;
      els.sitesList.replaceChildren();
    }
  }

  function renderSites() {
    els.sitesList.replaceChildren();
    els.sitesSummary.textContent =
      sites.length > 0
        ? `共 ${sites.length} 个站点 · 按最近发布时间排序`
        : '按最近发布时间排序';
    if (sites.length === 0) {
      els.sitesEmpty.hidden = false;
      updatePublishMode();
      return;
    }
    els.sitesEmpty.hidden = true;

    for (const site of sites) {
      const item = document.createElement('li');
      item.className = site.slug === selectedSlug ? 'site-item is-selected' : 'site-item';

      const selectButton = document.createElement('button');
      selectButton.type = 'button';
      selectButton.className = 'site-select';
      selectButton.setAttribute('aria-pressed', site.slug === selectedSlug ? 'true' : 'false');

      const name = document.createElement('span');
      name.className = 'site-name';
      name.textContent = site.name || site.slug;

      const slug = document.createElement('span');
      slug.className = 'site-slug';
      slug.textContent = `slug：${site.slug}`;

      const meta = document.createElement('span');
      meta.className = 'site-meta';
      meta.textContent = `当前版本 v${site.currentVersion} · 发布于 ${formatTime(site.publishedAt)}`;

      selectButton.append(name, slug, meta);
      selectButton.addEventListener('click', () => {
        void selectSite(site.slug);
      });

      const openLink = document.createElement('a');
      openLink.className = 'site-link';
      openLink.href = site.url;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      openLink.textContent = '打开';
      openLink.setAttribute('aria-label', `打开站点 ${site.name || site.slug} 的公开页面`);

      item.append(selectButton, openLink);
      els.sitesList.append(item);
    }
  }

  async function loadSites(preloaded) {
    if (preloaded) {
      sites = preloaded;
      setSitesState('ready');
      renderSites();
      return true;
    }
    setSitesState('loading');
    try {
      const response = await apiFetch('/admin/api/sites');
      if (!response.ok) {
        throw new ApiError(await readApiError(response), response.status);
      }
      const data = await response.json();
      sites = Array.isArray(data.sites) ? data.sites : [];
      setSitesState('ready');
      renderSites();
      return true;
    } catch (error) {
      if (isUnauthorized(error)) return false;
      setSitesState('error', errorMessage(error, '加载站点失败。'));
      return false;
    }
  }

  /* ---------- Versions ---------- */

  function setVersionsState(state, message = '') {
    els.versionsLoading.hidden = state !== 'loading';
    els.versionsError.hidden = state !== 'error';
    els.versionsEmpty.hidden = state !== 'empty';
    els.versionsTableWrap.hidden = state !== 'ready';
    if (state === 'error') els.versionsErrorMessage.textContent = message || '加载版本历史失败。';
    if (state === 'loading') els.versionsBody.replaceChildren();
  }

  function renderVersions(slug, data) {
    const site = selectedSite();
    const siteName = data.name || (site && site.name) || slug;
    els.versionsPanel.hidden = false;
    els.versionsSiteLabel.textContent = `站点 ${siteName}（${slug}）· 当前版本 v${data.currentVersion}`;
    els.versionsBody.replaceChildren();
    const versions = Array.isArray(data.versions) ? data.versions : [];
    if (versions.length === 0) {
      setVersionsState('empty');
      return;
    }
    setVersionsState('ready');

    for (const version of versions) {
      const row = document.createElement('tr');
      if (version.current) row.className = 'is-current';

      const versionCell = document.createElement('td');
      versionCell.dataset.label = '版本';
      const versionCode = document.createElement('span');
      versionCode.className = 'mono nowrap';
      versionCode.textContent = `v${version.version}`;
      versionCell.append(versionCode);

      const entryCell = document.createElement('td');
      entryCell.dataset.label = '入口';
      const entryCode = document.createElement('span');
      entryCode.className = 'version-entry';
      entryCode.textContent = version.entry;
      entryCode.title = version.entry;
      entryCell.append(entryCode);

      const timeCell = document.createElement('td');
      timeCell.dataset.label = '发布时间';
      timeCell.className = 'nowrap';
      timeCell.textContent = formatTime(version.createdAt);

      const messageCell = document.createElement('td');
      messageCell.dataset.label = '说明';
      const messageText = document.createElement('span');
      messageText.className = 'version-message';
      messageText.textContent = version.message === null ? '—' : version.message;
      if (version.message !== null) messageText.title = version.message;
      messageCell.append(messageText);

      const countCell = document.createElement('td');
      countCell.dataset.label = '文件数';
      countCell.className = 'num nowrap';
      countCell.textContent = String(version.fileCount);

      const sizeCell = document.createElement('td');
      sizeCell.dataset.label = '大小';
      sizeCell.className = 'num nowrap';
      sizeCell.textContent = formatBytes(version.totalBytes);

      const stateCell = document.createElement('td');
      stateCell.dataset.label = '状态';
      const badge = document.createElement('span');
      badge.className = version.current ? 'badge badge-current' : 'badge badge-history';
      badge.textContent = version.current ? '当前' : '历史';
      stateCell.append(badge);

      const linkCell = document.createElement('td');
      linkCell.dataset.label = '版本链接';
      const link = document.createElement('a');
      link.className = 'version-link';
      link.href = version.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = '打开版本';
      link.setAttribute('aria-label', `打开 ${siteName} 的版本 v${version.version}`);
      linkCell.append(link);

      const actionCell = document.createElement('td');
      actionCell.dataset.label = '操作';
      const actions = document.createElement('div');
      actions.className = 'version-actions';
      const rollbackButton = document.createElement('button');
      rollbackButton.type = 'button';
      rollbackButton.className = 'btn btn-ghost btn-small';
      rollbackButton.textContent = '回滚';
      rollbackButton.disabled = Boolean(version.current);
      if (version.current) {
        rollbackButton.title = '当前版本无需回滚';
      } else {
        rollbackButton.setAttribute('aria-label', `回滚到 ${siteName} 的版本 v${version.version}`);
        rollbackButton.addEventListener('click', () => {
          void rollbackTo(slug, version.version);
        });
      }
      actions.append(rollbackButton);
      actionCell.append(actions);

      row.append(
        versionCell,
        entryCell,
        timeCell,
        messageCell,
        countCell,
        sizeCell,
        stateCell,
        linkCell,
        actionCell,
      );
      els.versionsBody.append(row);
    }
  }

  async function selectSite(slug) {
    selectedSlug = slug;
    const site = selectedSite();
    if (site) els.nameInput.value = site.name;
    updatePublishMode();
    renderSites();
    const requestId = ++versionsRequestId;
    els.versionsPanel.hidden = false;
    els.versionsSiteLabel.textContent = site ? `站点 ${site.name}（${slug}）` : `站点 ${slug}`;
    setVersionsState('loading');
    try {
      const response = await apiFetch(
        `/admin/api/sites/${encodeURIComponent(slug)}/versions`,
      );
      if (!response.ok) {
        throw new ApiError(await readApiError(response), response.status);
      }
      const data = await response.json();
      if (requestId !== versionsRequestId || selectedSlug !== slug) return;
      renderVersions(slug, data);
    } catch (error) {
      if (isUnauthorized(error)) return;
      if (requestId !== versionsRequestId || selectedSlug !== slug) return;
      setVersionsState('error', errorMessage(error, '加载版本历史失败。'));
    }
  }

  async function rollbackTo(slug, version) {
    const site = selectedSite();
    const siteName = site ? site.name : slug;
    if (!window.confirm(`确定将站点 ${siteName} 回滚到版本 v${version} 吗？`)) return;
    if (busy) return;
    busy = true;
    try {
      const response = await apiFetch(
        `/admin/api/sites/${encodeURIComponent(slug)}/rollback`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ version }),
        },
      );
      if (!response.ok) {
        throw new ApiError(await readApiError(response), response.status);
      }
      const result = await response.json();
      showToast(`已将站点 ${siteName} 回滚到版本 v${result.currentVersion}。`);
      await loadSites();
      await selectSite(slug);
    } catch (error) {
      if (isUnauthorized(error)) return;
      showToast(errorMessage(error, '回滚失败。'), 'error');
    } finally {
      busy = false;
    }
  }

  async function deleteSelectedSite() {
    if (selectedSlug === null) return;
    const slug = selectedSlug;
    const site = selectedSite();
    const siteName = site ? site.name : slug;
    if (!window.confirm(`确定删除站点 ${siteName} 及其全部版本吗？此操作不可恢复。`)) return;
    if (busy) return;
    busy = true;
    try {
      const response = await apiFetch(`/admin/api/sites/${encodeURIComponent(slug)}`, {
        method: 'DELETE',
      });
      if (!response.ok) {
        throw new ApiError(await readApiError(response), response.status);
      }
      resetToNewSite();
      showToast(`已删除站点 ${siteName}。`);
      await loadSites();
    } catch (error) {
      if (isUnauthorized(error)) return;
      showToast(errorMessage(error, '删除站点失败。'), 'error');
    } finally {
      busy = false;
    }
  }

  function showPublishResult(result) {
    els.resultPanel.hidden = false;
    els.resultSummary.textContent = `站点 ${result.name}（${result.slug}）· 版本 v${result.version} · 入口 ${result.entry}`;
    els.resultUrl.href = result.url;
    els.resultUrl.textContent = result.url;
    els.resultVersionUrl.href = result.versionUrl;
    els.resultVersionUrl.textContent = result.versionUrl;
  }

  async function copyLink(element, label) {
    const value = element.href || element.textContent || '';
    if (!value) return;
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(value);
      showToast(`已复制${label}。`, 'info');
    } catch {
      showToast(`复制失败，请手动选择${label}复制。`, 'error');
    }
  }

  /* ---------- Event handlers ---------- */

  els.tokenToggle.addEventListener('click', () => {
    const visible = els.tokenInput.type !== 'text';
    setTokenVisible(visible);
    els.tokenInput.focus();
  });

  els.loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (loginBusy) return;
    const value = els.tokenInput.value.trim();
    clearLoginFeedback();
    els.tokenInput.setAttribute('aria-invalid', 'false');
    if (value.length === 0) {
      showLoginError('请输入管理 Token。');
      els.tokenInput.setAttribute('aria-invalid', 'true');
      els.tokenInput.focus();
      return;
    }
    loginBusy = true;
    els.loginSubmit.disabled = true;
    els.loginSubmit.textContent = '验证中…';
    els.tokenToggle.disabled = true;
    try {
      await verifyToken(value);
      token = value;
      storeToken(value);
      els.tokenInput.value = '';
      resetData();
      updateConnectionPill();
      showView('app');
      showToast('登录成功。');
      await loadSites();
    } catch (error) {
      token = '';
      showLoginError(errorMessage(error, '登录失败，请重试。'));
      els.tokenInput.setAttribute('aria-invalid', 'true');
      els.tokenInput.focus();
    } finally {
      loginBusy = false;
      els.loginSubmit.disabled = false;
      els.loginSubmit.textContent = '验证并进入';
      els.tokenToggle.disabled = false;
    }
  });

  els.logoutButton.addEventListener('click', () => {
    logout();
  });

  els.publishForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const name = els.nameInput.value.trim();
    const file = els.fileInput.files && els.fileInput.files[0];
    if (name.length === 0) {
      showToast('请输入站点名称。', 'error');
      els.nameInput.focus();
      return;
    }
    if (!file) {
      showToast('请选择要发布的文件。', 'error');
      els.fileInput.focus();
      return;
    }

    const formData = new FormData();
    formData.append('name', name);
    formData.append('file', file);
    const entry = els.entryInput.value;
    if (entry !== '') formData.append('entry', entry);
    const message = els.messageInput.value;
    if (message !== '') formData.append('message', message);

    const targetPath =
      selectedSlug !== null
        ? `/admin/api/sites/${encodeURIComponent(selectedSlug)}/publish`
        : '/admin/api/sites/publish';

    busy = true;
    els.publishSubmit.disabled = true;
    els.publishSubmit.textContent = '发布中…';
    try {
      const response = await apiFetch(targetPath, { method: 'POST', body: formData });
      if (!response.ok) {
        throw new ApiError(await readApiError(response), response.status);
      }
      const result = await response.json();
      showPublishResult(result);
      showToast(`已发布站点 ${result.name} 的版本 v${result.version}。`);
      els.fileInput.value = '';
      els.messageInput.value = '';
      els.nameInput.value = result.name;
      await loadSites();
      await selectSite(result.slug);
    } catch (error) {
      if (isUnauthorized(error)) return;
      showToast(errorMessage(error, '发布失败。'), 'error');
    } finally {
      busy = false;
      els.publishSubmit.disabled = false;
      updatePublishMode();
    }
  });

  els.newSite.addEventListener('click', () => {
    if (busy) return;
    resetToNewSite();
  });

  els.refreshSites.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    els.refreshSites.disabled = true;
    els.refreshSites.textContent = '刷新中…';
    try {
      const ok = await loadSites();
      if (ok) {
        if (selectedSlug !== null) {
          if (sites.some((site) => site.slug === selectedSlug)) {
            await selectSite(selectedSlug);
          } else {
            resetToNewSite();
          }
        }
        showToast('站点列表已刷新。', 'info');
      }
    } finally {
      busy = false;
      els.refreshSites.disabled = false;
      els.refreshSites.textContent = '刷新';
    }
  });

  els.sitesRetry.addEventListener('click', () => {
    if (busy) return;
    void loadSites();
  });

  els.versionsRetry.addEventListener('click', () => {
    if (selectedSlug !== null) void selectSite(selectedSlug);
  });

  els.deleteSite.addEventListener('click', () => {
    void deleteSelectedSite();
  });

  els.resultUrlCopy.addEventListener('click', () => {
    void copyLink(els.resultUrl, '公开地址');
  });
  els.resultVersionUrlCopy.addEventListener('click', () => {
    void copyLink(els.resultVersionUrl, '版本地址');
  });

  setTokenVisible(false);
  void boot();
})();
