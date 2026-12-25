(() => {
  'use strict';

  const els = {
    connectForm: document.getElementById('connect-form'),
    tokenInput: document.getElementById('token-input'),
    connectSubmit: document.getElementById('connect-submit'),
    connectError: document.getElementById('connect-error'),
    connectionPill: document.getElementById('connection-pill'),
    publishPanel: document.getElementById('publish-panel'),
    publishForm: document.getElementById('publish-form'),
    slugInput: document.getElementById('slug-input'),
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
      hideStatus();
    }
  }

  function handleUnauthorized() {
    token = '';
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

      const slug = document.createElement('span');
      slug.className = 'site-slug';
      slug.textContent = site.slug;

      const meta = document.createElement('span');
      meta.className = 'site-meta';
      meta.textContent = `当前版本 v${site.currentVersion}　入口 ${site.entry}`;

      const updated = document.createElement('span');
      updated.className = 'site-updated';
      updated.textContent = `更新于 ${formatTime(site.updatedAt)}`;

      selectButton.append(slug, meta, updated);
      selectButton.addEventListener('click', () => {
        void selectSite(site.slug);
      });

      const openLink = document.createElement('a');
      openLink.className = 'site-link';
      openLink.href = site.url;
      openLink.target = '_blank';
      openLink.rel = 'noopener';
      openLink.textContent = '打开';
      openLink.setAttribute('aria-label', `打开站点 ${site.slug} 的公开页面`);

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
    els.versionsPanel.hidden = false;
    els.versionsSiteLabel.textContent = `站点 ${slug}　当前版本 v${data.currentVersion}`;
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
      link.rel = 'noopener';
      link.textContent = '打开版本';
      link.setAttribute('aria-label', `打开 ${slug} 的版本 v${version.version}`);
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
        rollbackButton.setAttribute('aria-label', `回滚到 ${slug} 的版本 v${version.version}`);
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
    renderSites();
    els.slugInput.value = slug;
    els.versionsPanel.hidden = false;
    els.versionsSiteLabel.textContent = `站点 ${slug}`;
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
    if (!window.confirm(`确定将站点 ${slug} 回滚到版本 v${version} 吗？`)) return;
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
      showStatus(`已将站点 ${result.slug} 回滚到版本 v${result.currentVersion}。`, 'success');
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
    if (!selectedSlug) return;
    const slug = selectedSlug;
    if (!window.confirm(`确定删除站点 ${slug} 及其全部版本吗？此操作不可恢复。`)) return;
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
      els.versionsPanel.hidden = true;
      els.versionsBody.replaceChildren();
      els.versionsEmpty.hidden = true;
      els.versionsSiteLabel.textContent = '';
      els.resultPanel.hidden = true;
      showStatus(`已删除站点 ${slug}。`, 'success');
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
    els.resultSummary.textContent = `站点 ${result.slug}　版本 v${result.version}　入口 ${result.entry}`;
    els.resultUrl.href = result.url;
    els.resultUrl.textContent = result.url;
    els.resultVersionUrl.href = result.versionUrl;
    els.resultVersionUrl.textContent = result.versionUrl;
  }

  els.connectForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const entered = els.tokenInput.value.trim();
    if (entered.length === 0) {
      showConnectError('请输入管理 Token。');
      els.tokenInput.focus();
      return;
    }
    clearConnectError();
    token = entered;
    busy = true;
    els.connectSubmit.disabled = true;
    try {
      const response = await apiFetch('/admin/api/sites');
      if (!response.ok) {
        throw new ApiError(await readApiError(response), response.status);
      }
      const data = await response.json();
      els.tokenInput.value = '';
      setConnected(true);
      await loadSites(Array.isArray(data.sites) ? data.sites : []);
      showStatus('已连接。', 'success');
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return;
      }
      token = '';
      setConnected(false);
      showConnectError(error instanceof Error ? error.message : '连接失败。');
    } finally {
      busy = false;
      els.connectSubmit.disabled = false;
    }
  });

  els.publishForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const slug = els.slugInput.value.trim();
    const file = els.fileInput.files && els.fileInput.files[0];
    if (slug.length === 0) {
      showStatus('请输入站点 slug。', 'error');
      els.slugInput.focus();
      return;
    }
    if (!file) {
      showStatus('请选择要发布的文件。', 'error');
      els.fileInput.focus();
      return;
    }

    const formData = new FormData();
    formData.append('file', file);
    const entry = els.entryInput.value;
    if (entry !== '') formData.append('entry', entry);
    const message = els.messageInput.value;
    if (message !== '') formData.append('message', message);

    busy = true;
    els.publishSubmit.disabled = true;
    els.publishSubmit.textContent = '发布中…';
    try {
      const response = await apiFetch(
        `/admin/api/sites/${encodeURIComponent(slug)}/publish`,
        { method: 'POST', body: formData },
      );
      if (!response.ok) {
        throw new ApiError(await readApiError(response), response.status);
      }
      const result = await response.json();
      showPublishResult(result);
      showStatus(`已发布站点 ${result.slug} 的版本 v${result.version}。`, 'success');
      els.fileInput.value = '';
      els.messageInput.value = '';
      els.slugInput.value = result.slug;
      await loadSites();
      await selectSite(result.slug);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      showStatus(error instanceof Error ? error.message : '发布失败。', 'error');
    } finally {
      busy = false;
      els.publishSubmit.disabled = false;
      els.publishSubmit.textContent = '发布';
    }
  });

  els.refreshSites.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    try {
      await loadSites();
      if (selectedSlug !== null) {
        await selectSite(selectedSlug);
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
})();
