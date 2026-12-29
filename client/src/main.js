import './style.css';

// Global error tracking
window.onerror = (msg, url, line, col, error) => {
  console.error('[GLOBAL ERROR]', { msg, url, line, col, error });
};
window.onunhandledrejection = (event) => {
  console.error('[UNHANDLED REJECTION]', event.reason);
};
import { api } from './api.js';
import { renderLogin } from './views/login.js';
import { renderDashboard } from './views/dashboard.js';
import { renderSettings } from './views/settings.js';
import { operationKey } from './views/deployment-status.js';
import { renderBastyon } from './views/bastyon.js';
import { renderBastyonAuto } from './views/bastyon-auto.js';
import { renderGdriveAuto } from './views/gdrive-auto.js';

let currentUser = null;

// Don't let the browser restore the previous view's scroll offset on reload
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

function resumeView() {
  const returning = sessionStorage.getItem('yt2gd-return-to-settings');
  sessionStorage.removeItem('yt2gd-return-to-settings');
  navigate(returning || sessionStorage.getItem(operationKey) ? 'settings' : 'dashboard');
}

function login(message) {
  currentUser = null;
  renderLogin(username => {
    currentUser = username;
    resumeView();
  }, message);
}

function navigate(view) {
  window.scrollTo({ top: 0, behavior: 'instant' });
  if (view === 'logout' || view === 'deployment-login') {
    login(view === 'deployment-login' ? 'Sign in again to resume deployment status.' : undefined);
    return;
  }
  if (view === 'dashboard') {
    renderDashboard(currentUser, navigate);
    return;
  }
  if (view === 'bastyon') {
    renderBastyon(currentUser, navigate);
    return;
  }
  if (view === 'bastyon-auto') {
    renderBastyonAuto(currentUser, navigate);
    return;
  }
  if (view === 'gdrive-auto') {
    renderGdriveAuto(currentUser, navigate);
    return;
  }
  if (view === 'settings') {
    renderSettings(currentUser, navigate);
    return;
  }
}

// On load, check if there is an existing session.
(async () => {
  try {
    const data = await api.me();
    currentUser = data.username;
    resumeView();
  } catch {
    login(sessionStorage.getItem(operationKey) ? 'Sign in again to resume deployment status.' : undefined);
  }
})();
