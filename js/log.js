// Fehlerprotokoll: merkt sich die letzten Fehler auf dem Gerät, damit man sie in den
// Einstellungen ansehen und weitergeben kann.
const KEY = 'errorLog';
const MAX = 60;

export function readLog() {
  try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; }
}

export function logError(where, err) {
  try {
    const entry = {
      t: new Date().toISOString(),
      where,
      msg: String((err && (err.message || err.reason)) || err).slice(0, 500),
      stack: err && err.stack ? String(err.stack).split('\n').slice(0, 4).join(' | ').slice(0, 600) : undefined,
    };
    const log = readLog();
    log.push(entry);
    localStorage.setItem(KEY, JSON.stringify(log.slice(-MAX)));
  } catch { /* Protokoll darf nie selbst Fehler werfen */ }
}

export function clearLog() {
  localStorage.removeItem(KEY);
}

export function installGlobalHandlers() {
  window.addEventListener('error', (e) => logError('window', e.error || e.message));
  window.addEventListener('unhandledrejection', (e) => logError('promise', e.reason));
}
