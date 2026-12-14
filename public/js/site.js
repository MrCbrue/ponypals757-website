/**
 * PonyPals757 - shared progressive enhancements and helpers (strict CSP compatible)
 */
(() => {
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  window.PonyPals = { escapeHtml };

  document.addEventListener('DOMContentLoaded', () => {
    // Custom logo swap: show custom /logo image when loaded, hide fallback SVG; remove on error
    document.querySelectorAll('img.logo-custom').forEach(img => {
      const showCustomLogo = () => {
        img.classList.add('loaded');
        const fallback = img.previousElementSibling;
        if (fallback) fallback.style.display = 'none';
      };
      const removeBrokenLogo = () => img.remove();

      if (img.complete) {
        if (img.naturalWidth > 0) showCustomLogo();
        else removeBrokenLogo();
      } else {
        img.addEventListener('load', showCustomLogo, { once: true });
        img.addEventListener('error', removeBrokenLogo, { once: true });
      }
    });

    // Optional hero photo: remove broken image so color fallback shows cleanly
    document.querySelectorAll('.hero-photo img').forEach(img => {
      const removeBroken = () => img.remove();
      if (img.complete && img.naturalWidth === 0) {
        removeBroken();
      } else {
        img.addEventListener('error', removeBroken, { once: true });
      }
    });

    // Print confirmation link
    document.querySelectorAll('[data-action="print"]').forEach(el => {
      el.addEventListener('click', e => {
        e.preventDefault();
        window.print();
      });
    });
  });
})();
