export function redactTransportText(value) {
  return String(value ?? '')
    .replace(/(?:https?|magnet):[^\s<>'"\x60]+/gi, source => {
      try {
        const url = new URL(source);
        if (url.protocol === 'magnet:') return '[magnet link]';
        return url.origin + url.pathname;
      } catch {
        return '[link]';
      }
    })
    .replace(/\b(authorization|proxy-authorization|set-cookie|cookie)\s*:\s*[^\r\n]*/gi, '$1: [redacted]')
    .replace(/\b(password|client_secret|refresh_token|access_token|api_key)\s*[:=]\s*[^,\s]*/gi, '$1=[redacted]');
}
