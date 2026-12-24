// Preserve the literal currency marker. The old schema has no currency column.
export function legacyMoney(cents, title, text) {
  const marker = String(title || '').match(/(?:^|\s)(RM|MYR|USD|SGD|S\$|\$)\s*\d/i)?.[1];
  const amount = (cents / 100).toFixed(2);
  return marker ? marker + ' ' + amount : amount + ' · ' + text('Mata wang tidak dinyatakan');
}

// No local storage: changing member, leaving the page or signing out discards the list.
export function createVouchers({ api, ui, getToken, errorText }) {
  const $ = id => document.getElementById(id);
  const section = $('voucherPanel'), list = $('voucherList'), more = $('voucherMore');
  let version = 0, rows = [], cursor = null, timer, clockOffset = 0;
  const states = { ISSUED:'Aktif', UPCOMING:'Belum bermula', EXPIRED:'Luput', VOID:'Dibatalkan', REDEEMED:'Telah digunakan' };
  const pools = { WELCOME:'Hadiah alu-aluan', PURCHASE:'Hadiah pembelian', LEGACY:'Baucar terdahulu' };
  function render() {
    clearTimeout(timer);
    if (section.classList.contains('hidden')) return;
    const formatter = new Intl.DateTimeFormat(document.documentElement.lang, {
      timeZone:'Asia/Kuala_Lumpur', day:'numeric', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit', hour12:false,
    });
    const date = seconds => formatter.format(seconds * 1000);
    list.replaceChildren();
    const now = (Date.now()+clockOffset)/1000;
    let next = Infinity;
    for (const item of rows) {
      const card = document.createElement('article');
      let state = item.status;
      if (state === 'UPCOMING' && item.startsAt <= now) state = 'ISSUED';
      if (state === 'ISSUED' && item.expires_at <= now) state = 'EXPIRED';
      if (state === 'UPCOMING') next = Math.min(next,item.startsAt);
      if (state === 'ISSUED') next = Math.min(next,item.expires_at);
      card.className = 'voucher ' + state;
      const line = (tag,text) => {
        const el = document.createElement(tag); el.textContent = text; card.append(el);
      };
      line('strong',ui.text(states[state]));
      line('small',ui.text(pools[item.pool]));
      const legacy = item.pool === 'LEGACY';
      const amount = legacy ? legacyMoney(item.discount_cents,item.legacyTitle,ui.text)
        : 'RM ' + (item.discount_cents / 100).toFixed(2);
      line('h2',item.discount_bps ? (item.discount_bps / 100) + '%' : amount);
      if (legacy) {
        if (item.legacyTitle) line('p',item.legacyTitle);
        if (item.min_spend_cents > 0) {
          line('p',ui.text('Belanja minimum') + ' · ' + legacyMoney(item.min_spend_cents,item.legacyTitle,ui.text));
        }
        if (item.legacyTerms) line('p',ui.text('Syarat asal') + ' · ' + item.legacyTerms);
        line('small',ui.text('Semak syarat asal dengan penganjur sebelum digunakan.'));
      }
      line('p', ui.text('Diterima') + ' · ' + date(item.created_at));
      if (item.startsAt > item.created_at) line('p',ui.text('Bermula') + ' · ' + date(item.startsAt));
      line('p',ui.text('Tamat tempoh') + ' · ' + date(item.expires_at));
      list.append(card);
    }
    if (Number.isFinite(next)) timer = setTimeout(render,Math.min(2147483000,(next-now)*1000+100));
  }
  function close() {
    ++version; clearTimeout(timer); rows = []; list.replaceChildren();
    section.classList.add('hidden'); more.hidden = true;
  }
  async function load(append = false) {
    const token = getToken();
    if (!token) return close();
    const request = ++version;
    if (!append) { rows = []; list.replaceChildren(); }
    more.hidden = true; ui.set('voucherStatus','Memuatkan baucar…');
    try {
      const data = await api('/api/wheel/coupons' + (rows.length && cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),{token});
      if (request !== version || token !== getToken()) return;
      clockOffset = Number.isFinite(data.now) ? data.now*1000 - Date.now() : 0;
      // During rollback older APIs return historical fields without a pool or server clock.
      for (const item of data.coupons) {
        if (item.id && rows.some(row => row.id === item.id)) continue;
        if (item.pool) rows.push(item);
        else rows.push({
          pool:'LEGACY', legacyTitle:item.title, status:item.status,
          discount_cents:item.discount_cents, discount_bps:item.discount_bps,
          min_spend_cents:item.min_spend_cents, created_at:item.created_at, expires_at:item.expires_at,
        });
      }
      cursor = data.nextCursor;
      more.hidden = !cursor;
      ui.set('voucherStatus',rows.length ? '' : 'Belum ada baucar.');
      render();
    } catch (error) {
      if (request !== version || token !== getToken()) return;
      if (error.status === 401 || error.status === 403) { rows=[]; render(); }
      ui.set('voucherStatus',errorText(error));
    }
  }
  more.onclick = () => load(true);
  $('voucherRefresh').onclick = () => load();
  return { close, load, render };
}
