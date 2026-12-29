// ==============================================================================
// OmniStore - Authentication & Session Management Service
// ==============================================================================

import Swal from 'sweetalert2';
import './safe-swal.js';
import { getUsersList, saveUsersList } from './store-data.js';
import { canAccessPage, applySidebarPermissions, hasPermission, getUserPermissions, MODULES_PERMISSIONS_CONFIG } from './permissions-service.js';
import { recordLoginEvent, syncCurrentSession } from './session-tracker.js';

const SESSION_STORAGE_KEY = 'omnistore_user_session';

/**
 * Datos visibles del usuario actual (nombre, rol, foto). Son solo para dibujar la
 * pantalla: quien autoriza es el servidor, con la cookie de sesión.
 */
export function getCurrentUser() {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const user = JSON.parse(raw);
    if ('password' in user || 'password_hash' in user) {
      // Versiones anteriores guardaban la contraseña en el navegador: se borra.
      delete user.password;
      delete user.password_hash;
      localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(user));
    }
    return user;
  } catch (e) {
    console.error('Error reading user session:', e);
    return null;
  }
}

/**
 * Check if a user is currently logged in
 */
export function isAuthenticated() {
  return getCurrentUser() !== null;
}

async function postAuth(path, body, method = 'POST') {
  let response;
  try {
    response = await fetch(`/api/auth/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    return { success: false, error: 'No hay conexión con el servidor. Intenta de nuevo.' };
  }
  const data = await response.json().catch(() => null);
  if (!data) return { success: false, error: 'El servidor de OmniStore no está disponible.' };
  return data;
}

/** Inicia sesión. Solo el servidor decide si las credenciales son correctas. */
export async function loginUser(email, password, remember = true) {
  if (!(email || '').trim() || !password) {
    return { success: false, error: 'Por favor ingresa tu correo electrónico y contraseña.' };
  }
  const data = await postAuth('login', { email: email.trim(), password, remember });
  if (!data.success) return { success: false, error: data.error || 'Credenciales inválidas.' };
  saveSession({ ...data.user, loggedAt: new Date().toISOString() });
  recordLoginEvent(getCurrentUser(), false).catch(() => {});
  return { success: true, user: data.user, redirectUrl: getRedirectForRole(data.user.role) };
}

/** Crea una cuenta de cliente. El rol lo asigna el servidor. */
export async function registerUser({ name, email, password }) {
  const data = await postAuth('register', { name, email, password });
  if (!data.success) return { success: false, error: data.error || 'No se pudo crear la cuenta.' };
  saveSession({ ...data.user, loggedAt: new Date().toISOString() });
  return { success: true, user: data.user, redirectUrl: './marketplace.html' };
}

/** Cambia la contraseña; el servidor exige la actual. */
export function changePassword(currentPassword, newPassword) {
  return postAuth('change-password', { currentPassword, newPassword });
}

let verification = null;

/**
 * Confirma con el servidor quién es el usuario y corrige lo que diga el navegador
 * (por ejemplo, un rol alterado a mano). Devuelve null si no hay sesión válida.
 */
export function verifySession({ force = false } = {}) {
  if (!verification || force) {
    verification = (async () => {
      const response = await fetch('/api/auth/me', { cache: 'no-store' }).catch(() => null);
      const data = response?.ok ? await response.json().catch(() => null) : null;
      if (!data?.success) {
        if (localStorage.getItem(SESSION_STORAGE_KEY)) {
          localStorage.removeItem(SESSION_STORAGE_KEY);
          window.dispatchEvent(new CustomEvent('omnistore:auth-changed', { detail: null }));
        }
        return null;
      }
      const { loggedAt, bio } = getCurrentUser() || {};
      saveSession({ ...data.user, loggedAt, bio });
      return data.user;
    })();
  }
  return verification;
}

/**
 * Save user session to localStorage
 */
function saveSession(userSession) {
  try {
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(userSession));
    window.dispatchEvent(new CustomEvent('omnistore:auth-changed', { detail: userSession }));
  } catch (e) {
    console.error('Could not save session:', e);
  }
}

/**
 * Log out current user
 */
export async function logoutUser() {
  await postAuth('logout', {});
  try {
    localStorage.removeItem(SESSION_STORAGE_KEY);
    window.dispatchEvent(new CustomEvent('omnistore:auth-changed', { detail: null }));
  } finally {
    window.location.replace('./login.html');
  }
}

/**
 * Determine redirection URL based on user role
 */
export function getRedirectForRole(role) {
  switch (role) {
    case 'admin':
      return './index.html';
    case 'vendor':
      return './orders.html';
    case 'customer':
    default:
      return './marketplace.html';
  }
}

let serverConfirmed = false;

/**
 * Enforce authentication and granular permissions on protected admin pages
 */
export function enforceAuthAndRoles() {
  const currentPage = document.body?.dataset?.page || '';
  const publicPages = ['login', 'register', 'forgot-password', 'reset-password', 'two-factor', 'lock-screen', '404', '500', 'maintenance', 'marketplace'];
  
  const path = (window.location.pathname || '').toLowerCase();
  const currentFile = path.substring(path.lastIndexOf('/') + 1) || 'index.html';
  const isPublicPage = publicPages.some(p => path.includes(p)) || publicPages.includes(currentPage) || currentFile === 'marketplace.html';
  
  if (isPublicPage) {
    if (getCurrentUser()) verifySession();
    return;
  }

  // La página permanece oculta hasta que el servidor confirme la sesión
  if (!serverConfirmed) {
    document.documentElement.style.visibility = 'hidden';
    verifySession().then((user) => {
      if (!user) {
        const target = window.location.pathname + window.location.search;
        window.location.replace(`./login.html?redirect=${encodeURIComponent(target)}`);
        return;
      }
      serverConfirmed = true;
      document.documentElement.style.visibility = '';
      enforceAuthAndRoles();
      initUserHeaderDropdown();
    });
    return;
  }

  const currentUser = getCurrentUser();

  // If no user is logged in, immediately redirect to login page replacing history
  if (!currentUser) {
    const targetUrl = window.location.pathname + window.location.search;
    window.location.replace(`./login.html?redirect=${encodeURIComponent(targetUrl)}`);
    return;
  }

  // If role is 'customer', customers must be redirected to the public marketplace
  if (currentUser.role === 'customer') {
    window.location.replace('./marketplace.html');
    return;
  }

  // SuperAdmin has unrestricted access to all pages
  if (currentUser.role === 'admin') {
    applySidebarPermissions(currentUser);
    return;
  }

  // Check granular page permission
  const pageToCheck = currentPage || currentFile;
  const hasAccess = canAccessPage(pageToCheck, currentUser);

  if (!hasAccess) {
    // Find first permitted page fallback
    let fallback = './orders.html';
    if (hasPermission('products.view', currentUser)) fallback = './products.html';
    else if (hasPermission('dashboard.view', currentUser)) fallback = './index.html';
    else if (hasPermission('pos.view', currentUser)) fallback = './pos.html';
    else if (hasPermission('messages.view', currentUser)) fallback = './messages.html';
    else if (hasPermission('help.view', currentUser)) fallback = './help.html';
    else fallback = './marketplace.html';

    const cleanPage = (pageToCheck || '').toLowerCase().replace('.html', '').replace('./', '');
    const foundModule = MODULES_PERMISSIONS_CONFIG.find(m => m.module === cleanPage || m.pageDataAttr === cleanPage || m.pageFile.includes(cleanPage));
    const moduleLabel = foundModule ? foundModule.label : cleanPage.toUpperCase();
    const roleLabel = currentUser.role === 'admin' ? 'SuperAdministrador' : (currentUser.role === 'vendor' ? 'Vendedor / Store Manager' : 'Cliente');

    // Prevent rendering the restricted content while alert is active
    if (document.body) {
      document.body.style.display = 'none';
    }

    Swal.fire({
      icon: 'warning',
      title: 'Acceso Restringido',
      html: `
        <div class="text-center p-2">
          <div class="mb-3">
            <span class="badge bg-danger-subtle text-danger border border-danger-subtle px-3 py-2 fs-6 rounded-pill">
              <i class="bi bi-shield-lock-fill me-1"></i> Módulo No Autorizado
            </span>
          </div>
          <h6 class="fw-bold mb-2 text-body">Módulo: ${moduleLabel}</h6>
          <p class="mb-2 text-body" style="font-size: 0.92rem;">
            Tu cuenta <strong>${currentUser.name || currentUser.email}</strong> (<span class="text-primary fw-semibold">${roleLabel}</span>) no cuenta con permisos asignados por el administrador para acceder a esta sección.
          </p>
          <div class="alert alert-warning py-2 px-3 small mb-0 text-start border-warning-subtle">
            <i class="bi bi-info-circle-fill me-1 text-warning"></i>
            Si necesitas utilizar este módulo, comunícate con el SuperAdministrador para que active tus permisos desde el panel de <strong>Usuarios & Roles</strong>.
          </div>
        </div>
      `,
      confirmButtonText: '<i class="bi bi-arrow-left-circle me-1"></i> Ir a Panel Autorizado',
      confirmButtonColor: '#ff5722',
      allowOutsideClick: false,
      allowEscapeKey: false,
      timer: 6000,
      timerProgressBar: true,
      customClass: {
        popup: 'border border-secondary-subtle shadow-lg bg-body text-body rounded-4'
      }
    }).then(() => {
      window.location.replace(fallback);
    });

    return;
  }

  // Apply visual sidebar & navigation filtering
  applySidebarPermissions(currentUser);
}

// Automatic reactive listeners for bfcache and history back/forward navigation
if (typeof window !== 'undefined') {
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      // Página recuperada con el botón "atrás": se vuelve a preguntar al servidor
      serverConfirmed = false;
      verifySession({ force: true });
    }
    enforceAuthAndRoles();
  });
  window.addEventListener('popstate', () => {
    enforceAuthAndRoles();
  });
}

/**
 * Initializes and binds the user menu / profile dropdown across all pages
 */
export function initUserHeaderDropdown() {
  const currentUser = getCurrentUser();
  const userAvatarEls = document.querySelectorAll('[data-user-avatar]');
  const userNameEls = document.querySelectorAll('[data-user-name]');
  const userRoleEls = document.querySelectorAll('[data-user-role]');
  const logoutBtnEls = document.querySelectorAll('[data-auth-logout]');

  if (currentUser) {
    userAvatarEls.forEach((el) => {
      if (el.tagName === 'IMG') el.src = currentUser.avatar || './assets/images/avatar-placeholder.svg';
    });
    userNameEls.forEach((el) => {
      el.textContent = currentUser.name || currentUser.email;
    });
    userRoleEls.forEach((el) => {
      const roleText = currentUser.role === 'admin' 
        ? 'SuperAdmin' 
        : (currentUser.role === 'vendor' ? 'Vendedor' : 'Cliente');
      const badgeColor = currentUser.role === 'admin' ? 'bg-primary' : (currentUser.role === 'vendor' ? 'bg-info' : 'bg-success');
      el.textContent = roleText;
      el.className = `badge ${badgeColor} ms-2`;
    });
  }

  logoutBtnEls.forEach((btn) => {
    if (btn.dataset.logoutBound) return;
    btn.dataset.logoutBound = 'true';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      logoutUser();
    });
  });
}

/**
 * Updates the active logged-in user session in localStorage, Central Store, and Supabase
 * @param {object} updatedFields - Object with user fields to update (e.g. name, email, phone, city, avatar, etc.)
 * @returns {object|null} The updated user session object
 */
export async function updateCurrentUserSession(changes = {}) {
  const current = getCurrentUser();
  if (!current) return null;

  // Rol, permisos, correo y contraseña nunca se cambian desde aquí
  const allowed = ['name', 'phone', 'city', 'department', 'address', 'avatar', 'bio'];
  const updatedFields = Object.fromEntries(
    Object.entries(changes).filter(([key, value]) => allowed.includes(key) && value !== undefined)
  );

  const saved = await postAuth('profile', updatedFields, 'PUT');
  if (!saved.success) throw new Error(saved.error || 'No se pudo guardar el perfil.');

  const updated = { ...current, ...updatedFields, updatedAt: new Date().toISOString() };
  saveSession(updated);

  // Update in central store users list
  try {
    const users = getUsersList();
    const idx = users.findIndex((u) => u.email && u.email === current.email);
    if (idx !== -1) {
      users[idx] = { ...users[idx], ...updatedFields };
      saveUsersList(users);
    }
  } catch (e) {
    console.warn('Could not update user in central store:', e);
  }

  // Update DOM elements on page
  initUserHeaderDropdown();

  // Dispatch events to update all open tabs and components
  window.dispatchEvent(new CustomEvent('omnistore:auth-changed', { detail: updated }));
  window.dispatchEvent(new CustomEvent('omnistore:user-updated', { detail: updated }));

  return updated;
}

