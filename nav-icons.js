/* ══════════════════════════════════════════
   FreeUpper navigation icons — one shared definition.
   Load before bottom-nav.js / side-nav.js:
     <script src="nav-icons.js" defer></script>
     <script src="bottom-nav.js" defer></script>
     <script src="side-nav.js" defer></script>
   Each value is the inner markup of a 24×24 outline SVG;
   stroke colour/width/caps come from the consuming CSS
   (currentColor via stroke), except where a glyph pins
   its own stroke-width below.
══════════════════════════════════════════ */
(function () {
  'use strict';
  if (window.FreeUpperNavIcons) return;
  window.FreeUpperNavIcons = Object.freeze({
    home: '<path d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-4 0a1 1 0 01-1-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 01-1 1"/>',
    search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    // Stack Plus: layered rounded squares with a plus in the front card.
    create: '<path d="M9.5 5.5A2.5 2.5 0 0 1 12 3h6.5A2.5 2.5 0 0 1 21 5.5V12a2.5 2.5 0 0 1-2.5 2.5" stroke-width="2"/><rect x="3" y="8.5" width="13" height="13" rx="3.5" stroke-width="2"/><path d="M9.5 12.2v5.6M6.7 15h5.6" stroke-width="2.3"/>',
    // Play Orbit: an open orbit ring with an arrowhead, play triangle inside.
    video: '<path d="M19.8 9.2A8.25 8.25 0 1 1 15.5 4.5"/><path d="M12.6 5L15.5 4.5L14 1.9"/><path d="M10 9.2l5.2 2.8L10 14.8z"/>'
  });
})();
