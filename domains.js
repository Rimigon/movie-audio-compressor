(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.TihieDomains = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const EMPTY_ERROR = 'Укажите домен, например rutube.ru';
  const BAD_ERROR = 'Не получилось разобрать домен. Пример: rutube.ru';
  const SCHEME_ERROR = 'Поддерживаются только сайты http и https';
  const SINGLE_LABEL_ERROR = 'Домен должен содержать точку, например rutube.ru';
  const FORMAT_ERROR = 'Домен записан с ошибкой';

  function normalizeHostname(hostname) {
    return String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
  }

  function normalizeDomain(input) {
    if (typeof input !== 'string') return { ok: false, error: EMPTY_ERROR };
    let raw = input.trim().toLowerCase();
    if (!raw) return { ok: false, error: EMPTY_ERROR };

    raw = raw.replace(/^\*\./, '');
    const schemeMatch = raw.match(/^([a-z][a-z0-9+.-]*):\/\//);
    if (schemeMatch) {
      if (schemeMatch[1] !== 'http' && schemeMatch[1] !== 'https') {
        return { ok: false, error: SCHEME_ERROR };
      }
      raw = raw.replace(/^([a-z]+:\/\/)\*\./, '$1');
    }

    let url;
    try {
      url = new URL(schemeMatch ? raw : 'https://' + raw);
    } catch {
      return { ok: false, error: BAD_ERROR };
    }

    let host = normalizeHostname(url.hostname);
    while (host.startsWith('www.')) {
      const rest = host.slice(4);
      if (!rest.includes('.')) break;
      host = rest;
    }

    if (host.length > 253) return { ok: false, error: FORMAT_ERROR };
    if (!host.includes('.')) return { ok: false, error: SINGLE_LABEL_ERROR };
    if (!/^[a-z0-9.-]+$/.test(host)) return { ok: false, error: FORMAT_ERROR };
    for (const label of host.split('.')) {
      if (!label || label.length > 63 || label.startsWith('-') || label.endsWith('-')) {
        return { ok: false, error: FORMAT_ERROR };
      }
    }

    return { ok: true, domain: host };
  }

  function hostMatchesDomain(hostname, domain) {
    const host = normalizeHostname(hostname);
    const normalizedDomain = normalizeHostname(domain);
    if (!host || !normalizedDomain) return false;
    return host === normalizedDomain || host.endsWith('.' + normalizedDomain);
  }

  function findMatchingDomain(url, domains) {
    if (!Array.isArray(domains)) return null;

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

    const host = normalizeHostname(parsed.hostname);
    for (const domain of domains) {
      if (typeof domain !== 'string') continue;
      if (hostMatchesDomain(host, domain)) return normalizeHostname(domain);
    }
    return null;
  }

  return { normalizeDomain, hostMatchesDomain, findMatchingDomain };
});
