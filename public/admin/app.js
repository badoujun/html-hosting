(() => {
  'use strict';

  const TOKEN_STORAGE_KEY = 'html-hosting-admin-token';

  const els = {
    connectForm: document.getElementById('connect-form'),
    tokenInput: document.getElementById('token-input'),
    connectSubmit: document.getElementById('connect-submit'),
    connectError: document.getElementById('connect-error'),
    connectionPill: document.getElementById('connection-pill'),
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
    workspace: document.getElementById('workspace'),
    status: document.getElementById('status'),
    resultPanel: document.getElementById('result-panel'),
    resultSummary: document.getElementById('result-summary'),
    resultUrl: document.getElementById('result-url'),
    resultVersionUrl: document.getElementById('result-version-url'),
    sitesList: document.getElementById('sites-list'),
    sitesEmpty: document.getElementById('sites-empty'),
    refreshSites: document.getElementById('refresh-sites'),
    versionsPanel: document.getElementById('versions-panel'),
    versionsSiteLabel: document.getElementById('versions-site-label'),
    versionsBody: document.getElementById('versions-body'),
    versionsEmpty: document.getElementById('versions-empty'),
    deleteSite: document.getElementById('delete-site'),
  };

  let token = '';
  let sites = [];
  let selectedSlug = null;
  let busy = false;

  class ApiError extends Error {
    constructor(message, status, code) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.code = code;
    }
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

  function showConnectError(message) {
    els.connectError.textContent = message;
    els.connectError.hidden = false;
  }

  function clearConnectError() {
    els.connectError.textContent = '';
    els.connectError.hidden = true;
  }

  function showStatus(message, kind = 'success') {
    els.status.textContent = message;
    els.status.className = kind === 'error' ? 'status status-error' : 'status';
    els.status.hidden = false;
  }

  function hideStatus() {
    els.status.textContent = '';
    els.status.className = 'status';
    els.status.hidden = true;
  }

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
      els.publishSubmit.textContent = '发布新版本';
    } else {
      els.publishTitle.textContent = '发布站点';
      els.publishTarget.textContent = '已有名称会发布新版本；新名称会创建站点并自动生成 slug。';
      els.publishSubmit.textContent = '发布';
    }
  }

  function resetPublishForm() {
    els.nameInput.value = '';
    els.fileInput.value = '';
    els.entryInput.value = '';
    els.messageInput.value = '';
  }

  function resetToNewSite() {
    selectedSlug = null;
    resetPublishForm();
    els.versionsPanel.hidden = true;
    els.versionsBody.replaceChildren();
    els.versionsEmpty.hidden = true;
    els.versionsSiteLabel.textContent = '';
    els.resultPanel.hidden = true;
    hideStatus();
    updatePublishMode();
    renderSites();
    els.nameInput.focus();
  }

  function setConnected(value) {
    els.workspace.hidden = !value;
    els.publishPanel.hidden = !value;
    els.connectionPill.textContent = value ? '已连接' : '未连接';
    els.connectionPill.className = value ? 'pill pill-online' : 'pill pill-offline';
    if (!value) {
      selectedSlug = null;
      sites = [];
      els.sitesList.replaceChildren();
      els.sitesEmpty.hidden = true;
      els.versionsPanel.hidden = true;
      els.versionsBody.replaceChildren();
      els.versionsEmpty.hidden = true;
      els.versionsSiteLabel.textContent = '';
      els.resultPanel.hidden = true;
      els.resultSummary.textContent = '';
      els.resultUrl.removeAttribute('href');
      els.resultUrl.textContent = '';
      els.resultVersionUrl.removeAttribute('href');
      els.resultVersionUrl.textContent = '';
      resetPublishForm();
      updatePublishMode();
      hideStatus();
    }
  }

  function handleUnauthorized() {
    token = '';
    clearStoredToken();
    setConnected(false);
    els.tokenInput.value = '';
    showConnectError('认证失败（401）：Token 无效或已失效，请重新输入。');
    els.tokenInput.focus();
  }

  async function apiFetch(path, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${token}`);
    let response;
    try {
      response = await fetch(path, { ...options, headers });
    } catch {
      throw new ApiError('网络请求失败，请检查服务是否可用。', 0, 'NETWORK');
    }
    if (response.status === 401) {
      handleUnauthorized();
      throw new ApiError('认证失败（401）', 401, 'UNAUTHORIZED');
    }
    return response;
  }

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

  function renderSites() {
    els.sitesList.replaceChildren();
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
      meta.textContent = `当前版本 v${site.currentVersion}　发布时间 ${formatTime(site.publishedAt)}`;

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
    let nextSites = preloaded;
    if (!nextSites) {
      const response = await apiFetch('/admin/api/sites');
      if (!response.ok) {
        throw new ApiError(await readApiError(response), response.status);
      }
      const data = await response.json();
      nextSites = Array.isArray(data.sites) ? data.sites : [];
    }
    sites = nextSites;
    renderSites();
    return sites;
  }

  function renderVersions(slug, data) {
    const site = selectedSite();
    const siteName = data.name || (site && site.name) || slug;
    els.versionsPanel.hidden = false;
    els.versionsSiteLabel.textContent = `站点 ${siteName}（${slug}）　当前版本 v${data.currentVersion}`;
    els.versionsBody.replaceChildren();
    const versions = Array.isArray(data.versions) ? data.versions : [];
    if (versions.length === 0) {
      els.versionsEmpty.hidden = false;
      return;
    }
    els.versionsEmpty.hidden = true;

    for (const version of versions) {
      const row = document.createElement('tr');
      if (version.current) row.className = 'is-current';

      const versionCell = document.createElement('td');
      const versionCode = document.createElement('span');
      versionCode.className = 'mono';
      versionCode.textContent = `v${version.version}`;
      versionCell.append(versionCode);

      const entryCell = document.createElement('td');
      const entryCode = document.createElement('span');
      entryCode.className = 'mono';
      entryCode.textContent = version.entry;
      entryCell.append(entryCode);

      const timeCell = document.createElement('td');
      timeCell.className = 'nowrap';
      timeCell.textContent = formatTime(version.createdAt);

      const messageCell = document.createElement('td');
      messageCell.textContent = version.message === null ? '—' : version.message;

      const countCell = document.createElement('td');
      countCell.className = 'nowrap';
      countCell.textContent = String(version.fileCount);

      const sizeCell = document.createElement('td');
      sizeCell.className = 'nowrap';
      sizeCell.textContent = formatBytes(version.totalBytes);

      const stateCell = document.createElement('td');
      const badge = document.createElement('span');
      badge.className = version.current ? 'badge badge-current' : 'badge badge-history';
      badge.textContent = version.current ? '当前' : '历史';
      stateCell.append(badge);

      const linkCell = document.createElement('td');
      const link = document.createElement('a');
      link.className = 'version-link';
      link.href = version.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = '打开版本';
      link.setAttribute('aria-label', `打开 ${siteName} 的版本 v${version.version}`);
      linkCell.append(link);

      const actionCell = document.createElement('td');
      const rollbackButton = document.createElement('button');
      rollbackButton.type = 'button';
      rollbackButton.className = 'btn btn-quiet btn-small';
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
      actionCell.append(rollbackButton);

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
    els.versionsPanel.hidden = false;
    els.versionsSiteLabel.textContent = `站点 ${site ? site.name : slug}`;
    els.versionsBody.replaceChildren();
    els.versionsEmpty.hidden = true;
    try {
      const response = await apiFetch(
        `/admin/api/sites/${encodeURIComponent(slug)}/versions`,
      );
      if (!response.ok) {
        throw new ApiError(await readApiError(response), response.status);
      }
      const data = await response.json();
      if (selectedSlug !== slug) return;
      renderVersions(slug, data);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      showStatus(error instanceof Error ? error.message : '加载版本失败。', 'error');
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
      showStatus(`已将站点 ${siteName} 回滚到版本 v${result.currentVersion}。`, 'success');
      await loadSites();
      await selectSite(slug);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      showStatus(error instanceof Error ? error.message : '回滚失败。', 'error');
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
      selectedSlug = null;
      resetPublishForm();
      els.versionsPanel.hidden = true;
      els.versionsBody.replaceChildren();
      els.versionsEmpty.hidden = true;
      els.versionsSiteLabel.textContent = '';
      els.resultPanel.hidden = true;
      updatePublishMode();
      showStatus(`已删除站点 ${siteName}。`, 'success');
      await loadSites();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      showStatus(error instanceof Error ? error.message : '删除站点失败。', 'error');
    } finally {
      busy = false;
    }
  }

  function showPublishResult(result) {
    els.resultPanel.hidden = false;
    els.resultSummary.textContent = `站点 ${result.name}（${result.slug}）　版本 v${result.version}　入口 ${result.entry}`;
    els.resultUrl.href = result.url;
    els.resultUrl.textContent = result.url;
    els.resultVersionUrl.href = result.versionUrl;
    els.resultVersionUrl.textContent = result.versionUrl;
  }

  async function connect(entered, options = {}) {
    if (busy) return;
    const value = entered.trim();
    if (value.length === 0) {
      showConnectError('请输入管理 Token。');
      els.tokenInput.focus();
      return;
    }
    clearConnectError();
    token = value;
    busy = true;
    els.connectSubmit.disabled = true;
    try {
      const response = await apiFetch('/admin/api/sites');
      if (!response.ok) {
        throw new ApiError(await readApiError(response), response.status);
      }
      const data = await response.json();
      storeToken(value);
      els.tokenInput.value = '';
      setConnected(true);
      await loadSites(Array.isArray(data.sites) ? data.sites : []);
      updatePublishMode();
      showStatus('已连接。', 'success');
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return;
      }
      token = '';
      setConnected(false);
      if (options.fromStorage) {
        showConnectError('自动连接失败，请检查服务后重试或重新输入 Token。');
      } else {
        showConnectError(error instanceof Error ? error.message : '连接失败。');
      }
    } finally {
      busy = false;
      els.connectSubmit.disabled = false;
    }
  }

  els.connectForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void connect(els.tokenInput.value);
  });

  els.publishForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const name = els.nameInput.value.trim();
    const file = els.fileInput.files && els.fileInput.files[0];
    if (name.length === 0) {
      showStatus('请输入站点名称。', 'error');
      els.nameInput.focus();
      return;
    }
    if (!file) {
      showStatus('请选择要发布的文件。', 'error');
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
      showStatus(`已发布站点 ${result.name} 的版本 v${result.version}。`, 'success');
      els.fileInput.value = '';
      els.messageInput.value = '';
      els.nameInput.value = result.name;
      await loadSites();
      await selectSite(result.slug);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      showStatus(error instanceof Error ? error.message : '发布失败。', 'error');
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
    try {
      await loadSites();
      if (selectedSlug !== null) {
        if (sites.some((site) => site.slug === selectedSlug)) {
          await selectSite(selectedSlug);
        } else {
          resetToNewSite();
        }
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      showStatus(error instanceof Error ? error.message : '刷新站点失败。', 'error');
    } finally {
      busy = false;
    }
  });

  els.deleteSite.addEventListener('click', () => {
    void deleteSelectedSite();
  });

  setConnected(false);
  const savedToken = readStoredToken();
  if (savedToken.length > 0) {
    els.tokenInput.value = savedToken;
    void connect(savedToken, { fromStorage: true });
  }
})();
