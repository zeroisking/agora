const buttons = [...document.querySelectorAll('[data-lang]')];
const queryLocale = new URLSearchParams(location.search).get('lang');
let savedLocale = null;
try {
  savedLocale = localStorage.getItem('agora-lang');
} catch {}

function setLocale(locale) {
  document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  document.title = locale === 'zh' ? '赞助 Agora' : 'Support Agora';
  for (const node of document.querySelectorAll('[data-zh][data-en]')) {
    node.textContent = node.dataset[locale];
  }
  const qr = document.querySelector('.support-qr-card img');
  qr.alt = qr.dataset[locale === 'zh' ? 'altZh' : 'altEn'];
  for (const button of buttons) {
    button.setAttribute('aria-pressed', String(button.dataset.lang === locale));
  }
  try {
    localStorage.setItem('agora-lang', locale);
  } catch {}
}

const initialLocale = ['zh', 'en'].includes(queryLocale)
  ? queryLocale
  : ['zh', 'en'].includes(savedLocale)
    ? savedLocale
    : 'zh';
setLocale(initialLocale);
for (const button of buttons) {
  button.addEventListener('click', () => setLocale(button.dataset.lang));
}
