#!/usr/bin/env node
'use strict';

/**
 * T431（T420 D4，案②）跨仓漂移检查。
 *
 * 背景：App 仓（AngelaMihomo）内置的托管脚本副本 managed.js 当年
 * 被独立扩写，其 buildDnsAndHostsConfig 与本仓长期分叉，源仓删掉
 * 的 direct-nameserver-follow-policy 在副本里存活了数月（T417/
 * T419 定案）。案②定版：managed.js 的该函数是 App 侧正本，本仓
 * 的同名函数是独立产品面、不反向覆盖；双方只共享一份「DNS 契约」
 * （app-dns-expectations.json），本工具核对正本的生成结果是否仍
 * 满足契约，漂移即退出码 1。
 *
 * 用法：
 *   node Script/tools/check-app-dns-drift.js [managed.js 路径]
 * 路径缺省取环境变量 APP_MANAGED_JS，再缺省取与本仓同级的
 * angelamihomo-work/t371-worktree 检出。
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const expectations = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'app-dns-expectations.json'), 'utf8'),
);

const managedPath =
  process.argv[2] ||
  process.env.APP_MANAGED_JS ||
  path.join(
    root,
    '..',
    '..',
    'angelamihomo-work',
    't371-worktree',
    'assets',
    'scripts',
    'managed.js',
  );

const problems = [];
if (!fs.existsSync(managedPath)) {
  console.error(`找不到 App 正本脚本：${managedPath}`);
  process.exit(1);
}
const src = fs.readFileSync(managedPath, 'utf8');

if (!src.includes('// @shared:begin buildDnsAndHostsConfig')) {
  problems.push('正本缺少 @shared:begin buildDnsAndHostsConfig 标记');
}
if (!src.includes('// @shared:end buildDnsAndHostsConfig')) {
  problems.push('正本缺少 @shared:end buildDnsAndHostsConfig 标记');
}

let out;
try {
  const main = new Function(`${src}\nreturn main;`)();
  out = main({
    proxies: [
      {
        name: 'HK 1',
        type: 'ss',
        server: '203.0.113.10',
        port: 8388,
        cipher: 'aes-128-gcm',
        password: 'x',
      },
    ],
    'proxy-groups': [],
    rules: [],
  });
} catch (e) {
  console.error(`正本脚本执行失败：${e.message}`);
  process.exit(1);
}

const dns = out.dns || {};
for (const key of expectations.forbiddenKeys) {
  if (key in dns) problems.push(`生成 DNS 段出现禁用键：${key}`);
}
const policyKeys = Object.keys(dns['nameserver-policy'] || {}).sort();
const expectedKeys = [...expectations.nameserverPolicyKeys].sort();
if (JSON.stringify(policyKeys) !== JSON.stringify(expectedKeys)) {
  problems.push(
    `nameserver-policy 键集漂移：实际 ${JSON.stringify(policyKeys)}，契约 ${JSON.stringify(expectedKeys)}`,
  );
}
if (
  JSON.stringify(dns['direct-nameserver']) !==
  JSON.stringify(expectations.directNameserver)
) {
  problems.push(
    `direct-nameserver 漂移：实际 ${JSON.stringify(dns['direct-nameserver'])}`,
  );
}
if (out['geo-update-interval'] !== expectations.geoUpdateInterval) {
  problems.push(
    `geo-update-interval 漂移：实际 ${out['geo-update-interval']}，契约 ${expectations.geoUpdateInterval}`,
  );
}

if (problems.length) {
  console.error(problems.map((p) => `  ✗ ${p}`).join('\n'));
  process.exit(1);
}
console.log(`App DNS 正本与契约一致（${managedPath}）`);
