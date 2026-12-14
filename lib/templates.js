'use strict';

function renderAdminLoginPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Owner Sign In | PonyPals757</title>
  <meta name="robots" content="noindex">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Karla:wght@400;500;700&family=Young+Serif&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/css/style.css">
  <link rel="stylesheet" href="/css/admin.css">
</head>
<body>
  <main class="login-wrap">
    <div class="login-card">
      <h1>Owner portal</h1>
      <p>Sign in to view and manage party requests.</p>
      <div id="loginError" class="form-error" role="alert"></div>
      <form id="adminLoginForm" method="POST" action="/api/admin/login">
        <div class="field">
          <label for="username">Username</label>
          <input type="text" id="username" name="username" class="input" autocomplete="username" required autofocus>
        </div>
        <div class="field">
          <label for="password">Password</label>
          <input type="password" id="password" name="password" class="input" autocomplete="current-password" required>
        </div>
        <button type="submit" id="loginBtn" class="btn btn-primary login-submit">Sign in</button>
      </form>
      <a href="/" class="login-back">Back to website</a>
    </div>
  </main>
  <script src="/js/login.js"></script>
</body>
</html>`;
}

function renderAdminUnconfiguredPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Owner Portal Unavailable | PonyPals757</title>
  <meta name="robots" content="noindex">
  <link rel="stylesheet" href="/css/style.css">
  <link rel="stylesheet" href="/css/admin.css">
</head>
<body>
  <main class="container unconfigured-wrap">
    <h1>Owner portal is unavailable</h1>
    <p>Sign-in is currently disabled. Please contact the site administrator to complete configuration.</p>
    <p class="unconfigured-back"><a href="/" class="text-link">Back to website</a></p>
  </main>
</body>
</html>`;
}

module.exports = {
  renderAdminLoginPage,
  renderAdminUnconfiguredPage
};
