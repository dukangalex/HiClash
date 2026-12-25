'use strict';

const groupByName = (groups, name) => groups.find((g) => g.name === name);
const proxyNames = (proxies) => proxies.map((p) => p.name);

/** --- 简化首命中模拟（T336 二版判别验证用）---
 * 只实现本组场景涉及的规则类型：DOMAIN / DOMAIN-SUFFIX / DOMAIN-KEYWORD /
 * PROCESS-NAME-WILDCARD / SRC-IP-CIDR / DST-PORT / IP-CIDR / MATCH 与
 * AND/OR/NOT 逻辑规则。RULE-SET、GEOIP 等需外部数据或 DNS 解析的规则按
 * 不命中处理——本组场景的目标均不落在服务块之前的规则集覆盖范围内，
 * 结论只用于远控组拆分判别，不冒充完整规则引擎。 */
function wildcardMatch(pattern, value) {
  const re = new RegExp(
    '^' +
      pattern
        .split('*')
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*') +
      '$',
    'i',
  );
  return re.test(value);
}
function ipInCidr(ip, cidr) {
  if (!ip || ip.includes(':')) return false;
  const [net, bitsStr] = cidr.split('/');
  if (net.includes(':')) return false;
  const bits = parseInt(bitsStr, 10);
  const toNum = (s) => s.split('.').reduce((a, o) => a * 256 + parseInt(o, 10), 0);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (toNum(ip) & mask) === (toNum(net) & mask);
}
function matchSimpleRule(type, value, conn) {
  switch (type) {
    case 'DOMAIN':
      return !!conn.host && conn.host.toLowerCase() === value.toLowerCase();
    case 'DOMAIN-SUFFIX':
      return (
        !!conn.host &&
        (conn.host.toLowerCase() === value.toLowerCase() || conn.host.toLowerCase().endsWith('.' + value.toLowerCase()))
      );
    case 'DOMAIN-KEYWORD':
      return !!conn.host && conn.host.toLowerCase().includes(value.toLowerCase());
    case 'PROCESS-NAME-WILDCARD':
      return !!conn.process && wildcardMatch(value, conn.process);
    case 'SRC-IP-CIDR':
      return ipInCidr(conn.srcIp, value);
    case 'DST-PORT': {
      if (conn.dstPort == null) return false;
      if (value.includes('-')) {
        const [a, b] = value.split('-').map(Number);
        return conn.dstPort >= a && conn.dstPort <= b;
      }
      return conn.dstPort === parseInt(value, 10);
    }
    case 'NETWORK':
      return !!conn.network && conn.network.toLowerCase() === value.toLowerCase();
    case 'IP-CIDR':
    case 'IP-CIDR6':
      return ipInCidr(conn.dstIp, value);
    default:
      return false;
  }
}
function firstHitRule(rules, conn) {
  for (const rule of rules) {
    const logicMatch = rule.match(/^(AND|OR|NOT),(\(.+\))\s*,\s*([^,]+)$/);
    if (logicMatch) {
      const content = logicMatch[2].slice(1, -1);
      const conds = [];
      let depth = 0;
      let cur = '';
      for (const ch of content) {
        if (ch === '(') {
          depth++;
          if (depth > 1) cur += ch;
        } else if (ch === ')') {
          depth--;
          if (depth === 0) {
            conds.push(cur);
            cur = '';
          } else cur += ch;
        } else if (depth >= 1) cur += ch;
      }
      const results = conds.map((c) => {
        const i = c.indexOf(',');
        return matchSimpleRule(c.slice(0, i), c.slice(i + 1), conn);
      });
      const ok =
        logicMatch[1] === 'AND' ? results.every(Boolean) : logicMatch[1] === 'OR' ? results.some(Boolean) : !results[0];
      if (ok) return { rule, target: logicMatch[3] };
      continue;
    }
    const parts = rule.split(',');
    if (parts[0] === 'MATCH') return { rule, target: parts[1] };
    if (matchSimpleRule(parts[0], parts[1], conn)) return { rule, target: parts[2] };
  }
  return null;
}

/** 临时修改 ruleOptionsEnable 的若干选项，执行完成后恢复，避免污染后续用例 */
function withOptions(api, patch, fn) {
  const saved = {};
  for (const key of Object.keys(patch)) {
    saved[key] = api.ruleOptionsEnable[key];
    api.ruleOptionsEnable[key] = patch[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(patch)) api.ruleOptionsEnable[key] = saved[key];
  }
}

/**
 * 集成测试：直接调用 main() 对模拟订阅进行覆写并断言输出。
 * meta: { full, regions }
 */
function runIntegrationTests(h, api, meta, fx, loadScript, scriptFile) {
  // ---------------- proxy-providers 直接覆写 ----------------
  // Script.js / mihomoScript.js 必须能够直接处理已经包含 proxy-providers 的完整配置：
  // 原始节点信息原样保留，其余配置由 HiClash 接管。
  if (scriptFile === 'Script/Script.js' || scriptFile === 'Script/mihomoScript.js') {
    h.section('集成测试 · proxy-providers 直接覆写');
    h.test('包含 proxy-providers 时不再报错，节点信息保留且脚本接管配置', () => {
      const originalProxies = [
        {
          name: 'Provider 前置节点',
          type: 'ss',
          server: 'provider.example.com',
          port: 443,
          cipher: 'aes-256-gcm',
          password: 'x',
        },
        {
          name: '机场自带节点',
          type: 'vmess',
          server: 'node.example.com',
          port: 443,
          uuid: 'x',
          alterId: 0,
        },
      ];
      const originalProviders = {
        provider1: {
          type: 'http',
          url: 'https://example.com/sub',
          path: './proxy_providers/provider1.yaml',
        },
      };
      const cfg = {
        proxies: originalProxies,
        'proxy-providers': originalProviders,
        'proxy-groups': [{ name: '机场原组', type: 'select', proxies: ['机场自带节点'] }],
        rules: ['MATCH,机场原组'],
        dns: {
          enable: true,
          nameserver: ['223.5.5.5'],
        },
      };

      const out = api.main(cfg);

      const preserved = originalProxies.map((proxy) =>
        proxy.type === 'vmess' && !proxy.cipher ? { ...proxy, cipher: 'auto' } : proxy,
      );
      h.assertDeep(
        out.proxies.slice(0, preserved.length),
        preserved,
        '原始 proxies 除 v1.19.32 必需的 vmess cipher 外必须原样保留',
      );
      h.assertDeep(out['proxy-providers'], originalProviders, '原始 proxy-providers 必须原样保留');
      h.assert(groupByName(out['proxy-groups'], '默认代理'), '应生成 HiClash 默认代理组');
      h.assert(groupByName(out['proxy-groups'], '自动选择'), '应生成自动选择组');
      h.assert(groupByName(out['proxy-groups'], '故障转移'), '应生成故障转移组');
      h.assertDeep(groupByName(out['proxy-groups'], '自动选择').use, ['provider1'], '自动选择应接入 proxy-provider');
      h.assertDeep(groupByName(out['proxy-groups'], '故障转移').use, ['provider1'], '故障转移应接入 proxy-provider');
      h.assertEqual(
        groupByName(out['proxy-groups'], '故障转移')['empty-fallback'],
        'REJECT',
        '故障转移必须保留 empty-fallback: REJECT',
      );
      h.assertEqual(out.rules[out.rules.length - 1], 'MATCH,漏网之鱼', '规则应由 HiClash 接管');

      // provider 模式同样必须保持原有“有节点才建地区组”的语义：
      // 当前脚本阶段不可见的远程 provider 节点不能被假定存在，因此不能预建空地区组。
      h.assert(!groupByName(out['proxy-groups'], '香港'), '没有可见香港节点时不应创建空香港组');
      h.assert(!groupByName(out['proxy-groups'], '香港-自动选择'), '没有可见香港节点时不应创建空香港自动组');

      const withVisibleRegion = {
        ...cfg,
        proxies: [
          ...originalProxies,
          {
            name: '🇭🇰 Provider 香港 01',
            type: 'ss',
            server: 'hk.example.com',
            port: 443,
            cipher: 'aes-256-gcm',
            password: 'x',
          },
        ],
      };
      const regionOut = api.main(withVisibleRegion);
      const hk = groupByName(regionOut['proxy-groups'], '香港');
      const hkAuto = groupByName(regionOut['proxy-groups'], '香港-自动选择');
      h.assert(hk, '存在可见香港节点时应创建香港组');
      h.assert(hkAuto, '存在可见香港节点时应创建香港自动组');
      h.assertDeep(hk.use, ['provider1'], '香港组应接入 proxy-provider');
      h.assertDeep(hkAuto.use, ['provider1'], '香港自动组应接入 proxy-provider');
      h.assert(hk.proxies.includes('🇭🇰 Provider 香港 01'), '香港组应保留原始节点名称');
      h.assertEqual(
        hkAuto.filter,
        '(?i)🇭🇰|香港|\\bHKG?\\b|hong[\\s_-]*kong|pccw|hkt|九龙|kowloon',
        '香港自动组应使用地区识别过滤器',
      );
    });
  }

  // ---------------- 节点过滤与标准化 ----------------
  h.section('集成测试 · 节点过滤与标准化');
  h.test('节点过滤与标准化：剔除无效节点、保留有效节点并补国旗', () => {
    const out = api.main(fx.typicalSubscription());
    const n = proxyNames(out.proxies);
    for (const bad of ['DIRECT', 'REJECT', 'REMATCH', '官方网站', '剩余流量', '节点到期 2026-08-01']) {
      h.assert(!n.includes(bad), `不应包含节点 ${bad}`);
    }
    h.assert(n.includes('🇭🇰 HK 02 - 香港'));
    h.assert(n.includes('🇯🇵 JAPAN-02'));
    h.assert(n.includes('🇸🇬 SG 01 | 新加坡'));
  });
  h.test('安全基线：本地绑定、严格 TUN 路由、Sniffer 与 WebRTC STUN 拦截', () => {
    const out = api.main(fx.typicalSubscription());
    h.assertEqual(out['allow-lan'], false);
    h.assertEqual(out['bind-address'], '127.0.0.1');
    h.assertEqual(out.tun['strict-route'], true);
    h.assertEqual(out.tun['auto-route'], true);
    h.assertEqual(out.tun['dns-hijack'][0], '0.0.0.0:53');
    h.assertEqual(out.tun['dns-hijack'].length, 1, 'dns-hijack 只需一条，TCP/UDP 都会被未指定地址命中');
    h.assert(!('enable' in out.sniffer.sniff.HTTP), 'sniff.HTTP 没有 enable 字段');
    h.assert(!('enable' in out.sniffer.sniff.TLS), 'sniff.TLS 没有 enable 字段');
    h.assert(!('enable' in out.sniffer.sniff.QUIC), 'sniff.QUIC 没有 enable 字段');
    h.assertEqual(out.sniffer.enable, true);
    const rules = out.rules.join('\n');
    h.assert(rules.includes('DST-PORT,3478-3497'), '应拦截常见 WebRTC STUN 端口');
    h.assert(rules.includes('DST-PORT,5349'), '应拦截 STUN/TURN TLS 端口');
  });
  h.test('规则源：全部指向 MetaCubeX 官方 meta-rules-dat，且不重复下载同一文件', () => {
    const out = api.main(fx.typicalSubscription());
    const providers = out['rule-providers'];
    const urls = Object.values(providers).map((p) => p.url);
    h.assert(urls.length > 0, '应生成规则集');
    h.assertEqual(new Set(urls).size, urls.length, '不应有两个 provider 使用同一 URL（同一文件重复下载）');
    for (const url of urls) {
      h.assert(url.startsWith('https://fastly.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/'), url);
      h.assert(!/bett-rules|217heidai|666OS|binaryu|353355|dukangalex/.test(url), url);
    }
    h.assertEqual(providers.private.proxy, '默认代理', '规则集应经代理下载，不向 jsDelivr 暴露真实 IP');
    h.assert(providers.bilibili, '应包含官方 bilibili 规则集');
    h.assert(providers.disney, '应包含官方 disney 规则集');
    h.assert(providers.anthropic?.url?.endsWith('/geo/geosite/anthropic.mrs'), 'Claude 应改用官方 geosite:anthropic');
    h.assert(!providers.microsoft_ip, '官方未提供的 IP 规则集不应保留');
    h.assert(!providers.emos, '第三方 Emby 规则集应移除');
    const rules = out.rules.join('\n');
    h.assert(rules.includes('RULE-SET,bilibili,直连'));
    h.assert(!rules.includes('RULE-SET,onedrive,直连'), 'OneDrive 是境外服务，不应直连');
    h.assert(rules.includes('RULE-SET,disney,默认代理'));
    h.assert(
      rules.indexOf('RULE-SET,anthropic,Claude') >= 0 &&
        rules.indexOf('RULE-SET,anthropic,Claude') < rules.indexOf('RULE-SET,ai,AI'),
      '官方 anthropic 规则应排在 AI 前面，避免 Claude 掉进 AI 组',
    );
  });
  h.test('非中国流量禁止直连：直连只留给本机、私网与中国规则集', () => {
    const allowedDirect =
      /^(IP-CIDR,127\.0\.0\.0\/8|IP-CIDR6,::1\/128|RULE-SET,(private|private_ip|geolocation-cn|games_cn|nvidia_cn|apple_cn|microsoft_cn|bilibili|cn_ip),|DOMAIN,fsend\.cn,)/;
    for (const sub of [fx.typicalSubscription()]) {
      const out = api.main(sub);
      for (const rule of out.rules) {
        const target =
          rule.split(',')[rule.startsWith('AND') || rule.startsWith('OR') ? rule.split(',').length - 1 : 2];
        if (/^(DIRECT|直连)$/.test(String(target).trim()))
          h.assert(allowedDirect.test(rule), '非中国规则不应直连: ' + rule);
      }
      for (const group of out['proxy-groups']) {
        if (group.name === '直连') continue;
        h.assert(!(group.proxies || []).includes('直连'), group.name + ' 不应提供直连选项');
        // 例外（T289，用户 2026-11-23 拍板）：远控工具组提供 DIRECT 备选（远控/Tailscale
        // 打洞直连需求，顺序定版 默认代理/DIRECT/REJECT-DROP），默认仍为默认代理；
        // 其余组维持非中国流量禁止包含 DIRECT。
        if (group.name === '远控工具') {
          h.assertEqual(
            JSON.stringify(group.proxies),
            JSON.stringify(['默认代理', 'DIRECT', 'REJECT-DROP']),
            '远控工具选项应为 默认代理/DIRECT/REJECT-DROP（T289 定版顺序）',
          );
        } else {
          h.assert(!(group.proxies || []).includes('DIRECT'), group.name + ' 不应包含 DIRECT');
        }
        h.assert(group['default-selected'] !== '直连', group.name + ' 不应默认直连');
        h.assert(group['default-selected'] !== 'DIRECT', group.name + ' 不应默认 DIRECT');
      }
      for (const [name, p] of Object.entries(out['rule-providers'] || {})) {
        h.assert(p.proxy !== 'DIRECT', name + ' 规则集不应直连下载');
      }
    }
  });
  h.test('T336 二版拆分：按目标判别，tailscale 进程规则删除，远控组构成不变', () => {
    const out = api.main(fx.typicalSubscription());
    const rules = out.rules;
    // 一版的来源前置规则与 tailscale 进程规则必须彻底删除（死规则不留）
    h.assert(
      !rules.some((r) => r.includes('SRC-IP-CIDR,100.64.0.0/10')),
      '不应再有 SRC-IP-CIDR,100.64.0.0/10 来源前置规则',
    );
    h.assert(!rules.includes('PROCESS-NAME-WILDCARD,*tailscale*,远控工具'), '不应再有 *tailscale* 进程规则');
    // 四条目标判别规则存在、唯一、有序，紧邻远控进程规则组之前
    const splitRules = [
      'DOMAIN-SUFFIX,tailscale.com,远控工具',
      'DOMAIN-SUFFIX,tailscale.io,远控工具',
      'DOMAIN-SUFFIX,ts.net,远控工具',
      'AND,((PROCESS-NAME-WILDCARD,*tailscale*),(DST-PORT,41641)),远控工具',
    ];
    splitRules.forEach((r) => {
      h.assertEqual(rules.filter((x) => x === r).length, 1, '拆分规则应有且仅有一条: ' + r);
    });
    const anchorIdx = rules.indexOf(splitRules[0]);
    splitRules.forEach((r, i) => {
      h.assertEqual(rules[anchorIdx + i], r, '拆分规则应保持规格顺序: ' + r);
    });
    // 远控组其余 12 条进程规则原样、有序，紧随拆分规则
    const remoteProcessRules = [
      'PROCESS-NAME-WILDCARD,*AnyDesk*,远控工具',
      'PROCESS-NAME-WILDCARD,*ToDesk*,远控工具',
      'PROCESS-NAME-WILDCARD,*TeamViewer*,远控工具',
      'PROCESS-NAME-WILDCARD,*RustDesk*,远控工具',
      'PROCESS-NAME-WILDCARD,*rustdesk*,远控工具',
      'PROCESS-NAME-WILDCARD,*zerotier*,远控工具',
      'PROCESS-NAME-WILDCARD,*ngrok*,远控工具',
      'PROCESS-NAME-WILDCARD,*frpc*,远控工具',
      'PROCESS-NAME-WILDCARD,*frps*,远控工具',
      'PROCESS-NAME-WILDCARD,*cloudflared*,远控工具',
      'PROCESS-NAME-WILDCARD,*natapp*,远控工具',
      'PROCESS-NAME-WILDCARD,*nblink*,远控工具',
    ];
    remoteProcessRules.forEach((r, i) => {
      h.assertEqual(rules[anchorIdx + splitRules.length + i], r, '远控进程规则应紧随拆分规则且保持原序: ' + r);
    });
    // 远控组选项与默认值不变（T289 定版）
    const remote = groupByName(out['proxy-groups'], '远控工具');
    h.assertEqual(
      JSON.stringify(remote.proxies),
      JSON.stringify(['默认代理', 'DIRECT', 'REJECT-DROP']),
      '远控工具选项应保持 默认代理/DIRECT/REJECT-DROP',
    );
  });
  h.test('T336 二版拆分：首命中模拟（转发流量回落正常链，Tailscale 自家流量留远控组）', () => {
    const out = api.main(fx.typicalSubscription());
    const rules = out.rules;
    // 真机样本形态：转发流量在核心里是 tailscaled.exe 出站、源为 TUN 本地地址
    const forwarded = { process: 'tailscaled.exe', srcIp: '198.18.0.1' };
    // (a) tailscaled + 境外普通域名：不进远控组，落默认代理链入口
    const a = firstHitRule(rules, { ...forwarded, host: 'ip.sb', dstPort: 443, network: 'tcp' });
    h.assert(a && a.target !== '远控工具', '转发流量不应命中远控工具，实际: ' + (a && a.rule));
    const aGroup = groupByName(out['proxy-groups'], a.target);
    const aEntry = aGroup ? aGroup['default-selected'] || aGroup.proxies[0] : a.target;
    h.assertEqual(aEntry, '默认代理', '转发流量应落默认代理链入口，实际入口: ' + aEntry);
    // (b) tailscaled + Tailscale 控制面域名：进远控组
    const b = firstHitRule(rules, {
      ...forwarded,
      host: 'controlplane.tailscale.com',
      dstPort: 443,
      network: 'tcp',
    });
    h.assertEqual(b && b.target, '远控工具', 'Tailscale 控制面应命中远控工具，实际: ' + (b && b.rule));
    // (c) tailscaled + WireGuard 数据面端口 41641（UDP）：进远控组
    const c = firstHitRule(rules, {
      ...forwarded,
      host: 'peer.example.com',
      dstPort: 41641,
      network: 'udp',
    });
    h.assertEqual(c && c.target, '远控工具', 'WireGuard 数据面应命中远控工具，实际: ' + (c && c.rule));
    // (d) AnyDesk + 任意域名：仍进远控组
    const d = firstHitRule(rules, {
      process: 'AnyDesk.exe',
      host: 'example.com',
      dstPort: 443,
      network: 'tcp',
      srcIp: '198.18.0.1',
    });
    h.assertEqual(d && d.target, '远控工具', 'AnyDesk 应命中远控工具，实际: ' + (d && d.rule));
  });
  h.test('冷启动优化：记住策略选择与 fake-ip、懒测速、mips 栈', () => {
    const out = api.main(fx.typicalSubscription());
    h.assertEqual(out.profile['store-selected'], true, '应记住上次策略组选择，避免重启后重新测速');
    h.assertEqual(out.profile['store-fake-ip'], true, '应持久化 fake-ip 映射，避免重启后首包等 DNS');
    h.assertEqual(out.tun.stack, 'mips', '应对齐 mihomo v1.19.32 的默认 mips 栈');
    h.assertEqual(out.tun['congestion-controller'], 'bbr', 'mips 栈应显式指定拥塞控制');
    h.assertEqual(out.tun['udp-timeout'], 300);
    h.assertEqual(out['tcp-concurrent'], true);
    h.assertEqual(out['unified-delay'], true);
    h.assertEqual(out['keep-alive-interval'], 15);
    h.assertEqual(out['keep-alive-idle'], 15);
    h.assertEqual(out['etag-support'], true);
    h.assertEqual(out['geodata-loader'], 'memconservative');
    h.assertEqual(out.dns['cache-algorithm'], 'arc');
    h.assertEqual(out.dns['prefer-h3'], false, '冷启动勿抢 HTTP/3，避免 UDP 不通时首包卡住');
    h.assertEqual(out.dns['fake-ip-filter-mode'], 'blacklist');
    h.assertEqual(out.dns['respect-rules'], false, 'DNS 上游不应跟着规则走，避免规则集未就绪时成环');
    h.assert(out.rules[0] === 'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve', '本机回环应最先直连');
    const auto = groupByName(out['proxy-groups'], '自动选择');
    h.assert(auto, '缺少自动选择组');
    h.assertEqual(auto.lazy, true, '自动选择组应懒测速，启动时不探测全部节点');
    const tw = groupByName(out['proxy-groups'], '台湾');
    h.assert(tw, '应生成台湾策略组');
    h.assert(!groupByName(out['proxy-groups'], '台湾省'), '不应再使用台湾省作为组名');
  });

  h.test('dialer-proxy 引用修复：重命名同步 / 存活保留 / 被过滤移除', () => {
    const out = api.main(fx.typicalSubscription());
    // 指向被重命名节点 → 引用同步更新
    const renamed = out.proxies.find((x) => x.name === '🇯🇵 东京');
    h.assert(renamed, '节点 🇯🇵 东京 应存在');
    h.assertEqual(renamed['dialer-proxy'], '🇯🇵 日本大阪');
    // 指向存活未改名节点 → 引用保留
    const alive = out.proxies.find((x) => x.name === '🇭🇰 香港 04');
    h.assertEqual(alive['dialer-proxy'], '🇭🇰 香港 01 | 中转');
    // 指向被过滤节点 → 移除引用
    const filtered = out.proxies.find((x) => x.name === '测试节点A');
    h.assert(filtered, '节点 测试节点A 应存在');
    h.assert(!('dialer-proxy' in filtered), '应移除指向已过滤节点的引用');
  });
  h.test('标准化后重名节点去重，保留首个且地区组不重复', () => {
    const cfg = fx.minimalSubscription();
    // 与既有 '🇭🇰 香港 A' 归一化后同名的节点（'香港 A' → '🇭🇰 香港 A'）
    cfg.proxies.push({
      name: '香港 A',
      type: 'ss',
      server: 'dup.example.com',
      port: 443,
      cipher: 'aes-256-gcm',
      password: 'x',
    });
    const out = api.main(cfg);
    const n = proxyNames(out.proxies);
    h.assertEqual(n.filter((x) => x === '🇭🇰 香港 A').length, 1, '同名节点应只保留一个');
    h.assertEqual(out.proxies.find((p) => p.name === '🇭🇰 香港 A').server, 'a.example.com', '应保留首个出现的节点');
    const hkGroup = groupByName(out['proxy-groups'], '香港');
    h.assertEqual(hkGroup.proxies.filter((x) => x === '🇭🇰 香港 A').length, 1, '地区组内不应出现重复节点');
  });

  // ---------------- GLOBAL 策略组 ----------------
  h.section('集成测试 · GLOBAL 策略组');
  h.test('GLOBAL 聚合所有策略组', () => {
    const out = api.main(fx.typicalSubscription());
    const global = groupByName(out['proxy-groups'], 'GLOBAL');
    h.assert(global, '缺少 GLOBAL 组');
    h.assert(!global.proxies.includes('直连'), 'GLOBAL 不应提供直连，避免全局模式误选泄露真实 IP');
    for (const g of out['proxy-groups']) {
      if (g.name !== 'GLOBAL' && g.name !== '直连') {
        h.assert(global.proxies.includes(g.name), `GLOBAL 缺少策略组 ${g.name}`);
      }
    }
  });

  // ---------------- DNS 与 hosts ----------------
  h.section('集成测试 · DNS 与 hosts');
  h.test('默认与代理服务器 DNS 使用各自的固定公共 DNS；无专属策略时私有 DNS 合并写入节点域名 policy', () => {
    const cfg = fx.typicalSubscription();
    // 移除 listen 触发条件与节点专属 DNS 策略，验证私有 DNS 经 policy 生效
    delete cfg.dns.listen;
    delete cfg.dns['proxy-server-nameserver-policy'];
    cfg.dns['nameserver'] = ['8.8.8.8', 'https://private.example-dns.com/dns-query#proxy'];
    cfg.dns['proxy-server-nameserver'] = ['223.5.5.5', 'https://private-proxy.example-dns.com/dns-query#proxy'];
    const out = api.main(cfg);
    h.assertEqual(out.dns.enable, true);
    h.assertEqual(out.dns['enhanced-mode'], 'fake-ip');
    // 默认 DNS 与代理服务器 DNS 分别使用固定列表，不再承载私有 DNS
    h.assertDeep(out.dns['default-nameserver'], api.defaultDNS);
    h.assertDeep(out.dns['proxy-server-nameserver'], api.proxyServerDNS);
    // 相同 DNS 的节点域名按后缀压缩为一条规则；两个来源的私有 DNS 合并去重、剥离 # 后缀
    const policy = out.dns['proxy-server-nameserver-policy'];
    h.assertDeep(policy['+.example.com'], [
      'https://private.example-dns.com/dns-query',
      'https://private-proxy.example-dns.com/dns-query',
    ]);
    h.assert(!('hk1.example.com' in policy), '压缩后不应保留冗余的精确子域规则');
    // 公共 DNS 不进入 policy；私有 DNS 不应含 # 后缀
    const policyText = JSON.stringify(policy);
    h.assert(!policyText.includes('8.8.8.8'), 'nameserver 公共 DNS 应被过滤');
    h.assert(!policyText.includes('223.5.5.5'), 'proxy-server-nameserver 公共 DNS 应被过滤');
    h.assert(!policyText.includes('#'), '私有 DNS 不应含 # 后缀');
  });
  h.test('私有 DNS 后缀处理：非 direct 剥离、direct/直连 规范化为 #DIRECT', () => {
    // 无节点专属 DNS 策略时，私有 DNS 经 policy 生效，后缀规则随之生效
    const cfg = fx.typicalSubscription();
    delete cfg.dns['proxy-server-nameserver-policy'];
    cfg.dns['nameserver'] = [
      'https://private.example-dns.com/dns-query#direct',
      'https://private.example-dns.com/dns-query#direct&ecs=2.2.2.2',
      'https://private-proxy.example-dns.com/dns-query#PROXY',
    ];
    const out = api.main(cfg);
    const policy = out.dns['proxy-server-nameserver-policy'];
    // 未改写的多个 example.com 节点共享 DNS，策略应压缩为后缀规则
    const privateDNS = policy['+.example.com'];
    h.assert(privateDNS.includes('https://private.example-dns.com/dns-query#DIRECT'), '应规范化 #direct 后缀');
    h.assertEqual(
      privateDNS.filter((dns) => dns === 'https://private.example-dns.com/dns-query#DIRECT').length,
      1,
      '规范化后的重复 DNS 应去重',
    );
    h.assert(
      privateDNS.includes('https://private-proxy.example-dns.com/dns-query'),
      '非 direct 后缀（#PROXY）应被剥离',
    );
    // hk1.example.com 被 hosts 映射为 IP（10.0.0.1），IP 类型的 server 不进入 policy
    h.assert(!('hk1.example.com' in policy), '映射为 IP 的节点域名不应进入 policy');
  });
  h.test('节点域名对应 nameserver-policy 与 proxy-server-nameserver-policy 被保留', () => {
    const cfg = fx.typicalSubscription();
    // 补充 nameserver-policy 来源，验证其与 proxy-server-nameserver-policy 合并后一起保留
    cfg.dns['nameserver-policy'] = {
      'jp1.example.com': 'https://private-ns.example-dns.com/dns-query#PROXY',
      'unrelated-ns.com': 'https://foo-ns.com/dns-query',
    };
    const out = api.main(cfg);
    // 存在节点专属 DNS 策略时优先保留（# 后缀被剥离），不生成私有 DNS 兜底；
    // hk1.example.com 被 hosts 映射为 IP（10.0.0.1）后不再匹配节点域名 → 被排除
    h.assertDeep(out.dns['proxy-server-nameserver-policy'], {
      // 来自 proxy-server-nameserver-policy（hk1.example.com 映射为 IP 被排除）
      '+.example.com': ['https://other-dns.com/dns-query'],
      // 来自 nameserver-policy（#PROXY 后缀被剥离）
      'jp1.example.com': 'https://private-ns.example-dns.com/dns-query',
    });
  });
  h.test('仅匹配部分节点域名时不压缩策略，避免后缀规则扩大匹配范围', () => {
    const cfg = fx.minimalSubscription();
    cfg.dns = {
      'proxy-server-nameserver-policy': {
        'b.example.com': ['https://private.example-dns.com/dns-query'],
        'a.example.com': ['https://private.example-dns.com/dns-query'],
      },
    };
    const out = api.main(cfg);
    h.assertDeep(out.dns['proxy-server-nameserver-policy'], {
      'b.example.com': ['https://private.example-dns.com/dns-query'],
      'a.example.com': ['https://private.example-dns.com/dns-query'],
    });
  });
  h.test('策略域名与节点域名完整一致时按忽略顺序的集合比较后压缩', () => {
    const cfg = fx.minimalSubscription();
    cfg.dns = {
      'proxy-server-nameserver-policy': {
        'd.example.com': ['https://private.example-dns.com/dns-query'],
        'c.example.com': ['https://private.example-dns.com/dns-query'],
        'b.example.com': ['https://private.example-dns.com/dns-query'],
        'a.example.com': ['https://private.example-dns.com/dns-query'],
      },
    };
    const out = api.main(cfg);
    h.assertDeep(out.dns['proxy-server-nameserver-policy'], {
      '+.example.com': ['https://private.example-dns.com/dns-query'],
    });
  });
  h.test('节点 hosts 映射改写为 server，不再复制 hosts', () => {
    const out = api.main(fx.typicalSubscription());
    const p = out.proxies.find((x) => x.name === '🇭🇰 香港 01 | 中转');
    h.assertEqual(p.server, '10.0.0.1', 'hosts 映射的节点 server 应被改写');
    h.assert(!('hk1.example.com' in out.hosts), '映射后的节点 hosts 不应复制到新配置');
    h.assert(!('www.unrelated.com' in out.hosts), '无关 hosts 应被过滤');
  });
  h.test('fake-ip-filter 保留匹配条目并过滤无关条目', () => {
    // 节点域名（精确/后缀/通配）保留，无关条目与 rule-set 被过滤，默认条目置于头部
    const out = api.main(fx.typicalSubscription());
    const f = out.dns['fake-ip-filter'];
    h.assert(f.includes('+.example.com'), '后缀匹配的节点域名应保留');
    h.assert(f.includes('*.example.com'), '通配匹配的节点域名应保留');
    // hk1.example.com 被 hosts 映射为 IP（10.0.0.1），IP 类型的 server 被排除
    h.assert(!f.includes('hk1.example.com'), '映射为 IP 的节点域名应被排除');
    h.assert(!f.includes('www.unrelated.com'), '无关条目应被过滤');
    h.assert(!f.includes('rule-set:unrelated'), 'rule-set 条目应被过滤');
    h.assertEqual(f[0], 'rule-set:private');
    h.assertEqual(f[1], 'rule-set:fakeip_filter');
    // hosts 映射目标域名场景：保留目标域名对应的条目
    const f2 = api.main(fx.hostsMappedSubscription()).dns['fake-ip-filter'];
    h.assert(f2.includes('+.example-apt.com'), '节点 hosts 映射目标域名对应的条目应保留');
    h.assert(!f2.includes('+.unrelated-filter.com'), '与节点无关的条目应被过滤');
  });
  h.test('hosts 改写触发条件不满足时跳过改写', () => {
    const find = (cfg) => api.main(cfg).proxies.find((x) => x.name === '🇭🇰 香港 01 | 中转');
    // proxy-server-nameserver 长度不为 1（含多个 DNS，其中一个包含 listen 端口）→ 不触发
    let cfg = fx.typicalSubscription();
    cfg.dns['proxy-server-nameserver'] = ['8.8.8.8', '198.18.0.1:53'];
    h.assertEqual(find(cfg).server, 'hk1.example.com', 'proxy-server-nameserver 长度不为 1 时不应改写');
    // 长度为 1 但不含 listen 端口（:端口）→ 不触发
    cfg = fx.typicalSubscription();
    cfg.dns['proxy-server-nameserver'] = ['8.8.8.8'];
    h.assertEqual(find(cfg).server, 'hk1.example.com', '未命中触发条件时不应改写');
    // 新写法：proxy-server-nameserver 不含 127.0.0.1 → 不触发
    cfg = fx.typicalSubscription();
    cfg.dns.listen = '0.0.0.0:7874';
    cfg.dns['proxy-server-nameserver'] = ['udp://1.2.3.4:7874'];
    h.assertEqual(find(cfg).server, 'hk1.example.com', 'proxy-server-nameserver 不含 127.0.0.1 时不应改写');
    // 新写法：listen 不含 0.0.0.0 → 不触发
    cfg = fx.typicalSubscription();
    cfg.dns['proxy-server-nameserver'] = ['udp://127.0.0.1:7874'];
    h.assertEqual(find(cfg).server, 'hk1.example.com', 'listen 不含 0.0.0.0 时不应改写');
    // listen 缺失或为空字符串 → 不触发，且空串不当作私有 DNS 保留
    for (const listen of [undefined, '']) {
      cfg = fx.typicalSubscription();
      if (listen === undefined) delete cfg.dns.listen;
      else cfg.dns.listen = listen;
      const out = api.main(cfg);
      h.assertEqual(find(cfg).server, 'hk1.example.com', 'listen 缺失/为空时不应改写');
      // 空串不会被当作私有 DNS 写入 policy
      h.assert(
        Object.values(out.dns['proxy-server-nameserver-policy']).every((v) => v !== ''),
        '不应将空串当作私有 DNS 保留',
      );
    }
  });
  h.test('新写法 proxy-server-nameserver 含 127.0.0.1 且 listen 含 0.0.0.0 时触发 hosts 改写', () => {
    const cfg = fx.typicalSubscription();
    // 新写法：listen 为 0.0.0.0:7874，proxy-server-nameserver 为 udp://127.0.0.1:7874，
    // 仅判断两串含 127.0.0.1 与 0.0.0.0（不比较端口）→ 应触发 hosts 改写
    cfg.dns.listen = '0.0.0.0:7874';
    cfg.dns['proxy-server-nameserver'] = ['udp://127.0.0.1:7874'];
    const out = api.main(cfg);
    const p = out.proxies.find((x) => x.name === '🇭🇰 香港 01 | 中转');
    h.assertEqual(p.server, '10.0.0.1', '含 127.0.0.1 与 0.0.0.0 时应触发 hosts 改写');
    // 端口不同也触发（不再比较端口）
    cfg.dns['proxy-server-nameserver'] = ['udp://127.0.0.1:5353'];
    const out2 = api.main(cfg);
    const p2 = out2.proxies.find((x) => x.name === '🇭🇰 香港 01 | 中转');
    h.assertEqual(p2.server, '10.0.0.1', '端口不同时仍应触发 hosts 改写');
    // 无节点专属 DNS 策略时，私有 DNS 经 policy 生效：
    // listen 对应的本地监听 DNS 在提取时被置空，nameserver 中的私有 DNS 保留
    delete cfg.dns['proxy-server-nameserver-policy'];
    const out3 = api.main(cfg);
    const privateDNS = out3.dns['proxy-server-nameserver-policy']['+.example.com'];
    h.assert(!privateDNS.some((d) => d.includes('udp://127.0.0.1')), 'listen 对应的本地 DNS 不应被误留为私有 DNS');
    h.assert(privateDNS.includes('https://private.example-dns.com/dns-query'), 'nameserver 中的私有 DNS 仍应保留');
    h.assertDeep(out3.dns['default-nameserver'], api.defaultDNS);
    h.assertDeep(out3.dns['proxy-server-nameserver'], api.proxyServerDNS);
  });
  h.test('无 dns/hosts 输入时生成默认配置', () => {
    const cfg = fx.typicalSubscription();
    delete cfg.dns;
    delete cfg.hosts;
    const out = api.main(cfg);
    h.assertEqual(out.dns.enable, true);
    // 默认与代理服务器 DNS 使用各自的固定公共 DNS；无私有 DNS 时不生成 policy
    h.assertDeep(out.dns['default-nameserver'], api.defaultDNS);
    h.assertDeep(out.dns['proxy-server-nameserver'], api.proxyServerDNS);
    h.assert(!('proxy-server-nameserver-policy' in out.dns), '无私有 DNS 时不应生成 policy');
    h.assertDeep(out.hosts['doh.pub'], ['1.12.12.12', '120.53.53.53']);
    // 默认 hosts 仍生成（不再包含已移除的 dns.alidns.com/dns.google 等条目）
    h.assertDeep(out.hosts['services.googleapis.cn'], 'services.googleapis.com');
  });

  // ---------------- Mihomo v1.19.32 基线 ----------------
  h.section('集成测试 · Mihomo v1.19.32 基线');
  h.test('mips TUN、succinct GeoSite 与安全 Sniffer 基线', () => {
    const out = api.main(fx.minimalSubscription());
    h.assertEqual(out.tun.stack, 'mips', 'v1.19.32 默认 TUN 协议栈为 mips');
    h.assertEqual(out.tun['congestion-controller'], 'bbr', 'congestion-controller 仅在 mips 上生效');
    h.assertEqual(out['geosite-matcher'], 'succinct', '显式固定 succinct GeoSite matcher');
    h.assertEqual(out.sniffer['override-destination'], false, '全局 Sniffer 不覆盖实际目标');
    h.assertEqual(out.sniffer.sniff.HTTP['override-destination'], true, 'HTTP 保留显式目标覆盖');
    h.assert(!('override-destination' in out.sniffer.sniff.TLS), 'TLS 不应强制覆盖实际目标');
    h.assert(!('override-destination' in out.sniffer.sniff.QUIC), 'QUIC 不应强制覆盖实际目标');
    h.assertEqual(out['allow-lan'], false, '默认禁止局域网暴露代理端口');
    h.assertEqual(out['bind-address'], '127.0.0.1', '代理监听绑定本机回环地址');
    h.assertEqual(out['external-controller'], '127.0.0.1:19090', '控制面仅监听本机回环地址');
  });

  // ---------------- 配置选项切换 ----------------
  h.section('集成测试 · 配置选项切换');
  h.test('极简模式仅保留基础策略组且 MATCH 走默认代理', () =>
    withOptions(api, { 极简模式: true }, () => {
      const out = api.main(fx.typicalSubscription());
      const groups = out['proxy-groups'];
      h.assertDeep(
        groups.map((g) => g.name),
        ['GLOBAL', '默认代理', '直连'],
        '极简模式策略组应仅保留 GLOBAL、默认代理和直连',
      );
      h.assert(!out.dns['fake-ip-filter'].includes('rule-set:googlefcm'), '不应注入 FCM fake-IP 规则');
      h.assert(!out.rules.some((rule) => /,(Google|AI|Telegram|Steam|AdBlock)$/.test(rule)), '不应生成分流规则');
    }),
  );
  h.test('过滤高倍率节点=true → 移除高倍率节点及组', () =>
    withOptions(api, { 过滤高倍率节点: true }, () => {
      const out = api.main(fx.minimalSubscription());
      h.assert(!proxyNames(out.proxies).includes('日本 2x 高倍率'), '高倍率节点应被过滤');
      h.assert(!groupByName(out['proxy-groups'], '高倍率节点'), '不应生成高倍率组');
      h.assert(groupByName(out['proxy-groups'], '日本'), '日本组仍应存在');
    }),
  );
  h.test('过滤低倍率节点=true → 移除低倍率节点及组', () =>
    withOptions(api, { 过滤低倍率节点: true }, () => {
      const out = api.main(fx.typicalSubscription());
      h.assert(
        !proxyNames(out.proxies).some((name) => name.includes('0.3x') || name.includes('0.5倍')),
        '低倍率节点应被过滤',
      );
      h.assert(!groupByName(out['proxy-groups'], '低倍率节点'), '不应生成低倍率组');
      h.assert(groupByName(out['proxy-groups'], '日本'), '日本组仍应存在');
    }),
  );
  h.test('生成倍率组=false → 不生成倍率组，节点按地区归类', () =>
    withOptions(api, { 生成倍率组: false }, () => {
      const out = api.main(fx.typicalSubscription());
      h.assert(!groupByName(out['proxy-groups'], '低倍率节点'), '不应生成低倍率组');
      h.assert(!groupByName(out['proxy-groups'], '高倍率节点'), '不应生成高倍率组');
      h.assert(
        proxyNames(out.proxies).some((n) => n.includes('0.3x')),
        '低倍率节点仍应保留',
      );
      h.assert(
        proxyNames(out.proxies).some((n) => n.includes('2x 速率')),
        '高倍率节点仍应保留',
      );
      h.assert(
        groupByName(out['proxy-groups'], '香港').proxies.some((n) => n.includes('0.5倍')),
        '倍率节点应按地区归类',
      );
      h.assert(
        groupByName(out['proxy-groups'], '日本').proxies.some((n) => n.includes('0.3x')),
        '倍率节点应按地区归类',
      );
    }),
  );
  h.test('生成地区自动选择组=false → 无自动选择组', () =>
    withOptions(api, { 生成地区自动选择组: false }, () => {
      const out = api.main(fx.minimalSubscription());
      h.assert(!out['proxy-groups'].some((g) => g.name.endsWith('-自动选择')), '不应有自动选择组');
      h.assert(groupByName(out['proxy-groups'], '香港'), '香港组仍应存在');
    }),
  );
  h.test('隐藏地区手动选择组=true → 地区组 hidden', () =>
    withOptions(api, { 隐藏地区手动选择组: true }, () => {
      const out = api.main(fx.minimalSubscription());
      h.assertEqual(groupByName(out['proxy-groups'], '香港').hidden, true);
    }),
  );
  h.test('分流组添加所有节点=true → 分流组含全部节点', () =>
    withOptions(api, { 分流组添加所有节点: true }, () => {
      const out = api.main(fx.minimalSubscription());
      h.assert(groupByName(out['proxy-groups'], 'AI').proxies.includes('🇭🇰 香港 A'), 'AI 组应含全部节点');
    }),
  );
  h.test('屏蔽国外QUIC 开关：true 复用 cn 规则集 / false 移除 QUIC 规则', () => {
    const enabled = api.main(fx.minimalSubscription());
    h.assert(
      enabled.rules.some((r) => r.includes('RULE-SET,cn)') && r.includes('REJECT')),
      'QUIC 例外应复用官方 cn，避免同一 URL 两个 provider',
    );
    h.assert(!enabled['rule-providers'].cn_additional, '不应再单独下载一份 cn.mrs');
    const quicRule = enabled.rules.find((r) => r.includes('DST-PORT,443') && r.includes('REJECT'));
    h.assert(
      quicRule.includes('RULE-SET,cn)') && quicRule.includes('RULE-SET,cn_ip,no-resolve'),
      'QUIC 例外应引用官方 cn 与 cn_ip',
    );
    withOptions(api, { 屏蔽国外QUIC: false }, () => {
      const out = api.main(fx.minimalSubscription());
      h.assert(!out.rules.some((r) => r.includes('DST-PORT,443') && r.includes('REJECT')), '不应含 QUIC 规则');
      h.assert(out['rule-providers'].cn, 'cn 规则集仍应生成（供 nameserver-policy 使用）');
    });
  });
  h.test('v1.19.32：vmess 补 cipher，并丢掉订阅里的本地 subconverter 规则集', () => {
    const input = fx.minimalSubscription();
    input.proxies.push({
      name: '🇭🇰 香港 VMess',
      type: 'vmess',
      server: 'vmess.example.com',
      port: 443,
      uuid: 'x',
      alterId: 0,
    });
    input['rule-providers'] = {
      ProxyMedia: {
        type: 'http',
        behavior: 'ipcidr',
        format: 'text',
        url: 'http://127.0.0.1:25500/getruleset?type=4&url=abc',
        path: './ruleset/ProxyMedia.yaml',
      },
      GoogleCN: {
        type: 'http',
        behavior: 'domain',
        format: 'text',
        url: 'http://127.0.0.1:25500/getruleset?type=3&url=def',
        path: './ruleset/GoogleCN.list',
      },
    };
    input['proxy-groups'] = [{ name: '🐟 Final', type: 'select', proxies: ['DIRECT'] }];
    const out = api.main(input);
    const vmess = out.proxies.find((p) => p.type === 'vmess');
    h.assert(vmess, '应保留 vmess 节点');
    h.assertEqual(vmess.cipher, 'auto', '缺 cipher 的 vmess 在 v1.19.32 无法加载');
    h.assert(!out['rule-providers'].ProxyMedia, '应丢弃订阅自带的 ProxyMedia');
    h.assert(!out['rule-providers'].GoogleCN, '应丢弃订阅自带的 GoogleCN');
    h.assert(!out['proxy-groups'].some((g) => String(g.name).includes('Final')), '应替换订阅策略组');
    h.assert(
      Object.values(out['rule-providers']).every((p) => !String(p.url).includes('127.0.0.1')),
      '规则集不应再指向本机 subconverter',
    );
    h.assertEqual(out['rule-providers'].private.header['User-Agent'][0], 'mihomo/1.19.36');
  });
  h.test('关闭 AI 分流组 → 移除组/规则/规则集', () =>
    withOptions(api, { AI: false }, () => {
      const out = api.main(fx.minimalSubscription());
      h.assert(!groupByName(out['proxy-groups'], 'AI'), 'AI 组应被移除');
      h.assert(!out.rules.includes('RULE-SET,ai,AI'), 'AI 规则应被移除');
      h.assert(!out['rule-providers'].ai, 'ai 规则集应被移除');
    }),
  );
  h.test('关闭手动选择基础组 → 默认代理不含手动选择', () =>
    withOptions(api, { 手动选择: false }, () => {
      const out = api.main(fx.minimalSubscription());
      h.assert(!groupByName(out['proxy-groups'], '手动选择'), '手动选择组应被移除');
      h.assert(!groupByName(out['proxy-groups'], '默认代理').proxies.includes('手动选择'), '默认代理不应含手动选择');
    }),
  );
  h.test('过滤非地区节点=false → 保留信息节点', () =>
    withOptions(api, { 过滤非地区节点: false }, () => {
      const out = api.main(fx.minimalSubscription());
      h.assert(proxyNames(out.proxies).includes('官网公告'), '信息节点应被保留');
    }),
  );
  h.test('过滤非地区节点=true → 节点名含 .com 但不含信息词时保留', () => {
    const cfg = fx.minimalSubscription();
    cfg.proxies.push({
      name: 'Edge-Premium.com-01',
      type: 'ss',
      server: 'edge.example.net',
      port: 443,
      cipher: 'aes-256-gcm',
      password: 'x',
    });
    const out = api.main(cfg);
    h.assert(proxyNames(out.proxies).includes('Edge-Premium.com-01'), '不应仅因节点名含 .com 而过滤有效节点');
  });

  // ---------------- 代理 IP 版本优先 ----------------
  h.section('集成测试 · 代理IP版本优先');
  const nonDirectProxies = (out) => out.proxies.filter((p) => p.type !== 'direct');
  h.test('代理IPV4优先=true → 订阅节点统一为 ipv4-prefer，自定义/直连节点不受影响', () => {
    // 注入带 ip-version 的自定义节点，验证其不参与改写
    const customApi = loadScript(scriptFile, (code) =>
      code.replace(
        'const customizeProxies = [];',
        `const customizeProxies = [{
          name: '自建独享', type: 'ss', server: 'custom2.example.com', port: 443,
          cipher: 'aes-256-gcm', password: 'x', 'ip-version': 'ipv6-prefer',
        }];`,
      ),
    );
    withOptions(customApi, { 代理IPV4优先: true, 代理IPV6优先: false }, () => {
      const out = customApi.main(fx.typicalSubscription());
      const subs = nonDirectProxies(out);
      h.assert(subs.length > 1, '前置：应存在订阅节点');
      for (const p of subs) {
        if (p.name === '自建独享') {
          h.assertEqual(p['ip-version'], 'ipv6-prefer', '自定义节点不应被改写');
        } else {
          h.assertEqual(p['ip-version'], 'ipv4-prefer', `订阅节点 ${p.name} 应为 ipv4-prefer`);
        }
      }
      h.assertEqual(
        out.proxies.find((p) => p.name === '🇨🇳 直连 | IPv6优先')['ip-version'],
        'ipv6-prefer',
        '直连节点不应被改写',
      );
    });
  });
  h.test('代理IPV6优先=true → 订阅节点统一为 ipv6-prefer', () =>
    withOptions(api, { 代理IPV4优先: false, 代理IPV6优先: true }, () => {
      const out = api.main(fx.typicalSubscription());
      for (const p of nonDirectProxies(out)) {
        h.assertEqual(p['ip-version'], 'ipv6-prefer', `订阅节点 ${p.name} 应为 ipv6-prefer`);
      }
    }),
  );
  h.test('两开关默认(false) → 订阅节点 ip-version 保持原样（不新增、不覆盖）', () => {
    const cfg = fx.minimalSubscription();
    cfg.proxies[1]['ip-version'] = 'ipv6-prefer'; // 日本 B 自带 ip-version
    const out = api.main(cfg);
    for (const p of nonDirectProxies(out)) {
      if (p.name === '🇯🇵 日本 B') {
        h.assertEqual(p['ip-version'], 'ipv6-prefer', '已有 ip-version 应保持原样');
      } else {
        h.assert(!('ip-version' in p), `订阅节点 ${p.name} 不应被新增 ip-version`);
      }
    }
  });
  h.test('两开关同时开启 → 保持不变：开关保持开启、不应用任何偏好', () =>
    withOptions(api, { 代理IPV4优先: true, 代理IPV6优先: true }, () => {
      const out = api.main(fx.typicalSubscription());
      // 同时开启时开关保持不变（不被自动关闭）
      h.assertEqual(api.ruleOptionsEnable.代理IPV4优先, true, 'IPv4 应保持不变');
      h.assertEqual(api.ruleOptionsEnable.代理IPV6优先, true, 'IPv6 应保持不变');
      // 不应用任何 IP 版本偏好：订阅节点保持原样（不新增 ip-version）
      for (const p of nonDirectProxies(out)) {
        h.assert(!('ip-version' in p), `订阅节点 ${p.name} 不应被新增 ip-version`);
      }
    }),
  );

  // ---------------- 自定义节点 ----------------
  h.section('集成测试 · 自定义节点');
  h.test('配置自定义节点 → 自建节点组/重名前缀/不参与 hosts 改写', () => {
    // 重新加载脚本并注入自定义节点（与订阅节点“香港 01 | 中转”标准化后重名）
    const customApi = loadScript(scriptFile, (code) =>
      code.replace(
        'const customizeProxies = [];',
        `const customizeProxies = [
          {
            name: '香港 01 | 中转',
            type: 'ss',
            server: 'custom1.example.com',
            port: 443,
            cipher: 'aes-256-gcm',
            password: 'x',
          },
          { name: '自建独享', type: 'vmess', server: 'custom2.example.com', port: 443, uuid: 'x', alterId: 0 },
        ];`,
      ),
    );
    const cfg = fx.typicalSubscription();
    // 为自定义节点域名添加 hosts 映射，验证自定义节点不参与 hosts 改写
    cfg.hosts['custom1.example.com'] = '9.9.9.9';
    const out = customApi.main(cfg);
    const n = proxyNames(out.proxies);

    // 标准化后与订阅节点重名 → 添加“自建-”前缀（国旗在前且无多余空格）；未重名 → 保持原名
    h.assert(n.includes('🇭🇰 自建-香港 01 | 中转'), '与订阅节点重名的自定义节点应加自建- 前缀');
    h.assert(n.includes('自建独享'), '未重名的自定义节点保持原名');
    h.assertEqual(n.filter((x) => x === '🇭🇰 香港 01 | 中转').length, 1, '订阅节点仍应唯一保留');

    // 自定义节点不参与 hosts 改写（server 保持原域名）
    const cp = out.proxies.find((x) => x.name === '🇭🇰 自建-香港 01 | 中转');
    h.assertEqual(cp.server, 'custom1.example.com', '自定义节点不应被 hosts 改写');

    // 自建节点策略组
    const g = groupByName(out['proxy-groups'], '自建节点');
    h.assert(g, '应生成自建节点组');
    h.assertEqual(g.type, 'select');
    h.assert(g.proxies.includes('🇭🇰 自建-香港 01 | 中转'), '自建节点组应含重名自定义节点');
    h.assert(g.proxies.includes('自建独享'), '自建节点组应含未重名自定义节点');

    // 默认代理 / GLOBAL 应含自建节点组
    h.assert(groupByName(out['proxy-groups'], '默认代理').proxies.includes('自建节点'), '默认代理应含自建节点组');
    h.assert(groupByName(out['proxy-groups'], 'GLOBAL').proxies.includes('自建节点'), 'GLOBAL 应含自建节点组');

    // 手动选择（includeAll 基础组）应含自定义节点
    h.assert(
      groupByName(out['proxy-groups'], '手动选择').proxies.includes('🇭🇰 自建-香港 01 | 中转'),
      '手动选择应含自定义节点',
    );

    // 自定义节点域名不应进入 fake-ip-filter（不参与 DNS 域名处理）
    h.assert(!out.dns['fake-ip-filter'].includes('custom1.example.com'), '自定义节点域名不应进入 fake-ip-filter');
  });

  // ---------------- 链式代理 ----------------
  h.section('集成测试 · 链式代理');
  // 注入自定义节点（首个节点自带 dialer-proxy，用于验证覆盖行为；与订阅节点“香港 01 | 中转”标准化后重名）
  const chainCustomInjection = `const customizeProxies = [
    { name: '香港 01 | 中转', type: 'ss', server: 'custom1.example.com', port: 443, cipher: 'aes-256-gcm', password: 'x', 'dialer-proxy': '旧中转' },
    { name: '自建独享', type: 'vmess', server: 'custom2.example.com', port: 443, uuid: 'x', alterId: 0 },
    { name: '自建-日本-01', type: 'trojan', server: 'custom3.example.com', port: 443, password: 'x' },
  ]`;

  h.test('未启用链式代理：自定义节点保持自建- 前缀且 dialer-proxy 不被修改', () => {
    const customApi = loadScript(scriptFile, (code) =>
      code.replace('const customizeProxies = [];', chainCustomInjection),
    );
    const out = customApi.main(fx.typicalSubscription());
    const n = proxyNames(out.proxies);
    h.assert(n.includes('🇭🇰 自建-香港 01 | 中转'), '重名自定义节点应加自建- 前缀');
    h.assert(n.includes('🇯🇵 自建-日本-01'), '自定义节点名称保持不变');
    h.assertEqual(
      out.proxies.find((x) => x.name === '🇭🇰 自建-香港 01 | 中转')['dialer-proxy'],
      '旧中转',
      '未启用链式代理时 dialer-proxy 应保持不变',
    );
    h.assert(!groupByName(out['proxy-groups'], '链式中转'), '不应生成链式中转组');
  });

  h.test('启用链式代理：生成链式中转组、自建- 前缀、强制 dialer-proxy', () => {
    const customApi = loadScript(scriptFile, (code) =>
      code.replace('const customizeProxies = [];', chainCustomInjection),
    );
    withOptions(customApi, { 链式代理: true }, () => {
      const out = customApi.main(fx.typicalSubscription());
      const n = proxyNames(out.proxies);

      // 重名自定义节点使用“自建-”前缀；未重名节点名称保持不变
      h.assert(n.includes('🇭🇰 自建-香港 01 | 中转'), '重名自定义节点应加自建- 前缀');
      h.assert(n.includes('🇯🇵 自建-日本-01'), '未重名自定义节点名称保持不变');
      h.assert(n.includes('自建独享'), '未重名自定义节点保持原名');
      h.assertEqual(n.filter((x) => x === '🇭🇰 香港 01 | 中转').length, 1, '订阅节点仍应唯一保留');

      // 强制 dialer-proxy（覆盖已有值）
      h.assertEqual(
        out.proxies.find((x) => x.name === '🇭🇰 自建-香港 01 | 中转')['dialer-proxy'],
        '链式中转',
        '已有 dialer-proxy 应被覆盖',
      );
      h.assertEqual(
        out.proxies.find((x) => x.name === '自建独享')['dialer-proxy'],
        '链式中转',
        '应为自定义节点添加 dialer-proxy',
      );

      // “链式落地”策略组（链式代理启用时的自定义节点组）存在并含自定义节点
      const customGroup = groupByName(out['proxy-groups'], '链式落地');
      h.assert(customGroup, '链式落地组应存在');
      h.assert(!groupByName(out['proxy-groups'], '自建节点'), '链式代理启用时不应存在“自建节点”组');
      h.assert(customGroup.proxies.includes('🇭🇰 自建-香港 01 | 中转'), '链式落地组应含自定义节点');

      // 链式中转组存在且为 select
      const chain = groupByName(out['proxy-groups'], '链式中转');
      h.assert(chain, '应生成链式中转组');
      h.assertEqual(chain.type, 'select');

      // 链式中转直接放入所有订阅节点（不含自定义节点与直连节点），不放入任何策略组
      const customNodeNames = new Set(customGroup.proxies);
      const subscriptionNodes = out.proxies
        .filter((p) => p.type !== 'direct' && !customNodeNames.has(p.name))
        .map((p) => p.name);
      h.assert(subscriptionNodes.length > 0, '前置：应存在订阅节点');
      h.assertEqual(chain.proxies.length, subscriptionNodes.length, '链式中转应仅包含订阅节点');
      for (const name of subscriptionNodes) {
        h.assert(chain.proxies.includes(name), `链式中转应包含节点 ${name}`);
      }
      const allGroupNames = new Set(out['proxy-groups'].map((g) => g.name));
      for (const x of chain.proxies) {
        h.assert(!allGroupNames.has(x), `链式中转不应放入策略组 ${x}`);
      }

      // 链式中转仅嵌套进 GLOBAL，不嵌套进其他任何策略组
      const global = groupByName(out['proxy-groups'], 'GLOBAL');
      for (const g of out['proxy-groups']) {
        if (g.name !== '链式中转') {
          if (g.name === 'GLOBAL') {
            h.assert(g.proxies.includes('链式中转'), 'GLOBAL 应包含链式中转');
          } else {
            h.assert(!g.proxies.includes('链式中转'), `策略组 ${g.name} 不应包含链式中转`);
          }
        }
      }

      // GLOBAL 聚合所有策略组（含链式中转与链式落地）
      for (const g of out['proxy-groups']) {
        if (g.name !== 'GLOBAL' && g.name !== '直连') {
          h.assert(global.proxies.includes(g.name), `GLOBAL 应包含策略组 ${g.name}`);
        }
      }

      // 自定义节点仍参与其他策略组（默认代理/手动选择）；链式中转只放订阅节点，不再形成回环
      h.assert(groupByName(out['proxy-groups'], '默认代理').proxies.includes('链式落地'), '默认代理应含链式落地组');
      h.assert(
        groupByName(out['proxy-groups'], '手动选择').proxies.includes('🇭🇰 自建-香港 01 | 中转'),
        '手动选择应含自建节点',
      );
      h.assert(global.proxies.includes('链式落地'), 'GLOBAL 应含链式落地组');
    });
  });

  // ---------------- 异常场景 ----------------
  h.section('集成测试 · 异常场景');
  h.test('无有效节点（空列表 / 全部可过滤）→ 抛错', () => {
    h.assertThrows(() => api.main(fx.emptySubscription()), /未找到任何代理节点/);
    h.assertThrows(() => api.main(fx.allFilteredSubscription()), /未找到任何代理节点/);
  });
}

module.exports = { runIntegrationTests };
