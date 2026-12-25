// Preserve the literal currency marker. The old schema has no currency column.
export function legacyMoney(cents, title, text) {
  const marker = String(title || '').match(/(?:^|\s)(RM|MYR|USD|SGD|S\$|\$)\s*\d/i)?.[1];
  const amount = (cents / 100).toFixed(2);
  return marker ? marker + ' ' + amount : amount + ' · ' + text('Mata wang tidak dinyatakan');
}

// No local storage: changing member, leaving the page or signing out discards the list.
export function createVouchers({ renderQrSvg, api, ui, getToken, errorText }) {
  const $ = id => document.getElementById(id);
  const section = $('voucherPanel'), list = $('voucherList'), more = $('voucherMore');
  let version = 0, rows = [], cursor = null, timer, clockOffset = 0;
  const states = { ISSUED:'Aktif', UPCOMING:'Belum bermula', EXPIRED:'Luput', VOID:'Dibatalkan', REDEEMED:'Telah digunakan' };
  const pools = { WELCOME:'Hadiah alu-aluan', PURCHASE:'Hadiah pembelian', LEGACY:'Baucar terdahulu' };
  let active, creating = false, ticker;
  function clearCode() {
    clearInterval(ticker);
    active = null;
  }
  const endpoint = id => '/api/wheel/codes/' + encodeURIComponent(id);
  const uncertain = 'Status kod belum disahkan. Kod mungkin masih aktif. Semakan akan dicuba semula.';
  const unknownIssue = 'Penjanaan kod belum disahkan. Kod mungkin masih aktif. Jana semula untuk menggantikannya.';
  function validTime(data) {
    return Number.isSafeInteger(data?.now) && data.now>0 && Number.isSafeInteger(data.expiresAt) &&
      data.expiresAt>data.now && data.expiresAt-data.now<=300;
  }
  function validPair(data) {
    return validTime(data) && typeof data.id==='string' && /^vc_[0-9a-f]{24}$/.test(data.id) &&
      typeof data.pin==='string' && /^[0-9]{6}$/.test(data.pin) &&
      typeof data.qr==='string' && /^EVO1:[0-9a-f]{32}$/.test(data.qr);
  }
  const expired = 'Kod tamat atau tidak aktif. Jana kod baharu.';
  function invalidate() {
    clearCode(); ui.set('voucherStatus',expired); render();
  }
  function handleFailure(error,pair) {
    if (error.status===401 || error.status===403) {
      clearCode(); rows=[]; ui.set('voucherStatus','Log masuk semula untuk meneruskan.');
    } else if (error.status===409 && error.code==='VOUCHER_REDEEMED' && pair) {
      const item=rows.find(row=>row.id===pair.coupon);
      if(item) item.status='REDEEMED';
      clearCode(); ui.set('voucherStatus',states.REDEEMED);
    } else if (error.status===409 && error.code==='VOUCHER_UNAVAILABLE') {
      clearCode(); ui.set('voucherStatus',pair?.pending==='rotate' ? unknownIssue : expired);
    } else if (pair) {
      pair.uncertain=true;
      ui.set('voucherStatus',uncertain);
    } else {
      ui.set('voucherStatus',error.code==='RATE_LIMITED' ? 'Terlalu banyak permintaan. Tunggu sebentar.' :
        'Kod tidak tersedia. Kemas kini baucar dan cuba lagi.');
    }
  }
  async function verifyCode(pair) {
    if (!pair || pair!==active || creating || pair.checking) return;
    if (pair.token!==getToken()) return close();
    const check=pair.checking={};
    try {
      const status=await api(endpoint(pair.id),{token:pair.token});
      if (!validTime(status) || status.expiresAt!==pair.expiresAt) throw new Error('Invalid code status');
      if (pair!==active || check!==pair.checking || creating) return;
      if (pair.token!==getToken()) return close();
      if (pair.uncertain) {
        pair.uncertain=false;
        ui.set('voucherStatus',pair.pending==='cancel' ? 'Pembatalan belum disahkan. Cuba lagi.' : '');
        pair.pending=null; render();
      }
    } catch (error) {
      if (pair!==active || check!==pair.checking || creating) return;
      if (pair.token!==getToken()) return close();
      handleFailure(error,pair); render();
    } finally {
      if (check===pair.checking) pair.checking=null;
    }
  }
  async function issue(item) {
    if (creating) return;
    const token = getToken(), request = version;
    if (!token) return close();
    if (active) active.checking=null;
    creating = true;
    ui.set('voucherStatus','Menjana kod…'); render();
    const started = performance.now();
    try {
      const pair = await api('/api/wheel/coupons/'+encodeURIComponent(item.id)+'/code',{method:'POST',token});
      if (version !== request || token !== getToken()) return;
      if (!validPair(pair)) throw new Error('Invalid voucher credentials');
      clearCode();
      active = { ...pair, token, coupon:item.id, deadline:started+(pair.expiresAt-pair.now)*1000 };
      ui.set('voucherStatus','');
    } catch (error) {
      if (version !== request || token !== getToken()) return;
      const prior=active?.coupon===item.id ? active : null;
      if (error.status===429 && error.code==='RATE_LIMITED' && prior) {
        ui.set('voucherStatus','Terlalu banyak permintaan. Tunggu sebentar.');
        prior.limited=true;
      } else if (!error.status || error.status>=500) {
        // The server may have committed the rotation. Never retry a POST automatically.
        if (prior) {
          prior.pending='rotate';
          prior.uncertain=true;
          ui.set('voucherStatus',uncertain);
        } else {
          clearCode(); ui.set('voucherStatus',unknownIssue);
        }
      } else {
        if (!prior) clearCode();
        handleFailure(error,prior);
      }
    } finally {
      if (version === request) {
        creating = false; render();
        if (active && (active.pending==='rotate' || active.limited)) {
          active.limited=false;
          void verifyCode(active);
        }
        list.querySelector('.voucher-code')?.scrollIntoView({block:'nearest'});
      }
    }
  }
  async function cancel() {
    if (!active || creating) return;
    const token = getToken(), request = version, pair = active;
    if (!token || pair.token!==token) return close();
    pair.checking=null;
    pair.uncertain=true;
    pair.pending='cancel';
    creating = true; render();
    try {
      const result=await api(endpoint(pair.id)+'/cancel',{method:'POST',token});
      if (result?.ok!==true) throw new Error('Invalid cancellation response');
      if (request===version && pair===active && token===getToken()) {
        clearCode(); ui.set('voucherStatus','Kod dibatalkan.');
      }
    } catch (error) {
      if (request===version && pair===active && token===getToken()) handleFailure(error,pair);
    } finally {
      if (request===version) {
        creating=false; render();
        if (pair===active) void verifyCode(pair);
      }
    }
  }
  function button(parent,label,action,primary=false) {
    const el = document.createElement('button');
    el.type = 'button'; el.className = 'btn btn-block ' + (primary ? 'btn-primary' : 'btn-ghost');
    el.textContent = ui.text(creating && primary ? 'Menjana kod…' : label); el.disabled = creating; el.onclick = action; parent.append(el);
  }
  function showCode(card,item) {
    const pair = active;
    const box = document.createElement('div'); box.className = 'voucher-code';
    const label = document.createElement('p'), qr = document.createElement('div');
    label.textContent = ui.text('Tunjukkan kepada jurujual EVO');
    const clock = document.createElement('p');
    if (pair.uncertain) {
      label.textContent = ui.text(uncertain);
      box.append(label,clock);
    } else {
      qr.innerHTML = renderQrSvg(pair.qr,222);
      qr.setAttribute('aria-hidden','true');
      const pin = document.createElement('output');
      pin.textContent = pair.pin.slice(0,3)+' '+pair.pin.slice(3);
      pin.setAttribute('aria-label',ui.text('Kod enam digit'));
      box.append(label,qr,pin,clock);
    }
    button(box,'Jana kod baharu',()=>issue(item));
    button(box,'Batalkan kod',cancel);
    card.append(box);
    let seconds=0;
    function tick() {
      if (pair!==active) return;
      const left=Math.ceil((pair.deadline-performance.now())/1000);
      if (pair.token!==getToken()) return close();
      if (left<=0 || Date.now()+clockOffset>=pair.expiresAt*1000) return invalidate();
      clock.textContent = ui.text('Baki masa')+' · '+Math.floor(left/60)+':'+String(left%60).padStart(2,'0');
      if (++seconds%10===0 && !document.hidden) void verifyCode(pair);
    }
    ticker=setInterval(tick,1000); queueMicrotask(tick);
  }
  function render() {
    clearInterval(ticker);
    if (active && active.token!==getToken()) return close();
    if (active && (performance.now()>=active.deadline || Date.now()+clockOffset>=active.expiresAt*1000)) {
      clearCode(); ui.set('voucherStatus',expired);
    }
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
      if (!legacy && typeof item.label === 'string' && item.label) line('p',item.label);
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
      if (!legacy) {
        if (item.minUnits) {
          line('p',ui.text({pattern:'Minimum {0} pek EVO (10 bungkus setiap pek)',args:[item.minUnits]}));
          line('p',ui.text(item.stackable ? 'Boleh digabungkan dengan diskaun biasa.' : 'Tidak boleh digabungkan dengan diskaun biasa.'));
        } else line('p',ui.text('Tertakluk pada syarat asal semasa baucar dikeluarkan.'));
        if (state==='ISSUED') {
          if (!item.codesEnabled) line('p',ui.text('Penjanaan kod dijeda.'));
          else if (active?.coupon===item.id) {
            showCode(card,item);
            line('small',ui.text('Kod baharu membatalkan kod sebelumnya. Jangan kongsi tangkap layar.'));
          } else button(card,'Tunjukkan kod',()=>issue(item),true);
        }
      }
      list.append(card);
    }
    if (Number.isFinite(next)) timer = setTimeout(render,Math.min(2147483000,(next-now)*1000+100));
  }
  function close() {
    clearCode(); creating = false; cursor = null; ++version; clearTimeout(timer); rows = []; list.replaceChildren();
    section.classList.add('hidden'); more.hidden = true;
  }
  async function load(append = false) {
    const token = getToken();
    if (!token) return close();
    if (creating) return;
    clearCode();
    const request = ++version;
    if (!append) { rows = []; list.replaceChildren(); } else render();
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
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden || !active) return;
    render();
    void verifyCode(active);
  });
  more.onclick = () => load(true);
  $('voucherRefresh').onclick = () => load();
  return { close, load, render };
}
