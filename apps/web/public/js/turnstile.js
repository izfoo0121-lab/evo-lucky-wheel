// Keep widget lifecycle separate from SMS requests so tokens are never reused.
export function createTurnstileController(config, runtime = { window, document }) {
  const win = runtime.window;
  const doc = runtime.document;
  const status = doc.getElementById('turnstileStatus');
  const send = doc.getElementById('sendOtpBtn');
  const retry = doc.getElementById('retryTurnstileBtn');
  const mock = config.appEnv === 'local' && config.turnstileMode === 'mock';
  let token = '';
  let busy = false;
  let widgetId;
  let loading;

  function update(message) {
    status.textContent = message;
    send.disabled = busy || !token;
  }

  function invalidate(message) {
    token = '';
    retry.hidden = false;
    update(message);
  }

  async function loadScript() {
    if (win.turnstile) return;
    if (!loading) {
      loading = new Promise((resolve, reject) => {
        const script = doc.createElement('script');
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        const timer = win.setTimeout(() => fail(), 15000);
        function fail() {
          win.clearTimeout(timer);
          script.remove();
          reject(new Error('Semakan keselamatan tidak dapat dimuatkan'));
        }
        script.onerror = fail;
        script.onload = () => {
          win.clearTimeout(timer);
          if (win.turnstile) resolve();
          else fail();
        };
        doc.head.appendChild(script);
      }).catch((error) => {
        loading = undefined;
        throw error;
      });
    }
    await loading;
  }

  async function init() {
    if (busy) return;
    token = '';
    retry.hidden = true;
    update('Memuatkan semakan keselamatan…');
    if (mock) {
      token = 'mock-pass';
      update('Simulasi semakan tempatan');
      return;
    }
    if (!config.turnstileSiteKey) {
      invalidate('Semakan keselamatan belum disediakan');
      return;
    }
    try {
      await loadScript();
      if (widgetId !== undefined) {
        win.turnstile.reset(widgetId);
        return;
      }
      widgetId = win.turnstile.render(doc.getElementById('turnstileWidget'), {
        sitekey: config.turnstileSiteKey,
        language: 'ms-my',
        size: 'flexible',
        callback(value) {
          token = value;
          retry.hidden = true;
          update('Semakan berjaya');
        },
        'expired-callback': () => invalidate('Semakan telah luput. Cuba lagi.'),
        'error-callback': () => { invalidate('Semakan gagal. Cuba lagi.'); return true; },
        'timeout-callback': () => invalidate('Masa semakan telah tamat. Cuba lagi.'),
      });
    } catch {
      invalidate('Semakan tidak dapat dimuatkan. Cuba lagi.');
    }
  }

  retry.addEventListener('click', () => { if (!busy) void init(); });
  return {
    init,
    takeToken() {
      if (busy || !token) throw new Error('Lengkapkan semakan keselamatan dahulu');
      const value = token;
      token = '';
      busy = true;
      update('Menghantar kod…');
      return value;
    },
    finishSubmission() {
      busy = false;
      token = '';
      if (mock) {
        token = 'mock-pass';
        update('Simulasi semakan tempatan');
      } else {
        update('Lengkapkan semakan keselamatan');
        try { win.turnstile.reset(widgetId); }
        catch { invalidate('Semakan gagal. Cuba lagi.'); }
      }
    },
  };
}
