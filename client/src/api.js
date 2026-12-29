/**
 * Thin API client that wraps fetch calls.
 * Always sends cookies (session) with each request.
 */

const BASE = '/api';
const readMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
let csrfToken;
let tokenRequest;

function getCsrfToken() {
  if (csrfToken) return Promise.resolve(csrfToken);
  tokenRequest ??= request('GET', '/auth/csrf', null, { cache: 'no-store', signal: AbortSignal.timeout(8000) })
    .then(data => {
      if (!data.csrfToken) throw new Error('Could not obtain a security token.');
      return (csrfToken = data.csrfToken);
    })
    .finally(() => { tokenRequest = undefined; });
  return tokenRequest;
}

async function request(method, path, body = null, options = {}) {
  const opts = {
    method,
    credentials: 'include',
    ...options,
    headers: { ...options.headers }
  };
  if (!readMethods.has(method)) opts.headers['X-CSRF-Token'] = await getCsrfToken();
  if (body instanceof FormData) {
    opts.body = body;
  } else if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 || data.code === 'CSRF_INVALID') csrfToken = undefined;
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.code;
    if (Array.isArray(data.watchers)) err.details = { watchers: data.watchers };
    throw err;
  }
  if (path === '/auth/login') csrfToken = data.csrfToken;
  if (path === '/auth/logout') csrfToken = undefined;
  return data;
}

export const api = {
  login: (username, password) => request('POST', '/auth/login', { username, password }),
  logout: () => request('POST', '/auth/logout'),
  me: () => request('GET', '/auth/me'),
  getSettings: () => request('GET', '/auth/settings'),
  saveSettings: (data) => request('POST', '/auth/settings', data),
  transfer: (url, format, quality, isLive, torrentMode, startBatchIndex = 0, uploadToDrive = true, audioLanguage = 'original', resumeId = null) => request('POST', '/transfer', { url, format, quality, isLive, torrentMode, startBatchIndex, uploadToDrive, audioLanguage, resumeId }),
  cancelTransfer: (transferId = null) => request('POST', '/transfer/cancel', transferId ? { transferId } : null),
  getInfo: () => request('GET', '/auth/info'),
  cookieProfiles: {
    list: () => request('GET', '/auth/cookie-profiles'),
    create: (name, file) => {
      const data = new FormData();
      data.append('name', name);
      data.append('cookies', file);
      return request('POST', '/auth/cookie-profiles', data);
    },
    replace: (id, file) => {
      const data = new FormData();
      data.append('cookies', file);
      return request('PUT', `/auth/cookie-profiles/${id}`, data);
    },
    remove: id => request('DELETE', `/auth/cookie-profiles/${id}`),
    order: ids => request('PUT', '/auth/cookie-profiles/order', { ids }),
    test: id => request('POST', `/auth/cookie-profiles/${id}/test`),
  },
  getCookiesStatus: () => request('GET', '/auth/cookies/status'),
  deleteCookies: () => request('DELETE', '/auth/cookies'),
  getTransferList: () => request('GET', '/transfer/list'),
  getSystemStatus: () => request('GET', '/system/status'),
  clearTmp: () => request('POST', '/system/clear-tmp'),
  uploadFiles: (artifactId) => request('POST', '/system/upload-files', { artifactId }),
  getYtdlpVersion: () => request('GET', '/system/ytdlp-version'),
  updateYtdlp: () => request('POST', '/system/update-ytdlp'),
  restoreYtdlp: () => request('POST', '/system/restore-ytdlp'),
  getCommits: () => request('GET', '/system/commits'),
  getAppOperation: (signal) => request('GET', '/system/app-operation', null, { signal, cache: 'no-store' }),
  updateApp: () => request('POST', '/system/update-app', null, {
    headers: { 'X-YT2GD-Deploy': '1' }, signal: AbortSignal.timeout(45_000),
  }),
  rollbackApp: (hash) => request('POST', '/system/rollback-app', { hash }, {
    headers: { 'X-YT2GD-Deploy': '1' }, signal: AbortSignal.timeout(45_000),
  }),

  /**
   * Upload a cookies.txt file (multipart/form-data).
   */
  uploadCookies: async (file) => {
    const formData = new FormData();
    formData.append('cookies', file);
    return request('POST', '/auth/cookies', formData);
  },

  /**
   * Open an SSE connection for transfer progress.
   * Returns the EventSource object. Caller is responsible for closing it.
   */
  openProgressStream: () => new EventSource(`${BASE}/transfer/progress`, { withCredentials: true }),

  // --------------------------------------------------------------------------
  // Bastyon Uploader
  // --------------------------------------------------------------------------
  bastyon: {
    getAccounts: () => request('GET', '/bastyon/accounts'),
    addAccount: (name, wif) => request('POST', '/bastyon/accounts', { name, wif }),
    deleteAccount: (id) => request('DELETE', `/bastyon/accounts/${id}`),

    vaultStatus: () => request('GET', '/bastyon/vault/status'),
    unlockVault: (passphrase) => request('POST', '/bastyon/vault/unlock', { passphrase }),
    lockVault: () => request('POST', '/bastyon/vault/lock'),
    setPassphrase: (passphrase) => request('POST', '/bastyon/vault/passphrase', { passphrase }),

    download: (url, accountId, format, quality, audioLanguage) =>
      request('POST', '/bastyon/download', { url, accountId, format, quality, audioLanguage }),
    cancel: () => request('POST', '/bastyon/cancel'),

    getDrafts: () => request('GET', '/bastyon/drafts'),
    getDraft: (id) => request('GET', `/bastyon/drafts/${id}`),
    updateDraft: (id, data) => request('PUT', `/bastyon/drafts/${id}`, data),
    deleteDraft: (id) => request('DELETE', `/bastyon/drafts/${id}`),
    publishDraft: (id) => request('POST', `/bastyon/drafts/${id}/publish`),
    draftDelivery: id => request('GET', `/bastyon/drafts/${id}/delivery`),
    draftRetry: (id, data) => request('POST', `/bastyon/drafts/${id}/retry`, data),
    draftResolve: (id, data) => request('POST', `/bastyon/drafts/${id}/resolve`, data),

    getStorage: () => request('GET', '/bastyon/storage'),
    clearStaging: () => request('POST', '/bastyon/staging/clear'),

    /**
     * Open an SSE connection for Bastyon download/publish progress.
     * Returns the EventSource object. Caller is responsible for closing it.
     */
    openProgressStream: () => new EventSource(`${BASE}/bastyon/progress`, { withCredentials: true }),

    // ------------------------------------------------------------------------
    // Bastyon Auto-Upload watchers (channel / playlist monitors)
    // ------------------------------------------------------------------------
    watchers: {
      list: () => request('GET', '/bastyon/watchers'),
      get: (id) => request('GET', `/bastyon/watchers/${id}`),
      jobs: (id, cursor) => request('GET', `/bastyon/watchers/${id}/jobs${cursor ? '?cursor=' + encodeURIComponent(cursor) : ''}`),
      retryJob: (id, jobId, data) => request('POST', `/bastyon/watchers/${id}/jobs/${encodeURIComponent(jobId)}/retry`, data),
      resolveJob: (id, jobId, data) => request('POST', `/bastyon/watchers/${id}/jobs/${encodeURIComponent(jobId)}/resolve`, data),
      create: (data) => request('POST', '/bastyon/watchers', data),
      update: (id, data) => request('PUT', `/bastyon/watchers/${id}`, data),
      remove: (id) => request('DELETE', `/bastyon/watchers/${id}`),
      previewText: (settings, metadata) => request('POST', '/bastyon/watchers/preview-text', { settings, metadata }),
      preview: (id, action, patch) => request('POST', `/bastyon/watchers/${id}/preview`, { action, patch }),
      checkNow: (id, options) => request('POST', `/bastyon/watchers/${id}/check`, options),
      reset: (id, confirmation) => request('POST', `/bastyon/watchers/${id}/reset`, confirmation),
    },
  },

  // --------------------------------------------------------------------------
  // Google Drive Auto (channel/playlist watchers → Drive folders)
  // --------------------------------------------------------------------------
  gdriveAuto: {
    watchers: {
      list: () => request('GET', '/gdrive/watchers'),
      get: (id) => request('GET', `/gdrive/watchers/${id}`),
      jobs: (id, cursor) => request('GET', `/gdrive/watchers/${id}/jobs${cursor ? '?cursor=' + encodeURIComponent(cursor) : ''}`),
      retryJob: (id, jobId, data) => request('POST', `/gdrive/watchers/${id}/jobs/${encodeURIComponent(jobId)}/retry`, data),
      resolveJob: (id, jobId, data) => request('POST', `/gdrive/watchers/${id}/jobs/${encodeURIComponent(jobId)}/resolve`, data),
      create: (data) => request('POST', '/gdrive/watchers', data),
      update: (id, data) => request('PUT', `/gdrive/watchers/${id}`, data),
      remove: (id) => request('DELETE', `/gdrive/watchers/${id}`),
      retention: (id) => request('GET', `/gdrive/watchers/${id}/retention`),
      adopt: (id, configVersion, fileIds) => request('POST', `/gdrive/watchers/${id}/adopt`, { configVersion, fileIds }),
      createDestination: (id, configVersion) => request('POST', `/gdrive/watchers/${id}/destination`, { action: 'create', configVersion }),
      preview: (id, action, patch) => request('POST', `/gdrive/watchers/${id}/preview`, { action, patch }),
      checkNow: (id, options) => request('POST', `/gdrive/watchers/${id}/check`, options),
      reset: (id, confirmation) => request('POST', `/gdrive/watchers/${id}/reset`, confirmation),
    },
  },
};
