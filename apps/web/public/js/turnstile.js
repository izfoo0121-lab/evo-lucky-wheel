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
          reject(new Error('Human verification could not load'));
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
    update('Loading human verification…');
    if (mock) {
      token = 'mock-pass';
      update('Local mock verification');
      return;
    }
    if (!config.turnstileSiteKey) {
      invalidate('Human verification is not configured');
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
        size: 'flexible',
        callback(value) {
          token = value;
          retry.hidden = true;
          update('Verified');
        },
        'expired-callback': () => invalidate('Verification expired. Please retry.'),
        'error-callback': () => { invalidate('Verification failed. Please retry.'); return true; },
        'timeout-callback': () => invalidate('Verification timed out. Please retry.'),
      });
    } catch {
      invalidate('Cannot load verification. Please retry.');
    }
  }

  retry.addEventListener('click', () => { if (!busy) void init(); });
  return {
    init,
    takeToken() {
      if (busy || !token) throw new Error('Complete human verification first');
      const value = token;
      token = '';
      busy = true;
      update('Sending code…');
      return value;
    },
    finishSubmission() {
      busy = false;
      token = '';
      if (mock) {
        token = 'mock-pass';
        update('Local mock verification');
      } else {
        update('Complete human verification');
        try { win.turnstile.reset(widgetId); }
        catch { invalidate('Verification failed. Please retry.'); }
      }
    },
  };
}
