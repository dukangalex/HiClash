const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const source = fs.readFileSync(require('path').join(__dirname, '..', 'Script', 'mihomoScriptProvider.js'), 'utf8');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(source + '\nthis.__main = main;', sandbox);

const originalProxies = [
  { name: '机场节点-01', type: 'ss', server: 'example.com', port: 443 },
  { name: '🇨🇳 直连 | 双栈', type: 'direct' },
];

const config = {
  proxies: originalProxies,
  'proxy-providers': {
    provider1: { type: 'http', url: 'https://example.com/sub' },
  },
  'proxy-groups': [
    { name: '默认代理', type: 'select', proxies: ['机场节点-01'] },
    { name: '直连', type: 'select', proxies: ['DIRECT'] },
  ],
  rules: ['MATCH,默认代理'],
};

const result = sandbox.__main(config);

assert.deepStrictEqual(result.proxies, originalProxies);
assert.ok(result['proxy-providers'].provider1);
assert.ok(
  result['proxy-groups'].some(function (group) {
    return group.name === 'HiClash-自动选择' && group.use.indexOf('provider1') !== -1;
  }),
);
assert.ok(
  result['proxy-groups'].some(function (group) {
    return group.name === 'HiClash-故障转移' && group.use.indexOf('provider1') !== -1;
  }),
);
assert.ok(
  result['proxy-groups'].some(function (group) {
    return group.name === 'HiClash-故障转移' && group['empty-fallback'] === 'REJECT';
  }),
);
// T575 回归断言：产物里每个组（含原配置自带的组）都必须显式带
// empty-fallback: REJECT。provider 动态组运行时变空时，缺此字段的组
// 会被内核默认回落 COMPATIBLE（直连）——V1 漏洞不得复活。
const groupsMissingEf = result['proxy-groups'].filter(function (group) {
  return group['empty-fallback'] !== 'REJECT';
});
assert.deepStrictEqual(
  groupsMissingEf.map(function (group) {
    return group.name;
  }),
  [],
  'groups missing empty-fallback REJECT: ' +
    groupsMissingEf
      .map(function (group) {
        return group.name;
      })
      .join(', '),
);
assert.strictEqual(result.rules[result.rules.length - 1], 'MATCH,默认代理');

console.log('providerCompat: PASS');
