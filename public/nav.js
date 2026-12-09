/* nav.js — the one menu bar every LiveControl page shares.
 *
 *   <header class="header lc-nav" data-page="mixer" data-title="Monitor mix">
 *     …page-specific buttons (become the bar's actions)…
 *     <h1 data-nav-title>…</h1>      optional: replaces the plain title
 *     <div data-nav-end>…</div>      optional: replaces the connection dot
 *   </header>
 *   <script src="nav.js"></script>   ← right after the header
 *
 * Layout, same on every page:
 *   [LC] Title        Setlist · Canvas · Mixer · Lyrics │ page actions │ Comms ● 
 * On phones the page links fold into one menu button showing where you are.
 * window.LCNav.setConnected(bool) drives the default connection dot.
 */
(() => {
  'use strict';
  // Theme: "stage" is the default since 4.0. Devices that were on the old
  // default are moved over once; a theme picked after that is respected.
  try {
    if (localStorage.getItem('lc-theme-v') !== '4') {
      localStorage.setItem('lc-theme', 'stage');
      localStorage.setItem('lc-theme-v', '4');
    }
    document.documentElement.setAttribute('data-theme', localStorage.getItem('lc-theme') || 'stage');
  } catch {}

  const PAGES = [
    { id: 'setlist', href: '/',       icon: 'fa-list-ol',           label: 'Setlist' },
    { id: 'canvas',  href: '/canvas', icon: 'fa-table-cells-large', label: 'Canvas' },
    { id: 'mixer',   href: '/mixer',  icon: 'fa-headphones',        label: 'Mixer' },
    { id: 'lyrics',  href: '/lyrics', icon: 'fa-microphone-lines',  label: 'Lyrics' },
  ];
  const header = document.querySelector('header.lc-nav');
  if (!header) return;
  const pageId = header.dataset.page || '';
  const current = PAGES.find((p) => p.id === pageId);

  const children = [...header.children];
  const titleEl = children.find((c) => c.hasAttribute('data-nav-title'));
  const endEl = children.find((c) => c.hasAttribute('data-nav-end'));
  const actions = children.filter((c) => c !== titleEl && c !== endEl);
  header.replaceChildren();

  // Left: logo (home) + title
  const left = document.createElement('div');
  left.className = 'header-left';
  const logo = document.createElement('a');
  logo.className = 'logo';
  logo.href = '/';
  logo.title = 'LiveControl — setlist';
  logo.textContent = 'LC';
  left.appendChild(logo);
  if (titleEl) left.appendChild(titleEl);
  else if (header.dataset.title) {
    const h = document.createElement('h1');
    h.className = 'header-title header-title--static';
    h.textContent = header.dataset.title;
    left.appendChild(h);
  }

  // Right: pages · actions · comms · status
  const right = document.createElement('div');
  right.className = 'header-right';

  const pagesWrap = document.createElement('div');
  pagesWrap.className = 'lc-pages-wrap';
  const pagesToggle = document.createElement('button');
  pagesToggle.type = 'button';
  pagesToggle.className = 'mb-item lc-pages-toggle';
  pagesToggle.setAttribute('aria-haspopup', 'true');
  pagesToggle.setAttribute('aria-expanded', 'false');
  pagesToggle.setAttribute('aria-label', 'Pages');
  pagesToggle.innerHTML = '<i class="fa-solid fa-bars mb-icon" aria-hidden="true"></i>';
  const pages = document.createElement('nav');
  pages.className = 'menubar lc-pages';
  pages.setAttribute('aria-label', 'Pages');
  for (const p of PAGES) {
    const a = document.createElement('a');
    a.className = 'mb-item lc-page';
    a.href = p.href;
    a.title = p.label;
    a.setAttribute('aria-label', p.label);
    if (p.id === pageId) a.setAttribute('aria-current', 'page');
    a.innerHTML = `<i class="fa-solid ${p.icon} mb-icon" aria-hidden="true"></i><span class="mb-label">${p.label}</span>`;
    pages.appendChild(a);
  }
  // Phones: Comms lives in this menu too (the bar button is hidden there).
  const commsItem = document.createElement('button');
  commsItem.type = 'button';
  commsItem.className = 'mb-item lc-page lc-page-comms';
  commsItem.setAttribute('data-comms-open', '');
  commsItem.innerHTML = '<i class="fa-solid fa-comment-dots mb-icon" aria-hidden="true"></i><span class="mb-label">Comms</span>';
  pages.appendChild(commsItem);
  pages.addEventListener('click', () => { pagesWrap.classList.remove('open'); pagesToggle.setAttribute('aria-expanded', 'false'); });
  pagesWrap.append(pagesToggle, pages);
  pagesToggle.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = !pagesWrap.classList.contains('open');
    pagesWrap.classList.toggle('open', open);
    pagesToggle.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', (e) => {
    if (!pagesWrap.contains(e.target)) { pagesWrap.classList.remove('open'); pagesToggle.setAttribute('aria-expanded', 'false'); }
  });
  right.appendChild(pagesWrap);

  if (actions.length) {
    right.appendChild(Object.assign(document.createElement('span'), { className: 'lc-divider' }));
    const bar = document.createElement('div');
    bar.className = 'menubar lc-actions';
    bar.append(...actions);
    right.appendChild(bar);
  }

  const comms = document.createElement('button');
  comms.type = 'button';
  comms.className = 'mb-item lc-comms';
  comms.setAttribute('data-comms-open', '');
  comms.title = 'Comms: quick messages to crew and band';
  comms.setAttribute('aria-label', 'Comms');
  comms.innerHTML = '<i class="fa-solid fa-comment-dots mb-icon" aria-hidden="true"></i><span class="mb-label">Comms</span>';
  right.appendChild(comms);

  let dot = null;
  if (endEl) right.appendChild(endEl);
  else {
    const status = document.createElement('div');
    status.className = 'conn-status';
    dot = document.createElement('div');
    dot.className = 'conn-dot';
    dot.title = 'Connecting…';
    status.appendChild(dot);
    right.appendChild(status);
  }

  header.append(left, right);

  window.LCNav = {
    setConnected(ok) {
      if (!dot) return;
      dot.className = `conn-dot ${ok ? 'connected' : 'disconnected'}`;
      dot.title = ok ? 'Connected to Ableton Live' : 'Not connected to Ableton Live';
    },
  };
})();
