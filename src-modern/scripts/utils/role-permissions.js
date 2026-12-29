// ==============================================================================
// OmniStore - Roles y permisos (fuente única para el navegador y el servidor)
// El navegador los usa para mostrar u ocultar opciones; el servidor
// (server/security.js) es quien realmente autoriza cada operación.
// ==============================================================================

export const ROLE_DEFAULT_PERMISSIONS = {
  admin: ['*'], // SuperAdmin has wildcard full access to all features

  vendor: [
    'dashboard.view',
    'pos.view',
    'pos.create_sale',
    'pos.print_ticket',
    'products.view',
    'products.create',
    'products.edit',
    'products.kardex',
    'products.suppliers',
    'products.export',
    'orders.view',
    'orders.edit_status',
    'orders.shipping',
    'orders.export',
    'messages.view',
    'messages.send',
    'calendar.view',
    'calendar.manage',
    'help.view',
    'help.tickets',
  ],

  support: [
    'dashboard.view',
    'orders.view',
    'users.view',
    'users.reviews',
    'messages.view',
    'messages.send',
    'calendar.view',
    'help.view',
    'help.tickets',
  ],

  accountant: [
    'dashboard.view',
    'orders.view',
    'orders.payments',
    'orders.export',
    'reports.view',
    'reports.dian',
    'reports.export',
    'help.view',
  ],

  customer: ['marketplace.view', 'help.view'],
};

/** Roles con acceso al panel. Un cliente nunca recibe permisos del panel. */
export const STAFF_ROLES = ['admin', 'vendor', 'support', 'accountant'];

export function resolvePermissions(user) {
  if (!user) return [];
  if (user.role === 'admin') return ['*'];
  if (!STAFF_ROLES.includes(user.role)) return ROLE_DEFAULT_PERMISSIONS.customer;
  if (Array.isArray(user.permissions) && user.permissions.length > 0) return user.permissions;
  return ROLE_DEFAULT_PERMISSIONS[user.role] || [];
}

export function userCan(user, permissionId) {
  const list = resolvePermissions(user);
  return (
    list.includes('*') ||
    list.includes(permissionId) ||
    list.includes(`${permissionId.split('.')[0]}.*`)
  );
}
