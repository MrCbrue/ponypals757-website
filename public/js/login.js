/**
 * PonyPals757 - owner portal sign-in form handler
 */
document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('adminLoginForm');
  const errorEl = document.getElementById('loginError');
  const btn = document.getElementById('loginBtn');
  if (!form || !errorEl || !btn) return;

  form.addEventListener('submit', async e => {
    e.preventDefault();
    errorEl.classList.remove('visible');
    errorEl.textContent = '';
    btn.disabled = true;
    btn.textContent = 'Signing in...';

    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: form.username.value,
          password: form.password.value
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        window.location.href = '/admin';
        return;
      }
      errorEl.textContent = data.message || 'Invalid username or password.';
      errorEl.classList.add('visible');
    } catch (_) {
      errorEl.textContent = 'Could not reach the server. Please try again.';
      errorEl.classList.add('visible');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sign in';
    }
  });
});
