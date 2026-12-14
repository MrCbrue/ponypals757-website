'use strict';

const { stripCR } = require('./env');

const DISCORD_WEBHOOK_HOSTS = new Set([
  'discord.com',
  'ptb.discord.com',
  'canary.discord.com',
  'discordapp.com'
]);
const DISCORD_WEBHOOK_PATH_RE = /^\/api(?:\/v\d+)?\/webhooks\/[^/]+\/[^/]+/;
const DEFAULT_TIMEOUT_MS = 5000;
const BRAND_BARN_RED = 0x9b3b26;

function truncate(value, maxLen) {
  const str = String(value ?? '').trim();
  if (str.length <= maxLen) return str;
  return `${str.slice(0, Math.max(0, maxLen - 3))}...`;
}

function getDiscordWebhookUrl() {
  return stripCR(process.env.DISCORD_WEBHOOK_URL).trim();
}

function isValidDiscordWebhookUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      DISCORD_WEBHOOK_HOSTS.has(parsed.hostname.toLowerCase()) &&
      DISCORD_WEBHOOK_PATH_RE.test(parsed.pathname)
    );
  } catch (_) {
    return false;
  }
}

function buildDiscordOrderPayload(booking) {
  const estimate = Number(booking.estimatedTotal) || 0;
  const fields = [
    {
      name: 'Package',
      value: truncate(`${booking.packageName || 'Unknown'} ($${estimate})`, 1024),
      inline: true
    },
    {
      name: 'Date & Time',
      value: truncate(`${booking.eventDate || 'TBD'}\n${booking.eventTime || 'TBD'}`, 1024),
      inline: true
    }
  ];

  const riderParts = [];
  if (booking.childName && booking.childName !== 'Birthday Star') {
    riderParts.push(booking.childName);
  }
  if (booking.childAge !== null && booking.childAge !== undefined && booking.childAge !== '') {
    riderParts.push(`Age ${booking.childAge}`);
  }
  if (booking.estimatedKids !== null && booking.estimatedKids !== undefined && booking.estimatedKids !== '') {
    const count = Number(booking.estimatedKids);
    riderParts.push(`${count} rider${count === 1 ? '' : 's'}`);
  }
  if (riderParts.length > 0) {
    fields.push({
      name: 'Rider / Guests',
      value: truncate(riderParts.join(' · '), 1024),
      inline: true
    });
  }

  fields.push({
    name: 'Location',
    value: truncate(booking.locationAddress || 'Not provided', 1024),
    inline: false
  });

  const contactLines = [
    booking.parentName || 'Not provided',
    booking.phone ? `Phone: ${booking.phone}` : null,
    booking.email ? `Email: ${booking.email}` : null
  ].filter(Boolean);

  fields.push({
    name: 'Contact',
    value: truncate(contactLines.join('\n'), 1024),
    inline: false
  });

  if (Array.isArray(booking.selectedPonies) && booking.selectedPonies.length > 0) {
    fields.push({
      name: 'Requested Ponies',
      value: truncate(booking.selectedPonies.join(', '), 1024),
      inline: true
    });
  }

  if (Array.isArray(booking.addOns) && booking.addOns.length > 0) {
    fields.push({
      name: 'Extras',
      value: truncate(booking.addOns.join(', '), 1024),
      inline: true
    });
  }

  if (booking.partyTheme) {
    fields.push({
      name: 'Theme',
      value: truncate(booking.partyTheme, 1024),
      inline: true
    });
  }

  if (booking.specialRequests) {
    fields.push({
      name: 'Notes / Special Requests',
      value: truncate(booking.specialRequests, 1024),
      inline: false
    });
  }

  return {
    username: 'PonyPals757 Bookings',
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: truncate(`New Booking Request: ${booking.packageName || 'Order'}`, 256),
        color: BRAND_BARN_RED,
        fields,
        footer: { text: truncate(`Reference: ${booking.id || 'Pending'}`, 2048) },
        timestamp: booking.createdAt || new Date().toISOString()
      }
    ]
  };
}

async function sendDiscordOrderNotification(booking, options = {}) {
  const webhookUrl = options.webhookUrl !== undefined
    ? stripCR(options.webhookUrl).trim()
    : getDiscordWebhookUrl();

  if (!webhookUrl) {
    return { sent: false, skipped: true, reason: 'not_configured' };
  }

  if (!isValidDiscordWebhookUrl(webhookUrl)) {
    console.warn(`[PonyPals757] Discord webhook skipped for ${booking.id}: DISCORD_WEBHOOK_URL is not a valid Discord webhook URL.`);
    return { sent: false, skipped: true, reason: 'invalid_url' };
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    console.warn(`[PonyPals757] Discord webhook skipped for ${booking.id}: fetch API is unavailable.`);
    return { sent: false, skipped: true, reason: 'no_fetch' };
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    const payload = buildDiscordOrderPayload(booking);
    const res = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    if (!res.ok) {
      console.warn(`[PonyPals757] Discord webhook failed for ${booking.id}: HTTP ${res.status}`);
      return { sent: false, skipped: false, status: res.status };
    }

    console.log(`[PonyPals757] Discord webhook notification sent for ${booking.id}`);
    return { sent: true, skipped: false, status: res.status };
  } catch (err) {
    const reason = err && err.name === 'AbortError' ? 'request timed out' : (err && err.message) || 'network error';
    console.warn(`[PonyPals757] Discord webhook error for ${booking.id}: ${reason}`);
    return { sent: false, skipped: false, error: reason };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  getDiscordWebhookUrl,
  isValidDiscordWebhookUrl,
  buildDiscordOrderPayload,
  sendDiscordOrderNotification
};
