import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { normalizeDomain, hostMatchesDomain, findMatchingDomain } = require(path.join(root, 'domains.js'));

const normalized = [
  ['rutube.ru', 'rutube.ru'],
  ['  RUTUBE.RU  ', 'rutube.ru'],
  ['https://www.rutube.ru/video/123', 'rutube.ru'],
  ['http://m.rutube.ru/', 'm.rutube.ru'],
  ['*.RUTUBE.RU', 'rutube.ru'],
  ['https://*.rutube.ru', 'rutube.ru'],
  ['www.rutube.ru', 'rutube.ru'],
  ['www.www.rutube.ru', 'rutube.ru'],
  ['rutube.ru:8080', 'rutube.ru'],
  ['https://user:pass@rutube.ru/video', 'rutube.ru'],
  ['рутюб.рф', 'xn--90a3agd0d.xn--p1ai'],
  ['rutube.ru.', 'rutube.ru'],
  ['127.0.0.1', '127.0.0.1']
];

for (const [input, expected] of normalized) {
  const result = normalizeDomain(input);
  assert.equal(result.ok, true, `должен разобраться: ${input}`);
  assert.equal(result.domain, expected, `домен для ${input}`);
}

for (const input of ['', '   ', 'rutube', 'ftp://rutube.ru', 'not a domain', 'rutube..ru', '-bad.ru', 'bad-.ru', 'chrome://extensions', '*.', `${'a'.repeat(64)}.ru`, `${'a'.repeat(50)}.${'b'.repeat(50)}.${'c'.repeat(50)}.${'d'.repeat(50)}.${'e'.repeat(50)}.ru`]) {
  assert.equal(normalizeDomain(input).ok, false, `должен быть отклонён: ${JSON.stringify(input)}`);
}

assert.equal(hostMatchesDomain('rutube.ru', 'rutube.ru'), true);
assert.equal(hostMatchesDomain('www.rutube.ru', 'rutube.ru'), true);
assert.equal(hostMatchesDomain('m.rutube.ru', 'rutube.ru'), true);
assert.equal(hostMatchesDomain('RUTUBE.RU.', 'rutube.ru'), true);
assert.equal(hostMatchesDomain('notrutube.ru', 'rutube.ru'), false);
assert.equal(hostMatchesDomain('rutube.ru.evil.com', 'rutube.ru'), false);
assert.equal(hostMatchesDomain('', 'rutube.ru'), false);

assert.equal(findMatchingDomain('https://rutube.ru/video/1', ['rutube.ru']), 'rutube.ru');
assert.equal(findMatchingDomain('https://www.rutube.ru/video/1', ['rutube.ru']), 'rutube.ru');
assert.equal(findMatchingDomain('http://m.rutube.ru/video/1', ['rutube.ru']), 'rutube.ru');
assert.equal(findMatchingDomain('https://rutube.ru/video/1', ['m.rutube.ru']), null);
assert.equal(findMatchingDomain('https://example.com/', ['rutube.ru']), null);
assert.equal(findMatchingDomain('chrome://rutube.ru', ['rutube.ru']), null);
assert.equal(findMatchingDomain('https://rutube.ru/', []), null);
assert.equal(findMatchingDomain('https://rutube.ru/', null), null);

console.log('OK');
