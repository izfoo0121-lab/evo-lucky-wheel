// The same table keeps its column context when rows stack on narrow screens.
for (const body of document.querySelectorAll('table tbody')) {
  const labels = Array.from(body.closest('table').querySelectorAll('thead th'), th => th.textContent);
  const labelRow = row => Array.from(row.cells || []).forEach((cell,i) => {
    cell.dataset.label = labels[i] || '';
  });
  Array.from(body.rows).forEach(labelRow);
  new MutationObserver(changes => {
    for (const change of changes) change.addedNodes.forEach(labelRow);
  }).observe(body,{childList:true});
}
const nav = document.querySelector('.workspace-nav');
const links = [...nav.querySelectorAll('a')];
for (const link of links) {
  link.addEventListener('click', () => {
    const section=document.querySelector(link.hash);
    if(section.tagName==='DETAILS') section.open=true;
  });
}
function currentSection(){
  // Short final panels cannot always scroll up to the sticky navigation.
  const fitsViewport = document.documentElement.scrollHeight <= window.innerHeight;
  const atBottom = window.scrollY > 0 &&
    window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1;
  let active = null, activeTop = -Infinity;
  for (const link of links){
    const target=document.querySelector(link.hash);
    if (!target.getClientRects().length) continue;
    const { top } = target.getBoundingClientRect();
    if (top >= window.innerHeight) continue;
    // On wide layouts the two action panels share a row. A fragment
    // change can select either panel without changing the scroll offset.
    const selected = link.hash === window.location.hash;
    // Allow one pixel of rounding on the 78px scroll margin in admin.css.
    if (selected && (fitsViewport || (atBottom && top >= 78 - 1))) {
      active = link;
      break;
    }
    if (!atBottom && top >= 100) continue;
    if (top > activeTop || (top === activeTop && selected)) {
      active = link;
      activeTop = top;
    }
  }
  for (const link of links) {
    if (link===active) link.setAttribute('aria-current','location');
    else link.removeAttribute('aria-current');
  }
}
window.addEventListener('scroll',currentSection,{passive:true});
window.addEventListener('hashchange',currentSection);
window.addEventListener('resize',currentSection);
currentSection();

// Telegram supplies the signed launch string in the fragment. Never persist it
// or substitute client-side user information for server verification.
export function createStaffPage() {
  const params = new URLSearchParams(location.hash.slice(1));
  const telegram = [...params.keys()].some(key => key.startsWith('tgWebApp')) ||
    !!window.Telegram?.WebApp || !!window.TelegramWebviewProxy || window.parent !== window ||
    /Telegram/i.test(navigator.userAgent) || new URLSearchParams(location.search).has('tg');
  const shell = document.querySelector('main');
  const notice = document.getElementById('entryNotice');
  const message = notice.querySelector('p');
  let ended = false, timer, cancel;
  function show() {
    document.title = shell.querySelector('h1').textContent;
    notice.hidden = true;
    shell.hidden = false;
    currentSection();
  }
  function end(text = '登录已过期，请从 Telegram 菜单重新打开。') {
    if (!telegram || ended) return;
    ended = true;
    clearTimeout(timer);
    cancel?.();
    shell.hidden = true;
    document.title = 'EVO Club';
    message.textContent = text;
    notice.hidden = false;
    document.documentElement.scrollTop = 0;
  }
  async function start(api, path, open, logout) {
    if (!telegram) return show();
    const initData = params.get('tgWebAppData') || window.Telegram?.WebApp?.initData;
    params.delete('tgWebAppData');
    // Keep only a non-sensitive marker so refresh or anchor navigation cannot
    // switch an embedded page to the browser login form.
    history.replaceState(null,'',location.pathname + '?tg=1');
    try {
      if (window.Telegram?.WebApp?.ready) window.Telegram.WebApp.ready();
      else if (window.TelegramWebviewProxy) window.TelegramWebviewProxy.postEvent('web_app_ready','{}');
      else if (window.parent !== window) window.parent.postMessage(JSON.stringify({eventType:'web_app_ready',eventData:{}}),'https://web.telegram.org');
      else window.external?.notify?.(JSON.stringify({eventType:'web_app_ready',eventData:{}}));
    } catch { /* The launch proof is still checked by the Worker. */ }
    if (!initData) return end('此页面无法使用');
    try {
      const data = await api(path, {method:'POST',body:{initData}});
      if (ended) return;
      if (!data.token || !(data.expiresIn > 0)) return end('此页面无法使用');
      timer = setTimeout(logout, data.expiresIn * 1000);
      await open(data);
      if (!ended) show();
    } catch (error) {
      if (error.code === 'RATE_LIMITED' || error.status === 429) {
        end('操作太频繁，请稍后再从 Telegram 菜单打开');
      } else if (error.status >= 500 || (!error.status && ['TypeError','NetworkError','AbortError'].includes(error.name))) {
        end('连接失败，请从 Telegram 菜单重新打开');
      } else {
        end('此页面无法使用');
      }
      logout();
    }
  }

  function dialogPrompt(text, field) {
    if (ended || cancel) return field ? null : false;
    return new Promise(resolve => {
      const dialog = document.createElement('dialog');
      dialog.className = 'staff-confirm';
      dialog.setAttribute('aria-label',field ? '调整库存' : '确认操作');
      const description = document.createElement('p');
      description.textContent = text;
      let input, hint;
      function finish(ok) {
        if (ok && field) {
          const problem = field.validate(input.value);
          if (problem) {
            hint.textContent = problem;
            input.focus();
            return;
          }
        }
        cancel = null;
        dialog.remove();
        resolve(field ? (ok ? input.value : null) : ok);
      }
      cancel = () => finish(false);
      dialog.oncancel = cancel;
      dialog.append(description);
      if (field) {
        input = document.createElement('input');
        input.className = 'input';
        input.inputMode = 'numeric';
        input.autocomplete = 'off';
        input.placeholder = '不限';
        input.value = field.value;
        input.setAttribute('aria-label',text);
        hint = document.createElement('p');
        hint.setAttribute('role','alert');
        input.oninput = () => { hint.textContent = ''; };
        dialog.append(input,hint);
      }
      for (const ok of [false,true]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = ok ? 'btn btn-primary' : 'btn btn-ghost';
        btn.textContent = ok ? (field ? '下一步' : '确认') : '取消';
        btn.onclick = () => finish(ok);
        dialog.append(btn);
      }
      document.body.append(dialog);
      dialog.showModal();
    });
  }
  const ask = text => telegram ? dialogPrompt(text) : window.confirm(text);
  const stockInput = telegram ? (text, value, validate) => dialogPrompt(text, {value, validate}) : undefined;
  return {telegram, start, end, ask, stockInput};
}
