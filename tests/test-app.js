/**
 * PonyPals Test Suite
 * Tests request handling, validation, party request input box persistence, and admin workflows.
 */

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Run against a throwaway copy of the requests file so tests never touch real bookings
const tmpRequestsFile = path.join(os.tmpdir(), `ponypals-test-requests-${process.pid}.json`);
fs.copyFileSync(path.join(__dirname, '..', 'data', 'requests.json'), tmpRequestsFile);
process.env.PONYPALS_REQUESTS_FILE = tmpRequestsFile;
process.on('exit', () => {
  try { fs.unlinkSync(tmpRequestsFile); } catch (_) { /* already gone */ }
});

const { handleRequest, HOST, parseEnvContent, loadDotEnv, resolveBindHost, resolveBindPort, _resetRateLimits, _setDiscordNotifier } = require('../server.js');
const { isValidDiscordWebhookUrl, buildDiscordOrderPayload, sendDiscordOrderNotification } = require('../lib/discord.js');

class MockRequest extends EventEmitter {
  constructor(method, url, body = null, headers = {}, options = {}) {
    super();
    this.method = method;
    this.url = url;
    this.headers = { host: '127.0.0.1:3000', ...headers };
    this.socket = {
      remoteAddress: options.remoteAddress || '127.0.0.1',
      encrypted: Boolean(options.encrypted)
    };
    this._body = options.rawBody !== undefined
      ? options.rawBody
      : (body !== null && body !== undefined ? JSON.stringify(body) : null);
  }

  destroy() {
    this._destroyed = true;
  }

  start() {
    process.nextTick(() => {
      if (this._body) {
        this.emit('data', Buffer.from(this._body));
      }
      if (!this._destroyed) {
        this.emit('end');
      }
    });
  }
}

class MockResponse {
  constructor() {
    this.statusCode = 200;
    this.headers = {};
    this.bodyChunks = [];
    this.ended = false;
  }

  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    this.headers = { ...this.headers, ...headers };
  }

  setHeader(name, value) {
    this.headers[name] = value;
  }

  write(chunk) {
    if (chunk) this.bodyChunks.push(Buffer.from(chunk));
  }

  end(chunk) {
    if (chunk) this.bodyChunks.push(Buffer.from(chunk));
    this.ended = true;
    if (this._resolve) {
      const fullBuffer = Buffer.concat(this.bodyChunks);
      const isJson = (this.headers['Content-Type'] || '').includes('application/json');
      const bodyStr = fullBuffer.toString('utf-8');
      this._resolve({
        statusCode: this.statusCode,
        headers: this.headers,
        rawBody: fullBuffer,
        text: bodyStr,
        json: isJson && bodyStr ? JSON.parse(bodyStr) : null
      });
    }
  }

  waitForResponse() {
    return new Promise(resolve => {
      this._resolve = resolve;
    });
  }
}

async function simulate(method, url, body = null, headers = {}, options = {}) {
  const req = new MockRequest(method, url, body, headers, options);
  const res = new MockResponse();
  const promise = res.waitForResponse();
  handleRequest(req, res);
  req.start();
  return promise;
}

async function runTests() {
  console.log('--- Starting PonyPals Test Suite ---');
  let passed = 0;
  let failed = 0;

  function assert(condition, message) {
    if (condition) {
      console.log(`  ✅ PASS: ${message}`);
      passed++;
    } else {
      console.error(`  ❌ FAIL: ${message}`);
      failed++;
    }
  }

  const prevUser = process.env.ADMIN_USER;
  const prevPass = process.env.ADMIN_PASSWORD;
  const prevDiscordWebhook = process.env.DISCORD_WEBHOOK_URL;
  delete process.env.DISCORD_WEBHOOK_URL;

  try {
    // 0. Default bind host
    console.log('\nTest 0: Localhost binding configuration');
    assert(HOST === '127.0.0.1', `Default bind host is 127.0.0.1 (got ${HOST})`);

    // 1. GET /
    console.log('\nTest 1: Serving Homepage (index.html)');
    const resHome = await simulate('GET', '/');
    assert(resHome.statusCode === 200, 'Home returns status 200');
    assert(resHome.text.includes('PonyPals757'), 'Home contains PonyPals757 brand name');
    assert(!resHome.text.includes('id="surfaceType"'), 'Home has removed the setting dropdown');
    assert(resHome.text.includes('Hampton, Virginia'), 'Home states Hampton, Virginia location');
    assert(resHome.text.includes('specialRequests'), 'Home contains party request input box');
    assert(resHome.text.includes('pkgSelectContainer'), 'Home contains package selector');
    for (const pkgName of ['Pony Party', 'Lesson', 'Pony Play Date', 'Pony Ride', 'Pony Rental for Photos']) {
      assert(resHome.text.includes(pkgName), `Home lists package: ${pkgName}`);
    }
    for (const placeholder of ['Buttercup', 'Starlight', 'Barnaby', 'Peaches', 'Springfield', 'Little Buckaroo', 'Classic Carousel', 'Unicorn Gala', 'Oakwood', 'Meadowbrook', 'Pleasantville', 'Riverside']) {
      assert(!resHome.text.includes(placeholder), `Home has no placeholder: ${placeholder}`);
    }
    assert(resHome.text.includes('https://www.tiktok.com/@pony.pals.757'), 'Home includes TikTok link');
    assert(resHome.text.includes('https://www.facebook.com/profile.php?id=61594421230655'), 'Home includes Facebook link');
    assert(resHome.text.includes('https://www.instagram.com/ponypals_757'), 'Home includes Instagram link');
    assert(resHome.text.includes('(757) 920-2340'), 'Home includes phone number (757) 920-2340');

    // 2. GET /api/ponies
    console.log('\nTest 2: GET /api/ponies');
    const resPonies = await simulate('GET', '/api/ponies');
    assert(resPonies.statusCode === 200, 'Ponies API returns status 200');
    assert(resPonies.json.success === true, 'Ponies API success is true');
    assert(Array.isArray(resPonies.json.ponies) && resPonies.json.ponies.length === 0, 'Placeholder ponies list is empty');

    // 3. GET /api/packages
    console.log('\nTest 3: GET /api/packages');
    const resPackages = await simulate('GET', '/api/packages');
    assert(resPackages.statusCode === 200, 'Packages API returns status 200');
    assert(resPackages.json.packages.length === 5, 'Found 5 packages');
    const pkgPriceById = Object.fromEntries(resPackages.json.packages.map(p => [p.id, p.price]));
    assert(
      pkgPriceById['pony-party'] === 275 &&
      pkgPriceById['lesson'] === 65 &&
      pkgPriceById['pony-play-date'] === 55 &&
      pkgPriceById['pony-ride'] === 35 &&
      pkgPriceById['pony-rental-for-photos'] === 275,
      'All 5 package prices match specification'
    );

    // 4. POST /api/requests (Validation failure test)
    console.log('\nTest 4: POST /api/requests validation errors');
    const resInvalid = await simulate('POST', '/api/requests', {
      parentName: '',
      email: 'not-an-email'
    });
    assert(resInvalid.statusCode === 400, 'Empty required fields return 400');
    assert(resInvalid.json.errors && resInvalid.json.errors.length > 0, 'Returns error list');

    // 5. POST /api/requests (Public Request with Input Box Notes)
    console.log('\nTest 5: POST /api/requests (Booking Request Submission with Custom Input Box)');
    const customRequestText = 'Themed party in Hampton! Backyard lawn with wide side gate.';
    const bookingPayload = {
      parentName: 'Jennifer Hayes',
      email: 'jennifer.hayes@example.com',
      phone: '(757) 555-0142',
      childName: 'Charlotte',
      childAge: 5,
      eventDate: '2026-12-05',
      eventTime: 'Early afternoon (1 to 3pm)',
      locationAddress: 'Hampton, VA',
      estimatedKids: 12,
      packageId: 'pony-party', // $275
      specialRequests: customRequestText
    };

    const resSubmit = await simulate('POST', '/api/requests', bookingPayload);
    assert(resSubmit.statusCode === 201, 'Request created with status 201');
    assert(resSubmit.json.success === true, 'Success flag is true');
    assert(resSubmit.json.booking.id.startsWith('REQ-'), `Generated ID: ${resSubmit.json.booking.id}`);
    assert(resSubmit.json.booking.estimatedTotal === 275, `Estimated total calculated ($275): got $${resSubmit.json.booking.estimatedTotal}`);
    assert(resSubmit.json.booking.specialRequests === customRequestText, 'Special request input text saved accurately');
    const createdId = resSubmit.json.booking.id;

    // 6. Admin fail-closed when ADMIN_PASSWORD is not set
    console.log('\nTest 6: Admin portal fails closed without ADMIN_PASSWORD');
    delete process.env.ADMIN_PASSWORD;
    const resLockedAdmin = await simulate('GET', '/admin');
    assert(resLockedAdmin.statusCode === 503, 'Unconfigured /admin returns 503');
    const resLockedApi = await simulate('GET', '/api/requests');
    assert(resLockedApi.statusCode === 503, 'Unconfigured /api/requests returns 503');

    // Configure admin credentials for remaining auth tests
    process.env.ADMIN_USER = 'owner';
    process.env.ADMIN_PASSWORD = 'correct-horse-battery-staple';

    // 7. Unauthenticated admin access is rejected
    console.log('\nTest 7: Unauthenticated admin access control');
    const resUnauthList = await simulate('GET', '/api/requests');
    assert(resUnauthList.statusCode === 401, 'Unauthenticated GET /api/requests returns 401');
    const resUnauthStats = await simulate('GET', '/api/stats');
    assert(resUnauthStats.statusCode === 401, 'Unauthenticated GET /api/stats returns 401');
    const resUnauthPatch = await simulate('PATCH', `/api/requests/${createdId}`, { status: 'Confirmed' });
    assert(resUnauthPatch.statusCode === 401, 'Unauthenticated PATCH /api/requests/:id returns 401');
    const resUnauthDel = await simulate('DELETE', `/api/requests/${createdId}`);
    assert(resUnauthDel.statusCode === 401, 'Unauthenticated DELETE /api/requests/:id returns 401');
    const resUnauthJs = await simulate('GET', '/js/admin.js');
    assert(resUnauthJs.statusCode === 401, 'Unauthenticated GET /js/admin.js returns 401');
    const resLoginPrompt = await simulate('GET', '/admin');
    assert(resLoginPrompt.statusCode === 200 && resLoginPrompt.text.includes('adminLoginForm'), 'Unauthenticated GET /admin shows sign-in form');
    assert(!resLoginPrompt.text.includes('requestsTbody'), 'Unauthenticated GET /admin does not expose admin table');
    const resAdminHtmlRedirect = await simulate('GET', '/admin.html');
    assert(resAdminHtmlRedirect.statusCode === 302 && resAdminHtmlRedirect.headers.Location === '/admin', 'Unauthenticated GET /admin.html redirects to /admin');

    // 8. Admin login, authenticated workflows, and logout
    console.log('\nTest 8: Admin sign-in, authenticated API/dashboard, and sign-out');
    const resBadLogin = await simulate('POST', '/api/admin/login', { username: 'owner', password: 'wrong' });
    assert(resBadLogin.statusCode === 401, 'Wrong password returns 401');

    const resLogin = await simulate('POST', '/api/admin/login', {
      username: 'owner',
      password: 'correct-horse-battery-staple'
    });
    assert(resLogin.statusCode === 200 && resLogin.json.success === true, 'Valid login returns 200');
    const setCookie = resLogin.headers['Set-Cookie'] || '';
    assert(setCookie.includes('HttpOnly') && setCookie.includes('SameSite=Strict'), 'Session cookie sets HttpOnly and SameSite=Strict');
    const cookieHeader = setCookie.split(';')[0];

    const resList = await simulate('GET', '/api/requests', null, { cookie: cookieHeader });
    assert(resList.statusCode === 200, 'Authenticated GET /api/requests returns 200');
    const found = resList.json.requests.find(r => r.id === createdId);
    assert(found !== undefined, `Found newly created booking ${createdId} in requests list`);

    const resPatch = await simulate('PATCH', `/api/requests/${createdId}`, { status: 'Confirmed' }, { cookie: cookieHeader });
    assert(resPatch.statusCode === 200, 'Authenticated PATCH updates status with 200');
    assert(resPatch.json.booking.status === 'Confirmed', 'Booking status is now Confirmed');

    const resStats = await simulate('GET', '/api/stats', null, { cookie: cookieHeader });
    assert(resStats.statusCode === 200, 'Authenticated GET /api/stats returns 200');
    assert(resStats.json.confirmed === 1, `Confirmed count is ${resStats.json.confirmed}`);
    assert(resStats.json.revenue === 275, `Confirmed revenue is $${resStats.json.revenue}`);

    const resAdmin = await simulate('GET', '/admin', null, { cookie: cookieHeader });
    assert(resAdmin.statusCode === 200, 'Authenticated admin page returns 200');
    assert(resAdmin.text.includes('Party requests'), 'Authenticated admin page contains dashboard header');
    assert(resAdmin.text.includes('logoutBtn'), 'Authenticated admin page contains sign-out button');

    const resAdminJs = await simulate('GET', '/js/admin.js', null, { cookie: cookieHeader });
    assert(resAdminJs.statusCode === 200, 'Authenticated GET /js/admin.js returns 200');

    const basicHeader = 'Basic ' + Buffer.from('owner:correct-horse-battery-staple').toString('base64');
    const resDel = await simulate('DELETE', `/api/requests/${createdId}`, null, { authorization: basicHeader });
    assert(resDel.statusCode === 200, 'Basic Auth DELETE /api/requests/:id returns 200');

    const resLogout = await simulate('POST', '/api/admin/logout', null, { cookie: cookieHeader });
    assert(resLogout.statusCode === 200 && (resLogout.headers['Set-Cookie'] || '').includes('Max-Age=0'), 'Logout clears session cookie');

    // 9. Front-end consistency checks
    console.log('\nTest 9: Front-end consistency checks');
    const read = p => fs.readFileSync(path.join(__dirname, '..', 'public', p), 'utf-8');
    const emojiRe = /\p{Extended_Pictographic}/u;
    for (const file of ['index.html', 'photos.html', 'admin.html', 'js/app.js', 'js/photos.js', 'js/admin.js']) {
      assert(!emojiRe.test(read(file)), `${file} contains no emoji`);
    }
    assert(!/gradient\(/.test(read('css/style.css').replace(/url\("data:[^"]*"\)/g, '')), 'Stylesheet uses no gradients');
    assert(!read('index.html').includes('\u2014'), 'Homepage copy has no em dashes');
    assert(!read('photos.html').includes('\u2014'), 'Photos copy has no em dashes');

    const idsIn = (html) => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]));
    const idsUsed = (js) => [...js.matchAll(/(?:getElementById|\$)\('([^']+)'\)/g)].map(m => m[1]);
    for (const [htmlFile, jsFile] of [['index.html', 'js/app.js'], ['photos.html', 'js/photos.js'], ['admin.html', 'js/admin.js']]) {
      const have = idsIn(read(htmlFile));
      const missing = idsUsed(read(jsFile)).filter(id => !have.has(id));
      assert(missing.length === 0, `${jsFile} only references ids present in ${htmlFile}${missing.length ? ' (missing: ' + missing.join(', ') + ')' : ''}`);
    }

    // 10. Linux .env parsing & precedence checks
    console.log('\nTest 10: Linux .env parsing and precedence');
    const parsedEnv = parseEnvContent(
      '\uFEFF# comment\n' +
      'export ADMIN_USER=ponyowner\n' +
      'PORT=3001 # local port\n' +
      'ADMIN_PASSWORD="my#secret=pass" # trailing comment\n' +
      "SINGLE_QUOTED='hello world' # another comment\n" +
      'BACKTICK_QUOTED=`value with "double" and \'single\' quotes`\n'
    );
    assert(parsedEnv.ADMIN_USER === 'ponyowner', 'Parses export prefix and strips UTF-8 BOM');
    assert(parsedEnv.PORT === '3001', 'Strips inline comment from unquoted value');
    assert(parsedEnv.ADMIN_PASSWORD === 'my#secret=pass', 'Preserves # and = inside quoted value and strips trailing comment');
    assert(parsedEnv.SINGLE_QUOTED === 'hello world', 'Parses single-quoted value with trailing comment');
    assert(parsedEnv.BACKTICK_QUOTED === 'value with "double" and \'single\' quotes', 'Parses backtick-quoted value');

    const tmpEnvFile = path.join(os.tmpdir(), `ponypals-test-env-${process.pid}.env`);
    fs.writeFileSync(tmpEnvFile, 'PONYPALS_TEST_VAR=from_file\nPONYPALS_EMPTY_OVERRIDE=filled_from_file\nADMIN_USER=should_not_override\nHOST=127.0.0.1\n', 'utf-8');
    const prevHostEnv = process.env.HOST;
    const prevPonyHost = process.env.PONYPALS_HOST;
    const prevPonyPort = process.env.PONYPALS_PORT;
    delete process.env.PONYPALS_TEST_VAR;
    process.env.PONYPALS_EMPTY_OVERRIDE = '\r';
    process.env.HOST = os.hostname();
    try {
      assert(resolveBindHost() === '127.0.0.1', 'Ignores Linux shell HOST matching os.hostname() and defaults to 127.0.0.1');
      const loaded = loadDotEnv([tmpEnvFile]);
      assert(loaded.length === 1 && loaded[0] === path.resolve(tmpEnvFile), 'loadDotEnv returns list of loaded env files');
      assert(process.env.PONYPALS_TEST_VAR === 'from_file', 'loadDotEnv loads unset variable from file');
      assert(process.env.PONYPALS_EMPTY_OVERRIDE === 'filled_from_file', 'loadDotEnv fills empty/CR-only env variable from file');
      assert(process.env.ADMIN_USER === 'owner', 'loadDotEnv does not override non-empty process.env');
      assert(process.env.HOST === '127.0.0.1', 'loadDotEnv overrides shell HOST hostname collision with .env HOST');

      process.env.PONYPALS_HOST = '127.0.0.2\r';
      process.env.PONYPALS_PORT = '4123\r';
      assert(resolveBindHost() === '127.0.0.2', 'PONYPALS_HOST overrides HOST and strips trailing CR');
      assert(resolveBindPort() === 4123, 'PONYPALS_PORT overrides PORT and strips trailing CR');

      // CRLF trailing \r in ADMIN_PASSWORD (e.g. Windows-edited .env sourced on Linux)
      const savedPassForCr = process.env.ADMIN_PASSWORD;
      process.env.ADMIN_PASSWORD = 'correct-horse-battery-staple\r';
      try {
        const resCrLogin = await simulate('POST', '/api/admin/login', {
          username: 'owner',
          password: 'correct-horse-battery-staple'
        });
        assert(resCrLogin.statusCode === 200, 'Login succeeds even if ADMIN_PASSWORD in env has trailing CR');
      } finally {
        process.env.ADMIN_PASSWORD = savedPassForCr;
      }
    } finally {
      delete process.env.PONYPALS_TEST_VAR;
      delete process.env.PONYPALS_EMPTY_OVERRIDE;
      if (prevHostEnv === undefined) delete process.env.HOST;
      else process.env.HOST = prevHostEnv;
      if (prevPonyHost === undefined) delete process.env.PONYPALS_HOST;
      else process.env.PONYPALS_HOST = prevPonyHost;
      if (prevPonyPort === undefined) delete process.env.PONYPALS_PORT;
      else process.env.PONYPALS_PORT = prevPonyPort;
      try { fs.unlinkSync(tmpEnvFile); } catch (_) {}
    }

    // 10b. Photos page, gallery API, and custom logo support
    console.log('\nTest 10b: /photos page and custom /logo endpoint');
    assert(resHome.text.includes('href="/photos"'), 'Homepage navigates to /photos');
    assert(resHome.text.includes('src="/logo"'), 'Homepage checks custom /logo');
    const resPhotosPage = await simulate('GET', '/photos');
    assert(resPhotosPage.statusCode === 200 && resPhotosPage.text.includes('photoGallery'), '/photos page returns 200 with gallery container');
    const resPhotosApi = await simulate('GET', '/api/photos');
    assert(resPhotosApi.statusCode === 200 && Array.isArray(resPhotosApi.json.photos), 'GET /api/photos returns photos array');

    const imagesDir = path.join(__dirname, '..', 'public', 'images');
    const tmpLogoPath = path.join(imagesDir, 'logo.png');
    const tmpPhotoPath = path.join(imagesDir, 'zz-test-photo.png');
    const onePxPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const existingLogoBackup = fs.existsSync(tmpLogoPath) ? fs.readFileSync(tmpLogoPath) : null;
    try {
      if (existingLogoBackup !== null) {
        fs.unlinkSync(tmpLogoPath);
      }
      const resLogoMissing = await simulate('GET', '/logo');
      assert(resLogoMissing.statusCode === 404, 'GET /logo returns 404 when no custom logo file exists');

      fs.writeFileSync(tmpLogoPath, onePxPng);
      fs.writeFileSync(tmpPhotoPath, onePxPng);
      const resLogoPresent = await simulate('GET', '/logo');
      assert(resLogoPresent.statusCode === 200 && resLogoPresent.headers['Content-Type'] === 'image/png', 'GET /logo serves custom logo.png from public/images');
      const resPhotosWithFiles = await simulate('GET', '/api/photos');
      assert(
        resPhotosWithFiles.json.photos.some(p => p.filename === 'zz-test-photo.png') &&
        !resPhotosWithFiles.json.photos.some(p => p.filename === 'logo.png'),
        'GET /api/photos lists gallery images and excludes logo.*'
      );
    } finally {
      if (existingLogoBackup !== null) {
        fs.writeFileSync(tmpLogoPath, existingLogoBackup);
      } else {
        try { fs.unlinkSync(tmpLogoPath); } catch (_) {}
      }
      try { fs.unlinkSync(tmpPhotoPath); } catch (_) {}
    }

    // 11. Persistence fallback when requests.json directory is read-only
    console.log('\nTest 11: Read-only requests.json fallback keeps bookings visible');
    const roDir = path.join(os.tmpdir(), `ponypals-ro-${process.pid}`);
    const roFile = path.join(roDir, 'requests.json');
    fs.mkdirSync(roDir, { recursive: true });
    fs.writeFileSync(roFile, '[]', { mode: 0o444 });
    fs.chmodSync(roDir, 0o555);
    const savedEnvFile = process.env.PONYPALS_REQUESTS_FILE;
    try {
      process.env.PONYPALS_REQUESTS_FILE = roFile;
      delete require.cache[require.resolve('../server.js')];
      const roServer = require('../server.js');
      const roSim = (method, url, body = null, headers = {}) => {
        const req = new MockRequest(method, url, body, headers);
        const res = new MockResponse();
        const p = res.waitForResponse();
        roServer(req, res);
        req.start();
        return p;
      };
      const roCreate = await roSim('POST', '/api/requests', {
        parentName: 'ReadOnly Tester',
        email: 'ro@example.com',
        phone: '(757) 555-0188',
        eventDate: '2026-12-15',
        locationAddress: 'Hampton, VA',
        packageId: 'pony-ride'
      });
      assert(roCreate.statusCode === 201, 'POST /api/requests succeeds even when storage dir is read-only');
      const roList = await roSim('GET', '/api/requests', null, { authorization: basicHeader });
      assert(
        roList.statusCode === 200 && roList.json.requests.some(r => r.id === roCreate.json.booking.id),
        'GET /api/requests still returns submitted booking when disk write fails'
      );
    } finally {
      if (savedEnvFile === undefined) delete process.env.PONYPALS_REQUESTS_FILE;
      else process.env.PONYPALS_REQUESTS_FILE = savedEnvFile;
      delete require.cache[require.resolve('../server.js')];
      try { fs.chmodSync(roDir, 0o755); } catch (_) {}
      try { fs.chmodSync(roFile, 0o644); } catch (_) {}
      try { fs.unlinkSync(roFile); } catch (_) {}
      try { fs.rmdirSync(roDir); } catch (_) {}
    }

    // 12. Security audit regression tests (Caddy proxy, CSP, auth, CSRF, static, validation, rate limits)
    console.log('\nTest 12: Security hardening & Caddy reverse-proxy checks');
    _resetRateLimits();

    // 12a. Security headers & strict CSP (no unsafe-inline in script-src, no wildcard CORS)
    const csp = resHome.headers['Content-Security-Policy'] || '';
    assert(csp.includes("script-src 'self'") && !csp.includes("script-src 'self' 'unsafe-inline'"), 'Homepage sets strict CSP with script-src self (no unsafe-inline)');
    assert(resHome.headers['X-Frame-Options'] === 'DENY', 'Sets X-Frame-Options: DENY');
    assert(resHome.headers['X-Content-Type-Options'] === 'nosniff', 'Sets X-Content-Type-Options: nosniff');
    assert(Boolean(resHome.headers['Permissions-Policy']), 'Sets Permissions-Policy header');
    assert(resPackages.headers['Access-Control-Allow-Origin'] === undefined, 'Public API does not emit wildcard Access-Control-Allow-Origin');

    // 12b. Caddy reverse proxy HTTPS detection (trust X-Forwarded-Proto only from loopback)
    const resCaddyHttps = await simulate('GET', '/', null, { 'x-forwarded-proto': 'https' }, { remoteAddress: '127.0.0.1' });
    assert(Boolean(resCaddyHttps.headers['Strict-Transport-Security']), 'Emits HSTS when X-Forwarded-Proto: https comes from loopback Caddy');
    const resUntrustedHttps = await simulate('GET', '/', null, { 'x-forwarded-proto': 'https' }, { remoteAddress: '203.0.113.9' });
    assert(!resUntrustedHttps.headers['Strict-Transport-Security'], 'Ignores X-Forwarded-Proto from non-loopback peer');

    const resCaddyLogin = await simulate('POST', '/api/admin/login', {
      username: 'owner',
      password: 'correct-horse-battery-staple'
    }, { 'x-forwarded-proto': 'https' }, { remoteAddress: '127.0.0.1' });
    const caddyCookie = resCaddyLogin.headers['Set-Cookie'] || '';
    assert(caddyCookie.includes('Secure'), 'Sets Secure cookie attribute when behind Caddy HTTPS');

    // 12c. Server-side session revocation on logout
    const caddyCookiePair = caddyCookie.split(';')[0];
    const resBeforeLogout = await simulate('GET', '/api/requests', null, { cookie: caddyCookiePair });
    assert(resBeforeLogout.statusCode === 200, 'Session token works before logout');
    await simulate('POST', '/api/admin/logout', null, { cookie: caddyCookiePair });
    const resAfterLogout = await simulate('GET', '/api/requests', null, { cookie: caddyCookiePair });
    assert(resAfterLogout.statusCode === 401, 'Session token is revoked server-side after logout');

    // 12d. CSRF Origin validation on admin mutations and booking POST
    const resLoginForCsrf = await simulate('POST', '/api/admin/login', {
      username: 'owner',
      password: 'correct-horse-battery-staple'
    });
    const csrfCookie = (resLoginForCsrf.headers['Set-Cookie'] || '').split(';')[0];
    const resCsrfPatch = await simulate('PATCH', '/api/requests/REQ-0000', { status: 'Confirmed' }, {
      cookie: csrfCookie,
      origin: 'https://evil.example'
    });
    assert(resCsrfPatch.statusCode === 403, 'Cross-origin PATCH with session cookie is rejected with 403');
    const resCsrfBooking = await simulate('POST', '/api/requests', bookingPayload, {
      origin: 'https://evil.example'
    });
    assert(resCsrfBooking.statusCode === 403, 'Cross-origin POST /api/requests is rejected with 403');

    // 12e. Basic Auth brute-force rate limiting & X-Forwarded-For spoofing resistance
    _resetRateLimits();
    const badBasic = 'Basic ' + Buffer.from('owner:wrong-password').toString('base64');
    for (let i = 0; i < 10; i++) {
      // Spoof a different leftmost XFF IP each time; rightmost IP (set by Caddy) stays constant
      await simulate('GET', '/api/requests', null, {
        authorization: badBasic,
        'x-forwarded-for': `198.51.100.${i + 1}, 203.0.113.50`
      }, { remoteAddress: '127.0.0.1' });
    }
    const resBasicRateLimited = await simulate('GET', '/api/requests', null, {
      authorization: badBasic,
      'x-forwarded-for': '198.51.100.99, 203.0.113.50'
    }, { remoteAddress: '127.0.0.1' });
    assert(resBasicRateLimited.statusCode === 429 && Boolean(resBasicRateLimited.headers['Retry-After']), 'Basic Auth enforces rate limiting using rightmost X-Forwarded-For IP');

    // 12f. Malformed Host header, path traversal, null byte, dotfiles, non-web files
    const resBadHost = await simulate('GET', '/', null, { host: 'invalid host!@#:badport' });
    assert(resBadHost.statusCode === 200, 'Malformed Host header does not crash URL parser');
    const resTraversal = await simulate('GET', '/..%2Fserver.js');
    assert(resTraversal.statusCode === 403 || resTraversal.statusCode === 404, 'Path traversal to server.js is blocked');
    const resNullByte = await simulate('GET', '/index.html%00.png');
    assert(resNullByte.statusCode === 400, 'Null byte in URL returns 400');
    const resDotfile = await simulate('GET', '/.env');
    assert(resDotfile.statusCode === 404, 'Dotfile request (/.env) returns 404');
    const resReadme = await simulate('GET', '/images/README.txt');
    assert(resReadme.statusCode === 404, 'Non-web asset (/images/README.txt) returns 404');

    // 12g. Booking input validation, malformed JSON (400), oversized body (413), booking rate limit (429)
    _resetRateLimits();
    const resBadPkg = await simulate('POST', '/api/requests', { ...bookingPayload, packageId: 'nonexistent-pkg' });
    assert(resBadPkg.statusCode === 400, 'Unknown packageId is rejected with 400');
    const resBadDate = await simulate('POST', '/api/requests', { ...bookingPayload, eventDate: '2026-02-30' });
    assert(resBadDate.statusCode === 400, 'Invalid calendar date (2026-02-30) is rejected with 400');
    const resBadTypes = await simulate('POST', '/api/requests', { ...bookingPayload, childName: { evil: true }, childAge: -5 });
    assert(resBadTypes.statusCode === 400, 'Non-string/out-of-range fields return 400 instead of 500');
    const resBadJson = await simulate('POST', '/api/requests', null, {}, { rawBody: '{not valid json' });
    assert(resBadJson.statusCode === 400, 'Malformed JSON returns 400 instead of 500');
    const resTooLarge = await simulate('POST', '/api/requests', null, {}, { rawBody: '{"a":"' + 'x'.repeat(40000) + '"}' });
    assert(resTooLarge.statusCode === 413, 'Oversized JSON body (>32 KB) returns 413');

    _resetRateLimits();
    let bookingRateLimited = false;
    for (let i = 0; i < 11; i++) {
      const r = await simulate('POST', '/api/requests', { parentName: '' }, {
        'x-forwarded-for': '203.0.113.77'
      }, { remoteAddress: '127.0.0.1' });
      if (r.statusCode === 429) bookingRateLimited = true;
    }
    assert(bookingRateLimited, 'POST /api/requests enforces per-IP rate limiting (429)');

    // 13. Discord webhook notifications
    console.log('\nTest 13: Discord webhook order notifications');
    assert(
      isValidDiscordWebhookUrl('https://discord.com/api/webhooks/1234567890/abcdef-token_123'),
      'Accepts valid HTTPS discord.com webhook URL'
    );
    assert(
      !isValidDiscordWebhookUrl('http://discord.com/api/webhooks/1234567890/token'),
      'Rejects non-HTTPS Discord webhook URL'
    );
    assert(
      !isValidDiscordWebhookUrl('https://evil.example/api/webhooks/1234567890/token'),
      'Rejects non-Discord webhook host'
    );

    const sampleBooking = {
      id: 'REQ-TEST1234',
      createdAt: '2026-12-14T04:00:00.000Z',
      parentName: 'Alex Morgan',
      email: 'alex@example.com',
      phone: '(757) 555-0199',
      childName: 'Maya',
      childAge: 6,
      eventDate: '2026-12-20',
      eventTime: 'Early afternoon (1 to 3pm)',
      locationAddress: '123 Maple St, Hampton, VA',
      estimatedKids: 8,
      packageName: 'Pony Party',
      estimatedTotal: 275,
      specialRequests: '@everyone Backyard lawn with wide gate'
    };
    const discordPayload = buildDiscordOrderPayload(sampleBooking);
    assert(
      Array.isArray(discordPayload.allowed_mentions?.parse) && discordPayload.allowed_mentions.parse.length === 0,
      'Discord payload disables mentions so user input cannot ping channels'
    );
    assert(
      discordPayload.embeds?.[0]?.title?.includes('Pony Party') &&
      discordPayload.embeds?.[0]?.footer?.text?.includes('REQ-TEST1234'),
      'Discord embed includes package title and reference footer'
    );

    const skippedRes = await sendDiscordOrderNotification(sampleBooking, { webhookUrl: '' });
    assert(skippedRes.skipped === true && skippedRes.reason === 'not_configured', 'Skips cleanly when DISCORD_WEBHOOK_URL is unset');

    const invalidRes = await sendDiscordOrderNotification(sampleBooking, { webhookUrl: 'https://example.com/not-discord' });
    assert(invalidRes.skipped === true && invalidRes.reason === 'invalid_url', 'Skips cleanly when DISCORD_WEBHOOK_URL is invalid');

    let fetchedUrl = null;
    let fetchedBody = null;
    const okRes = await sendDiscordOrderNotification(sampleBooking, {
      webhookUrl: 'https://discord.com/api/webhooks/1111111111/mock-token\r',
      fetchImpl: async (url, init) => {
        fetchedUrl = url;
        fetchedBody = JSON.parse(init.body);
        return { ok: true, status: 204 };
      }
    });
    assert(
      okRes.sent === true &&
      okRes.status === 204 &&
      fetchedUrl === 'https://discord.com/api/webhooks/1111111111/mock-token' &&
      fetchedBody?.embeds?.[0]?.footer?.text === 'Reference: REQ-TEST1234',
      'Sends JSON embed payload to Discord webhook and strips trailing CR'
    );

    const errRes = await sendDiscordOrderNotification(sampleBooking, {
      webhookUrl: 'https://discord.com/api/webhooks/1111111111/mock-token',
      fetchImpl: async () => ({ ok: false, status: 500 })
    });
    assert(errRes.sent === false && errRes.status === 500, 'Handles non-2xx Discord response without throwing');

    _resetRateLimits();
    let notifiedBooking = null;
    _setDiscordNotifier(async b => { notifiedBooking = b; });
    try {
      const resWithHook = await simulate('POST', '/api/requests', bookingPayload);
      await new Promise(resolve => setImmediate(resolve));
      assert(
        resWithHook.statusCode === 201 &&
        notifiedBooking &&
        notifiedBooking.id === resWithHook.json.booking.id,
        'POST /api/requests invokes Discord notifier with the created booking'
      );

      // Even if notifier rejects, booking creation still succeeds with 201
      _setDiscordNotifier(async () => { throw new Error('simulated webhook outage'); });
      const resHookFail = await simulate('POST', '/api/requests', bookingPayload);
      await new Promise(resolve => setImmediate(resolve));
      assert(resHookFail.statusCode === 201, 'POST /api/requests still returns 201 if Discord notifier throws');
    } finally {
      _setDiscordNotifier(null);
    }

    console.log(`\n================================`);
    console.log(`Test Results: ${passed} Passed, ${failed} Failed`);
    console.log(`================================`);

    if (failed > 0) {
      process.exit(1);
    }
  } catch (err) {
    console.error('Unexpected test error:', err);
    process.exit(1);
  } finally {
    if (prevUser === undefined) delete process.env.ADMIN_USER;
    else process.env.ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevPass;
    if (prevDiscordWebhook === undefined) delete process.env.DISCORD_WEBHOOK_URL;
    else process.env.DISCORD_WEBHOOK_URL = prevDiscordWebhook;
  }
}

runTests();
