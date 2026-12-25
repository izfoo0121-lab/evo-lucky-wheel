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
