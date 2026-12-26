const { normalizeDomain, hostMatchesDomain } = TihieDomains;

const form = document.getElementById('addForm');
const input = document.getElementById('domainInput');
const domainList = document.getElementById('domainList');
const emptyHint = document.getElementById('emptyHint');
const formError = document.getElementById('formError');
const formNotice = document.getElementById('formNotice');

let domains = [];
let noticeTimer = null;

function showError(message) {
  formError.textContent = message;
  formError.hidden = false;
  formNotice.hidden = true;
}

function clearError() {
  formError.textContent = '';
  formError.hidden = true;
}

function showNotice(message) {
  formNotice.textContent = message;
  formNotice.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    formNotice.hidden = true;
  }, 4000);
}

function hideNotice() {
  formNotice.hidden = true;
}

function render() {
  domainList.textContent = '';
  emptyHint.hidden = domains.length > 0;

  for (const domain of domains) {
    const item = document.createElement('li');
    item.className = 'domain-item';

    const name = document.createElement('span');
    name.className = 'domain-name';
    name.textContent = domain;

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove';
    remove.textContent = 'Удалить';
    remove.setAttribute('aria-label', `Удалить домен ${domain}`);
    remove.addEventListener('click', () => removeDomain(domain));

    item.append(name, remove);
    domainList.append(item);
  }
}

async function saveDomains(next) {
  domains = next;
  await chrome.storage.local.set({ autoDomains: domains });
  render();
}

async function removeDomain(domain) {
  await saveDomains(domains.filter((item) => item !== domain));
  clearError();
  showNotice(`Домен ${domain} удалён`);
  input.focus();
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearError();
  hideNotice();

  const result = normalizeDomain(input.value);
  if (!result.ok) {
    showError(result.error);
    input.focus();
    return;
  }

  const coveredBy = domains.find((domain) => hostMatchesDomain(result.domain, domain));
  if (coveredBy) {
    input.value = '';
    showNotice(`Домен ${result.domain} уже входит в правило ${coveredBy}`);
    input.focus();
    return;
  }

  const next = domains.filter((domain) => !hostMatchesDomain(domain, result.domain));
  await saveDomains([...next, result.domain]);
  input.value = '';
  showNotice(`Добавлен домен ${result.domain}`);
  input.focus();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes.autoDomains) return;
  const next = changes.autoDomains.newValue;
  domains = Array.isArray(next) ? next.filter((item) => typeof item === 'string') : [];
  render();
});

chrome.storage.local.get({ autoDomains: [] }).then((stored) => {
  domains = Array.isArray(stored.autoDomains)
    ? stored.autoDomains.filter((item) => typeof item === 'string')
    : [];
  render();
});
