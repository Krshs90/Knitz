'use strict';

/**
 * Bug reporting: collects "something went wrong" incidents (crashes, uncaught errors, a page
 * that changed under us), keeps them from being noisy, and builds a prefilled GitHub issue link.
 *
 * Nothing is sent anywhere automatically. The user clicks "Report bug", and the issue form opens
 * in their browser with the text already filled in, so they can read and edit it first.
 *
 * Privacy: every piece of text is redacted (home folders, e-mails, tokens, URL queries) before it
 * goes into a report, and only fields this module chooses are included.
 */

const ISSUE_URL = 'https://github.com/hubforge-labs/ai-account-hub/issues/new';
const TEMPLATE = 'bug_report.yml';

const COOLDOWN_MS = 10 * 60 * 1000; // the same problem is not offered again within this window
const MIN_GAP_MS = 60 * 1000; // at most one new prompt per minute
const MAX_PROMPTS = 5; // and at most this many per app session
const MAX_URL_LENGTH = 6000; // GitHub rejects very long prefilled links
const MAX_FIELD = 1200;

// Errors that are expected background noise, not a bug in the app.
const IGNORED_MESSAGES = [
  /ResizeObserver loop/i,
  /^script error\.?$/i,
  /\bAbortError\b/,
  /\bThe operation was aborted\b/i,
  /\bnet::ERR_(ABORTED|INTERNET_DISCONNECTED|NETWORK_CHANGED|NAME_NOT_RESOLVED|CONNECTION_\w+|TIMED_OUT)\b/,
  /\b(ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EPIPE)\b/,
  /\bfetch failed\b/i,
  /\bFailed to fetch\b/i,
  /\bNetworkError\b/i,
  /\bLoad failed\b/i
];

// A render process that exits for these reasons is the user or the OS closing it, not a crash.
const BENIGN_EXIT_REASONS = new Set(['clean-exit', 'killed']);

function redact(input, { homeDir = '', userName = '' } = {}) {
  let text = String(input == null ? '' : input);
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  if (homeDir && homeDir.length > 3) {
    text = text.replace(new RegExp(escape(homeDir).replace(/\\\\|\//g, '[\\\\/]'), 'gi'), '~');
  }
  text = text
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s'")\]:]+/gi, '$1<user>')
    .replace(/(\/(?:home|Users)\/)[^/\s'")\]:]+/g, '$1<user>')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '<email>')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <token>')
    .replace(/\b(sk|pk|rk|xox[abp]|gh[pousr]|AIza)[-_A-Za-z0-9]{16,}/g, '<token>')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.?[A-Za-z0-9_-]*/g, '<token>')
    .replace(/(https?:\/\/[^\s?#'")]+)[?#][^\s'")]*/gi, '$1')
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '<hex>')
    .replace(/\b(?=[A-Za-z0-9+/_-]*\d)[A-Za-z0-9+/_-]{40,}={0,2}/g, '<token>');
  if (userName && userName.length > 2) {
    text = text.replace(new RegExp(`\\b${escape(userName)}\\b`, 'gi'), '<user>');
  }
  return text;
}

function clip(text, max = MAX_FIELD) {
  const s = String(text == null ? '' : text);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** First line of a message plus a few stack frames, redacted and size-limited. */
function summarizeError(errorLike, redactOpts) {
  let message = '';
  let stack = '';
  if (errorLike && typeof errorLike === 'object') {
    message = typeof errorLike.message === 'string' ? errorLike.message : '';
    stack = typeof errorLike.stack === 'string' ? errorLike.stack : '';
    if (!message && typeof errorLike.reason === 'string') message = errorLike.reason;
  } else if (errorLike != null) {
    message = String(errorLike);
  }
  const lines = (stack || message).split(/\r?\n/).slice(0, 8).join('\n');
  return {
    message: clip(redact(message.split(/\r?\n/)[0] || 'Unknown error', redactOpts), 300),
    detail: clip(redact(lines, redactOpts))
  };
}

function isIgnorableMessage(message) {
  const text = String(message || '').trim();
  if (!text) return true;
  return IGNORED_MESSAGES.some((re) => re.test(text));
}

/** Same problem -> same key, even if numbers, ids or paths differ between runs. */
function fingerprint(kind, message) {
  const norm = String(message || '')
    .toLowerCase()
    .replace(/<[a-z]+>/g, '')
    .replace(/[a-z]:[\\/][^\s]*|\/[^\s]*/g, '')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${kind}:${norm}`;
}

function createIncidentTracker({ now = Date.now, cooldownMs = COOLDOWN_MS, minGapMs = MIN_GAP_MS, maxPrompts = MAX_PROMPTS } = {}) {
  const lastSeen = new Map(); // key -> time of the last occurrence we noticed
  const dismissed = new Set(); // keys the user dismissed or reported this session
  let current = null;
  let lastPromptAt = -Infinity;
  let prompts = 0;

  return {
    /**
     * Notes a problem. Returns the incident when the user should be prompted, otherwise null.
     * An incident that is suppressed (repeat, dismissed, too soon, over budget) is only counted.
     */
    record({ kind, message, detail = '', providerId = null }) {
      if (isIgnorableMessage(message)) return null;
      const key = fingerprint(kind, message);
      const t = now();
      const previous = lastSeen.get(key);
      lastSeen.set(key, t);
      if (dismissed.has(key)) return null;
      if (previous != null && t - previous < cooldownMs) return null;
      if (current && !current.handled) return null; // one prompt at a time
      if (t - lastPromptAt < minGapMs) return null;
      if (prompts >= maxPrompts) return null;
      prompts += 1;
      lastPromptAt = t;
      current = { id: `${t}-${prompts}`, key, kind, message, detail, providerId, at: t, handled: false };
      return current;
    },
    getCurrent() {
      return current && !current.handled ? current : null;
    },
    /** The user dismissed or reported it: do not offer this problem again this session. */
    resolve(id) {
      if (!current || current.id !== id || current.handled) return false;
      current.handled = true;
      dismissed.add(current.key);
      return true;
    }
  };
}

const PROVIDER_LABELS = { claude: 'Claude', chatgpt: 'ChatGPT', gemini: 'Gemini' };

function osLabel(platform) {
  return platform === 'win32' ? 'Windows' : null; // Linux needs X11 vs Wayland, which we can't tell reliably
}

/**
 * Builds the prefilled GitHub issue link. Always returns a link under MAX_URL_LENGTH: the
 * longest free-text fields are shortened first, so the title and the basics always survive.
 */
function buildReportUrl(incident, { version = '', platform = process.platform, arch = process.arch } = {}) {
  const fields = {
    template: TEMPLATE,
    title: clip(`[BUG] ${incident.title || incident.message}`, 140),
    summary: clip(incident.summary || incident.message, 600),
    provider: PROVIDER_LABELS[incident.providerId] || 'All / App Shell',
    version: String(version || '').slice(0, 20),
    logs: incident.detail ? clip(incident.detail, MAX_FIELD) : ''
  };
  const os = osLabel(platform);
  if (os) fields.os = os;
  fields.steps = `Automatic report (${incident.kind}). Platform: ${platform} ${arch}.\n\nPlease add what you were doing just before this appeared.`;

  const toUrl = () => `${ISSUE_URL}?${Object.entries(fields)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&')}`;

  let url = toUrl();
  for (const field of ['logs', 'steps', 'summary']) {
    while (url.length > MAX_URL_LENGTH && fields[field].length > 40) {
      fields[field] = clip(fields[field], Math.floor(fields[field].length / 2));
      url = toUrl();
    }
  }
  return url;
}

module.exports = {
  ISSUE_URL,
  COOLDOWN_MS,
  MIN_GAP_MS,
  MAX_PROMPTS,
  MAX_URL_LENGTH,
  BENIGN_EXIT_REASONS,
  redact,
  clip,
  summarizeError,
  isIgnorableMessage,
  fingerprint,
  createIncidentTracker,
  buildReportUrl
};
