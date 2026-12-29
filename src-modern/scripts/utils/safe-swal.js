// ==========================================================================
// Protecciones comunes del navegador (se importa antes que los componentes)
// ==========================================================================
//
// 1. Todo HTML que llega a un cuadro de SweetAlert pasa por DOMPurify: un nombre
//    de cliente como `<img onerror=...>` se muestra, pero nunca se ejecuta.
// 2. Si el servidor rechaza un cambio, se avisa. Antes el error se ignoraba y la
//    pantalla decía "guardado" aunque no fuera cierto.

import Swal from 'sweetalert2';
import DOMPurify from 'dompurify';

const HTML_FIELDS = [
  'title',
  'html',
  'footer',
  'confirmButtonText',
  'cancelButtonText',
  'denyButtonText',
  'iconHtml',
  'loaderHtml',
];

const clean = (value) => (typeof value === 'string' ? DOMPurify.sanitize(value) : value);
const originalFire = Swal.fire;

Swal.fire = function safeFire(...args) {
  if (args.length > 0 && args[0] && typeof args[0] === 'object') {
    const options = { ...args[0] };
    for (const field of HTML_FIELDS) if (field in options) options[field] = clean(options[field]);
    return originalFire.call(this, options);
  }
  return originalFire.apply(this, args.map(clean));
};

const originalFetch = window.fetch.bind(window);

window.fetch = async (input, init = {}) => {
  const response = await originalFetch(input, init);
  const url = typeof input === 'string' ? input : input?.url || '';
  const method = (init.method || 'GET').toUpperCase();
  if (!url.startsWith('/api/') || url.startsWith('/api/auth/') || method === 'GET') return response;

  if (response.status === 401) {
    window.location.replace('./login.html');
  } else if (response.status >= 400) {
    const data = await response.clone().json().catch(() => ({}));
    // Espera a que se cierre el aviso de éxito que muestra la pantalla
    setTimeout(() => {
      Swal.fire({
        icon: 'error',
        title: 'El servidor no guardó el cambio',
        text: data.error || 'Intenta de nuevo.',
        confirmButtonColor: '#ff5722',
      }).then(() => window.dispatchEvent(new CustomEvent('omnistore:server-rejected')));
    }, 300);
  }
  return response;
};
