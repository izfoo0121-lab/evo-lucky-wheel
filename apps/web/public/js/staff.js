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
  let active=null;
  for (const link of links){
    const target=document.querySelector(link.hash);
    if (target.getBoundingClientRect().top<100 && target.getClientRects().length) active=link;
  }
  for (const link of links) {
    if (link===active) link.setAttribute('aria-current','location');
    else link.removeAttribute('aria-current');
  }
}
window.addEventListener('scroll',currentSection,{passive:true});
currentSection();
