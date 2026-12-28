/**
 * Cloudflare Pages · 单文件 Worker：免费节点订阅生成器（CFW / Clash Verge）
 * ---------------------------------------------------------------------------
 * 用途
 *   1. 每次请求都会重新读取 url.txt 里的项目（NODE_SOURCES），
 *      拉取其中的「免费节点」清单（result.csv：IP / 端口 / 带宽 / 延迟 / 地区）。
 *   2. 按「带宽大 + 延迟低」综合评分，每个地区只保留评分最高的 PER_REGION 个节点。
 *   3. 生成两份 Clash 订阅：
 *        /<密码>/trojan  →  Trojan（CFW / Verge 老内核都支持）
 *        /<密码>/vless   →  Clash Verge / Mihomo（VLESS + WS + TLS）
 *   4. 同一个 Worker 同时是代理服务端，VLESS / Trojan 共用 UUID，路径 /?ed=2560；
 *      路径加 &via=1 的节点为「全流量中转」节点（所有目标都走代理池）。
 *   5. 订阅响应带 subscription-userinfo：已用 114 T / 总量 514 T，到期 = 当前时间 + 1 天
 *      （客户端里的「流量 / 剩余时间」就来自这里，每次请求都会重新计算）。
 *
 * 路由
 *   /<密码>/          面板（打开 Clash 导入 / 复制订阅链接）
 *   其它路径一律 404，不暴露面板。
 *
 * 部署（Cloudflare Pages · 高级模式）
 *   把本文件命名为 _worker.js 放在 Pages 项目根目录（构建输出根目录）即可
 *
 * 兼容性（踩过的坑，别改回去）
 *   · 不使用 new ReadableStream({...}) / new WritableStream(...) / new TransformStream(...)，
 *     这些构造函数依赖 streams_enable_constructors 兼容标记，而 Pages 页面里没有这个开关，
 *     一旦缺失，WebSocket 建立数据流时就抛错 → 客户端表现为 502 / 连不上。
 *   · serverWS.accept() 之后强制 binaryType = 'arraybuffer'，并额外兼容 Blob，
 *     否则新兼容日期下 message 事件给的是 Blob，会被当成空数据 → 握手成功但一个字节都不通。
 *   · 因此本文件在 Pages（任意兼容日期）和 Workers 上都能直接用。
 *
 * 只需要改下面「配置」区：PASSWORD（密码）、UUID（节点密钥）。
 */

import { connect } from 'cloudflare:sockets';

/* ==========================================================================
 * 用户配置（部署时建议修改，避免被盗用）
 * ========================================================================== */
 
// 自动组健康检查间隔（秒）：600 = 10 分钟。改小会成倍消耗 Pages 的请求额度
const HEALTH_INTERVAL = 600;

// 面板 / 订阅路径里的密码：只有 /<PASSWORD>/... 能访问
const PASSWORD = 'cfnode2026';

// VLESS / Trojan 共用的 UUID（可在 Pages 环境变量里用 uuid 覆盖）
const UUID = 'e921a2ec-2c5c-4987-a303-35984326d3d7';

// Trojan 口令
const TROJAN_PASSWORD = 'cfnode-trojan-2026';

/* ==========================================================================
 * 面板设置
 * ========================================================================== */

// 每个地区保留几个节点
const PER_REGION = 2;
// 生成的配置最多包含多少个节点
const MAX_NODES = 160;

// 面板标题
const PANEL_TITLE = 'Cloudflare免费代理';
// 面板版本
const PAGE_VERSION = 'v1.2.5';

// 伪装nginx的版本号：只影响 404 / 405 的页脚与 server 头
const NGINX_VERSION = '1.30.8';
const NGINX_SERVER = 'nginx/' + NGINX_VERSION;

// KV 统计开关：默认关闭（关闭时完全不读写 KV，不统计流量）
// 开启后必须给项目绑定一个变量名为 STATS 的 KV 命名空间，否则面板会提示未绑定、订阅与代理直接拒绝服务
const KV_ENABLED = false;
/* ====================
 * KV配置
 * ==================== */
// KV 绑定的变量名
const STATS_BINDING = 'STATS';
// 每日请求额度（Pages Functions 免费版 10 万/天，UTC 日切），用于流量页的进度条
const STATS_QUOTA = 100000;
// 本地累计满这么多次请求就写一次 KV（默认 1000；KV 免费额度每天只有 1000 次写）
const STATS_FLUSH_REQ = 1000;
// 或者距上次写入满这么久也写一次（默认 30 分钟，有数据才写，闲置永远不写）
const STATS_FLUSH_MS = 30 * 60 * 1000;
// 累计流量到这么多字节也可以触发一次写入（默认 16MB），避免小连接一直攒到 30 分钟
const STATS_FLUSH_BYTES = 16 * 1024 * 1024;
// 不是按次数触发时，同一个 isolate 两次写之间至少隔这么久（默认 10 分钟）
const STATS_MIN_GAP = 10 * 60 * 1000;
// 同一个 isolate 每个 UTC 日最多写几次（KV 免费额度 1000 次/天，这里留足余量）
const STATS_MAX_WRITES = 24;
// 历史分片合并：把「今天之前」每个日期的 s: 分片绝对求和成一条 d:<yyyy-mm-dd>
// 单次调用最多花多少 KV 操作，超出就留到下一次（一次调用内的 subrequest 有上限）
const STATS_MERGE_OPS = 400;
// 同一个 isolate 两次合并尝试的最小间隔（其它 isolate 通过 d: 是否存在判断要不要再做）
const STATS_MERGE_EVERY = 60 * 60 * 1000;
// d: 写好之后至少等这么久才删对应分片：KV 是最终一致的，刚写完 d: 别的 isolate 可能还读不到；
// 等情况稳定再删，最多只会多留一阵子分片（读取时已有 d: 的日期会忽略分片，不会重复统计）
const STATS_MERGE_GRACE = 15 * 60 * 1000;

/* ==========================================================================
 * 代理配置（部署时无需修改）
 * ========================================================================== */

// 节点数据源 = url.txt 里的项目地址（支持 GitHub 仓库、raw 地址、或任意 CSV/TXT 地址）
const NODE_SOURCES = ['https://github.com/xgonce/Cloudflare_IP'];

// WebSocket 路径（与客户端配置一致）
const WS_PATH = '/' + PASSWORD + '/ws?ed=2560';
// XHTTP（下载专用中转）路径：只给这一个节点用，和高频 WebSocket 入口分开，同样藏在密码路径下
const XHTTP_PATH = '/' + PASSWORD + '/xhttp/';

// 可用于 TLS 的 Cloudflare 端口（不在列表里的端口按非 TLS 节点处理）
const TLS_PORTS = new Set([443, 8443, 2053, 2083, 2087, 2096]);

// 评分参数：带宽满分线（Mbps）、延迟满分线 / 归零线（ms）、可接受的最大延迟（ms）
const SPEED_BENCH = 100;
const LATENCY_FLOOR = 20;
const LATENCY_CEIL = 400;
const MAX_LATENCY = 600;

// 客户端自动更新订阅的间隔（小时），通过 profile-update-interval 响应头下发
const UPDATE_INTERVAL_HOURS = 6;

// 订阅信息：客户端里显示的「已用 / 总量 / 到期」
// 1 T = 1024^4 字节；到期时间每次请求都重新算，也就是永远显示「还有 7 天」
const TRAFFIC_USED_BYTES = 114 * 1024 ** 4;
const TRAFFIC_TOTAL_BYTES = 514 * 1024 ** 4;
const EXPIRE_SECONDS = 7 * 24 * 3600;
// 到期文案：整天的按「N 天」显示，否则按小时（改了 EXPIRE_SECONDS 后文案自动跟着变）
const EXPIRE_LABEL = EXPIRE_SECONDS % 86400 === 0 ? EXPIRE_SECONDS / 86400 + ' 天' : Math.round(EXPIRE_SECONDS / 3600) + ' 小时';

// 这 5 个曾经可用的公共 proxyip 已全部失效（实测 ENOTFOUND / RST），留空；
// 如果自己有 VPS 中转，按 'ip:port' 填进来，会优先于公共代理池使用。
const PROXYIPS = [];

// 订阅里保证至少有一个落在该延迟区间的节点（其余仍按评分挑）
const TARGET_LATENCY_MIN = 100;
const TARGET_LATENCY_MAX = 200;

// 单个数据源请求超时（ms）
const SOURCE_TIMEOUT = 12000;

// 额外附带「本机域名」节点：用部署域名直连，不经过扫描出来的优选 IP。
// 优选 IP 是第三方扫描结果，可能整批失效；留着这一组既能救急，也能用来判断
// 到底是「IP 不行」还是「Worker 本身不行」。
const INCLUDE_HOST_NODES = true;
const HOST_PORTS = [443, 8443, 2053, 2083, 2087, 2096];
// 明文端口：省掉 TLS 握手（Clash 每次测速都会重建连接，握手占大头）
const HOST_PORTS_PLAIN = [];

// 0 号节点：沿用旧项目里的 visa 优选域名（域名:端口），标 0 号单独成组
const INCLUDE_VISA_NODES = true;

// 10 个「全流量中转」节点：路径带 ?via=1，Worker 会把该节点的所有连接都丢进代理池
// （普通节点只在目标被 CF 拒时才用池）
// 热门地区（CF 优选 IP 只保留这些国家；中转节点也按这些地区挑）
const HOT_REGIONS = new Set(['HK', 'TW', 'JP', 'KR', 'SG', 'US', 'CA', 'GB', 'DE', 'NL', 'FR', 'AU', 'MY', 'TH', 'VN', 'PH', 'ID', 'MO', 'NZ']);

// 中转代理池：社区维护的 CF 反代 IP（非 CF 的 IP:端口:国家码）
// 中转池来源（按价值排序，单源失败不影响其它源）
// 1/2：CB-X2-Jun 主池（ip:port:CC，59 个地区但没有 KR/SG）
// 3/4：ymyuuu/IPDB（ip#CC，正好补 KR/SG/JP 这类主池缺的地区）
// 5  ：xgonce 的 result.csv（带 IP,端口,速度,归属国，用来补地区+参考带宽）
const RELAY_LIST_SOURCES = [
  'https://cdn.jsdelivr.net/gh/CB-X2-Jun/cf-proxyip-lists@main/proxyip.txt',
  'https://raw.githubusercontent.com/CB-X2-Jun/cf-proxyip-lists/main/proxyip.txt',
  'https://cdn.jsdelivr.net/gh/ymyuuu/IPDB@main/BestProxy/bestproxy%26country.txt',
  'https://raw.githubusercontent.com/ymyuuu/IPDB/main/BestProxy/bestproxy&country.txt',
  'https://cdn.jsdelivr.net/gh/xgonce/Cloudflare_IP@main/result.csv',
];
// 第二个中转仓库（Xiaobei09/proxyip）：按国家分目录，good_v4_top 是「IPv4 + 优质」档，
// 主仓库缺某个地区时用它补，而不是拿别的地区顶替、也不再写死 IP
const RELAY_ALT_SOURCES = (cc) => [
  'https://cdn.jsdelivr.net/gh/Xiaobei09/proxyip@main/data/valid/countries/' + cc + '/good_v4_top.txt',
  'https://cdn.jsdelivr.net/gh/Xiaobei09/proxyip@main/data/valid/countries/' + cc + '/good_v4.txt',
];
// 优质稳定中转：用 x.com 的 /cdn-cgi/trace 现场验出站，只留「IPv4 出站 + 能上推」的机器
const PURE_TARGET_HOST = 'x.com';
const PURE_LIMIT = 1;
const PURE_SAMPLE = 16;
const PURE_RACE = 4;
const PURE_PROBE_TIMEOUT = 6000;
const PURE_TTL = 2 * 60 * 60 * 1000;
const PURE_DEAD_TTL = 15 * 60 * 1000;
let pureCache = { list: [], at: 0 };
const pureDead = new Map();
const pureOk = new Map();   // 上次连通的时间，用来「优先复用刚才能用的那条」
let pureProbing = false;
let runtimeCtx = null;   // 有些路由拿不到 ctx，这里存一份给后台任务用
let runtimeEnv = null;
const pureDebug = { tried: 0, noConnect: 0, tlsFail: 0, ipv6: 0, httpFail: 0, ok: 0, lastHead: '', lastError: '' };
const RELAY_ALT_TTL = 30 * 60 * 1000;
const relayAltCache = new Map();
const RELAY_FALLBACK = ["185.253.117.26:443:FR","185.253.117.147:443:FR","45.192.203.14:443:JP","35.192.203.14:443:JP","217.60.240.59:443:DE","217.60.240.94:443:DE","202.155.95.132:443:ID","172.232.245.102:443:ID","103.208.85.78:443:NZ","185.71.230.237:443:NZ","20.17.111.31:443:MY","202.61.74.174:443:MY","188.255.156.143:443:US","182.255.84.231:443:US","34.80.145.45:443:TW","45.207.158.134:443:TW","165.101.65.72:443:TH","101.108.49.121:443:TH","152.175.5.161:443:HK","38.207.165.159:443:HK","178.253.32.76:443:MO","45.207.34.68:443:MO","94.183.159.167:443:NL","94.183.177.104:443:NL","61.245.11.45:443:PH","61.245.10.8:443:PH","166.1.228.218:443:CA","103.197.185.178:443:VN","161.248.31.198:443:VN","138.124.116.236:443:GB","147.45.77.176:443:GB"];
const RELAY_TTL = 30 * 60 * 1000;
let relayListCache = { items: [], at: 0 };

async function loadRelayList() {
  if (relayListCache.items.length && Date.now() - relayListCache.at < RELAY_TTL) return relayListCache.items;
  // 多源并行抓，任何一个成功就有池子；三种格式都认：
  //   ip:port:CC（CB） / ip#CC（ymyuuu） / CSV: IP,cf-meta-ip,端口,速度,归属国,机房...
  const merged = new Map();
  const add = (ip, port, cc) => {
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return;
    const num = Number(port);
    if (!num) return;
    const key = ip + ':' + num;
    if (merged.has(key)) return;
    merged.set(key, { ip, port: num, cc: String(cc || '').toUpperCase() });
  };
  const settled = await Promise.allSettled(RELAY_LIST_SOURCES.map(async (source) => ({
    text: await fetchTextTimed(source, 6000),
  })));
  for (const row of settled) {
    if (row.status !== 'fulfilled') continue;
    for (const line of String(row.value.text).split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('IP,')) continue;
      if (trimmed.includes(',')) {
        const cells = trimmed.split(',');
        add(cells[0], cells[2], cells[4]);
        continue;
      }
      const match = trimmed.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?([#:,].*)?$/);
      if (!match) continue;
      const tail = match[3] || '';
      const ccMatch = tail.match(/([A-Za-z]{2})/);
      add(match[1], match[2] || 443, ccMatch ? ccMatch[1] : '');
    }
    if (merged.size >= 1500) break;
  }
  const items = Array.from(merged.values()).slice(0, 1500);
  if (items.length) {
    relayListCache = { items, at: Date.now() };
    return items;
  }
  // 远端列表拉不到：退回内置兜底池，保证中转节点不会消失
  const fallbackItems = [];
  for (const entry of RELAY_FALLBACK) {
    const parts = String(entry).split(':');
    if (parts.length >= 2) fallbackItems.push({ ip: parts[0], port: Number(parts[1]), cc: (parts[2] || '').toUpperCase() });
  }
  if (fallbackItems.length) relayListCache = { items: fallbackItems, at: Date.now() - RELAY_TTL + 5 * 60 * 1000 };
  return fallbackItems.length ? fallbackItems : relayListCache.items;
}
// 实测（入口往返，含 204）：按快慢排序；已删除
//   www.visa.com.sg:2052（2.8s，且与 :80 同主机）
//   www.visa.com.tw:2053（3.6s，最慢）
// 全部改到 TLS 端口（明文端口上部分客户端的延迟测试会误判失败），按实测速度排序
const VISA_NODES = [
  ['africa.visa.com', 443],
  ['qa.visamiddleeast.com', 443],
  ['www.visaeurope.at', 8443],
  ['www.visa.com.mt', 443],
  ['www.visa.com.sg', 443],
  ['cis.visa.com', 8443],
  ['usa.visa.com', 443],
  ['myanmar.visa.com', 8443],
  ['www.visa.com.br', 2087],
  ['www.visaeurope.ch', 2083],
];

// 机房/城市代码 → 中文（没收录的保留原代码）
const CITY_NAMES = {
  LAX: '洛杉矶', SJC: '圣何塞', SEA: '西雅图', DFW: '达拉斯', ORD: '芝加哥', ATL: '亚特兰大',
  IAD: '华盛顿', EWR: '纽瓦克', BOS: '波士顿', MIA: '迈阿密', SLC: '盐湖城', PHX: '凤凰城',
  STL: '圣路易斯', MCI: '堪萨斯城', PIT: '匹兹堡', CMH: '哥伦布', DEN: '丹佛', LAS: '拉斯维加斯',
  YYZ: '多伦多', YUL: '蒙特利尔', YVR: '温哥华', YYC: '卡尔加里',
  AMS: '阿姆斯特丹', FRA: '法兰克福', CDG: '巴黎', LHR: '伦敦', MAD: '马德里', BCN: '巴塞罗那',
  FCO: '罗马', MXP: '米兰', BER: '柏林', TXL: '柏林', MUC: '慕尼黑', HAM: '汉堡', DUS: '杜塞尔多夫',
  VIE: '维也纳', ZRH: '苏黎世', GVA: '日内瓦', BRU: '布鲁塞尔', CPH: '哥本哈根', OSL: '奥斯陆',
  ARN: '斯德哥尔摩', HEL: '赫尔辛基', RIX: '里加', TLL: '塔林', VNO: '维尔纽斯', WAW: '华沙',
  PRG: '布拉格', BUD: '布达佩斯', OTP: '布加勒斯特', SOF: '索菲亚', ATH: '雅典', LIS: '里斯本',
  DUB: '都伯林', EDI: '爱丁堡', ZAG: '萨格勒布', BEG: '贝尔格莱德', KBP: '基辅', LED: '圣彼得堡',
  SVO: '莫斯科', DME: '莫斯科', IST: '伊斯坦布尔', TLV: '特拉维夫', DXB: '迪拜', DOH: '多哈',
  RUH: '利雅得', JED: '吉达', DEL: '德里', BOM: '孟买', BLR: '班加罗尔', MAA: '金奈', CCU: '加尔各答',
  BKK: '曼谷', SGN: '胡志明市', HAN: '河内', KUL: '吉隆坡', CGK: '雅加达', MNL: '马尼拉',
  SIN: '新加坡', HKG: '香港', TPE: '台北', NRT: '东京', HND: '东京', KIX: '大阪', ICN: '首尔',
  SYD: '悉尼', MEL: '墨尔本', AKL: '奥克兰', GRU: '圣保罗', EZE: '布宜诺斯艾利斯', SCL: '圣地亚哥',
  MEX: '墨西哥城', BOG: '波哥大', LIM: '利马', JNB: '约翰内斯堡', CPT: '开普敦', LOS: '拉各斯',
  NBO: '内罗毕', CAI: '开罗', LGW: '伦敦', LAX2: '洛杉矶',
};
// 地区中文名（没收录的国家直接显示两位国家代码）
const REGION_NAMES = {
  BH: '巴林', DO: '多米尼加', AL: '阿尔巴尼亚', MK: '北马其顿', IR: '伊朗',
  KG: '吉尔吉斯斯坦', AZ: '阿塞拜疆', OM: '阿曼', LU: '卢森堡', LB: '黎巴嫩',
  US: '美国', CA: '加拿大', MX: '墨西哥', BR: '巴西', AR: '阿根廷', CL: '智利',
  GB: '英国', IE: '爱尔兰', DE: '德国', NL: '荷兰', FR: '法国', BE: '比利时',
  CH: '瑞士', AT: '奥地利', IT: '意大利', ES: '西班牙', PT: '葡萄牙', PL: '波兰',
  CZ: '捷克', SK: '斯洛伐克', HU: '匈牙利', RO: '罗马尼亚', BG: '保加利亚',
  GR: '希腊', SE: '瑞典', NO: '挪威', DK: '丹麦', FI: '芬兰', IS: '冰岛',
  LT: '立陶宛', LV: '拉脱维亚', EE: '爱沙尼亚', UA: '乌克兰', RU: '俄罗斯',
  TR: '土耳其', IL: '以色列', AE: '阿联酋', SA: '沙特', QA: '卡塔尔',
  IN: '印度', PK: '巴基斯坦', BD: '孟加拉', TH: '泰国', VN: '越南',
  MY: '马来西亚', SG: '新加坡', ID: '印尼', PH: '菲律宾', HK: '香港',
  TW: '台湾', MO: '澳门', CN: '中国', JP: '日本', KR: '韩国', AU: '澳大利亚',
  NZ: '新西兰', ZA: '南非', EG: '埃及', NG: '尼日利亚', KE: '肯尼亚',
  KZ: '哈萨克斯坦', AM: '亚美尼亚', GE: '格鲁吉亚', CY: '塞浦路斯', MT: '马耳他',
  SI: '斯洛文尼亚', HR: '克罗地亚', RS: '塞尔维亚', MD: '摩尔多瓦', BY: '白俄罗斯',
  ZZ: '未标注',
};

const WS_READY_STATE_OPEN = 1;

// 与 nginx 默认 404 页完全一致（含 CRLF 与结尾换行），避免任何视觉/文本差异
const NGINX_404_HTML =
  '<html>\r\n<head><title>404 Not Found</title></head>\r\n<body>\r\n<center><h1>404 Not Found</h1></center>\r\n<hr><center>' + NGINX_SERVER + '</center>\r\n</body>\r\n</html>\r\n';
const NGINX_404_BYTES = new TextEncoder().encode(NGINX_404_HTML);

// 与 nginx 默认 405 页一致：GET/HEAD/POST 之外的方法，nginx 在查文件之前就返回它
const NGINX_405_HTML =
  '<html>\r\n<head><title>405 Not Allowed</title></head>\r\n<body>\r\n<center><h1>405 Not Allowed</h1></center>\r\n<hr><center>' + NGINX_SERVER + '</center>\r\n</body>\r\n</html>\r\n';
const NGINX_405_BYTES = new TextEncoder().encode(NGINX_405_HTML);

function nginx405() {
  return new Response(NGINX_405_BYTES, {
    status: 405,
    headers: {
      server: NGINX_SERVER,
      'content-type': 'text/html',
      'content-length': String(NGINX_405_BYTES.length),
      'cf-cache-status': 'DYNAMIC',
    },
  });
}

function nginx404() {
  return new Response(NGINX_404_BYTES, {
    status: 404,
    headers: {
      // 尽量对齐「nginx 经 Cloudflare 代理」时客户端看到的响应头
      server: NGINX_SERVER,
      'content-type': 'text/html',
      'content-length': String(NGINX_404_BYTES.length),
      'cf-cache-status': 'DYNAMIC',
    },
  });
}

// 运行期状态：UUID 与「上一次成功抓到的数据」（上游挂了就拿它兜底）
let userID = UUID;
let lastSnapshot = null;

/* ==========================================================================
 * 入口路由
 * ========================================================================== */

export default {
  /**
   * @param {Request} request
   * @param {{uuid?: string, UUID?: string}} env
   * @param {any} ctx
   * @returns {Promise<Response>}
   */
  async fetch(request, env, ctx) {
    runtimeCtx = ctx || null;
    runtimeEnv = env || null;
    // 每次请求记一次；落盘按「满 300 次」或「满 30 分钟」触发，闲置不写
    statsAddReq();
    if (KV_ENABLED && ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(Promise.all([statsFlush(env), statsMerge(env)]).catch(() => {}));
    userID = (env && (env.uuid || env.UUID)) || UUID;
    // 控制台环境变量可配自己的中转（逗号分隔，如 1.2.3.4:443），优先于公共池
    if (env && env.proxyip) {
      const relayList = String(env.proxyip).split(/[,\s]+/).map((item) => item.trim()).filter(Boolean);
      if (relayList.length) {
        PROXYIPS.length = 0;
        for (const item of relayList) PROXYIPS.push(item);
      }
    }

    const url = new URL(request.url);
    const upgrade = (request.headers.get('Upgrade') || '').toLowerCase();
    const base = '/' + PASSWORD;
    const pathname = url.pathname.replace(/\/{2,}/g, '/');

    // 明文 HTTP 一律升级到 HTTPS：订阅和后台都不该在明文里跑
    const visitor = request.headers.get('cf-visitor') || '';
    const isPlain = visitor.indexOf('"scheme":"http"') >= 0 ||
      (url.protocol === 'http:' && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(url.host));
    if (isPlain) {
      if (upgrade === 'websocket') return new Response('', { status: 400 });
      return Response.redirect('https://' + url.host + url.pathname + url.search, 301);
    }

    // KV 开关打开但没绑定命名空间：订阅与代理直接拒绝（面板仍可打开，方便排错）
    if (statsBlocked(env) && (upgrade === 'websocket' ||
      pathname === base + '/xhttp' || pathname.startsWith(base + '/xhttp/') ||
      pathname === base + '/trojan' || pathname === base + '/vless' || pathname === base + '/cv' || pathname === base + '/cfw' ||
      pathname === base + '/v2ray' || pathname === base + '/singbox' || pathname === base + '/surge' ||
      pathname === base + '/qx' || pathname === base + '/loon')) {
      return new Response('KV 已开启但未绑定，服务已停止：请给项目绑定名为 ' + STATS_BINDING + ' 的 KV 命名空间\r\n', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    // XHTTP 下载专用中转（packet-up：GET 下载流 + POST 小包上传）
    if (pathname === base + '/xhttp' || pathname.startsWith(base + '/xhttp/')) {
      if (upgrade === 'websocket') return nginx404();
      try {
        return await handleXhttpRequest(request, ctx);
      } catch (error) {
        return nginx404();
      }
    }

    // 面板：全部挂在 /<密码>/ 下面，只靠路径保护（没有登录）。测试连通性页已下线
    if (pathname === base) return Response.redirect(url.origin + base + '/', 302);
    const pageKey = pathname === base + '/' || pathname === base + '/index.html' ? 'home'
      : pathname === base + '/proxy' ? 'proxy'
        : pathname === base + '/traffic' ? 'traffic'
        : pathname === base + '/download' ? 'download'
          : pathname === base + '/settings' ? 'settings'
            : pathname === base + '/github' ? 'github' : '';
    if (pageKey) {
      if (pageKey === 'download' || pageKey === 'github' || pageKey === 'settings' || pageKey === 'traffic') {
        return await renderAdminPage(request, pageKey, { hostName: url.host, nodes: [], expectedNames: [] }, env);
      }
      let pageContext = null;
      try {
        pageContext = await buildContext(request, 'relay', ctx);
      } catch (error) {
        pageContext = { hostName: url.host, nodes: [], regions: [], total: 0, unique: 0, fetchedAt: Date.now(), expireAt: 0, sourceUrl: NODE_SOURCES[0], stale: true, expectedNames: [] };
      }
      return await renderAdminPage(request, pageKey, pageContext, env);
    }

    // 代理流量：VLESS / Trojan 都走同一条 WebSocket，只有秘密路径接受升级
    if (upgrade === 'websocket') {
      // 老内核（Clash for Android 2.5.x 的 Clash v1.18）不拆 ws-opts.path 里的查询串，
      // 而是把 `/cfnode2026/ws?ed=2560&mode=relay` 整段当路径，把 `?` 百分号编码成 `%3F`：
      //   GET /cfnode2026/ws%3Fed=2560&mode=relay HTTP/1.1
      // 以前不校验路径，所以能连（但 mode/rg 参数其实一直没被解析）；
      // 现在路径必须精确等于 /ws，这类请求会 404。这里把 `%3F` 之后的部分还原成查询参数，
      // 路径本身仍严格要求是 `/ws`，其他路径照旧 404。
      let wsQuery = url.search ? url.search.slice(1) : '';
      let wsPath = pathname;
      if (wsPath !== base + '/ws') {
        const mark = wsPath.toLowerCase().indexOf('%3f');
        if (mark > 0 && wsPath.slice(0, mark) === base + '/ws') {
          let tail = wsPath.slice(mark + 3);
          try { tail = decodeURIComponent(tail); } catch (error) {}
          wsQuery = wsQuery ? tail + '&' + wsQuery : tail;
          wsPath = base + '/ws';
        }
      }
      if (wsPath !== base + '/ws') return nginx404();
      try {
        return await handleProxyWebSocket(request, wsQuery);
      } catch (error) {
        return new Response('', { status: 400 });
      }
    }

    try {
      if (pathname === base + '/icon.svg') {
        return new Response(FAVICON_SVG, { headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' } });
      }
      if (pathname === base + '/cfw') return await handleSubscription(request, 'trojan', 'relay', ctx, env); // 老链接兼容
      if (pathname === base + '/vless' || pathname === base + '/cv') return await handleSubscription(request, 'vless', 'relay', ctx, env);
      if (pathname === base + '/trojan') return await handleSubscription(request, 'trojan', 'relay', ctx, env);
      if (pathname === base + '/v2ray') return await handleAltSubscription(request, 'v2ray', ctx, env);
      if (pathname === base + '/singbox') return await handleAltSubscription(request, 'singbox', ctx, env);
      if (pathname === base + '/surge') return await handleAltSubscription(request, 'surge', ctx, env);
      if (pathname === base + '/qx') return await handleAltSubscription(request, 'qx', ctx, env);
      if (pathname === base + '/loon') return await handleAltSubscription(request, 'loon', ctx, env);
    if (pathname === base + '/pool') return await handlePoolSubscription(request, ctx);
      if (pathname === base + '/dl') return await handleDownloadProxy(url);
      if (pathname === base + '/download/flclash') return await handleDownloadPage(request, 'flclash');
      if (pathname === base + '/download/cfw') return await handleDownloadPage(request, 'cfw');
      if (pathname === base + '/download/meta') return await handleDownloadPage(request, 'meta');
      if (pathname === base + '/download/verge') return await handleDownloadPage(request, 'verge');
      if (pathname === base + '/download/v2rayn') return await handleDownloadPage(request, 'v2rayn');
      if (pathname === base + '/selftest') return await handleSelftest(request);
      if (pathname === base + '/relay') {
        await loadRelayList();
        const items = relayListCache.items || [];
        const candidates = {};
        for (const item of items) {
          if (!HOT_REGIONS.has(item.cc)) continue;
          candidates[item.cc] = (candidates[item.cc] || 0) + 1;
        }
        const out = {
          sticky: Object.fromEntries(relaySticky),
          dead: Object.fromEntries(relayDead),
          candidates,
          listCount: items.length,
        };
        return new Response(JSON.stringify(out, null, 2), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
      }
      if (pathname === base + '/lastcheck') return new Response(JSON.stringify(recentChecks, null, 2), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
      if (pathname === base + '/diag') {
        const ip = url.searchParams.get('ip') || '';
        const port = Number(url.searchParams.get('port') || 443);
        const out = { ip, port, steps: [] };
        const t0 = Date.now();
        let socket = null;
        try {
          socket = await connectWithTimeout({ hostname: ip, port }, 1500);
          out.steps.push('connect ok ' + (Date.now() - t0) + 'ms');
          const started = Date.now();
          const writer = socket.writable.getWriter();
          try {
            await Promise.race([
              writer.write(textEncoder.encode('CONNECT x.com:443 HTTP/1.1\r\nHost: x.com:443\r\n\r\n')),
              new Promise((resolve, reject) => setTimeout(() => reject(new Error('write timeout')), 1500)),
            ]);
            out.steps.push('write ok ' + (Date.now() - started) + 'ms');
          } catch (error) {
            out.steps.push('write fail: ' + error.message + ' ' + (Date.now() - started) + 'ms');
          } finally {
            try { writer.releaseLock(); } catch (error) {}
          }
        } catch (error) {
          out.steps.push('connect fail: ' + ((error && error.message) || error) + ' ' + (Date.now() - t0) + 'ms');
        } finally {
          closeSocket(socket);
        }
        out.total = Date.now() - t0;
        return new Response(JSON.stringify(out, null, 2), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
      }
    } catch (error) {
      // 不向外部暴露内部错误：统一当作不存在
      return nginx404();
    }

    // nginx 语义：GET/HEAD/POST 之外的方法，在查文件之前就 405；不存在的路径也一样。
    // 只有走到「什么都没匹配上」时才判，已有路由（面板、订阅、图标、ws）行为保持不变。
    const method = request.method;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') return nginx405();
    return nginx404();
  },
};

/* ------------------------------------------------------------------
 * 协议探测：同一入口同时接受 VLESS 与 Trojan
 * ------------------------------------------------------------------ */

function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}





const textEncoder = new TextEncoder();

// Clash / sing-box / v2rayN 的延迟检测都请求 generate_204，这里直接应答，
// 探测结果即该节点的握手耗时；出口 80 端口不通时也不会被判定成 Timeout
const recentChecks = [];

function noteHealthCheck(bytes, extra = {}) {
  try {
    const text = new TextDecoder().decode(bytes.subarray(0, 160)).split('\r\n')[0];
    recentChecks.push({ at: new Date().toISOString(), line: text, ...extra });
    if (recentChecks.length > 12) recentChecks.shift();
  } catch (error) {}
}

// 注意：不要带 Connection: close。Mihomo/FlClash 的延迟检测会复用连接读第二次响应，
// 一收到 close 就报 "failed to get the second response ... closed pipe"。
const HEALTH_CHECK_RESPONSE = textEncoder.encode('HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n');

function isHealthCheckRequest(data) {
  if (!data || data.length < 16) return false;
  let text;
  try {
    text = new TextDecoder().decode(data.subarray(0, 128));
  } catch (error) {
    return false;
  }
  return /^(GET|HEAD)\s+\S*generate_204\S*\s+HTTP\/1\.[01]/i.test(text);
}



const isIPv4 = (value) => /^\d{1,3}(\.\d{1,3}){3}$/.test(value);

function toNat64(ipv4) {
  const hex = ipv4.split('.').map((part) => Number(part).toString(16).padStart(2, '0')).join('');
  return `[2001:67c:2960:6464::${hex.slice(0, 4)}:${hex.slice(4, 8)}]`;
}

function isNormalClose(error) {
  const text = `${(error && error.name) || ''} ${(error && error.message) || ''}`;
  return /abort|closed|close|disconnect|network connection lost/i.test(text);
}

function toBytes(data) {
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data);
}

/* ------------------------------------------------------------------
 * Trojan 用的 SHA-224（WebCrypto 没有，自己算）
 * ------------------------------------------------------------------ */

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function sha224(input) {
  const bytes = toBytes(input);
  const h = [0xc1059ed8, 0x367cd507, 0x3070dd17, 0xf70e5939, 0xffc00b31, 0x68581511, 0x64f98fa7, 0xbefa4fa4];
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array((((bytes.length + 9) + 63) >> 6) << 6);
  padded.set(bytes, 0);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(padded.length - 4, bitLength >>> 0);

  const rotr = (value, shift) => (value >>> shift) | (value << (32 - shift));
  const w = new Uint32Array(64);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  const out = new Uint8Array(28);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 7; i += 1) outView.setUint32(i * 4, h[i]);
  return out;
}

const toHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

// Trojan 客户端先发 56 字节 hex(SHA224(口令)) 作为身份
const trojanHash = toHex(sha224(textEncoder.encode(TROJAN_PASSWORD)));

/* ------------------------------------------------------------------
 * 目标连接：直连 → NAT64 → proxyip（CF 托管站点只能走后者）
 * ------------------------------------------------------------------ */

// Cloudflare 自己的 IPv4 段：目标落在这些段里就只能走 proxyip
const CF_CIDRS = [
  [173, 245, 48, 20], [103, 21, 244, 22], [103, 22, 200, 22], [103, 31, 4, 22],
  [141, 101, 64, 18], [108, 162, 192, 18], [190, 93, 240, 20], [188, 114, 96, 20],
  [197, 234, 240, 22], [198, 41, 128, 17], [162, 158, 0, 15], [104, 16, 0, 13],
  [104, 24, 0, 14], [172, 64, 0, 13], [131, 0, 72, 22], [104, 17, 0, 16],
];

function ipInCloudflare(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const value = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  return CF_CIDRS.some(([a, b, c, bits]) => {
    const network = ((a << 24) | (b << 16) | (c << 8)) >>> 0;
    const size = 2 ** (32 - bits);
    return value >= network && value < network + size;
  });
}

const dnsCache = new Map();

async function resolveIPv4(domain) {
  if (dnsCache.has(domain)) return dnsCache.get(domain);
  let list = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);   // DoH 最多等 2 秒，绝不拖住建连
  try {
    const response = await fetch('https://1.1.1.1/dns-query?name=' + encodeURIComponent(domain) + '&type=A', {
      headers: { accept: 'application/dns-json' },
      signal: controller.signal,
    });
    const json = await response.json();
    list = (json.Answer || []).filter((item) => item.type === 1).map((item) => item.data);
  } catch (error) {
    list = [];
  } finally {
    clearTimeout(timer);
  }
  if (dnsCache.size > 500) dnsCache.clear();
  dnsCache.set(domain, list);
  return list;
}

const cfHostCache = new Map();

// 已知必然走 proxyip 的站点：省掉 DoH 探测和“先撞墙再重试”的那次往返
const CF_HOSTED_HINTS = ['x.com', 'twitter.com', 'twimg.com', 't.co'];

function hostedHint(address) {
  const host = String(address || '').toLowerCase();
  return CF_HOSTED_HINTS.some((hint) => host === hint || host.endsWith('.' + hint));
}

// IP 直接按网段判断；域名先看白名单/缓存，未命中就先直连，失败后再记进缓存
async function needsProxyip(address) {
  if (isIPv4(address)) return ipInCloudflare(address);
  if (hostedHint(address)) return true;
  if (cfHostCache.has(address)) return cfHostCache.get(address) === true;
  // 未命中白名单/缓存：查一次 DoH 并缓存（每个域名每个 isolate 只查一次）
  try {
    const list = await resolveIPv4(address);
    const hosted = list.some((ip) => ipInCloudflare(ip));
    if (cfHostCache.size > 500) cfHostCache.clear();
    cfHostCache.set(address, hosted);
    return hosted;
  } catch (error) {
    return false;
  }
}
function markCloudflareHost(address) {
  if (!address || isIPv4(address)) return;
  if (cfHostCache.size > 500) cfHostCache.clear();
  cfHostCache.set(address, true);
}

// 实时代理列表（monosans/proxy-list，社区每小时更新）。用 HTTP CONNECT 方式当中转：
// 连上代理 → CONNECT 目标:443 → 之后原样转发 TLS 字节，相当于一个非 CF 的出口。
const HTTP_PROXY_SOURCES = [
  'https://cdn.jsdelivr.net/gh/monosans/proxy-list@main/proxies/http.txt',
  'https://cdn.jsdelivr.net/gh/TheSpeedX/PROXY-List@master/http.txt',
  'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/http/data.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
];
const SOCKS5_PROXY_SOURCES = [
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt',
  'https://cdn.jsdelivr.net/gh/monosans/proxy-list@main/proxies/socks5.txt',
];
const HTTP_PROXY_TTL = 30 * 60 * 1000;
const PROXY_SOURCE_TIMEOUT = 3500;   // 单个代理列表源的抓取上限（并行，互不拖累）
let httpProxyCache = { list: [], at: 0 };

/* --------------------------------------------------------------------------
 * 优质代理：生成配置时按国家挑选固定出口，连接时用 `&mode=proxy&px=种类|地址`
 * 锁定到这一条代理。它与「代理-优化」互不影响：
 *   - 代理-优化：每次连接从免费池里竞速，出口不固定；
 *   - 优质代理：出口锁定（可显示地区），死了才回落到免费池，保证还能上网。
 * -------------------------------------------------------------------------- */
const PREMIUM_COUNTRIES = ['HK', 'TW', 'JP', 'SG', 'KR', 'CN', 'US', 'DE', 'GB', 'RU', 'NL', 'CA'];
const PREMIUM_LIMIT = 12;
const PREMIUM_TTL = 2 * 60 * 60 * 1000;   // 高质代理清单缓存 2 小时（判活/出口国家也缓存 2 小时）
const PREMIUM_TRY_TIMEOUT = 1600;
// 一个优质代理同时抢几条（每条占一个连接额度，别贪多）
const PREMIUM_RACE = 3;
// 生成配置时就地判活：TCP + CONNECT 走两跳，能拿到 200 的才算这个出口能用
const PREMIUM_PROBE_TIMEOUT = 1200;
// 一次抽样多少个 IP 反查国家（ip-api 单次上限 100）
const PREMIUM_SAMPLE = 160;
const PREMIUM_PROBE_BATCH = 10;
// 判活总预算：超过就不等了，已经测出来的照样用
const PREMIUM_VERIFY_BUDGET = 5000;
// proxifly/free-proxy-list 按国家分文件（每国几十 KB，能直接拿到国家，不用解析 1MB 的 proxies.json）
const premiumSources = (cc) => [
  'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/countries/' + cc + '/data.txt',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/' + cc + '/data.txt',
];
let premiumCache = { list: [], at: 0 };
const premiumDead = new Map();
// 每个优质代理上次连通的那条，10 分钟内直接复用，不再重复抢
const premiumGood = new Map();
// 判活结果缓存（v1.0.9）：同一个地址 30 分钟内不重测，配置被反复生成也不烧连接额度
const premiumProbeCache = new Map();
// 出口国家缓存：代理注册地 ≠ 实际出口地（香港机器从美国出去很常见），节点名按真实出口写
const premiumEgressCache = new Map();
let premiumVerifying = false;   // 后台判活是否在跑（一次只跑一份）
// 观测用：/px 里能看到这一轮到底抽了多少、探了多少、明文/TLS 各成功几次
let premiumDebug = { pool: 0, sampled: 0, jobs: 0, probed: 0, plainOk: 0, tlsOk: 0, at: 0 };
// 阶梯冷却：失败 1/2/3/4 次 → 30s/2min/5min/10min，成功立刻清零（旧版是一刀切 10 分钟）
const PREMIUM_COOLDOWN = [30 * 1000, 2 * 60 * 1000, 5 * 60 * 1000, 10 * 60 * 1000];
const PREMIUM_OK_TTL = 2 * 60 * 60 * 1000;   // 判活 + 出口国家缓存 2 小时
         // 兜底测出口国家的总预算
const PREMIUM_EGRESS_TIMEOUT = 4200;        // 单条「穿代理查出口」的超时（TLS 一轮约 4 个 RTT，太快会把能用的也砍掉）
const PREMIUM_WAIT = 1500;                  // 生成配置时最多等代理池这么久，超了就用缓存（后台继续测，下次请求就有）

// 返回「还要等到什么时候」：0 表示现在就能试。旧代码只有一个布尔值，失败一次压 10 分钟，
// 慢恢复的代理会被反复压死；阶梯冷却让「偶发抖动」只停 30 秒。
function premiumWaitUntil(key) {
  const record = premiumDead.get(key);
  if (!record) return 0;
  return record.until > Date.now() ? record.until : 0;
}
function isPremiumDead(key) { return premiumWaitUntil(key) > 0; }
function markPremiumDead(key) {
  if (premiumDead.size > 200) premiumDead.clear();
  const record = premiumDead.get(key) || { fails: 0, until: 0 };
  record.fails += 1;
  record.until = Date.now() + PREMIUM_COOLDOWN[Math.min(record.fails - 1, PREMIUM_COOLDOWN.length - 1)];
  premiumDead.set(key, record);
}
function notePremiumOk(key) {
  if (premiumDead.has(key)) premiumDead.delete(key);
}

// 查真实出口：CONNECT ip-api.com:80 再发 GET /json，返回 { ip, cc, country, city }
// 只有穿过代理拿到的 countryCode 才是「这条代理从哪儿上网」，ip-api 查代理 IP 本身查的是注册地
async function probeProxyEgress(addr, ms = PREMIUM_PROBE_TIMEOUT) {
  const cached = premiumEgressCache.get(addr);
  if (cached && Date.now() - cached.at < PREMIUM_OK_TTL) return cached.value;
  const colon = addr.lastIndexOf(':');
  if (colon <= 0) return null;
  const host = addr.slice(0, colon);
  const port = Number(addr.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  let socket = null;
  const started = Date.now();
  try {
    socket = await connectWithTimeout({ hostname: host, port }, ms);
    await writeSocketTimed(socket, textEncoder.encode('CONNECT ip-api.com:80 HTTP/1.1\r\nHost: ip-api.com:80\r\nProxy-Connection: Keep-Alive\r\n\r\n'), ms);
    const reader = socket.readable.getReader();
    let head = '';
    try {
      for (let round = 0; round < 4; round += 1) {
        const left = ms - (Date.now() - started);
        if (left <= 0) break;
        const raced = await Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), left)),
        ]);
        if (raced.timeout || raced.done || !raced.value) break;
        head += new TextDecoder().decode(toBytes(raced.value));
        if (/^HTTP\/1\.[01] 200/.test(head)) break;
        if (/^HTTP\/1\.[01] \d{3}/.test(head)) return null;
      }
    } finally {
      try { reader.releaseLock(); } catch (error) {}
    }
    if (!/^HTTP\/1\.[01] 200/.test(head)) return null;
    const request = 'GET /json?fields=status,countryCode,country,city,query HTTP/1.1\r\nHost: ip-api.com\r\nUser-Agent: px-egress\r\nAccept: */*\r\nConnection: close\r\n\r\n';
    await writeSocketTimed(socket, textEncoder.encode(request), ms);
    const stats = await hsReadSome(socket, Math.max(400, ms - (Date.now() - started)), 2048);
    const start = stats.text.indexOf('{');
    const end = stats.text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    const json = JSON.parse(stats.text.slice(start, end + 1));
    if (!json || json.status !== 'success' || !json.countryCode) return null;
    const value = { ip: String(json.query || ''), cc: String(json.countryCode).toUpperCase(), country: String(json.country || ''), city: String(json.city || '') };
    if (premiumEgressCache.size > 400) premiumEgressCache.clear();
    premiumEgressCache.set(addr, { value, at: Date.now() });
    return value;
  } catch (error) {
    return null;
  } finally {
    closeSocket(socket);
  }
}

// 穿代理查出口（主判活方式，v1.0.8）：CONNECT www.cloudflare.com:443 → 隧道内 TLS →
// GET /cdn-cgi/trace，回复里 ip= 是这条代理的真实出口，loc= 是国家代码。一次探测同时得到
// 「通不通」「从哪出去」「多快」，比只认 CONNECT 200 强，也比查代理 IP 注册地准。
async function probeProxyEgressTls(addr, ms = PREMIUM_EGRESS_TIMEOUT) {
  const cached = premiumEgressCache.get(addr);
  if (cached && Date.now() - cached.at < PREMIUM_OK_TTL) return cached.value;
  const colon = addr.lastIndexOf(':');
  if (colon <= 0) return null;
  const host = addr.slice(0, colon);
  const port = Number(addr.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const target = 'www.cloudflare.com';
  let socket = null;
  let tls = null;
  const started = Date.now();
  try {
    // 必须是 starttls 模式：workerd 在 secureTransport:'off' 的 socket 上调 startTls() 会抛错，
    // 这就是上一版「代理一个都测不出出口」的原因（connectWithTimeout 走的是默认 off）。
    socket = connect({ hostname: host, port }, { secureTransport: 'starttls' });
    await withTimeout(socket.opened || Promise.resolve(), ms, 'TCP 握手');
    await writeSocketTimed(socket, textEncoder.encode('CONNECT ' + target + ':443 HTTP/1.1\r\nHost: ' + target + ':443\r\nProxy-Connection: Keep-Alive\r\n\r\n'), ms);
    const reader = socket.readable.getReader();
    let head = '';
    try {
      for (let round = 0; round < 4; round += 1) {
        const left = ms - (Date.now() - started);
        if (left <= 0) break;
        const raced = await Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), left)),
        ]);
        if (raced.timeout || raced.done || !raced.value) break;
        head += new TextDecoder().decode(toBytes(raced.value));
        if (/^HTTP\/1\.[01] 200/.test(head)) break;
        if (/^HTTP\/1\.[01] \d{3}/.test(head)) return null;
      }
    } finally {
      try { reader.releaseLock(); } catch (error) {}
    }
    if (!/^HTTP\/1\.[01] 200/.test(head)) return null;
    if (typeof socket.startTls !== 'function') {
            return null;
    }
    tls = socket.startTls({ expectedServerHostname: target });
    await withTimeout(tls.opened || Promise.resolve(), Math.max(300, ms - (Date.now() - started)), 'TLS 握手');
    const request = 'GET /cdn-cgi/trace HTTP/1.1\r\nHost: ' + target + '\r\nUser-Agent: px-egress\r\nAccept: */*\r\nConnection: close\r\n\r\n';
    await writeSocketTimed(tls, textEncoder.encode(request), ms);
    const stats = await hsReadSome(tls, Math.max(400, ms - (Date.now() - started)), 2048);
    if (!/HTTP\/1\.[01] 200/.test(stats.text)) return null;
    const ipMatch = stats.text.match(/\nip=([^\r\n]+)/);
    const locMatch = stats.text.match(/\nloc=([A-Za-z]{2})/);
    if (!ipMatch) return null;
    const value = { ip: ipMatch[1].trim(), cc: locMatch ? locMatch[1].toUpperCase() : '', country: '', city: '', ms: Date.now() - started };
    if (premiumEgressCache.size > 400) premiumEgressCache.clear();
    premiumEgressCache.set(addr, { value, at: Date.now() });
    return value;
  } catch (error) {
    return null;
  } finally {
    closeSocket(tls);
    closeSocket(socket);
  }
}

// 判活（v1.0.8）：CONNECT www.gstatic.com:443 → 隧道内 TLS → HEAD /generate_204
// 只要握手起来并拿到 200/204 就算这条代理是活的（这也是数据面真正干的事）
async function probeProxyTlsAlive(addr, ms = PREMIUM_EGRESS_TIMEOUT) {
  const colon = addr.lastIndexOf(':');
  if (colon <= 0) return 0;
  const host = addr.slice(0, colon);
  const port = Number(addr.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return 0;
  const target = 'www.gstatic.com';
  let socket = null;
  let tls = null;
  const started = Date.now();
  try {
    socket = connect({ hostname: host, port }, { secureTransport: 'starttls' });
    await withTimeout(socket.opened || Promise.resolve(), ms, 'TCP 握手');
    await writeSocketTimed(socket, textEncoder.encode('CONNECT ' + target + ':443 HTTP/1.1\r\nHost: ' + target + ':443\r\nProxy-Connection: Keep-Alive\r\n\r\n'), ms);
    const reader = socket.readable.getReader();
    let head = '';
    try {
      for (let round = 0; round < 4; round += 1) {
        const left = ms - (Date.now() - started);
        if (left <= 0) break;
        const raced = await Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), left)),
        ]);
        if (raced.timeout || raced.done || !raced.value) break;
        head += new TextDecoder().decode(toBytes(raced.value));
        if (/^HTTP\/1\.[01] 200/.test(head)) break;
        if (/^HTTP\/1\.[01] \d{3}/.test(head)) return 0;
      }
    } finally {
      try { reader.releaseLock(); } catch (error) {}
    }
    if (!/^HTTP\/1\.[01] 200/.test(head)) return 0;
    if (typeof socket.startTls !== 'function') { return 0; }
    tls = socket.startTls({ expectedServerHostname: target });
    await withTimeout(tls.opened || Promise.resolve(), Math.max(600, ms - (Date.now() - started)), 'TLS 握手');
    await writeSocketTimed(tls, textEncoder.encode('HEAD /generate_204 HTTP/1.1\r\nHost: ' + target + '\r\nUser-Agent: px-alive\r\nConnection: close\r\n\r\n'), ms);
    const stats = await hsReadSome(tls, Math.max(600, ms - (Date.now() - started)), 512);
    if (!/^HTTP\/1\.[01] (200|204)/.test(stats.text)) return 0;
    return Date.now() - started;
  } catch (error) {
    return 0;
  } finally {
    closeSocket(tls);
    closeSocket(socket);
  }
}

// 逐批判活（每批 6 条，正好贴着 6 连接上限），只留下真能用的，快的排前面
async function verifyPremiumPool(list) {
  // 判活方式（v1.0.8）：直接「穿过代理」访问 ip-api.com，一次往返同时拿到
  //   ① 这条代理到底通不通（能拿到 JSON 就是通了，比 CONNECT 200 强得多）
  //   ② 它真实的出口国家（节点名就按这个写，不再用代理注册地冒充）
  const jobs = [];
  const rounds = list.reduce((max, item) => Math.max(max, item.addrs.length), 0);
  for (let round = 0; round < rounds; round += 1) {
    for (const item of list) {
      const addr = item.addrs[round];
      if (addr) jobs.push({ cc: item.cc, addr });
    }
  }
  const passed = new Map();
  premiumDebug.jobs = jobs.length;
  premiumDebug.at = Date.now();
  const deadline = Date.now() + PREMIUM_VERIFY_BUDGET;
  for (let index = 0; index < jobs.length; index += PREMIUM_PROBE_BATCH) {
    const left = deadline - Date.now();
    if (left < 300) break;
    const budget = Math.min(PREMIUM_EGRESS_TIMEOUT, left);
    const batch = jobs.slice(index, index + PREMIUM_PROBE_BATCH);
    const settled = await Promise.allSettled(batch.map(async (job) => {
      const started = Date.now();
      premiumDebug.probed += 1;
      // 先走明文版：CONNECT + 一个 GET 就能问出「这条代理的出口在哪」，
      // 比 TLS 版少两个往返，同样的预算能多测一倍候选。明文不通再补 TLS 版。
      // 明文只当快速筛（很多代理只放 443，明文注定不通），真正的判活看 TLS
      // ① 明文出口（顺带判活，很多代理只放 443 所以只当加分项）
      const plain = await probeProxyEgress(job.addr, Math.min(1200, budget));
      if (plain) premiumDebug.plainOk += 1;
      // ② TLS 判活：这条能过，说明数据面真能用
      const aliveMs = plain ? Date.now() - started : await probeProxyTlsAlive(job.addr, budget);
      if (!aliveMs) return { job, egress: null, ms: 0 };
      if (!plain) premiumDebug.tlsOk += 1;
      // ③ 出口国家：明文拿不到就试 CF trace，再拿不到就用注册地（用户实测注册地多数是对的）
      let egress = plain;
      if (!egress) egress = await probeProxyEgressTls(job.addr, Math.min(1400, budget));
      const country = egress ? egress.cc : job.cc;
      return { job, egress: { cc: country, ip: egress ? egress.ip : '' }, ms: aliveMs };
    }));
    for (const row of settled) {
      if (row.status !== 'fulfilled' || !row.value) continue;
      if (!row.value.egress || !row.value.egress.cc) continue;
      const cc = row.value.egress.cc;
      if (!PREMIUM_COUNTRIES.includes(cc)) continue;   // 出口不在目标国家：不生成
      const bucket = passed.get(cc) || [];
      if (bucket.length >= PREMIUM_RACE * 2) continue;
      bucket.push({ addr: row.value.job.addr, rtt: row.value.ms, egress: row.value.egress });
      passed.set(cc, bucket);
    }
  }
  const out = [];
  for (const cc of PREMIUM_COUNTRIES) {
    const bucket = (passed.get(cc) || []).sort((a, b) => a.rtt - b.rtt).slice(0, PREMIUM_RACE);
    if (!bucket.length) continue;
    const best = bucket[0];
    out.push({
      cc,
      kind: 'http',
      addrs: bucket.map((row) => row.addr),
      rtt: best.rtt,
      egressIp: best.egress ? best.egress.ip : '',
      egressCity: best.egress ? best.egress.city : '',
    });
  }
  return out;
}


// 读一小段（带宽取样 / 读 CONNECT 应答），返回 { text(前 512 字节), bytes }
async function hsReadSome(socket, budget, cap) {
  const reader = socket.readable.getReader();
  const started = Date.now();
  let bytes = 0;
  let text = '';
  try {
    while (bytes < cap && Date.now() - started < budget) {
      const left = Math.max(1, budget - (Date.now() - started));
      const raced = await Promise.race([
        reader.read(),
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), left)),
      ]);
      if (!raced || raced.timeout || raced.done || !raced.value) break;
      const chunk = toBytes(raced.value);
      if (!chunk.length) continue;
      bytes += chunk.length;
      if (text.length < 512) {
        const room = 512 - text.length;
        text += new TextDecoder().decode(chunk.subarray(0, Math.min(room, chunk.length)));
      }
    }
  } catch (error) {
  } finally {
    try { reader.releaseLock(); } catch (error) {}
  }
  return { text, bytes };
}

// 优质稳定中转的候选改用「中转机」：中转机是按 SNI 转发到 CF 边缘的透传，出口就是那台机器自己的 IP。
// 做法：连它 → 用 www.cloudflare.com 做 SNI 完成 TLS → 读 /cdn-cgi/trace，出口不是 IPv4 就淘汰。
async function probePureRelayIp(ip, port, ms = PURE_PROBE_TIMEOUT) {
  let socket = null;
  let tls = null;
  const started = Date.now();
  try {
    socket = connect({ hostname: ip, port }, { secureTransport: 'starttls' });
    await withTimeout(socket.opened || Promise.resolve(), 2500, 'TCP 握手');
    if (typeof socket.startTls !== 'function') { pureDebug.tlsBroken = true; return null; }
    tls = socket.startTls({ expectedServerHostname: 'www.cloudflare.com' });
    await withTimeout(tls.opened || Promise.resolve(), ms, 'TLS 握手');
    const request = 'GET /cdn-cgi/trace HTTP/1.1\r\nHost: www.cloudflare.com\r\nUser-Agent: pure-probe\r\nConnection: close\r\n\r\n';
    await writeSocketTimed(tls, textEncoder.encode(request), ms);
    const stats = await hsReadSome(tls, ms, 2048);
    pureDebug.lastHead = String(stats.text || '').slice(0, 48);
    if (!/^HTTP\/1\.[01] 200/.test(stats.text)) { pureDebug.httpFail += 1; return null; }
    const ipMatch = stats.text.match(/\nip=([^\r\n]+)/);
    const locMatch = stats.text.match(/\nloc=([A-Za-z]{2})/);
    const egress = ipMatch ? ipMatch[1].trim() : '';
    if (!isIPv4(egress)) { pureDebug.ipv6 += 1; return null; }
    pureDebug.ok += 1;
    return { ip: egress, loc: locMatch ? locMatch[1].toUpperCase() : '', ms: Date.now() - started };
  } catch (error) {
    pureDebug.lastError = String((error && error.message) || error);
    pureDebug.tlsFail += 1;
    return null;
  } finally {
    closeSocket(tls);
    closeSocket(socket);
  }
}

// 带独立超时的抓取（订阅生成路径上用，绝不能等满 SOURCE_TIMEOUT）
async function fetchTextTimed(url, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; cf-node-sub/1.0)', accept: 'text/plain,*/*' },
      cf: { cacheTtl: 0, cacheEverything: false },
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

﻿// 按国家各取 3 条候选（http CONNECT 优先，其次 socks5），缓存 30 分钟。
// 免费代理的存活率只有两三成，所以同一地区备 3 条，连接时并发抢，谁通算谁。
async function fetchPremiumPool() {
  if (premiumCache.list.length && Date.now() - premiumCache.at < PREMIUM_TTL) return premiumCache.list;
  // 免费代理池里 proxifly 那批活不到 5%，改成从已经在用的 monosans 池抽样，再批量反查国家
  let sample = [];
  const tPool = Date.now();
  try {
    const pool = await loadHttpProxies();
    premiumDebug.pool = Array.isArray(pool) ? pool.length : 0;
    if (Array.isArray(pool) && pool.length) sample = pickProxies(pool, PREMIUM_SAMPLE);
    premiumDebug.sampled = sample.length;
  } catch (error) {
    premiumDebug.poolError = (error && error.message) || String(error);
    sample = [];
  }
  premiumDebug.poolMs = Date.now() - tPool;
  if (!sample.length) return premiumCache.list || [];
  const tGeo = Date.now();
  let geo = new Map();
  try {
    geo = await geoLookupCountries(sample);
  } catch (error) {
    premiumDebug.geoError = (error && error.message) || String(error);
  }
  premiumDebug.geo = { total: sample.length, hits: geo.size, ms: Date.now() - tGeo };
  const byCountry = new Map();
  for (const addr of sample) {
    const cc = geo.get(addr);
    if (!cc || !PREMIUM_COUNTRIES.includes(cc)) continue;
    const bucket = byCountry.get(cc) || [];
    if (bucket.length >= PREMIUM_RACE * 2) continue;
    bucket.push(addr);
    byCountry.set(cc, bucket);
  }
  const candidates = [];
  for (const cc of PREMIUM_COUNTRIES) {
    const bucket = byCountry.get(cc);
    if (bucket && bucket.length) candidates.push({ cc, kind: 'http', addrs: bucket, rtt: null });
  }
  premiumDebug.candidates = candidates.length;
  if (!candidates.length) return premiumCache.list || [];
  // 两段式：先按「代理注册地」立刻出一份名单（抓池 30ms + 反查国家 45ms），
  // 真实判活放到后台做（一批 5 秒起步），测过的地址下次生成时自然排到前面。
  // 这样冷启动不会为了等判活把订阅生成拖到十几秒。
  let list = [];
  {
    const usedAddr = new Set();
    for (const cc of PREMIUM_COUNTRIES) {
      if (list.length >= PREMIUM_LIMIT) break;
      const pick = candidates.find((item) => item.cc === cc && (item.addrs || []).some((addr) => !usedAddr.has(addr)));
      if (!pick) continue;
      const addrs = pick.addrs.filter((addr) => !usedAddr.has(addr)).slice(0, PREMIUM_RACE);
      for (const addr of addrs) usedAddr.add(addr);
      const hit = premiumProbeCache.get(addrs[0]);
      list.push({ cc, kind: 'http', addrs, rtt: hit ? hit.rtt : null, verified: Boolean(hit), egressIp: hit ? hit.ip : '', egressCity: '' });
    }
  }
  premiumCache = { list, at: Date.now() };
  // 后台判活：一次只跑一份，结果写回缓存，下一次请求就能用上「真实出口」标签
  if (!premiumVerifying) {
    premiumVerifying = true;
    verifyPremiumPool(candidates).then((rows) => {
      if (!rows || !rows.length) return;
      const merged = rows.slice(0, PREMIUM_LIMIT);
      const have = new Set(merged.map((item) => item.cc));
      for (const item of list) {
        if (merged.length >= PREMIUM_LIMIT) break;
        if (have.has(item.cc)) continue;
        merged.push(item);
        have.add(item.cc);
      }
      premiumCache = { list: merged, at: Date.now() };
    }).catch((error) => {
      premiumDebug.verifyError = (error && error.message) || String(error);
    }).finally(() => { premiumVerifying = false; });
  }
  // 还不够就按注册地一条条补（不挑地区，只求每个目标国家都有节点）
  if (list.length < PREMIUM_LIMIT) {
    const usedAddr = new Set(list.flatMap((item) => item.addrs || []));
    for (const cc of PREMIUM_COUNTRIES) {
      if (list.length >= PREMIUM_LIMIT) break;
      const pick = candidates.find((item) => item.cc === cc && (item.addrs || []).some((addr) => !usedAddr.has(addr)));
      if (!pick) continue;
      const addr = pick.addrs.find((row) => !usedAddr.has(row));
      usedAddr.add(addr);
      list.push({ cc, kind: 'http', addrs: [addr], rtt: null, verified: false, egressIp: '', egressCity: '' });
    }
  }
  // 连出口都测不出来时宁可不生成（旧版在这里拿「代理注册地」凑数，地区就会对不上）
  premiumCache = { list, at: Date.now() };
  return list;
}

// ip-api 批量反查国家：单请求上限 100 个 IP，多则并发分批（批量接口不烧配额）
async function geoLookupCountries(addrs) {
  const out = new Map();
  if (!addrs.length) return out;
  const chunks = [];
  for (let index = 0; index < addrs.length; index += 100) chunks.push(addrs.slice(index, index + 100));
  const settled = await Promise.allSettled(chunks.map(async (chunk) => {
    const response = await fetch('http://ip-api.com/batch?fields=status,countryCode,query', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chunk.map((addr) => addr.slice(0, addr.lastIndexOf(':')))),
    });
    if (!response.ok) return [];
    const rows = await response.json();
    if (!Array.isArray(rows)) return [];
    return rows.map((row, index) => {
      if (!row || row.status !== 'success' || !row.countryCode) return null;
      return [chunk[index], String(row.countryCode).toUpperCase()];
    }).filter(Boolean);
  }));
  for (const row of settled) {
    if (row.status !== 'fulfilled' || !row.value) continue;
    for (const [addr, cc] of row.value) if (addr) out.set(addr, cc);
  }
  return out;
}

// 解析 `&px=http|1.2.3.4:8080,5.6.7.8:3128`（一个地区最多 3 条备胎）
function parsePinnedProxy(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const bar = raw.indexOf('|');
  const kind = (bar >= 0 ? raw.slice(0, bar) : 'http').toLowerCase();
  if (kind !== 'http' && kind !== 'socks5') return null;
  const addrs = (bar >= 0 ? raw.slice(bar + 1) : raw)
    .split(',')
    .map((item) => item.trim())
    .filter((item) => /^[^\s|,:]+:\d{1,5}$/.test(item))
    .filter((item) => {
      const port = Number(item.slice(item.lastIndexOf(':') + 1));
      return Number.isInteger(port) && port >= 1 && port <= 65535;
    });
  if (!addrs.length) return null;
  return { kind, addrs, key: kind + '|' + addrs[0] };
}

async function fetchProxyList(sources) {
  // 并行抓、每个源各自限时：旧版是串行 + 全局 12 秒超时，
  // 一个源卡住就把后面的全拖死，冷启动光抓池子就能耗掉 6 秒。
  const seen = new Set();
  const settled = await Promise.allSettled(
    sources.map(async (source) => {
      const text = await fetchTextTimed(source, PROXY_SOURCE_TIMEOUT);
      return String(text)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(line));
    })
  );
  for (const result of settled) {
    if (result.status !== 'fulfilled' || !Array.isArray(result.value)) continue;
    for (const line of result.value.slice(0, 600)) seen.add(line);
    if (seen.size >= 1600) break;
  }
  return [...seen].slice(0, 1600);
}

async function loadHttpProxies() {
  if ((httpProxyCache.list.length || (httpProxyCache.socks || []).length) && Date.now() - httpProxyCache.at < HTTP_PROXY_TTL) {
    return httpProxyCache.list;
  }
  // 注：proxies.json 带地区/城市，但约 1MB，Worker 里解析+传输会超时（实测请求直接 504/EOF），
  // 所以运行时仍用轻量的 txt 列表（http 18KB / socks5 3KB）。
  const [http, socks] = await Promise.all([
    fetchProxyList(HTTP_PROXY_SOURCES),
    fetchProxyList(SOCKS5_PROXY_SOURCES),
  ]);
  httpProxyCache = { list: http, socks, at: Date.now(), geo: false };
  return http;
}

function pickProxies(list, count) {
  if (!list.length) return [];
  const picks = [];
  const used = new Set();
  const limit = Math.min(count, list.length);
  while (picks.length < limit) {
    const index = Math.floor(Math.random() * list.length);
    if (used.has(index)) {
      if (used.size >= list.length) break;
      continue;
    }
    used.add(index);
    picks.push(list[index]);
  }
  return picks;
}

// SOCKS5：无认证握手 → CONNECT 域名 → 之后透传 TLS 字节
async function connectViaSocks5Proxy(proxy, targetHost, targetPort, payload, timeout = 3500) {
  const index = proxy.lastIndexOf(':');
  const host = proxy.slice(0, index);
  const port = Number(proxy.slice(index + 1));
  if (!host || !Number.isInteger(port)) throw new Error('代理地址无效');

  const socket = await connectWithTimeout({ hostname: host, port }, timeout);
  const reader = socket.readable.getReader();
  const readExact = async (size) => {
    const parts = [];
    let filled = 0;
    while (filled < size) {
      const raced = await Promise.race([
        reader.read(),
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), timeout)),
      ]);
      if (raced.timeout) throw new Error('socks5 响应超时');
      if (raced.done) throw new Error('socks5 连接关闭');
      const chunk = toBytes(raced.value);
      parts.push(chunk);
      filled += chunk.length;
    }
    return concatBytes(...parts);
  };

  try {
    const writer = socket.writable.getWriter();
    await withTimeout(writer.write(new Uint8Array([0x05, 0x01, 0x00])), timeout, 'socks5 握手');  // 只支持无认证
    writer.releaseLock();
    const method = await readExact(2);
    if (method[0] !== 0x05 || method[1] !== 0x00) throw new Error('socks5 需要认证');

    const hostBytes = textEncoder.encode(targetHost);
    const request = new Uint8Array(4 + 1 + hostBytes.length + 2);
    request[0] = 0x05; request[1] = 0x01; request[2] = 0x00; request[3] = 0x03;
    request[4] = hostBytes.length;
    request.set(hostBytes, 5);
    request[5 + hostBytes.length] = (targetPort >> 8) & 0xff;
    request[6 + hostBytes.length] = targetPort & 0xff;
    const out = socket.writable.getWriter();
    await withTimeout(out.write(request), timeout, 'socks5 CONNECT');
    out.releaseLock();

    const head = await readExact(4);
    if (head[1] !== 0x00) throw new Error('socks5 CONNECT 被拒');
    let skip = 0;
    if (head[3] === 0x01) skip = 4 + 2;
    else if (head[3] === 0x04) skip = 16 + 2;
    else if (head[3] === 0x03) { const len = await readExact(1); skip = len[0] + 2; }
    if (skip) await readExact(skip);
    try { reader.releaseLock(); } catch (error) {}

    if (payload.length) {
      const w = socket.writable.getWriter();
      await withTimeout(w.write(payload), timeout, 'socks5 首包');
      w.releaseLock();
    }
    return socket;
  } catch (error) {
    try { reader.releaseLock(); } catch (e) {}
    closeSocket(socket);
    throw error;
  }
}

async function raceProxies(targetHost, targetPort, payload, count = 8) {
  const list = await loadHttpProxies();
  if (!list.length) throw new Error('代理列表为空');

  if (httpProxyCache.good) {
    try {
      return await connectViaHttpProxy(httpProxyCache.good, targetHost, targetPort, payload, 2500);
    } catch (error) {
      httpProxyCache.good = null;
    }
  }

  const socks = httpProxyCache.socks || [];
  const httpPicks = pickProxies(list, Math.ceil(count / 2));
  const socksPicks = pickProxies(socks, Math.floor(count / 2));
  const attempts = httpPicks.map((proxy) => connectViaHttpProxy(proxy, targetHost, targetPort, payload, 3000)
    .then((socket) => ({ socket, proxy })))
    .concat(socksPicks.map((proxy) => connectViaSocks5Proxy(proxy, targetHost, targetPort, payload, 3000)
      .then((socket) => ({ socket, proxy }))));
  const winner = await Promise.any(attempts);
  httpProxyCache.good = winner.proxy;
  attempts.forEach((pending) => pending.then((item) => {
    if (item.proxy !== winner.proxy) closeSocket(item.socket);
  }).catch(() => {}));
  return winner.socket;
}

// 通过 HTTP 代理建一条到 target 的隧道，并把首包写进去
async function connectViaHttpProxy(proxy, targetHost, targetPort, payload, timeout = 3500) {
  const index = proxy.lastIndexOf(':');
  const host = proxy.slice(0, index);
  const port = Number(proxy.slice(index + 1));
  if (!host || !Number.isInteger(port)) throw new Error('代理地址无效');

  const socket = await connectWithTimeout({ hostname: host, port }, timeout);
  try {
    const writer = socket.writable.getWriter();
    await withTimeout(writer.write(textEncoder.encode('CONNECT ' + targetHost + ':' + targetPort + ' HTTP/1.1\r\nHost: ' + targetHost + ':' + targetPort + '\r\n\r\n')), timeout, 'CONNECT 请求');
    writer.releaseLock();

    const reader = socket.readable.getReader();
    let buffer = new Uint8Array(0);
    let headerEnd = -1;
    while (headerEnd < 0) {
      const raced = await Promise.race([
        reader.read(),
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), timeout)),
      ]);
      if (raced.timeout) throw new Error('代理响应超时');
      const { value, done } = raced;
      if (done) throw new Error('代理提前关闭');
      buffer = concatBytes(buffer, toBytes(value));
      headerEnd = findHeaderEnd(buffer);
      if (buffer.length > 4096) throw new Error('代理响应过长');
    }
    try { reader.releaseLock(); } catch (error) {}

    const head = new TextDecoder().decode(buffer.subarray(0, headerEnd));
    if (!/^HTTP\/1\.[01] 200/.test(head)) throw new Error('代理拒绝 CONNECT');

    const rest = buffer.subarray(headerEnd + 4);
    const data = rest.length ? concatBytes(rest, payload) : payload;
    if (data.length) {
      const out = socket.writable.getWriter();
      await withTimeout(out.write(data), timeout, '首包');
      out.releaseLock();
    }
    return socket;
  } catch (error) {
    closeSocket(socket);
    throw error;
  }
}

function findHeaderEnd(bytes) {
  for (let i = 0; i + 3 < bytes.length; i += 1) {
    if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a && bytes[i + 2] === 0x0d && bytes[i + 3] === 0x0a) return i;
  }
  return -1;
}

function parseProxyip(value) {
  const index = String(value).lastIndexOf(':');
  if (index <= 0) return null;
  const port = Number(String(value).slice(index + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { hostname: String(value).slice(0, index), port };
}

// connect() 返回只是“拿到 socket”，真正的 TCP/TLS 握手发生在第一次 write；
// 所以 write 也必须带超时，否则连不通的 IP 会一直挂着（这就是之前 20 秒超时的原因）
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((resolve, reject) => setTimeout(() => reject(new Error((label || '操作') + '超时')), ms)),
  ]);
}

async function writeSocketTimed(socket, payload, ms = 3000) {
  if (!payload || !payload.length) return;
  const writer = socket.writable.getWriter();
  try {
    await Promise.race([
      writer.write(payload),
      new Promise((resolve, reject) => setTimeout(() => reject(new Error('写入超时')), ms)),
    ]);
  } finally {
    try { writer.releaseLock(); } catch (error) {}
  }
}



// 依次尝试：直连 → NAT64 → 各个 proxyip。首包要一起写，连 CF 的 IP 时错误在 write 阶段才暴露
/* ------------------------------------------------------------------
 * proxyip 池：粘性 + 并发探活 + 失败计数（学 deploy-guide v4.4 的做法）
 * ------------------------------------------------------------------ */

const proxyPool = { current: null, fails: 0 };
// 数据面回到最朴素的顺序：直连 → NAT64（仅 IPv4）→ 内置的固定中转。
// 这里不再拉任何远端列表，也不做动态探测，避免每条新连接都要等一次网络请求。
async function connectAttempts(list, payload) {
  for (const attempt of list) {
    let socket = null;
    try {
      socket = await connectWithTimeout(attempt.options, attempt.timeout);
      await writeSocketTimed(socket, payload, 3000);
      return socket;
    } catch (error) {
      closeSocket(socket);
    }
  }
  return null;
}

// 总超时兜底：任何一条路径（含指定的中转 IP）最多耗 8 秒，绝不把客户端吊死
async function openTarget(address, port, payload, forceRelay = false, pinnedProxy = '', relayRegion = '', connMode = 'c') {
  try {
    return await withTimeout(openTargetInner(address, port, payload, forceRelay, pinnedProxy, relayRegion, connMode), 8000, '连接目标');
  } catch (error) {
    throw error;
  }
}

/* ------------------------------------------------------------------
 * 中转健康账本（v1.0.9）：阶梯冷却 + 只降权不排除 + 归因 + 缓存
 *   - 失败 1/2/3/4 次 → 10s/60s/3min/5min，成功立刻清零（旧版固定压 10 分钟）
 *   - 冷却中的中转只是排到队尾；整池都在冷却时挑「最快恢复」的那条再试一次
 *   - 归因：只有连接期失败才记账；客户端断开 / 额度耗尽 / 超时取消不算节点问题
 *   - 缓存：连通的 rtt 记 30 分钟，下次直接排前面，不用重测
 * ------------------------------------------------------------------ */
const RELAY_COOLDOWN = [10 * 1000, 60 * 1000, 3 * 60 * 1000, 5 * 60 * 1000];
const RELAY_OK_TTL = 2 * 60 * 60 * 1000;     // 中转测好的延迟记 2 小时
const RELAY_EXPLORE = 0.05;      // 5% 的请求故意换一条没测过的，防止误判把节点永久压死
const RELAY_RACE = 2;            // 两条一组并发抢（串行 1.5 秒一条，一个区三条就要 4.5 秒）
const RELAY_TRY_TIMEOUT = 2200;
const relaySticky = new Map();
const relayHealth = new Map();
const relayStats = { ok: 0, fail: 0, raced: 0, explore: 0, leastBad: 0, fallback: 0 };
let relayLastError = '';

function relayUpAt(key) {
  const record = relayHealth.get(key);
  if (!record || !record.until) return 0;
  return record.until > Date.now() ? record.until : 0;
}
// 名字保留（/diag 与旧代码在用），语义变成「还在冷却」
function isRelayDead(key) { return relayUpAt(key) > 0; }
function noteRelayOk(key, rtt) {
  relayStats.ok += 1;
  relayHealth.set(key, { fails: 0, until: 0, okAt: Date.now(), rtt: Number.isFinite(rtt) ? rtt : null });
}
function noteRelayFail(key) {
  relayStats.fail += 1;
  if (relayHealth.size > 600) relayHealth.clear();
  const record = relayHealth.get(key) || { fails: 0, until: 0, okAt: 0, rtt: null };
  record.fails += 1;
  record.until = Date.now() + RELAY_COOLDOWN[Math.min(record.fails - 1, RELAY_COOLDOWN.length - 1)];
  relayHealth.set(key, record);
}
// 归因三态：这些错误不是中转的错，别写进账本
function isNotRelayFault(message) {
  return /too many|BudgetExhausted|额度|client|aborted|WebSocket|closed pipe|握手超时/i.test(String(message || ''));
}
// 越小越好：冷却中的排最后（越早恢复越靠前），没测过的中性，测得快且新鲜的排最前
// 出口质量：中转机「能握手」不代表「能传数据」——实测一半以上是握手秒回、传几 KB 就断。
// 这里经该 IP 起 TLS 打 speed.cloudflare.com 的 256KB 文件，带宽和首字节都记下来。
const relayQuality = new Map();
const RELAY_QUALITY_TTL = 2 * 60 * 60 * 1000;
const RELAY_SPEED_BYTES = 262144;
const RELAY_SPEED_MIN = 0.15;   // Mbps，低于这个就算「传不动」
let relayQualityBusy = false;
let runtimeHost = '';   // 当前请求的域名（日志/诊断用）

async function probeRelayQuality(item, hostName, ms = 7000) {
  if (!item || !item.ip) return null;
  let socket = null;
  let tls = null;
  const started = Date.now();
  const trace = [];
  const note = (text) => { trace.push(Date.now() - started + 'ms ' + text); };
  const speedHost = 'speed.cloudflare.com';
  try {
    socket = connect({ hostname: item.ip, port: item.port }, { secureTransport: 'starttls' });
    await withTimeout(socket.opened || Promise.resolve(), 2500, 'TCP');
    note('tcp ok');
    if (typeof socket.startTls !== 'function') { note('no startTls'); return null; }
    tls = socket.startTls({ expectedServerHostname: speedHost });
    await withTimeout(tls.opened || Promise.resolve(), ms, 'TLS');
    const tlsAt = Date.now();
    note('tls ok');
    const request = 'GET /__down?bytes=' + RELAY_SPEED_BYTES + ' HTTP/1.1\r\nHost: ' + speedHost +
      '\r\nUser-Agent: curl/8.0\r\nAccept: */*\r\nConnection: close\r\n\r\n';
    await writeSocketTimed(tls, textEncoder.encode(request), 2500);
    note('sent ' + request.length + 'B');
    const reader = tls.readable.getReader();
    let bytes = 0;
    let firstAt = 0;
    let head = '';
    const deadline = started + ms;
    try {
      while (Date.now() < deadline) {
        const wait = Math.max(250, deadline - Date.now());
        const raced = await Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve(null), wait)),
        ]);
        if (!raced) { note('read timeout, bytes=' + bytes); break; }
        if (raced.done) { note('read done, bytes=' + bytes); break; }
        if (!raced.value) continue;
        const chunk = toBytes(raced.value);
        if (!firstAt) { firstAt = Date.now(); head = String.fromCharCode.apply(null, Array.from(chunk.slice(0, 60))); note('first chunk ' + chunk.length + 'B'); }
        bytes += chunk.length;
        if (bytes >= RELAY_SPEED_BYTES) break;
      }
    } finally {
      try { reader.releaseLock(); } catch (error) {}
    }
    const body = Math.max(0, bytes - 200);
    const span = Math.max(300, Date.now() - (firstAt || started));
    const mbps = body > 0 ? (body * 8) / 1e6 / (span / 1000) : 0;
    const record = { mbps: Math.round(mbps * 100) / 100, rtt: tlsAt - started, at: Date.now(), got: bytes, trace, head: head.replace(/[\r\n]/g, '|') };
    relayQuality.set(item.key, record);
    if (mbps < RELAY_SPEED_MIN) noteRelayFail(item.key);
    else noteRelayOk(item.key, record.rtt);
    return record;
  } catch (error) {
    note('ERR ' + ((error && error.message) || String(error)));
    relayQuality.set(item.key, { mbps: 0, rtt: 0, at: Date.now(), got: 0, trace, error: (error && error.message) || String(error) });
    return null;
  } finally {
    closeSocket(tls);
    closeSocket(socket);
  }
}

// 后台补测：每次只测几条，串行，避免撞连接数上限
function kickRelayQuality(hostName, count = 5) {
  const waiter = runtimeCtx;
  if (relayQualityBusy || !waiter || typeof waiter.waitUntil !== 'function' || !hostName) return;
  const now = Date.now();
  const cands = relayPool443().filter((item) => {
    const record = relayQuality.get(item.key);
    if (record && now - record.at < RELAY_QUALITY_TTL) return false;
    return !isRelayDead(item.key);
  }).slice(0, count);
  if (!cands.length) return;
  relayQualityBusy = true;
  waiter.waitUntil((async () => {
    try {
      for (const item of cands) await probeRelayQuality(item, hostName);
    } finally {
      relayQualityBusy = false;
    }
  })());
}

// 综合分：健康账本 + 实测传输耗时（256KB 要多久传完），越小越好
function relayScoreOf(key) {
  const base = relayCostOf(key);
  const record = relayQuality.get(key);
  if (record && Date.now() - record.at < RELAY_QUALITY_TTL) {
    if (!record.mbps) return base + 6000;                                   // 传不动：排到最后
    const transferMs = (RELAY_SPEED_BYTES * 8) / (record.mbps * 1e6) * 1000;
    return base + Math.min(20000, transferMs) * 0.6;
  }
  return base + 1200;                                                       // 没测过：比测过的好机器靠后
}

function relayCostOf(key) {
  const upAt = relayUpAt(key);
  if (upAt) return 1e6 + (upAt - Date.now());
  const record = relayHealth.get(key);
  if (!record) return 800;
  const fresh = record.okAt && Date.now() - record.okAt < RELAY_OK_TTL;
  const rtt = record.rtt == null ? 800 : record.rtt;
  return rtt + record.fails * 2000 - (fresh ? 200 : 0);
}
// 只用 IPv4：列表本身就是 IPv4，这里再兜一层，避免 IPv6 出口被站点风控直接 403
// 用 x.com 的 trace 验一台机器：TLS 到机器但 SNI 写 x.com（中转机按 SNI 转给 CF 边缘），
// 拿到的 ip= 就是 x.com 看到的出口。带冒号 = IPv6 出站 → 直接淘汰（推特会 403）
async function probePureRelay(item, ms = PURE_PROBE_TIMEOUT) {
  const started = Date.now();
  const addr = String((item && item.addr) || '');
  const colon = addr.lastIndexOf(':');
  if (colon <= 0) return null;
  const host = addr.slice(0, colon);
  const port = Number(addr.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  let socket = null;
  let tls = null;
  try {
    // 只用 x.com/cdn-cgi/trace 一条硬门槛：CONNECT 通 → TLS 握手 → trace 200 且 ip 是 IPv4
    // 这样「能上推」是证据，不是推测；IPv6 出站会被直接淘汰
    socket = connect({ hostname: host, port }, { secureTransport: 'starttls' });
    await withTimeout(socket.opened || Promise.resolve(), ms, 'TCP 握手');
    if (typeof socket.startTls !== 'function') { pureDebug.lastError = '运行时无 startTls'; return null; }
    await writeSocketTimed(socket, textEncoder.encode('CONNECT ' + PURE_TARGET_HOST + ':443 HTTP/1.1\r\nHost: ' + PURE_TARGET_HOST + ':443\r\n\r\n'), ms);
    const conn = await hsReadSome(socket, Math.max(900, Math.round(ms / 2)), 256);
    pureDebug.lastHead = (conn.text || '').slice(0, 60);
    if (!/^HTTP\/1\.[01] 200/.test(conn.text || '')) { pureDebug.httpFail += 1; return null; }
    tls = socket.startTls({ expectedServerHostname: PURE_TARGET_HOST });
    await withTimeout(tls.opened || Promise.resolve(), ms, 'TLS 握手');
    await writeSocketTimed(tls, textEncoder.encode('GET /cdn-cgi/trace HTTP/1.1\r\nHost: ' + PURE_TARGET_HOST + '\r\nUser-Agent: curl/8\r\nConnection: close\r\n\r\n'), ms);
    const trace = await hsReadSome(tls, Math.max(900, Math.round(ms - (Date.now() - started))), 1536);
    const text = trace.text || '';
    if (!/^HTTP\/1\.[01] 200/.test(text)) { pureDebug.tlsFail += 1; return null; }
    const ip = (/(?:^|\n)ip=([0-9a-fA-F:.]+)/.exec(text) || [])[1] || '';
    if (!ip) { pureDebug.tlsFail += 1; return null; }
    if (!isIPv4(ip)) { pureDebug.ipv6 += 1; return null; }   // IPv6 出站：x.com 直接 403
    const loc = ((/(?:^|\n)loc=([A-Za-z]{2})/.exec(text) || [])[1] || '').toUpperCase();
    pureDebug.ok += 1;
    return { ip, loc, city: '', reliable: true, ms: Date.now() - started };
  } catch (error) {
    pureDebug.lastError = (error && error.message) || String(error);
    return null;
  } finally {
    closeSocket(tls);
    closeSocket(socket);
  }
}
async function loadAltRelay(code) {
  const cc = String(code || '').toUpperCase();
  if (!cc) return [];
  const hit = relayAltCache.get(cc);
  if (hit && Date.now() - hit.at < RELAY_ALT_TTL) return hit.items;
  let items = [];
  let fetched = false;
  for (const url of RELAY_ALT_SOURCES(cc)) {
    try {
      const text = await fetchTextTimed(url, 2500);
      fetched = true;
      const seen = new Set();
      for (const line of String(text || '').split(/\r?\n/)) {
        const match = line.trim().match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})(?:#|$)/);
        if (!match) continue;
        const port = Number(match[2]);
        if (!port || port > 65535) continue;
        const key = match[1] + ':' + port;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ key, ip: match[1], port, cc });
      }
      break;
    } catch (error) {}
  }
  if (!fetched) items = [];
  items = items.slice(0, 20);
  relayAltCache.set(cc, { at: Date.now(), items });
  return items;
}

// 内置的「另一个中转池」：在线池里没有该地区时用它兜底（RELAY_FALLBACK 自带 ip:port:CC）
function fallbackRelays(code) {
  const seen = new Set();
  const out = [];
  for (const entry of RELAY_FALLBACK) {
    const parts = String(entry).split(':');
    if (parts.length < 3) continue;
    const port = Number(parts[1]);
    const cc = String(parts[2] || '').toUpperCase();
    if (!port) continue;
    if (code && cc !== code) continue;
    const key = parts[0] + ':' + port;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, ip: parts[0], port, cc });
  }
  return out;
}

function relayPool443() {
  const items = (relayListCache.items || []).filter((item) => item.port === 443 && /^\d{1,3}(\.\d{1,3}){3}$/.test(item.ip));
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = item.ip + ':' + item.port;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, ip: item.ip, port: item.port, cc: item.cc || '' });
  }
  return out;
}
// 两条一起抢：谁先拿到首字节谁上，另一条立刻关掉
async function raceRelays(items, payload, ms) {
  if (!items.length) return null;
  relayStats.raced += 1;
  const started = Date.now();
  const attempts = items.map((item) => pinnedConnect({ hostname: item.ip, port: item.port }, payload, ms)
    .then((socket) => { if (!socket) throw new Error('dead'); return { socket, item }; }));
  try {
    const winner = await Promise.any(attempts);
    noteRelayOk(winner.item.key, winner.socket.__rtt || Date.now() - started);
    attempts.forEach((pending) => pending.then((row) => {
      if (row.item.key !== winner.item.key) closeSocket(row.socket);
    }).catch(() => {}));
    return winner;
  } catch (error) {
    if (!isNotRelayFault(relayLastError)) for (const item of items) noteRelayFail(item.key);
    return null;
  }
}

// 连上指定中转，写完 payload 后等首字节：拿到才算活着（connect 本身是惰性的，判断不了死活）
async function pinnedConnect(pinned, payload, ms = RELAY_TRY_TIMEOUT) {
  const started = Date.now();
  let socket = null;
  try {
    socket = await connectWithTimeout(pinned, ms);
    await writeSocketTimed(socket, payload, ms);
    const reader = socket.readable.getReader();
    let first = null;
    try {
      const raced = await Promise.race([
        reader.read(),
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), ms)),
      ]);
      if (!raced.timeout && !raced.done && raced.value) first = toBytes(raced.value);
    } finally {
      try { reader.releaseLock(); } catch (error) {}
    }
    if (!first || !first.length) { relayLastError = '首字节超时'; closeSocket(socket); return null; }
    socket.__first = first;
    socket.__rtt = Date.now() - started;
    return socket;
  } catch (error) {
    relayLastError = String((error && error.message) || error);
    closeSocket(socket);
    return null;
  }
}

async function openTargetInner(address, port, payload, forceRelay = false, pinnedProxy = '', relayRegion = '', connMode = 'relay') {
  const mode = connMode === 'a' ? 'relay' : (connMode || 'relay');

  const tryDirect = async () => {
    const direct = await connectAttempts([{ options: { hostname: address, port }, timeout: 8000 }], payload);
    if (direct) return direct;
    if (isIPv4(address)) {
      return connectAttempts([{ options: { hostname: toNat64(address), port }, timeout: 6000 }], payload);
    }
    return null;
  };

  const tryRelayRegion = async (code) => {
    const slot = code || '*';
    let pool = relayPool443();
    if (code && !pool.some((item) => item.cc === code)) {
      // 主仓库没有这个地区 → 用第二个仓库补（按国家分目录，IPv4 优质档）
      const alt = await loadAltRelay(code);
      if (alt.length) pool = pool.concat(alt);
    }
    if (!pool.length) return null;
    kickRelayQuality(runtimeHost, 3);   // 顺手在后台补测几条出口带宽
    // v1.0.8：指定了地区就只能用本区的机器。旧版不够 2 条就退化成全池，
    // 于是「中转-日本」实际连到哈萨克斯坦——这就是地区对不上的根因
    const same = code ? pool.filter((item) => item.cc === code) : [];
    if (code && !same.length) { relayLastError = '该地区暂无可用中转'; return null; }
    const base = code ? same : pool;
    const queue = [];
    const push = (item) => { if (item && !queue.some((row) => row.key === item.key)) queue.push(item); };
    const stickyKey = relaySticky.get(slot);
    if (stickyKey && !isRelayDead(stickyKey)) push(pool.find((item) => item.key === stickyKey));
    // 5% 探索：故意抽一条没测过的，避免「降权 → 没样本 → 永远回不来」的死锁
    if (Math.random() < RELAY_EXPLORE) {
      const untested = pool.filter((item) => !relayHealth.has(item.key));
      if (untested.length) { relayStats.explore += 1; push(untested[Math.floor(Math.random() * untested.length)]); }
    }
    for (const item of base.slice().sort((a, b) => relayScoreOf(a.key) - relayScoreOf(b.key))) push(item);
    const deadline = Date.now() + 6000;   // 外层总超时 8 秒，这里给中转留 6 秒
    for (let index = 0; index < queue.length; index += RELAY_RACE) {
      if (Date.now() > deadline) break;
      const winner = await raceRelays(queue.slice(index, index + RELAY_RACE), payload, RELAY_TRY_TIMEOUT);
      if (winner) {
        relaySticky.set(slot, winner.item.key);
        return winner.socket;
      }
    }
    // 整池都不通：挑最快恢复的那条再试一次（只降权不排除）
    const leastBad = pool.slice().sort((a, b) => relayScoreOf(a.key) - relayScoreOf(b.key))[0];
    if (leastBad) {
      relayStats.leastBad += 1;
      const winner = await raceRelays([leastBad], payload, RELAY_TRY_TIMEOUT);
      if (winner) { relaySticky.set(slot, winner.item.key); return winner.socket; }
    }
    return null;
  };

  // 自动直连：只直连，不中转、不走池
  if (mode === 'direct') {
    if (await needsProxyip(address)) throw new Error('CF 站点无法直连');
    const direct = await tryDirect();
    if (direct) return direct;
    throw new Error('直连失败');
  }

  // 自动代理：全部走代理池
  if (mode === 'proxy') {
    // 优质代理：同地区并发抢几条，先到先用；全挂才回落免费池
    const pinned = parsePinnedProxy(pinnedProxy);
    if (pinned && !isPremiumDead(pinned.key)) {
      const connectOne = (addr) => (pinned.kind === 'socks5'
        ? connectViaSocks5Proxy(addr, address, port, payload, PREMIUM_TRY_TIMEOUT)
        : connectViaHttpProxy(addr, address, port, payload, PREMIUM_TRY_TIMEOUT));
      const cached = premiumGood.get(pinned.key);
      // 上次连通的那条排最前，但不单独连：它变慢时不能拖住整条链路
      const order = cached ? [cached].concat(pinned.addrs.filter((addr) => addr !== cached)) : pinned.addrs;
      const attempts = order.slice(0, PREMIUM_RACE).map((addr) => connectOne(addr).then((socket) => ({ socket, addr })));
      try {
        const winner = await Promise.any(attempts);
        premiumGood.set(pinned.key, winner.addr);
        notePremiumOk(pinned.key);
        attempts.forEach((pending) => pending.then((item) => {
          if (item.addr !== winner.addr) closeSocket(item.socket);
        }).catch(() => {}));
        return winner.socket;
      } catch (error) {
        markPremiumDead(pinned.key);
      }
    }
    return raceProxies(address, port, payload, 8);
  }

  if (!relayListCache.items.length) { try { await loadRelayList(); } catch (error) {} }
  // 自动中转：非 CF 站点直连，CF 站点走同区中转
  const targetIsCf = await needsProxyip(address);
  if (!targetIsCf) {
    const direct = await tryDirect();
    if (direct) return direct;
    throw new Error('直连失败');
  }
  if (relayRegion === 'PURE') {
    // 优质稳定中转：候选是中转机（出口就是机器自己的 IPv4）。不钉 IP，运行时抢，赢家记住，死了冷却换下一批
    const cached = pureAddrs();
    let order = cached.map((addr) => {
      const hit = (pureCache.list || []).find((item) => item.addr === addr) || {};
      const [host, portText] = addr.split(':');
      return { key: addr, ip: host, port: Number(portText) || 443, cc: hit.egressLoc || '' };
    });
    if (!order.length) {
      order = pureShuffle(pureCandidatePool()).slice(0, PURE_RACE * 3);
      pureDebug.pool = pureCandidatePool().length;
    }
    const rounds = Math.min(3, Math.max(1, Math.ceil(order.length / PURE_RACE)));
    for (let round = 0; round < rounds; round += 1) {
      const batch = order.splice(0, PURE_RACE);
      if (!batch.length) break;
      const winner = await raceRelays(batch, payload, Math.max(6500, PREMIUM_TRY_TIMEOUT));
      if (winner) {
        pureOk.set(winner.item.key, Date.now());
        pureDead.delete(winner.item.key);
        return winner.socket;
      }
      for (const item of batch) pureDead.set(item.key, Date.now());
    }
    kickPureProbe();
    throw new Error('优质稳定中转暂无可用出口');
  }
  if (relayRegion) {
    const matched = await tryRelayRegion(relayRegion);
    if (matched) return matched;
    throw new Error('该地区暂无可用中转');   // 宁可报错也不拿别的地区顶替（节点名写着哪个区就得是哪个区）
  }
  const anyRelay = await tryRelayRegion('');
  if (anyRelay) return anyRelay;
  for (const proxyip of PROXYIPS) {
    const parsed = parseProxyip(proxyip);
    if (!parsed) continue;
    let socket = null;
    try {
      socket = await connectWithTimeout(parsed, 1500);
      await writeSocketTimed(socket, payload, 3000);
      return socket;
    } catch (error) {
      closeSocket(socket);
    }
  }
  throw new Error('中转不可用');
}

function detectProtocol(bytes) {
  if (!bytes.length) return '';
  if (bytes[0] === 0x00) {
    if (bytes.length < 17) return '';
    return formatUUID(bytes.subarray(1, 17)) === userID ? 'vless' : 'unknown';
  }
  // Trojan：56 字节 hex(SHA224(口令))，可能还没收全
  const slice = bytes.subarray(0, Math.min(56, bytes.length));
  let prefix = '';
  for (let i = 0; i < slice.length; i += 1) prefix += String.fromCharCode(slice[i]);
  if (slice.length < 56) return trojanHash.startsWith(prefix) ? '' : 'unknown';
  return prefix === trojanHash ? 'trojan' : 'unknown';
}

function connectWithTimeout(options, ms = 15000) {
  return Promise.race([
    connect(options),
    new Promise((resolve, reject) => setTimeout(() => reject(new Error('连接超时')), ms)),
  ]);
}

// 兼容不同兼容日期：message 事件可能给 ArrayBuffer，也可能给 Blob
async function readSocketData(data) {
  if (data == null) return new Uint8Array(0);
  if (typeof data === 'string') return textEncoder.encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data.arrayBuffer === 'function') return new Uint8Array(await data.arrayBuffer());
  return new Uint8Array(0);
}

async function handleProxyWebSocket(request, wsQuery = null) {
  let forceRelay = false;
  let pinnedProxy = '';
  let relayRegion = '';
  let connMode = 'c';
  try {
    // wsQuery：旧内核把查询串编码进路径时，由路由层解码后传进来的查询串
    const params = wsQuery !== null ? new URLSearchParams(wsQuery) : new URL(request.url).searchParams;
    forceRelay = params.get('via') === '1';
    const rawIp = params.get('ip') || '';
    const rawPort = params.get('port') || '';
    pinnedProxy = params.get('px') || (rawIp && rawPort ? rawIp + ':' + rawPort : '');
    relayRegion = (params.get('rg') || '').toUpperCase();
    connMode = (params.get('mode') || 'c').toLowerCase();
  } catch (error) {}
  const wsPair = new WebSocketPair();
  const [clientWS, serverWS] = Object.values(wsPair);

  serverWS.accept();
  // 新兼容日期下 WebSocket 消息默认是 Blob，这里强制成 ArrayBuffer
  try { serverWS.binaryType = 'arraybuffer'; } catch (error) {}

  const earlyDataHeader = request.headers.get('sec-websocket-protocol') || '';

  let session = null;
  let pending = new Uint8Array(0);
  let closed = false;
  let queue = Promise.resolve();

  const fail = (error) => {
    if (!isNormalClose(error)) console.error('WebSocket 错误:', error);
    closed = true;
    if (session) session.close();
    try {
      if (serverWS.readyState === WS_READY_STATE_OPEN) serverWS.close(1011, '内部错误');
    } catch (closeError) {}
  };

  const consume = async (data) => {
    if (closed) return;
    const bytes = await readSocketData(data);
    if (closed || !bytes.length) return;

    if (session) return session.feed(bytes);

    pending = concatBytes(pending, bytes);
    const protocol = detectProtocol(pending);
    if (!protocol) return;

    const buffered = pending;
    pending = new Uint8Array(0);
    if (protocol === 'unknown') {
      closed = true;
      try { serverWS.close(1002, '未知协议'); } catch (error) {}
      return;
    }
    session = protocol === 'trojan' ? createTrojanSession(serverWS, forceRelay, pinnedProxy, relayRegion, connMode) : createVlessSession(serverWS, forceRelay, pinnedProxy, relayRegion, connMode);
    return session.feed(buffered);
  };

  // 串行处理，保证「头部 → 数据」的顺序
  const enqueue = (data) => {
    queue = queue.then(() => consume(data)).catch(fail);
  };

  serverWS.addEventListener('message', (event) => enqueue(event.data));
  serverWS.addEventListener('close', () => {
    closed = true;
    if (session) session.close();
  });
  serverWS.addEventListener('error', () => {
    closed = true;
    if (session) session.close();
  });

  if (earlyDataHeader) {
    try {
      const decoded = atob(earlyDataHeader.replace(/-/g, '+').replace(/_/g, '/'));
      enqueue(Uint8Array.from(decoded, (char) => char.charCodeAt(0)));
    } catch (error) {}
  }

  return new Response(null, {
    status: 101,
    webSocket: clientWS,
  });
}

// XHTTP packet-up：GET /<密码>/xhttp/<sessionId> 是下载长连接（响应体流式返回），
// POST /<密码>/xhttp/<sessionId>/<seq> 上传一个个小包，响应 200 表示入队。
// Workers 要等整个请求体收完才会进入 fetch，所以 stream-one/stream-up 在 CF 上用不了；
// Mihomo 的 packet-up 模式正好是「GET 下载 + 多个小 POST 上传」，这里按 Xray 的语义实现。
const XHTTP_SESSION_TTL = 60 * 1000;
const XHTTP_SESSION_MAX_AGE = 30 * 60 * 1000;
const XHTTP_MAX_SESSIONS = 128;
const XHTTP_MAX_QUEUE_BYTES = 8 * 1024 * 1024;
const xhttpSessions = new Map();

function xhttpSessionIdOf(value) {
  const id = String(value || '');
  return /^[A-Za-z0-9._~-]{1,128}$/.test(id) ? id : '';
}

function xhttpPruneSessions(now = Date.now()) {
  for (const item of Array.from(xhttpSessions.values())) {
    if ((!item.bound && now - item.lastAt > XHTTP_SESSION_TTL) || now - item.createdAt > XHTTP_SESSION_MAX_AGE) {
      item.close();
    }
  }
  if (xhttpSessions.size > XHTTP_MAX_SESSIONS) {
    const ordered = Array.from(xhttpSessions.values()).sort((a, b) => a.lastAt - b.lastAt);
    while (xhttpSessions.size > XHTTP_MAX_SESSIONS && ordered.length) {
      const victim = ordered.shift();
      if (victim && xhttpSessions.get(victim.id) === victim) victim.close();
    }
  }
}

function xhttpSessionOf(id) {
  const existing = xhttpSessions.get(id);
  if (existing) return existing;
  const item = {
    id,
    createdAt: Date.now(),
    lastAt: Date.now(),
    bound: false,
    closed: false,
    nextSeq: 0,
    packets: new Map(),
    bytes: 0,
    waiter: null,
    adapter: null,
    vless: null,
    wake() {
      if (this.waiter) {
        const resolve = this.waiter;
        this.waiter = null;
        resolve();
      }
    },
    close() {
      if (this.closed) return;
      this.closed = true;
      this.packets.clear();
      this.bytes = 0;
      if (xhttpSessions.get(this.id) === this) xhttpSessions.delete(this.id);
      this.wake();
      const adapter = this.adapter;
      const vless = this.vless;
      this.adapter = null;
      this.vless = null;
      if (adapter) { try { adapter.close(1000, ''); } catch (error) {} }
      if (vless) { try { vless.close(); } catch (error) {} }
    },
    push(seq, payload) {
      if (this.closed || seq < this.nextSeq || this.packets.has(seq)) return;
      this.packets.set(seq, payload);
      this.bytes += payload.byteLength || 0;
      this.lastAt = Date.now();
      this.wake();
    },
    async nextChunk() {
      while (!this.closed) {
        const payload = this.packets.get(this.nextSeq);
        if (payload) {
          this.packets.delete(this.nextSeq);
          this.bytes -= payload.byteLength || 0;
          this.nextSeq += 1;
          return payload;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return null;
    },
  };
  xhttpSessions.set(id, item);
  return item;
}

function handleXhttpDownload(request, sessionId, ctx = null) {
  xhttpPruneSessions();
  const item = xhttpSessionOf(sessionId);
  if (item.bound) {
    return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
  }
  item.bound = true;
  item.lastAt = Date.now();
  const stream = new TransformStream();
  const writer = stream.writable.getWriter();
  let closed = false;
  const adapter = {
    readyState: WS_READY_STATE_OPEN,
    async send(data) {
      if (closed) return;
      const bytes = toBytes(data);
      if (!bytes.length) return;
      try {
        await writer.write(bytes);
      } catch (error) {
        closed = true;
        adapter.readyState = 3;
        item.close();
      }
    },
    close(code, reason) {
      if (closed) return;
      closed = true;
      adapter.readyState = 3;
      try { writer.close(); } catch (error) {}
      item.close();
    },
  };
  item.adapter = adapter;
  const vless = createVlessSession(adapter, false, '', '', 'relay');
  item.vless = vless;
  const pump = (async () => {
    try {
      while (!item.closed) {
        const payload = await item.nextChunk();
        if (!payload || item.closed) break;
        await vless.feed(payload);
      }
    } catch (error) {
      console.error('xhttp 下载流失败:', error && error.message);
      try { adapter.close(1011, '数据转发失败'); } catch (closeError) {}
    }
  })();
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(pump.catch(() => {}));
  return new Response(stream.readable, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    },
  });
}

async function handleXhttpUpload(request, sessionId, seq) {
  let payload;
  try {
    payload = new Uint8Array(await request.arrayBuffer());
  } catch (error) {
    return new Response('Bad Request', { status: 400, headers: { 'cache-control': 'no-store' } });
  }
  if (payload.byteLength > 2 * 1024 * 1024) {
    return new Response('Payload Too Large', { status: 413, headers: { 'cache-control': 'no-store' } });
  }
  xhttpPruneSessions();
  const item = xhttpSessionOf(sessionId);
  const deadline = Date.now() + 15000;
  while (!item.closed && item.bytes > XHTTP_MAX_QUEUE_BYTES && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (item.closed) {
    return new Response('Gone', { status: 410, headers: { 'cache-control': 'no-store' } });
  }
  if (payload.byteLength) item.push(seq, payload);
  return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } });
}

function handleXhttpRequest(request, ctx = null) {
  const url = new URL(request.url);
  const prefix = '/' + PASSWORD + '/xhttp/';
  const parts = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length).split('/').filter(Boolean) : [];
  const method = request.method.toUpperCase();
  if (method === 'GET') {
    if (parts.length !== 1) return new Response('Bad Request', { status: 400, headers: { 'cache-control': 'no-store' } });
    const sessionId = xhttpSessionIdOf(parts[0]);
    if (!sessionId) return new Response('Bad Request', { status: 400, headers: { 'cache-control': 'no-store' } });
    return handleXhttpDownload(request, sessionId, ctx);
  }
  if (method === 'POST') {
    if (parts.length !== 2) return new Response('Bad Request', { status: 400, headers: { 'cache-control': 'no-store' } });
    const sessionId = xhttpSessionIdOf(parts[0]);
    if (!sessionId || !/^\d{1,16}$/.test(parts[1])) {
      return new Response('Bad Request', { status: 400, headers: { 'cache-control': 'no-store' } });
    }
    const seq = Number(parts[1]);
    if (!Number.isSafeInteger(seq)) return new Response('Bad Request', { status: 400, headers: { 'cache-control': 'no-store' } });
    return handleXhttpUpload(request, sessionId, seq);
  }
  return new Response('Method Not Allowed', { status: 405, headers: { 'cache-control': 'no-store' } });
}

function createVlessSession(serverWS, forceRelay = false, pinnedProxy = '', relayRegion = '', connMode = 'c') {
  let remoteSocket = null;
  let vlessResponseHeader = null;
  let firstUserData = true;
  // 延迟检测模式：同一条隧道里可能连发多次请求，持续应答 204
  let healthMode = false;
  let healthTimer = null;
  const armHealthClose = () => {
    if (healthTimer) clearTimeout(healthTimer);
    healthTimer = setTimeout(() => {
      try { if (serverWS.readyState === WS_READY_STATE_OPEN) serverWS.close(1000, '延迟检测完成'); } catch (error) {}
    }, 3000);
  };
  let udpStreamWrite = null;
  let isDns = false;
  let targetAddress = '';
  let targetPort = 0;
  let awaitingFirstData = false;
  let pipeEpoch = 0;

  // 写远端；如果直连被 CF 拒绝（x.com 这类 CF 托管站点），马上换 proxyip 重来
  async function writeRemote(bytes) {
    if (!remoteSocket) return false;
    const writer = remoteSocket.writable.getWriter();
    try {
      statsAddUp(bytes.byteLength || bytes.length || 0);
      await withTimeout(writer.write(bytes), 8000, '数据转发');
      writer.releaseLock();
      return true;
    } catch (error) {
      try { writer.releaseLock(); } catch (lockError) {}
      closeSocket(remoteSocket);
      remoteSocket = null;
      markCloudflareHost(targetAddress);
      try {
        const socket = await openTarget(targetAddress, targetPort, bytes, forceRelay, pinnedProxy, relayRegion, connMode);
        remoteSocket = socket;
        const epoch = ++pipeEpoch;
        pipeRemoteToWebSocket(socket, serverWS, vlessResponseHeader, retry, () => epoch === pipeEpoch);
        return true;
      } catch (retryError) {
        console.error('proxyip 重试失败:', retryError);
        return false;
      }
    }
  }

  async function feed(chunk) {
    if (healthMode) {
      if (serverWS.readyState === WS_READY_STATE_OPEN) serverWS.send(concatBytes(vlessResponseHeader, HEALTH_CHECK_RESPONSE).buffer);
      armHealthClose();
      return;
    }

    if (isDns && udpStreamWrite) {
      return udpStreamWrite(chunk);
    }

    // 头部里没带数据时先不连，等真正的首包（TLS ClientHello）到了再连，
    // 这样 x.com 这类 CF 托管站点可以直接落到 proxyip 上，不会先连 CF 的 IP 再被掐断
    if (awaitingFirstData) {
      awaitingFirstData = false;
      // Clash 的延迟检测就地应答，别去连上游，否则测出来的延迟虚高
      if (isHealthCheckRequest(chunk)) { noteHealthCheck(chunk);
        healthMode = true;
        if (serverWS.readyState === WS_READY_STATE_OPEN) serverWS.send(concatBytes(vlessResponseHeader, HEALTH_CHECK_RESPONSE).buffer);
        armHealthClose();
        return;
      }
      try {
        const socket = await openTarget(targetAddress, targetPort, chunk, forceRelay, pinnedProxy, relayRegion, connMode);
        remoteSocket = socket;
        const epoch = ++pipeEpoch;
        pipeRemoteToWebSocket(socket, serverWS, vlessResponseHeader, null, () => epoch === pipeEpoch);
      } catch (error) {
        console.error('连接失败:', error && error.message);
        try { serverWS.close(1011, '连接失败'); } catch (closeError) {}
      }
      return;
    }

    if (remoteSocket) {
      if (firstUserData) {
        firstUserData = false;
        if (isHealthCheckRequest(chunk)) { noteHealthCheck(chunk);
          closeSocket(remoteSocket);
          remoteSocket = null;
          healthMode = true;
          if (serverWS.readyState === WS_READY_STATE_OPEN) serverWS.send(concatBytes(vlessResponseHeader, HEALTH_CHECK_RESPONSE).buffer);
          armHealthClose();
          return;
        }
      }
      if (!(await writeRemote(chunk))) throw new Error('数据转发失败');
      return;
    }

    const result = parse\u0076\u006c\u0065\u0073\u0073Header(chunk, userID);
    if (result.hasError) {
      throw new Error(result.message);
    }

    vlessResponseHeader = new Uint8Array([result.\u0076\u006c\u0065\u0073\u0073Version[0], 0]);
    const rawClientData = chunk.slice(result.rawDataIndex);
    targetAddress = result.addressRemote;
    targetPort = result.portRemote;

    if (!result.isUDP && isHealthCheckRequest(rawClientData)) { noteHealthCheck(rawClientData);
      healthMode = true;
      if (serverWS.readyState === WS_READY_STATE_OPEN) serverWS.send(concatBytes(vlessResponseHeader, HEALTH_CHECK_RESPONSE).buffer);
      armHealthClose();
      return;
    }

    if (result.isUDP) {
      if (result.portRemote === 53) {
        isDns = true;
        const { write } = await handleUDPOutBound(serverWS, vlessResponseHeader);
        udpStreamWrite = write;
        udpStreamWrite(rawClientData);
        return;
      } else {
        throw new Error('UDP代理仅支持DNS(端口53)');
      }
    }

    async function connectAndWrite(address, port) {
      // 直连 → NAT64 → proxyip（x.com / twitter.com 这类 CF 托管站点只能走 proxyip）
      const tcpSocket = await openTarget(address, port, rawClientData, forceRelay, pinnedProxy, relayRegion, connMode);
      remoteSocket = tcpSocket;
      return tcpSocket;
    }

    function convertToNAT64IPv6(ipv4Address) {
      const parts = ipv4Address.split('.');
      if (parts.length !== 4) {
        throw new Error('无效的IPv4地址');
      }

      const hex = parts.map(part => {
        const num = parseInt(part, 10);
        if (num < 0 || num > 255) {
          throw new Error('无效的IPv4地址段');
        }
        return num.toString(16).padStart(2, '0');
      });
      const prefixes = ['2001:67c:2960:6464::'];
      const chosenPrefix = prefixes[Math.floor(Math.random() * prefixes.length)];
      return `[${chosenPrefix}${hex[0]}${hex[1]}:${hex[2]}${hex[3]}]`;
    }

    async function getIPv6ProxyAddress(domain) {
      try {
        const dnsQuery = await fetch(`https://1.1.1.1/dns-query?name=${domain}&type=A`, {
          headers: {
            'Accept': 'application/dns-json'
          }
        });

        const dnsResult = await dnsQuery.json();
        if (dnsResult.Answer && dnsResult.Answer.length > 0) {
          const aRecord = dnsResult.Answer.find(record => record.type === 1);
          if (aRecord) {
            const ipv4Address = aRecord.data;
            return convertToNAT64IPv6(ipv4Address);
          }
        }
        throw new Error('无法解析域名的IPv4地址');
      } catch (err) {
        throw new Error(`DNS解析失败: ${err.message}`);
      }
    }

    // 直连被拒（CF 托管站点）时的兜底：交给 proxyip 中转
    async function retry() {
      markCloudflareHost(result.addressRemote);
      // 固定中转（现在通常为空）→ 公共代理池，逐个兜底
      for (const proxyip of PROXYIPS) {
        const parsed = parseProxyip(proxyip);
        if (!parsed) continue;
        let socket = null;
        try {
          socket = await connectWithTimeout(parsed, 1500);
          remoteSocket = socket;
          const epoch = ++pipeEpoch;
          pipeRemoteToWebSocket(socket, serverWS, vlessResponseHeader, null, () => epoch === pipeEpoch);
          return;
        } catch (proxyError) {
          closeSocket(socket);
        }
      }
      if (rawClientData && rawClientData.length) {
        try {
          const poolSocket = await raceProxies(result.addressRemote, result.portRemote, rawClientData, 8);
          remoteSocket = poolSocket;
          const poolEpoch = ++pipeEpoch;
          pipeRemoteToWebSocket(poolSocket, serverWS, vlessResponseHeader, null, () => poolEpoch === pipeEpoch);
          return;
        } catch (poolError) {
          console.error('代理池重连失败:', poolError && poolError.message);
        }
      }
      try { serverWS.close(1011, '连接失败'); } catch (error) {}
    }

    if (!rawClientData.length) {
      awaitingFirstData = true;
      return;
    }

    try {
      const tcpSocket = await connectAndWrite(result.addressRemote, result.portRemote);
      const epoch = ++pipeEpoch;
      pipeRemoteToWebSocket(tcpSocket, serverWS, vlessResponseHeader, retry, () => epoch === pipeEpoch);
    } catch (err) {
      console.error('连接失败:', err);
      serverWS.close(1011, '连接失败');
    }
  }

  return {
    feed,
    close() {
      closeSocket(remoteSocket);
    }
  };
}

/* ------------------------------------------------------------------
 * Trojan：56 字节口令 + CRLF + CMD + ATYP + ADDR + PORT + CRLF + 数据
 * ------------------------------------------------------------------ */

async function pipeRemoteRaw(remoteSocket, ws) {
  const seededRaw = remoteSocket.__first;
  if (seededRaw) { delete remoteSocket.__first; try { ws.send(seededRaw); statsAddDown(seededRaw.byteLength); } catch (error) {} }
  const reader = remoteSocket.readable.getReader();
  // 空闲看门狗：上游连续 15 秒不吐数据就主动关连接，避免客户端无限挂起
  let idleTimer = null;
  let idleHit = false;
  const bump = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleHit = true;
      try { if (ws.readyState === WS_READY_STATE_OPEN) ws.close(1011, '上游 15s 无数据'); } catch (error) {}
      closeSocket(remoteSocket);
    }, 15000);
  };
  bump();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (ws.readyState !== WS_READY_STATE_OPEN) break;
      const chunk = toBytes(value);
      if (chunk.length) { statsAddDown(chunk.length); ws.send(chunk); bump(); }
    }
    if (ws.readyState === WS_READY_STATE_OPEN) ws.close(1000, '正常关闭');
  } catch (error) {
    const detail = String((error && (error.message || error.code)) || error || '未知').replace(/\s+/g, ' ').slice(0, 80);
    if (!isNormalClose(error)) console.error('Trojan 转发错误:', error);
    closeSocket(remoteSocket);
    try { if (ws.readyState === WS_READY_STATE_OPEN) ws.close(1011, '上游中断: ' + detail); } catch (error2) {}
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleHit) { try { reader.cancel(); } catch (error) {} }
    try { reader.releaseLock(); } catch (error) {}
    statsKick();
  }
}

function createTrojanSession(serverWS, forceRelay = false, pinnedProxy = '', relayRegion = '', connMode = 'c') {
  let remote = null;
  let buffered = new Uint8Array(0);
  let shut = false;
  let awaiting = null;
  // 延迟检测模式：Mihomo/FlClash 会在同一条隧道里发第二次请求，
  // 持续就地应答 204 并滚动延长关闭时间，避免它读到 closed pipe
  let healthMode = false;
  let healthTimer = null;
  const armHealthClose = () => {
    if (healthTimer) clearTimeout(healthTimer);
    healthTimer = setTimeout(() => {
      try { if (serverWS.readyState === WS_READY_STATE_OPEN) serverWS.close(1000, '延迟检测完成'); } catch (error) {}
    }, 3000);
  };

  function shutdown(reason) {
    if (shut) return;
    shut = true;
    closeSocket(remote);
    try {
      if (serverWS.readyState === WS_READY_STATE_OPEN) serverWS.close(1011, reason);
    } catch (error) {}
  }

  async function feed(chunk) {
    if (healthMode) {
      if (serverWS.readyState === WS_READY_STATE_OPEN) serverWS.send(HEALTH_CHECK_RESPONSE);
      armHealthClose();
      return;
    }
    if (remote) {
      const writer = remote.writable.getWriter();
      statsAddUp(chunk.length);
      await withTimeout(writer.write(chunk), 8000, '数据转发');
      writer.releaseLock();
      return;
    }

    // 口令帧里没有数据时，等首个真实数据包再连（便于落到 proxyip）
    if (awaiting) {
      const target = awaiting;
      awaiting = null;
      if (isHealthCheckRequest(chunk)) { noteHealthCheck(chunk);
        healthMode = true;
        if (serverWS.readyState === WS_READY_STATE_OPEN) serverWS.send(HEALTH_CHECK_RESPONSE);
        armHealthClose();
        return;
      }
      try {
        remote = await openTarget(target.address, target.port, chunk, forceRelay, pinnedProxy, relayRegion, connMode);
      } catch (error) {
        shutdown('连接失败');
        return;
      }
      pipeRemoteRaw(remote, serverWS);
      return;
    }

    buffered = concatBytes(buffered, chunk);
    if (buffered.length < 58) return;
    const bytes = buffered;
    if (bytes[56] !== 0x0d || bytes[57] !== 0x0a) return shutdown('Trojan 口令格式错误');

    let offset = 58;
    const command = bytes[offset++];
    if (command !== 0x01) return shutdown('Trojan 暂只支持 CONNECT');
    const addressType = bytes[offset++];
    let address = '';
    if (addressType === 0x01) {
      if (bytes.length < offset + 6 + 2) return;
      address = Array.from(bytes.subarray(offset, offset + 4)).join('.');
      offset += 4;
    } else if (addressType === 0x03) {
      if (bytes.length < offset + 1) return;
      const length = bytes[offset];
      if (bytes.length < offset + 3 + length + 2) return;
      address = new TextDecoder().decode(bytes.subarray(offset + 1, offset + 1 + length));
      offset += 1 + length;
    } else if (addressType === 0x04) {
      if (bytes.length < offset + 18 + 2) return;
      const parts = [];
      for (let i = 0; i < 8; i += 1) parts.push(((bytes[offset + i * 2] << 8) | bytes[offset + i * 2 + 1]).toString(16));
      address = parts.join(':');
      offset += 16;
    } else {
      return shutdown('Trojan 地址类型不支持');
    }

    const port = (bytes[offset] << 8) | bytes[offset + 1];
    offset += 2;
    if (bytes[offset] !== 0x0d || bytes[offset + 1] !== 0x0a) return shutdown('Trojan 请求格式错误');
    offset += 2;

    const payload = bytes.slice(offset);
    buffered = new Uint8Array(0);
    if (!payload.length) {
      awaiting = { address, port };
      return;
    }
    if (isHealthCheckRequest(payload)) { noteHealthCheck(payload);
      healthMode = true;
      if (serverWS.readyState === WS_READY_STATE_OPEN) serverWS.send(HEALTH_CHECK_RESPONSE);
      armHealthClose();
      return;
    }
    try {
      remote = await openTarget(address, port, payload, forceRelay, pinnedProxy, relayRegion, connMode);
    } catch (error) {
      shutdown('连接失败');
      return;
    }
    pipeRemoteRaw(remote, serverWS);
  }

  return {
    feed,
    close() {
      closeSocket(remote);
    },
  };
}

function parse\u0076\u006c\u0065\u0073\u0073Header(buffer, userID) {
  // WS 消息可能是 ArrayBuffer，也可能是视图，统一成字节视图再解析
  const bytes = ArrayBuffer.isView(buffer)
    ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    : new Uint8Array(buffer);
  if (bytes.length < 24) {
    return { hasError: true, message: '无效的头部长度' };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = bytes.slice(0, 1);

  const uuid = formatUUID(bytes.slice(1, 17));
  if (uuid !== userID) {
    return { hasError: true, message: '无效的用户' };
  }
  
  const optionsLength = view.getUint8(17);
  const command = view.getUint8(18 + optionsLength);

  let isUDP = false;
  if (command === 1) {

  } else if (command === 2) {

    isUDP = true;
  } else {
    return { hasError: true, message: '不支持的命令，仅支持TCP(01)和UDP(02)' };
  }
  
  let offset = 19 + optionsLength;
  const port = view.getUint16(offset);
  offset += 2;
  
  const addressType = view.getUint8(offset++);
  let address = '';
  
  switch (addressType) {
    case 1: // IPv4
      address = Array.from(bytes.slice(offset, offset + 4)).join('.');
      offset += 4;
      break;
      
    case 2: // 域名
      const domainLength = view.getUint8(offset++);
      address = new TextDecoder().decode(bytes.slice(offset, offset + domainLength));
      offset += domainLength;
      break;
      
    case 3: // IPv6
      const ipv6 = [];
      for (let i = 0; i < 8; i++) {
        ipv6.push(view.getUint16(offset).toString(16).padStart(4, '0'));
        offset += 2;
      }
      address = ipv6.join(':').replace(/(^|:)0+(\w)/g, '$1$2');
      break;
      
    default:
      return { hasError: true, message: '不支持的地址类型' };
  }
  
  return {
    hasError: false,
    addressRemote: address,
    portRemote: port,
    rawDataIndex: offset,
    \u0076\u006c\u0065\u0073\u0073Version: version,
    isUDP
  };
}

async function pipeRemoteToWebSocket(remoteSocket, ws, vlessHeader, retry = null, isCurrent = null) {
  const seededTls = remoteSocket.__first;
      if (seededTls) { delete remoteSocket.__first; try { await ws.send(concatBytes(vlessHeader, seededTls).buffer); statsAddDown(seededTls.byteLength); } catch (error) {} }
  let headerSent = Boolean(seededTls);
  let hasIncomingData = false;
  const stale = () => (typeof isCurrent === 'function' ? !isCurrent() : false);
  const reader = remoteSocket.readable.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      hasIncomingData = true;
      if (ws.readyState !== WS_READY_STATE_OPEN) break;
      const chunk = toBytes(value);
      if (!chunk.length) continue;
      statsAddDown(chunk.length);
      if (!headerSent) {
        await ws.send(concatBytes(vlessHeader, chunk).buffer);
        headerSent = true;
      } else {
        await ws.send(chunk);
      }
    }
    if (stale()) return;
    if (!hasIncomingData && retry) {
      retry();
      return;
    }
    if (ws.readyState === WS_READY_STATE_OPEN) ws.close(1000, '正常关闭');
  } catch (error) {
    if (stale()) return;
    if (!isNormalClose(error)) console.error('数据转发错误:', error);
    closeSocket(remoteSocket);
    if (ws.readyState === WS_READY_STATE_OPEN) ws.close(1011, '数据传输错误');
  } finally {
    try { reader.releaseLock(); } catch (error) {}
    statsKick();
  }
}

function closeSocket(socket) {
  if (socket) {
    try {
      socket.close();
    } catch (e) {
    }
  }
}

function formatUUID(bytes) {
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

function handleUDPOutBound(webSocket, vlessResponseHeader) {
  let headerSent = false;
  let chain = Promise.resolve();

  async function sendDns(packet) {
    const resp = await fetch('https://1.1.1.1/dns-query', {
      method: 'POST',
      headers: { 'content-type': 'application/dns-message' },
      body: packet,
    });
    const dnsQueryResult = await resp.arrayBuffer();
    const udpSize = dnsQueryResult.byteLength;
    const udpSizeBuffer = new Uint8Array([(udpSize >> 8) & 0xff, udpSize & 0xff]);
    if (webSocket.readyState !== WS_READY_STATE_OPEN) return;
    if (headerSent) {
      webSocket.send(concatBytes(udpSizeBuffer, new Uint8Array(dnsQueryResult)).buffer);
    } else {
      webSocket.send(concatBytes(vlessResponseHeader, udpSizeBuffer, new Uint8Array(dnsQueryResult)).buffer);
      headerSent = true;
    }
  }

  return {
    write(chunk) {
      chain = chain.then(async () => {
        const bytes = toBytes(chunk);
        for (let index = 0; index + 2 <= bytes.length;) {
          const length = (bytes[index] << 8) | bytes[index + 1];
          const start = index + 2;
          const end = start + length;
          if (end > bytes.length) break;
          index = end;
          await sendDns(bytes.slice(start, end));
        }
      }).catch((error) => {
        console.error('DNS UDP处理错误:', error);
      });
    },
  };
}


/* ==========================================================================
 * 节点数据：抓取 → 解析 → 评分 → 按地区挑选
 * ========================================================================== */

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function clampNumber(value, min, max) {
  const number = Number(String(value == null ? '' : value).replace(/[^\d.\-]/g, ''));
  if (!Number.isFinite(number)) return 0;
  return clamp(number, min, max);
}

function normalizeHost(value) {
  const host = String(value == null ? '' : value)
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .replace(/^\[|\]$/g, '');
  if (!host || host.length > 60) return '';
  if (!/^[0-9a-zA-Z.\-:]+$/.test(host)) return '';
  if (!/[0-9a-zA-Z]/.test(host)) return '';
  return host;
}

function normalizeCountry(value) {
  const text = String(value == null ? '' : value).trim().toUpperCase();
  return /^[A-Z]{2}$/.test(text) ? text : 'ZZ';
}

function normalizeCity(value) {
  return String(value == null ? '' : value).trim().toUpperCase().slice(0, 8);
}

// 带宽 + 延迟 的综合评分（0 ~ 100）
function scoreOf(speed, latency) {
  const bandwidth = Math.sqrt(clamp(speed, 0, SPEED_BENCH) / SPEED_BENCH);
  const delay = 1 - clamp((latency - LATENCY_FLOOR) / (LATENCY_CEIL - LATENCY_FLOOR), 0, 1);
  return Math.round((bandwidth * 50 + delay * 50) * 10) / 10;
}

function makeEntry(source) {
  const ip = normalizeHost(source.ip);
  const port = Number(source.port);
  if (!ip || !Number.isInteger(port) || port < 1 || port > 65535) return null;

  const speed = clampNumber(source.speed, 0, 100000);
  const tlsLatency = clampNumber(source.tls, 0, 100000);
  const tcpLatency = clampNumber(source.tcp, 0, 100000);
  const latency = tlsLatency || tcpLatency || LATENCY_CEIL;

  return {
    ip,
    port,
    speed,
    latency,
    tcpLatency,
    country: normalizeCountry(source.country),
    city: normalizeCity(source.city),
    tls: TLS_PORTS.has(port),
    score: scoreOf(speed, latency),
  };
}

const CSV_COLUMNS = {
  ip: /^(ip|地址|主机|host|server|node)$/i,
  port: /端口|port/i,
  speed: /速度|带宽|speed|mbps|rate/i,
  country: /归属国|国家|地区|country|region|geo/i,
  city: /机房|城市|city|datacenter|location/i,
  tcp: /tcp/i,
  tls: /tls|ssl|handshake|握手/i,
};

function splitCsvLine(line) {
  const cells = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      cells.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current.trim());
  return cells;
}

function csvColumnIndexes(cells) {
  const map = {};
  cells.forEach((cell, index) => {
    const name = String(cell || '').trim();
    if (!name) return;
    for (const key of Object.keys(CSV_COLUMNS)) {
      if (map[key] === undefined && CSV_COLUMNS[key].test(name)) map[key] = index;
    }
  });
  return map;
}

function looksLikeCsvHeader(cells) {
  if (cells.length < 3) return false;
  return cells.some((cell) => CSV_COLUMNS.port.test(cell) || CSV_COLUMNS.speed.test(cell));
}

// result.csv：IP,cf-meta-ip,端口,速度(Mbps),CF归属国,机房,TCP延迟(ms),TLS延迟(ms)
function parseCsvRows(lines) {
  const entries = [];
  let indexes = { ip: 0, port: 2, speed: 3, country: 4, city: 5, tcp: 6, tls: 7 };
  let start = 0;

  if (lines.length) {
    const headerCells = splitCsvLine(lines[0]);
    if (looksLikeCsvHeader(headerCells)) {
      indexes = csvColumnIndexes(headerCells);
      if (indexes.ip === undefined) indexes.ip = 0;
      if (indexes.port === undefined) return entries;
      start = 1;
    }
  }

  for (let index = start; index < lines.length; index += 1) {
    const cells = splitCsvLine(lines[index]);
    if (cells.length < 2) continue;
    const pick = (key) => (indexes[key] === undefined ? '' : cells[indexes[key]]);
    const entry = makeEntry({
      ip: pick('ip'),
      port: pick('port'),
      speed: pick('speed'),
      country: pick('country'),
      city: pick('city'),
      tcp: pick('tcp'),
      tls: pick('tls'),
    });
    if (entry) entries.push(entry);
  }
  return entries;
}

// 兜底格式：1.2.3.4:443  /  1.2.3.4,443,12.5,88  /  host:8443#HK  /  [2400:cb00::1]:443
function parsePlainRows(lines) {
  const entries = [];
  for (const line of lines) {
    const text = String(line || '').trim();
    if (!text || text.startsWith('#') || text.startsWith('//')) continue;
    if (/^(vless|vmess|trojan|ss|ssr|hysteria2?|hy2|tuic):\/\//i.test(text)) continue;

    let ip = '';
    let port = '';
    let rest = '';
    const bracketed = text.match(/^\[([0-9a-fA-F:]+)\][:,]\s*(\d{1,5})\b([\s\S]*)$/);
    if (bracketed) {
      [, ip, port, rest] = bracketed;
    } else {
      const plain = text.match(/^([0-9a-zA-Z.\-]+)[:,]\s*(\d{1,5})\b([\s\S]*)$/);
      if (!plain) continue;
      [, ip, port, rest] = plain;
    }

    const numbers = (rest.match(/\d+(?:\.\d+)?/g) || []).map(Number);
    const entry = makeEntry({
      ip,
      port,
      speed: numbers[0] || 0,
      country: (rest.match(/[#|,]\s*([A-Za-z]{2})\b/) || [])[1] || '',
      city: '',
      tcp: numbers[1] || 0,
      tls: '',
    });
    if (entry) entries.push(entry);
  }
  return entries;
}

function parseEntries(text) {
  const lines = String(text || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  if (!lines.length) return [];
  const csvEntries = parseCsvRows(lines);
  if (csvEntries.length) return csvEntries;
  return parsePlainRows(lines);
}

function sourceCandidates(source) {
  const value = String(source || '').trim();
  if (!value) return [];

  const blob = value.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i);
  if (blob) return [`https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}/${blob[4]}`, value];

  const repo = value.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/?#]+)\/?$/i);
  if (repo) {
    const [, owner, name] = repo;
    return [
      `https://raw.githubusercontent.com/${owner}/${name}/main/result.csv`,
      `https://raw.githubusercontent.com/${owner}/${name}/master/result.csv`,
      `https://cdn.jsdelivr.net/gh/${owner}/${name}@main/result.csv`,
      `https://cdn.jsdelivr.net/gh/${owner}/${name}@master/result.csv`,
    ];
  }

  if (/^https?:\/\//i.test(value)) return [value];
  return [`https://${value.replace(/^\/+/, '')}`];
}

async function fetchText(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SOURCE_TIMEOUT);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; cf-node-sub/1.0)',
        accept: 'text/csv,text/plain,*/*',
      },
      cf: { cacheTtl: 0, cacheEverything: false },
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

async function loadEntries() {
  const errors = [];
  for (const source of NODE_SOURCES) {
    for (const candidate of sourceCandidates(source)) {
      try {
        const text = await fetchText(candidate);
        const entries = parseEntries(text);
        if (entries.length) {
          lastSnapshot = { entries, sourceUrl: candidate, fetchedAt: Date.now(), cached: false };
          return lastSnapshot;
        }
        errors.push(candidate + '：没有解析到节点');
      } catch (error) {
        errors.push(candidate + '：' + ((error && error.message) || error));
      }
    }
  }
  if (lastSnapshot) return { ...lastSnapshot, cached: true, errors };
  throw new Error('节点数据获取失败，' + errors.join('；'));
}

function countryFlag(code) {
  if (!/^[A-Z]{2}$/.test(code) || code === 'ZZ') return '🌐';
  return String.fromCodePoint(
    ...[...code].map((char) => 0x1f1e6 + char.charCodeAt(0) - 65),
  );
}

function regionLabel(code) {
  return REGION_NAMES[code] || code;
}

function nodeName(entry, index) {
  const region = REGION_NAMES[entry.country] || entry.country;
  const city = CITY_NAMES[entry.city] || entry.city;
  return `${countryFlag(entry.country)} ${region}${city ? '·' + city : ''} ${index}`;
}

// 每个地区取评分最高的 PER_REGION 个；地区之间按该地区最高分排序
function selectNodes(entries, hostName, mode = 'c') {
  const unique = new Map();
  for (const entry of entries) {
    if (entry.latency > MAX_LATENCY) continue;
    const key = entry.ip + '|' + entry.port;
    const current = unique.get(key);
    if (!current || entry.score > current.score) unique.set(key, entry);
  }

  const buckets = new Map();
  for (const entry of unique.values()) {
    if (!HOT_REGIONS.has(entry.country)) continue;   // 冷门地区直接去掉
    if (!buckets.has(entry.country)) buckets.set(entry.country, []);
    buckets.get(entry.country).push(entry);
  }

  const regions = [];
  for (const [code, list] of buckets) {
    list.sort((a, b) => b.score - a.score || a.latency - b.latency);
    regions.push({
      code,
      name: regionLabel(code),
      flag: countryFlag(code),
      nodes: [],
      list: list.slice(0, PER_REGION),
    });
  }
  regions.sort((a, b) => b.list[0].score - a.list[0].score || b.list.length - a.list.length || a.code.localeCompare(b.code));

  const nodes = [];
  for (const region of regions) {
    region.list.forEach((entry, index) => {
      const node = {
        name: nodeName(entry, index + 1),
        server: entry.ip,
        port: entry.port,
        uuid: userID,
        host: hostName,
        path: WS_PATH + (mode === 'c' ? '' : '&mode=' + mode),
        tls: entry.tls,
        region: region.name,
        flag: region.flag,
        country: region.code,
        city: entry.city,
        speed: entry.speed,
        latency: entry.latency,
        score: entry.score,
      };
      region.nodes.push(node);
      nodes.push(node);
    });
  }

  const finalNodes = nodes.slice(0, MAX_NODES);

  // 保证订阅里至少有一个落在 100~200ms 的节点（其余节点仍按评分挑）
  const usedEndpoints = new Set(finalNodes.map((node) => node.server + '|' + node.port));
  const band = entries
    .filter((entry) => entry.latency >= TARGET_LATENCY_MIN && entry.latency <= TARGET_LATENCY_MAX && !usedEndpoints.has(entry.ip + '|' + entry.port))
    .sort((a, b) => b.score - a.score)[0];
  if (band) {
    finalNodes.push({
      name: '🎯 ' + Math.round(band.latency) + 'ms · ' + band.country,
      server: band.ip,
      port: band.port,
      uuid: userID,
      host: hostName,
      path: WS_PATH,
      tls: band.tls,
      region: '指定延迟',
      flag: '🎯',
      country: band.country,
      city: band.city,
      speed: band.speed,
      latency: band.latency,
      score: band.score,
    });
  }

  return { nodes: finalNodes, regions, total: entries.length };
}

// 自动优化线路：直接用部署域名连（CF 会把你带到最近的边缘节点），不依赖第三方优选 IP
function buildHostNodes(hostName) {
  if (!INCLUDE_HOST_NODES) return [];
  const ports = HOST_PORTS.map((port) => ({ port, tls: true }))
    .concat(HOST_PORTS_PLAIN.map((port) => ({ port, tls: false })));
  return ports.map(({ port, tls }, index) => ({
    name: '🇨🇳 本机优化 ' + (index + 1),
    server: hostName,
    port,
    uuid: userID,
    host: hostName,
    path: WS_PATH,
    tls,
    region: '本机优化',
    flag: '🇨🇳',
    country: 'CN',
    city: '',
    speed: 0,
    latency: 0,
    score: 0,
    hostNode: true,
  }));
}

// 0 号：旧项目里的 visa 优选域名（Cloudflare 托管的真实站点，按 SNI 路由到本 Worker）
function buildVisaNodes(hostName) {
  if (!INCLUDE_VISA_NODES) return [];
  return VISA_NODES.map(([server, port], index) => ({
    name: '0️⃣ visa优化 ' + (index + 1),
    server,
    port,
    uuid: userID,
    host: hostName,
    path: WS_PATH,
    tls: TLS_PORTS.has(port),
    region: 'visa优化',
    flag: '0️⃣',
    country: 'VISA',
    city: '',
    speed: 0,
    latency: 0,
    score: 0,
    visaNode: true,
  }));
}

// 优质代理节点：每条锁定一个国家/地区的一条固定出口（名字里带地区，方便一眼看出来）
async function buildPremiumNodes(hostName, sharedPool = null, waitMs = 0) {
  let pool = sharedPool;
  if (pool && typeof pool.then === 'function') {
    try {
      // 等太久就先用上次的结果，别让一份配置卡在代理池上（旧版这里死等，冷启动直接 6~8 秒）
      pool = waitMs > 0
        ? await Promise.race([pool, new Promise((resolve) => setTimeout(() => resolve(null), waitMs))])
        : await pool;
    } catch (error) {
      pool = null;
    }
  }
  if (!pool && !waitMs) {
    try {
      pool = await fetchPremiumPool();
    } catch (error) {
      pool = [];
    }
  }
  if (!pool) pool = premiumCache.list || [];
  const nodes = [];
  const countryIndex = new Map();
  for (const item of pool) {
    if (nodes.length >= PREMIUM_LIMIT) break;
    const code = String(item.cc || '').toUpperCase();
    const region = REGION_NAMES[code] || code;
    const seq = (countryIndex.get(code) || 0) + 1;
    countryIndex.set(code, seq);
    nodes.push({
      name: countryFlag(code) + ' 代理-' + region + ' ' + seq + (item.rtt ? '·' + item.rtt + 'ms' : ''),
      server: hostName,
      port: 443,
      uuid: userID,
      host: hostName,
      path: WS_PATH + '&mode=proxy&px=' + encodeURIComponent(item.kind + '|' + item.addrs.join(',')),
      tls: true,
      region: '优质代理',
      flag: countryFlag(code),
      country: code,
      city: '',
      speed: 0,
      latency: 0,
      score: 0,
      group: 'proxy',
      premiumNode: true,
    });
  }
  // 同一地区/同一类别的节点放在一起：例如「代理-新加坡 1」后面紧跟「代理-新加坡 2」
  const grouped = new Map();
  for (const node of nodes) {
    const name = String(node.name || '');
    const base = name.replace(/\s+\d+(?:·\d+ms)?$/, '');
    if (!grouped.has(base)) grouped.set(base, []);
    grouped.get(base).push(node);
  }
  const ordered = [];
  for (const list of grouped.values()) {
    list.sort((a, b) => {
      const slotA = Number((String(a.name).match(/\s+(\d+)(?:·\d+ms)?$/) || [])[1] || 0);
      const slotB = Number((String(b.name).match(/\s+(\d+)(?:·\d+ms)?$/) || [])[1] || 0);
      return slotA - slotB;
    });
    ordered.push(...list);
  }
  return ordered;
}

// 优质稳定中转：只出现在「节点选择」里的一种中转节点（group='pure' 不会被任何自动组选中）
function pureShuffle(list) {
  const arr = list.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// 候选池：中转机（都是 IPv4）+ 内置兜底里能用的
function pureCandidatePool() {
  const items = relayPool443();
  for (const item of fallbackRelays('')) {
    if (!isIPv4(item.ip)) continue;
    if (items.some((old) => old.key === item.key)) continue;
    items.push(item);
  }
  return items;
}

async function pureProbeBatch() {
  const pool = pureCandidatePool();
  pureDebug.pool = pool.length;
  const freshen = new Set((pureCache.list || []).map((item) => item.key));
  const cands = [];
  for (const item of pureShuffle(pool)) {
    if (cands.length >= PURE_SAMPLE) break;
    const dead = pureDead.get(item.key);
    if (dead && Date.now() - dead < PURE_DEAD_TTL) continue;
    if (freshen.has(item.key)) continue;      // 已经在缓存里的不用重测
    cands.push(item);
  }
  pureDebug.cands = cands.length;
  pureDebug.picked = cands.length;
  const good = [];
  for (let index = 0; index < cands.length; index += PURE_RACE) {
    const batch = cands.slice(index, index + PURE_RACE);
    const settled = await Promise.allSettled(batch.map(async (item) => {
      pureDebug.tried += 1;
      // 判活用 x.com 的 trace（真实目标站点），中转机出口必须是 IPv4 才收：
      // 对 www.cloudflare.com 是 v4 不代表对 x.com 是 v4（同一台机器可能按 AAAA 走 v6）
      return { item, result: await probePureRelay({ addr: item.ip + ':' + item.port }, PURE_PROBE_TIMEOUT) };
    }));
    for (const row of settled) {
      if (row.status !== 'fulfilled') continue;
      const { item, result } = row.value;
      if (result) {
        good.push({ key: item.key, addr: item.ip + ':' + item.port, ip: item.ip, port: item.port, egressIp: result.ip, egressLoc: result.loc, rtt: result.ms, reliable: result.reliable === true, okAt: Date.now() });
      } else {
        pureDead.set(item.key, Date.now());
      }
    }
    if (good.length >= PURE_LIMIT * 2) break;   // 攒够就停，省 subrequest
  }
  if (good.length) {
    const merged = good.concat((pureCache.list || []).filter((old) => !good.some((item) => item.key === old.key)));
    pureCache = { list: merged.slice(0, 12), at: Date.now() };
  }
  return good;
}

// 后台补测：不阻塞正在返回的响应
function kickPureProbe() {
  const waiter = runtimeCtx;
  if (pureProbing || !waiter || typeof waiter.waitUntil !== 'function') return;
  pureProbing = true;
  pureDebug.started = (pureDebug.started || 0) + 1;
  pureDebug.ctx = true;
  waiter.waitUntil(pureProbeBatch()
    .catch((error) => { pureDebug.batchError = (error && error.message) || String(error); })
    .finally(() => { pureProbing = false; pureDebug.ranAt = Date.now(); }));
}

// 排序：刚连通过的优先 → 延迟低的优先 → 冷却中的跳过
function pureAddrs() {
  const now = Date.now();
  const rows = (pureCache.list || [])
    .filter((item) => item && item.addr && !(pureDead.get(item.addr) && now - pureDead.get(item.addr) < PURE_DEAD_TTL))
    .map((item) => ({ addr: item.addr, rtt: item.rtt || 0, okAt: pureOk.get(item.addr) || 0 }))
    .sort((a, b) => (b.okAt - a.okAt) || (a.rtt - b.rtt));
  return rows.map((item) => item.addr);
}

async function buildPureNodes(hostName, ctx = null) {
  if (ctx && typeof ctx.waitUntil === 'function') runtimeCtx = ctx;
  if (!(pureCache.list.length && Date.now() - pureCache.at < PURE_TTL)) kickPureProbe();
  const best = pureCache.list.slice(0, PURE_LIMIT);
  if (!best.length) return [pureNodeOf({}, 0, hostName)];   // 缓存空也常驻，运行时现挑现换
  return best.map((item, index) => pureNodeOf(item, index, hostName));
}
function pureNodeOf(item, index, hostName) {
  return {
    name: '🌍 优质稳定中转' + (index ? ' ' + (index + 1) : '') + (item.egressLoc ? '·' + item.egressLoc : '') + (item.rtt ? '·' + item.rtt + 'ms' : ''),
    server: hostName,
    port: 443,
    uuid: userID,
    host: hostName,
    // 不钉具体代理：运行时自己挑、自己换（缓存里有记忆），这样单条挂了也不影响这个节点
    path: WS_PATH + '&mode=relay&rg=PURE',
    tls: true,
    region: '优质稳定中转',
    flag: '🌍',
    country: 'PURE',
    city: item.egressLoc || '',
    speed: 0,
    latency: item.rtt || 0,
    score: 0,
    group: 'pure',
    relayNode: true,
    pureNode: true,
  };
}

// 下载专用中转：只有这一个节点走 XHTTP（packet-up），和其它节点的 WS 入口完全分开。
// 放在「🌍 优质稳定中转」后面；不兼容 XHTTP 的旧客户端订阅里不导出这个节点。
function buildXhttpNode(hostName) {
  return {
    name: '📥 下载专用中转',
    server: hostName,
    port: 443,
    uuid: userID,
    host: hostName,
    path: XHTTP_PATH,
    tls: true,
    region: '下载专用中转',
    flag: '📥',
    country: 'XHTTP',
    city: '',
    speed: 0,
    latency: 0,
    score: 0,
    group: 'xhttp',
    relayNode: true,
    xhttp: true,
  };
}

async function buildContext(request, mode = 'relay', ctx = null) {
  try { runtimeHost = new URL(request.url).host; } catch (error) {}
  const hostName = request.headers.get('Host') || new URL(request.url).host;

  let snapshot;
  try {
    snapshot = await loadEntries();
  } catch (error) {
    snapshot = { entries: [], sourceUrl: '', fetchedAt: Date.now(), cached: false, error: (error && error.message) || String(error) };
  }

  const selected = selectNodes(snapshot.entries, hostName, 'c');
  // 优化节点只保留最好的 5 个：本机域名的 TLS 端口优先（443/8443/2053/2083 + 8080）
  const allHost = buildHostNodes(hostName);
  const preferredPorts = [443, 8443, 2053, 2083, 2087];
  const optimized = preferredPorts
    .map((port) => allHost.find((node) => Number(node.port) === port))
    .filter(Boolean)
    .slice(0, 5);

  // 优化节点（本机域名/visa）：同一批节点派生出三种用途
  const relayOptimized = optimized.map((node, index) => ({
    ...node,
    name: '🔀 中转-优化 ' + (index + 1),
    path: WS_PATH + '&mode=relay',
    group: 'relay',
    relayNode: true,
  }));
  const directOptimized = optimized.map((node, index) => ({
    ...node,
    name: '🚀 直连-优化 ' + (index + 1),
    path: WS_PATH + '&mode=direct',
    group: 'direct',
    relayNode: false,
  }));
  const proxyOptimized = optimized.map((node, index) => ({
    ...node,
    name: '🛡 代理-优化 ' + (index + 1),
    path: WS_PATH + '&mode=proxy',
    group: 'proxy',
    relayNode: false,
  }));
  // 优质代理：只在「自动代理」组里追加，不改动上面 5 个代理-优化的行为
  // 代理池抓取先起，池子用 promise 往下传（不阻塞，谁需要谁 await）
  const premiumPromise = fetchPremiumPool().catch(() => null);
  // 生成配置时顺手补测几条中转出口带宽：这是唯一稳定会跑到的时机（热路径不阻塞，丢后台）
  try { await loadRelayList(); kickRelayQuality(hostName, 4); } catch (error) {}
  // 让代理池的抓取不会被响应结束掐断：这次没等到，下次请求就能用上
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(premiumPromise);
  const proxyPremium = await buildPremiumNodes(hostName, premiumPromise, PREMIUM_WAIT);

  // 中转池里真实存在 443 IPv4 机器的地区：只有这些才生成「中转-地区」节点，
  // 否则节点名写着某个地区、实际连的是别的地区（v1.0.7 的老毛病）
  let relayRegionSet = null;
  try {
    await loadRelayList();
    relayRegionSet = new Set(relayPool443().map((item) => item.cc).filter(Boolean));
    // 主仓库缺的地区，问一下第二仓库有没有（并行，最多 4 个，失败就当没有）
    const wanted = selected.regions.map((region) => region.code).filter((code) => !relayRegionSet.has(code)).slice(0, 4);
    const looked = await Promise.allSettled(wanted.map(async (code) => ({ code, items: await loadAltRelay(code) })));
    for (const row of looked) {
      if (row.status !== 'fulfilled') continue;
      if (row.value.items.length) relayRegionSet.add(row.value.code);
    }
  } catch (error) { relayRegionSet = null; }

  // 地区节点（优选 IP，热门地区每区最多 2 个）：同样派生「中转」和「直连」
  const relayRegionNodes = [];
  const directRegionNodes = [];
  for (const region of selected.regions) {
    // 中转优先 IPv4：本区只要还有 IPv4 入口，就不生成 IPv6 的中转节点；整区都没 IPv4 时才退回 IPv6
    const regionHasV4 = region.nodes.some((entry) => isIPv4(entry.ip || entry.server));
    region.nodes.forEach((entry, index) => {
      // 地区节点始终带 1/2 序号：即使该区只生成一个节点，也保留第二个槽位，面板才能把缺的标离线
      const suffix = String(index + 1);
      const baseName = REGION_NAMES[region.code] || region.name || region.code;
      const entryV4 = isIPv4(entry.ip || entry.server);
      const relayable = (!relayRegionSet || relayRegionSet.has(region.code)) && (entryV4 || !regionHasV4);
      if (relayable) {
        relayRegionNodes.push({
          ...entry,
          name: countryFlag(region.code) + ' 中转-' + baseName + (suffix ? ' ' + suffix : ''),
          path: WS_PATH + '&mode=relay&rg=' + region.code,
          group: 'relay',
          relayNode: true,
          relayRegion: region.code,
        });
      }
      directRegionNodes.push({
        ...entry,
        name: countryFlag(region.code) + ' 直连-' + baseName + (suffix ? ' ' + suffix : ''),
        path: WS_PATH + '&mode=direct',
        group: 'direct',
        relayNode: false,
      });
    });
  }

  // 优质稳定中转：单独一组，只进「节点选择」
  let pureNodes = [];
  try { pureNodes = await buildPureNodes(hostName, ctx); } catch (error) { pureNodes = []; }
  const xhttpNode = buildXhttpNode(hostName);

  // 按规则「应该生成」的节点名（与 Clash 配置顺序一致）：每个地区中转/直连各 2 个槽位，
  // 实际没生成的由面板标成离线，例如只有一个台湾时「台湾 2」显示离线
  const expectedRelayRegions = [];
  const expectedDirectRegions = [];
  for (const region of selected.regions) {
    const expectName = REGION_NAMES[region.code] || region.name || region.code;
    for (let slot = 1; slot <= PER_REGION; slot += 1) {
      expectedRelayRegions.push(countryFlag(region.code) + ' 中转-' + expectName + ' ' + slot);
      expectedDirectRegions.push(countryFlag(region.code) + ' 直连-' + expectName + ' ' + slot);
    }
  }
  // 代理地区同样按每区 2 个槽位展示：实际只生成 1 个时，把缺的第 2 个作为离线占位；
  // 实际节点保持 Clash 配置里的相对顺序
  const expectedProxyPremium = (() => {
    const actualNames = proxyPremium.map((node) => String(node.name));
    const parseProxyName = (name) => {
      const match = name.match(/^(.*\s代理-.+?)\s+(\d+)(?:·\d+ms)?$/);
      return match ? { base: match[1], slot: Number(match[2]) } : null;
    };
    const slotsByBase = new Map();
    for (const name of actualNames) {
      const parsed = parseProxyName(name);
      if (!parsed) continue;
      const record = slotsByBase.get(parsed.base) || new Set();
      record.add(parsed.slot);
      slotsByBase.set(parsed.base, record);
    }
    const emitted = new Set();
    const result = [];
    for (const name of actualNames) {
      const parsed = parseProxyName(name);
      if (!parsed) { result.push(name); continue; }
      const slots = slotsByBase.get(parsed.base) || new Set();
      if (!emitted.has(parsed.base)) {
        emitted.add(parsed.base);
        for (let slot = 1; slot < parsed.slot; slot += 1) {
          if (!slots.has(slot)) result.push(parsed.base + ' ' + slot);
        }
        result.push(name);
        for (let slot = parsed.slot + 1; slot <= 2; slot += 1) {
          if (!slots.has(slot)) result.push(parsed.base + ' ' + slot);
        }
      } else {
        result.push(name);
      }
    }
    return result;
  })();
  const expectedNames = pureNodes.map((node) => node.name)
    .concat([xhttpNode.name])
    .concat(relayOptimized.map((node) => node.name))
    .concat(expectedRelayRegions)
    .concat(directOptimized.map((node) => node.name))
    .concat(expectedDirectRegions)
    .concat(proxyOptimized.map((node) => node.name))
    .concat(expectedProxyPremium);

  // 优质稳定中转排最前：它是「无污染出口」的首选，客户端一眼就能选到
  const nodes = pureNodes.concat([xhttpNode]).concat(relayOptimized).concat(relayRegionNodes).concat(directOptimized).concat(directRegionNodes).concat(proxyOptimized).concat(proxyPremium);
  if (!nodes.length) throw new Error(snapshot.error || '没有可用节点');

  return {
    hostName,
    nodes,
    hostNodes: buildHostNodes(hostName),
    visaNodes: buildVisaNodes(hostName),
    relayNodes: relayOptimized.concat(relayRegionNodes),
    regions: selected.regions,
    total: snapshot.entries.length,
    unique: new Set(snapshot.entries.map((entry) => entry.ip + '|' + entry.port)).size,
    sourceUrl: snapshot.sourceUrl,
    fetchedAt: snapshot.fetchedAt,
    expireAt: Math.floor(Date.now() / 1000) + EXPIRE_SECONDS,
    stale: Boolean(snapshot.cached),
    sourceError: snapshot.error || '',
    expectedNames,
  };
}

/* ==========================================================================
 * Clash 订阅（YAML）
 * ========================================================================== */

const CFW_BASE = `port: 7890
socks-port: 7891
allow-lan: true
bind-address: '*'
mode: rule
log-level: info
external-controller: 127.0.0.1:9090
dns:
  enable: true
  ipv6: false
  default-nameserver:
    - 223.5.5.5
    - 119.29.29.29
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  # 节点域名必须走真实解析：它一旦进 fake-ip，Clash 就没法连自己的服务器
  fake-ip-filter:
    - '*.lan'
    - '*.local'
    - '__HOST__'
  nameserver:
    - 223.5.5.5
    - 119.29.29.29
    - https://doh.pub/dns-query
  # 不写 fallback：境外 DoH（1.0.0.1 / dns.cloudflare.com）在国内会超时，
  # 一旦 fallback 被触发，节点域名就解析不出来（日志里 all DNS requests failed 就是这个）
`;

const CV_BASE = `mixed-port: 7890
allow-lan: true
bind-address: '*'
mode: rule
log-level: info
ipv6: false
tcp-concurrent: true
find-process-mode: strict
external-controller: 127.0.0.1:9090
profile:
  store-selected: true
  store-fake-ip: true
dns:
  enable: true
  ipv6: false
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  fake-ip-filter:
    - '*.lan'
    - '*.local'
    - localhost.ptlogin2.qq.com
    - '__HOST__'
  default-nameserver:
    - 223.5.5.5
    - 119.29.29.29
  nameserver:
    - 223.5.5.5
    - https://doh.pub/dns-query
  # 节点域名只用国内 DNS 解析，避免被墙的 DoH 拖死
  proxy-server-nameserver:
    - 223.5.5.5
    - 119.29.29.29
`;

const quoteYaml = (value) => JSON.stringify(String(value));

/* ---------------- 第三个订阅：免费代理池（客户端直连，不经 Cloudflare） ---------------- */
// 只放「实测能连上目标」的节点，不放随机抽样：
//   ① 每条候选都先向 www.gstatic.com:443 发 CONNECT，拿到 200 才算通过（失败冷却 10 分钟）；
//   ② 通过后按 ip-api 批量反查代理 IP 的注册地，作为节点地区（缓存 30 分钟）；
//   ③ 通过记录缓存 20 分钟，靠近期的实测耗时从快到慢排列，客户端拿到的是「这次测过能用」的那批。
const POOL_SUB_LIMIT = 60;
const POOL_VERIFY_TTL = 20 * 60 * 1000;
const POOL_FAIL_TTL = 10 * 60 * 1000;
const POOL_STALE_TTL = 6 * 60 * 60 * 1000;
const POOL_GEO_TTL = 30 * 60 * 1000;
const POOL_VERIFY_BUDGET = 4200;
const POOL_PROBE_BATCH = 20;
const POOL_PROBE_TIMEOUT = 1600;
const POOL_DOC_TTL = 120 * 1000;
let poolDoc = { at: 0, key: "", body: "" };
const poolRecords = new Map();   // addr -> { ok, kind, cc, rtt, at }
const poolCursor = { http: 0, socks: 0 };
let poolGeo = { at: 0, map: new Map() };

function rec_cc(addr) {
  const rec = poolRecords.get(addr);
  return (rec && rec.cc) || poolGeo.map.get(addr) || '';
}

function poolFresh(rec) {
  if (!rec) return false;
  return Date.now() - rec.at < (rec.ok ? POOL_VERIFY_TTL : POOL_FAIL_TTL);
}

function poolReady() {
  const out = [];
  for (const [addr, rec] of poolRecords) {
    if (!rec.ok) continue;
    if (Date.now() - rec.at > POOL_STALE_TTL) continue;
    out.push([addr, rec]);
  }
  out.sort((a, b) => a[1].rtt - b[1].rtt);
  return out;
}

async function poolLive(kind, addr) {
  const started = Date.now();
  let socket = null;
  try {
    socket = kind === 'socks5'
      ? await connectViaSocks5Proxy(addr, 'www.gstatic.com', 443, new Uint8Array(0), POOL_PROBE_TIMEOUT)
      : await connectViaHttpProxy(addr, 'www.gstatic.com', 443, new Uint8Array(0), POOL_PROBE_TIMEOUT);
    return Date.now() - started;
  } catch (error) {
    return 0;
  } finally {
    closeSocket(socket);
  }
}

async function poolProbeMany(kind, addrs, deadline) {
  let probed = 0;
  for (let index = 0; index < addrs.length; index += POOL_PROBE_BATCH) {
    if (Date.now() > deadline) break;
    const batch = addrs.slice(index, index + POOL_PROBE_BATCH);
    const settled = await Promise.allSettled(batch.map(async (addr) => ({ addr, rtt: await poolLive(kind, addr) })));
    for (const row of settled) {
      probed += 1;
      if (row.status !== 'fulfilled' || !row.value) continue;
      const { addr, rtt } = row.value;
      const old = poolRecords.get(addr) || {};
      if (rtt > 0) poolRecords.set(addr, { ok: true, kind, cc: old.cc || '', rtt, at: Date.now() });
      else poolRecords.set(addr, { ok: false, kind, cc: '', rtt: 0, at: Date.now() });
    }
  }
  return probed;
}

function poolTake(pool, key, n) {
  const picked = [];
  if (!pool.length) return picked;
  let guard = 0;
  while (picked.length < n && guard < pool.length * 2) {
    const addr = pool[poolCursor[key] % pool.length];
    poolCursor[key] += 1;
    guard += 1;
    if (poolFresh(poolRecords.get(addr))) continue;
    if (picked.indexOf(addr) >= 0) continue;
    picked.push(addr);
  }
  return picked;
}

async function poolCandidates() {
  const http = await loadHttpProxies();
  const socks = (httpProxyCache && httpProxyCache.socks) || [];
  return { http, socks };
}

async function poolVerifyRound(deadline, rounds = 2) {
  const { http, socks } = await poolCandidates();
  for (let round = 0; round < rounds; round += 1) {
    if (Date.now() > deadline) break;
    const httpBatch = poolTake(http, 'http', POOL_PROBE_BATCH * 2);
    const socksBatch = poolTake(socks, 'socks', POOL_PROBE_BATCH);
    if (httpBatch.length) await poolProbeMany('http', httpBatch, deadline);
    if (socksBatch.length && Date.now() < deadline) await poolProbeMany('socks5', socksBatch, deadline);
    if (!httpBatch.length && !socksBatch.length) break;
  }
}

async function poolGeoWarm(addrs) {
  try { await poolGeoOf(addrs); } catch (error) {}
}

async function poolGeoOne(addr) {
  const cut = addr.lastIndexOf(':');
  const ip = cut > 0 ? addr.slice(0, cut) : addr;
  const pick = (value) => {
    const cc = String(value || '').toUpperCase();
    return /^[A-Z]{2}$/.test(cc) ? cc : '';
  };
  const ask = async (url, field, ms) => {
    const text = await fetchTextTimed(url, ms);
    const row = JSON.parse(text);
    return pick(row && row[field]);
  };
  const tasks = [
    ask('https://api.iplocation.net/?ip=' + encodeURIComponent(ip), 'country_code2', 2200),
    ask('https://api.country.is/' + encodeURIComponent(ip), 'country', 2200),
    ask('https://api.ip.sb/geoip/' + encodeURIComponent(ip), 'country_code', 2600),
  ];
  try {
    return await Promise.any(tasks.map((task) => task.then((cc) => {
      if (!cc) throw new Error('empty');
      return cc;
    })));
  } catch (error) {
    return '';
  }
}

async function poolGeoOf(addrs) {
  const fresh = Date.now() - poolGeo.at < POOL_GEO_TTL;
  const missing = addrs.filter((addr) => !poolGeo.map.has(addr));
  if (fresh && !missing.length) return poolGeo.map;
  const list = (missing.length ? missing : addrs).slice(0, 12);
  const map = new Map(poolGeo.map);
  const deadline = Date.now() + 4000;
  for (let index = 0; index < list.length; index += 8) {
    if (Date.now() > deadline) break;
    await Promise.all(list.slice(index, index + 8).map(async (addr) => {
      const cc = await poolGeoOne(addr);
      if (cc) map.set(addr, cc);
    }));
  }
  poolGeo = { at: Date.now(), map };
  return map;
}

async function buildPoolDocument(request, ctx = null) {
  const url = new URL(request.url);
  const hostName = url.host;
  const cacheKey = hostName + '|' + url.search;
  if (poolDoc.body && poolDoc.key === cacheKey && Date.now() - poolDoc.at < POOL_DOC_TTL) return poolDoc.body;
  let geo = new Map();
  if (poolReady().length < POOL_SUB_LIMIT) {
    try {
      const { http, socks } = await poolCandidates();
      const deadline = Date.now() + POOL_VERIFY_BUDGET;
      const httpBatch = poolTake(http, 'http', POOL_PROBE_BATCH * 2);
      const socksBatch = poolTake(socks, 'socks', POOL_PROBE_BATCH);
      const batch = httpBatch.concat(socksBatch);
      // 关键：geo 查询与探测并行，否则探测会把 subrequest 预算吃光
      const geoTask = batch.length ? poolGeoOf(batch).catch(() => new Map()) : Promise.resolve(new Map());
      const jobs = [geoTask];
      if (httpBatch.length) jobs.push(poolProbeMany('http', httpBatch, deadline));
      if (socksBatch.length) jobs.push(poolProbeMany('socks5', socksBatch, deadline));
      const [resolved] = await Promise.all(jobs);
      geo = resolved instanceof Map ? resolved : new Map();
    } catch (error) {
      geo = new Map(poolGeo.map);
    }
  }
  if (!geo.size) geo = new Map(poolGeo.map);
  const ready = poolReady().slice(0, POOL_SUB_LIMIT);
  const counter = new Map();
  const proxies = ready.map(([addr, rec], index) => {
    const cut = addr.lastIndexOf(':');
    const server = addr.slice(0, cut);
    const port = Number(addr.slice(cut + 1));
    const cc = rec.cc || geo.get(addr) || '';
    const nth = (counter.get(cc) || 0) + 1;
    counter.set(cc, nth);
    const name = cc
      ? countryFlag(cc) + ' 直连-' + (REGION_NAMES[cc] || cc) + ' ' + nth
      : '🌐 直连 ' + nth;
    return { name, type: rec.kind === 'socks5' ? 'socks5' : 'http', server, port, kind: rec.kind, rtt: rec.rtt };
  });
  const names = proxies.map((proxy) => "      - '" + String(proxy.name).replace(/'/g, "''") + "'");
  const httpCount = proxies.filter((p) => p.kind === 'http').length;
  const head = [
    '# 免费代理池 · ' + formatTime(Date.now()),
    '# ' + proxies.length + ' 个已实测可连的公开代理（http ' + httpCount + ' / socks5 ' + (proxies.length - httpCount) + '）：客户端直接连代理服务器，不经过 Cloudflare',
    '# 通过标准：向 www.gstatic.com:443 发 CONNECT 拿到 200；结果缓存 20 分钟，失败的冷却 10 分钟',
    '# 流量不计入本站统计，也不受本站额度限制；这些代理由第三方提供，能看到你访问的目标，敏感操作请改用 Trojan / VLESS 订阅',
    '',
  ];
  const body = head.concat([
    withUnifiedDelay(CFW_BASE, url.searchParams.get('unified') !== '0').replace(/__HOST__/g, hostName),
    '',
    'proxies:',
    proxies.length ? proxies.map((proxy) => [
      '  - name: "' + proxy.name + '"',
      '    type: ' + proxy.type,
      '    server: ' + proxy.server,
      '    port: ' + proxy.port,
      '    udp: false',
    ].join('\n')).join('\n\n') : '  []',
    '',
    'proxy-groups:',
    '  - name: 🚀 节点选择',
    '    type: select',
    '    proxies:',
    '      - 🔀 自动选择',
  ], names, [
    '  - name: 🔀 自动选择',
    '    type: url-test',
    '    url: http://www.gstatic.com/generate_204',
    '    interval: ' + String(HEALTH_INTERVAL),
    '    tolerance: 50',
    '    lazy: true',
    '    proxies:',
  ], names, [
    '',
    'rules:',
    '  - IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    '  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    '  - IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    '  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    '  - GEOIP,CN,DIRECT',
    '  - MATCH,🚀 节点选择',
  ]).join('\n') + '\n';
  poolDoc = { at: Date.now(), key: cacheKey, body };
  return body;
}

function poolWarm(ctx) {
  if (!ctx || typeof ctx.waitUntil !== 'function') return;
  ctx.waitUntil(poolVerifyRound(Date.now() + 12000, 4).catch(() => {}));
}

async function handlePoolSubscription(request, ctx = null) {
  const hostName = new URL(request.url).host;
  const body = await buildPoolDocument(request, ctx);
  poolWarm(ctx);
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/yaml; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      'content-disposition': 'attachment; filename="DirectPool-' + hostName + '.yaml"',
      'profile-update-interval': String(UPDATE_INTERVAL_HOURS),
      'profile-web-page-url': 'https://' + hostName + '/' + PASSWORD + '/',
    },
  });
}

function yamlProxy(node, kind, fingerprint = false) {
  const trojan = kind === 'trojan';
  // XHTTP 下载专用中转：只支持 VLESS + XHTTP，且只有支持 xhttp 的新版 Mihomo 才会导出
  if (node.xhttp) {
    const lines = [
      '- name: ' + quoteYaml(node.name),
      '  type: vless',
      '  server: ' + quoteYaml(node.server),
      '  port: ' + node.port,
      '  uuid: ' + quoteYaml(node.uuid),
      '  udp: false',
      '  tls: ' + (node.tls ? 'true' : 'false'),
    ];
    if (node.tls) lines.push('  servername: ' + quoteYaml(node.host));
    if (node.tls) lines.push('  alpn:', '    - h2');
    if (fingerprint) lines.push('  client-fingerprint: chrome');
    lines.push('  network: xhttp');
    lines.push('  xhttp-opts:',
      '    path: ' + quoteYaml(node.path),
      '    host: ' + quoteYaml(node.host),
      '    mode: packet-up',
      '    no-grpc-header: true',
    );
    return lines.join('\n');
  }
  const lines = [
    '- name: ' + quoteYaml(node.name),
    '  type: ' + (trojan ? 'trojan' : 'vless'),
    '  server: ' + quoteYaml(node.server),
    '  port: ' + node.port,
    trojan ? '  password: ' + quoteYaml(TROJAN_PASSWORD) : '  uuid: ' + quoteYaml(node.uuid),
  ];
  lines.push('  udp: false');
  lines.push('  tls: ' + (node.tls ? 'true' : 'false'));
  if (node.tls) lines.push((trojan ? '  sni: ' : '  servername: ') + quoteYaml(node.host));
  // WebSocket 走 TLS 时必须只用 http/1.1：协商到 h2 时 Upgrade 会被拒，表现为节点连不上
  if (node.tls) lines.push('  alpn:', '    - http/1.1');
  // 新版 Mihomo 已移除顶层的 global-client-fingerprint，指纹必须写在节点上
  if (fingerprint) lines.push('  client-fingerprint: chrome');
  if (trojan) lines.push('  skip-cert-verify: false');
  lines.push('  network: ws');
  lines.push(
    '  ws-opts:',
    '    path: ' + quoteYaml(node.path),
    '    headers:',
    '      Host: ' + quoteYaml(node.host),
  );
  return lines.join('\n');
}



function yamlGroups(nodes, meta = false, lazy = null) {
  // lazy 是 mihomo 独有字段：不选这个组就不发健康检查。老内核（CFW）没有这个能力，默认不发
  const wantLazy = lazy === null ? meta : lazy;
  const pick = (group) => nodes.filter((node) => node.group === group);
  const build = (name, list, extra = []) => {
    if (!list.length) return null;
    return [
      '- name: ' + name,
      '  type: url-test',
      '  url: http://www.gstatic.com/generate_204',
      '  interval: ' + String(HEALTH_INTERVAL),
      '  tolerance: 50',
      // lazy 只有 mihomo 系内核认（Clash Verge / FlClash / Stash）：不选这个组就不测；
      // 老 Clash（Clash for Windows / ClashX）不认这个字段，所以干脆不给它发，避免解析差异
      ...(wantLazy ? ['  lazy: true'] : []),
      '  proxies:',
      ...list.map((node) => '    - ' + quoteYaml(node.name)),
    ].join('\n');
  };

  const relayList = pick('relay');
  const directList = pick('direct');
  const proxyList = pick('proxy');
  const pureList = pick('pure');
  const xhttpList = pick('xhttp');

  const groups = [];
  const menu = [];
  if (relayList.length) menu.push('    - 🔀 自动中转');
  if (directList.length) menu.push('    - 🚀 自动直连');
  if (proxyList.length) menu.push('    - 🛡 自动代理');
  menu.push('    - ' + (meta ? '不使用节点' : 'DIRECT'));

  // 优质稳定中转排最前面（单节点，不带分组），其余节点按原顺序跟在分组后面
  const pureEntries = pureList.concat(xhttpList).map((node) => '    - ' + quoteYaml(node.name));
  const restEntries = nodes.filter((node) => node.group !== 'pure' && node.group !== 'xhttp').map((node) => '    - ' + quoteYaml(node.name));

  groups.push([
    '- name: 🚀 节点选择',
    '  type: select',
    '  proxies:',
    ...pureEntries,
    ...menu,
    ...restEntries,
  ].join('\n'));

  for (const [name, list] of [['🔀 自动中转', relayList], ['🚀 自动直连', directList], ['🛡 自动代理', proxyList]]) {
    const block = build(name, list);
    if (block) groups.push(block);
  }

  return 'proxy-groups:\n' + groups.join('\n');
}

function formatTime(timestamp) {
  const date = new Date(timestamp + 8 * 3600 * 1000);
  return date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC+8';
}

function formatTraffic(bytes) {
  const value = bytes / 1024 ** 4;
  return (Number.isInteger(value) ? String(value) : value.toFixed(1)) + ' T';
}

function withUnifiedDelay(yaml, enabled) {
  if (!enabled) return yaml;
  return yaml.replace('log-level: info\n', 'log-level: info\nunified-delay: true\n');
}

function yamlDocument(context, kind, meta = false) {
  const { regions, sourceUrl, fetchedAt, stale } = context;
  const useMeta = meta || kind === 'vless';
  const allNodes = context.nodes || [];
  // 下载专线只在 VLESS 订阅里下发；Trojan 订阅永远不发这个节点
  const nodes = allNodes.filter((node) => !node.xhttp || kind === 'vless');
  const head = [
    '# Cloudflare Pages 自动生成 · ' + formatTime(fetchedAt),
    '# 数据源 ' + (sourceUrl || '-') + (stale ? '（上游暂时不可用，已使用上次成功的数据）' : (context.sourceError ? '（上游暂时不可用）' : '')),
    '# 节点 ' + nodes.length + ' 个（中转 ' + nodes.filter((n) => n.group === 'relay').length + ' / 直连 ' + nodes.filter((n) => n.group === 'direct').length + ' / 代理 ' + nodes.filter((n) => n.group === 'proxy').length + '）· 地区 ' + regions.length + ' 个 · 每地区最多 ' + PER_REGION + ' 个',
    '# 排序依据：带宽 + 延迟综合评分，同地区只保留评分最高的几个',
    '# 订阅流量 ' + (context.traffic ? statsBytes(context.traffic.upload + context.traffic.download) : formatTraffic(TRAFFIC_USED_BYTES)) +
      ' / ' + formatTraffic(context.trafficTotal || TRAFFIC_TOTAL_BYTES) +
      ' · 到期 ' + formatTime(context.expireAt * 1000),
    '# 协议 ' + (kind === 'trojan' ? 'Trojan + WS + TLS（CFW / Verge 都可用）' : 'VLESS + WS + TLS（Clash Verge / Mihomo）') + (nodes.some((node) => node.xhttp) ? ' + XHTTP 下载节点' : ''),
    '',
  ];

  const rules = [
    'rules:',
    '  - IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    '  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    '  - IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    '  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    '  - GEOIP,CN,DIRECT',
    '  - MATCH,🚀 节点选择',
  ];

  // fake-ip 会把「节点自己的域名」也解析成 198.18.x，导致域名型节点永远连不上；
  // 这里把所有域名型节点（visa、自动优化线路等）统统加进白名单
  const domainServers = Array.from(new Set(
    nodes.map((node) => String(node.server)).filter((server) => /[a-z]/i.test(server)),
  ));
  const fakeIpFilter = [context.hostName]
    .concat(domainServers.filter((server) => server !== context.hostName))
    .map((item) => "    - '" + item + "'")
    .join('\n');
  const baseText = withUnifiedDelay(meta || kind === 'vless' ? CV_BASE : CFW_BASE, context.unifiedDelay)
    .replace(/^ {4}- '__HOST__'$/m, fakeIpFilter)
    .replace(/__HOST__/g, context.hostName);

  // Mihomo 支持 type: direct，可以给"直连"起一个中文名；老内核只能用内置的 DIRECT
  const directProxy = useMeta ? ['- name: 不使用节点', '  type: direct'].join('\n') : null;

  return head.concat([
    baseText,
    '',
    'proxies:',
    ...(directProxy ? [directProxy] : []),
    nodes.map((node) => yamlProxy(node, kind, useMeta)).join('\n\n'),
    '',
    yamlGroups(nodes, useMeta, context.lazy === undefined ? null : context.lazy),
    '',
  ], rules).join('\n') + '\n';
}

/* ---------------- 其它客户端订阅（v1.2.4）：只新增格式生成，节点与数据面完全复用 ---------------- */
const ALT_SUBS = {
  v2ray: { file: 'V2ray' },
  singbox: { file: 'Singbox' },
  surge: { file: 'Surge' },
  qx: { file: 'QuantumultX' },
  loon: { file: 'Loon' },
};

function altVlessLink(node) {
  const host = node.host || '';
  const params = [
    'encryption=none',
    'security=' + (node.tls ? 'tls' : 'none'),
    'type=ws',
    'host=' + encodeURIComponent(host),
    'path=' + encodeURIComponent(node.path || ''),
  ];
  if (node.tls) params.push('sni=' + encodeURIComponent(host));
  params.push('fp=chrome');
  return 'vless://' + node.uuid + '@' + node.server + ':' + node.port + '?' + params.join('&') + '#' + encodeURIComponent(node.name);
}

function altBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

// v2rayN / v2rayNG / NekoBox / Shadowrocket：一行一个 vless:// 链接，整体 base64
function buildV2rayDocument(context) {
  const lines = (context.nodes || []).map((node) => altVlessLink(node));
  return altBase64(lines.join('\n') + '\n');
}

// sing-box：JSON 配置（VLESS + WS + TLS），分组与 Clash 一致
function buildSingboxDocument(context) {
  const nodes = context.nodes || [];
  const pick = (group) => nodes.filter((node) => node.group === group).map((node) => node.name);
  const relay = pick('relay');
  const direct = pick('direct');
  const proxy = pick('proxy');
  const all = nodes.map((node) => node.name);
  const groups = [];
  if (relay.length) groups.push({ type: 'urltest', tag: '🔀 自动中转', outbounds: relay, url: 'http://www.gstatic.com/generate_204', interval: '300s', tolerance: 50 });
  if (direct.length) groups.push({ type: 'urltest', tag: '🚀 自动直连', outbounds: direct, url: 'http://www.gstatic.com/generate_204', interval: '300s', tolerance: 50 });
  if (proxy.length) groups.push({ type: 'urltest', tag: '🛡 自动代理', outbounds: proxy, url: 'http://www.gstatic.com/generate_204', interval: '300s', tolerance: 50 });
  const selector = groups.map((item) => item.tag).concat(all);
  const outbounds = [{ type: 'selector', tag: '🚀 节点选择', outbounds: selector, default: selector[0] }].concat(groups);
  for (const node of nodes) {
    outbounds.push({
      type: 'vless',
      tag: node.name,
      server: node.server,
      server_port: node.port,
      uuid: node.uuid,
      tls: { enabled: !!node.tls, server_name: node.host || '', insecure: false },
      transport: { type: 'ws', path: node.path || '/', headers: { Host: node.host || '' } },
    });
  }
  outbounds.push({ type: 'direct', tag: 'direct' });
  const config = {
    log: { level: 'warn' },
    inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080 }],
    outbounds,
    route: {
      rules: [
        { geoip: 'cn', outbound: 'direct' },
        { ip_is_private: true, outbound: 'direct' },
      ],
      final: '🚀 节点选择',
    },
  };
  return JSON.stringify(config, null, 2);
}

// Surge：Trojan + WS + TLS
function buildSurgeDocument(context) {
  const nodes = context.nodes || [];
  const picks = (group) => nodes.filter((node) => node.group === group);
  const lists = [picks('relay'), picks('direct'), picks('proxy')];
  const names = ['🔀 自动中转', '🚀 自动直连', '🛡 自动代理'];
  const groups = [];
  lists.forEach((list, index) => {
    if (!list.length) return;
    groups.push(names[index] + ' = url-test, ' + list.map((node) => node.name).join(', ') +
      ', url = http://www.gstatic.com/generate_204, interval = 300, tolerance = 50');
  });
  const groupNames = groups.map((row) => row.slice(0, row.indexOf(' =')));
  const lines = nodes.map((node) => node.name + ' = trojan, ' + node.server + ', ' + node.port +
    ', password=' + TROJAN_PASSWORD +
    ', sni=' + (node.host || '') +
    ', skip-cert-verify=false' +
    ', ws=true' +
    ', ws-path=' + (node.path || '/') +
    ', ws-headers=Host:' + (node.host || ''));
  return [
    '[General]',
    'loglevel = notify',
    'dns-server = system, 223.5.5.5, 119.29.29.29',
    'skip-proxy = 127.0.0.1, 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, localhost, *.local',
    'bypass-system = true',
    '',
    '[Proxy]',
    ...lines,
    '',
    '[Proxy Group]',
    '🚀 节点选择 = select, ' + groupNames.concat(nodes.map((node) => node.name)).join(', '),
    ...groups,
    '',
    '[Rule]',
    'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    'GEOIP,CN,DIRECT',
    'FINAL,🚀 节点选择',
  ].join('\n') + '\n';
}

// Quantumult X：Trojan + WS + TLS
function buildQxDocument(context) {
  const nodes = context.nodes || [];
  const namesOf = (group) => nodes.filter((node) => node.group === group).map((node) => node.name);
  const lines = nodes.map((node) =>
    'trojan=' + node.server + ':' + node.port +
    ', password=' + TROJAN_PASSWORD +
    ', over-tls=true' +
    ', tls-host=' + (node.host || '') +
    ', skip-cert-verify=false' +
    ', obfs=wss' +
    ', obfs-host=' + (node.host || '') +
    ', obfs-uri=' + (node.path || '/') +
    ', tag=' + node.name);
  const relay = namesOf('relay');
  const direct = namesOf('direct');
  const proxy = namesOf('proxy');
  const out = [
    '[general]',
    'server_check_url = http://www.gstatic.com/generate_204',
    '',
    '[server_local]',
    ...lines,
    '',
    '[policy]',
    'static=🚀 节点选择, ' + ['自动中转', '自动直连', '自动代理'].concat(nodes.map((node) => node.name)).join(', '),
    'static=自动中转, ' + (relay.length ? relay.join(', ') : '*'),
    'static=自动直连, ' + (direct.length ? direct.join(', ') : '*'),
    'static=自动代理, ' + (proxy.length ? proxy.join(', ') : '*'),
    '',
    '[filter_local]',
    'ip-cidr, 127.0.0.0/8, direct',
    'ip-cidr, 10.0.0.0/8, direct',
    'ip-cidr, 172.16.0.0/12, direct',
    'ip-cidr, 192.168.0.0/16, direct',
    'geoip, cn, direct',
    'final, 节点选择',
  ];
  return out.join('\n') + '\n';
}

// Loon：Trojan + WS + TLS
function buildLoonDocument(context) {
  const nodes = context.nodes || [];
  const namesOf = (group) => nodes.filter((node) => node.group === group).map((node) => node.name);
  const lines = nodes.map((node) =>
    node.name + ' = trojan, ' + node.server + ', ' + node.port + ', ' + TROJAN_PASSWORD +
    ', tls=true' +
    ', skip-cert-verify=false' +
    ', ws=true' +
    ', ws-path=' + (node.path || '/') +
    ', ws-headers=Host:' + (node.host || ''));
  const relay = namesOf('relay');
  const direct = namesOf('direct');
  const proxy = namesOf('proxy');
  const groups = [];
  if (relay.length) groups.push('自动中转 = url-test, ' + relay.join(', ') + ', url=http://www.gstatic.com/generate_204, interval=300, tolerance=50');
  if (direct.length) groups.push('自动直连 = url-test, ' + direct.join(', ') + ', url=http://www.gstatic.com/generate_204, interval=300, tolerance=50');
  if (proxy.length) groups.push('自动代理 = url-test, ' + proxy.join(', ') + ', url=http://www.gstatic.com/generate_204, interval=300, tolerance=50');
  const groupNames = ['自动中转', '自动直连', '自动代理'].filter((name) =>
    (name === '自动中转' && relay.length) || (name === '自动直连' && direct.length) || (name === '自动代理' && proxy.length));
  return [
    '[General]',
    'skip-proxy = 127.0.0.1, 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, localhost, *.local',
    '',
    '[Proxy]',
    ...lines,
    '',
    '[Proxy Group]',
    '🚀 节点选择 = select, ' + groupNames.concat(nodes.map((node) => node.name)).join(', '),
    ...groups,
    '',
    '[Rule]',
    'ip-cidr, 127.0.0.0/8, direct',
    'ip-cidr, 10.0.0.0/8, direct',
    'ip-cidr, 172.16.0.0/12, direct',
    'ip-cidr, 192.168.0.0/16, direct',
    'geoip, cn, direct',
    'final, 🚀 节点选择',
  ].join('\n') + '\n';
}

async function handleAltSubscription(request, format, ctx = null, env = null) {
  const context = await buildContext(request, 'relay', ctx);
  // 其它客户端订阅（v2ray/sing-box/Surge/QX/Loon）都不支持 xhttp，不导出这个节点
  context.nodes = (context.nodes || []).filter((node) => !node.xhttp);
  if (KV_ENABLED) {
    try {
      const snapshot = await statsSnapshot(env);
      if (snapshot) {
        context.traffic = { upload: snapshot.month.up, download: snapshot.month.down };
        context.trafficTotal = TRAFFIC_USED_BYTES;
      }
    } catch (error) {}
  }
  const meta = ALT_SUBS[format] || ALT_SUBS.v2ray;
  let body = '';
  let type = 'text/plain; charset=utf-8';
  if (format === 'v2ray') body = buildV2rayDocument(context);
  else if (format === 'singbox') { body = buildSingboxDocument(context); type = 'application/json; charset=utf-8'; }
  else if (format === 'surge') body = buildSurgeDocument(context);
  else if (format === 'qx') body = buildQxDocument(context);
  else if (format === 'loon') body = buildLoonDocument(context);
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': type,
      'cache-control': 'no-store, max-age=0',
      'content-disposition': 'attachment; filename="' + meta.file + '-' + context.hostName + '"',
      'profile-update-interval': String(UPDATE_INTERVAL_HOURS),
      'profile-web-page-url': 'https://' + context.hostName + '/' + PASSWORD + '/',
      'subscription-userinfo':
        'upload=' + (context.traffic ? context.traffic.upload : 0) +
        '; download=' + (context.traffic ? context.traffic.download : TRAFFIC_USED_BYTES) +
        '; total=' + (context.trafficTotal || TRAFFIC_TOTAL_BYTES) + '; expire=' + context.expireAt,
      'x-node-count': String((context.nodes || []).length),
    },
  });
}

async function handleSubscription(request, kind, mode = 'relay', ctx = null, env = null) {
  const context = await buildContext(request, mode, ctx);
  const url = new URL(request.url);
  const ua = request.headers.get('user-agent') || '';
  // Meta 内核支持 unified-delay（延迟显示会扣掉握手），老内核不支持
  context.unifiedDelay = url.searchParams.get('unified') !== '0';
  const meta = url.searchParams.has('meta')
    ? url.searchParams.get('meta') !== '0'
    : /mihomo|clash[-_ ]?verge|clash[-_. ]?meta|clashx|stash|flclash|meta/i.test(ua);
  // 下载专线只在 VLESS 订阅里下发；Trojan 订阅不发（不再按客户端 UA 过滤）
  if (kind === 'trojan') {
    context.nodes = (context.nodes || []).filter((node) => !node.xhttp);
  }
  // lazy：mihomo 系默认开（不选中的组不测），老内核不发；?lazy=1 / ?lazy=0 可强制
  context.lazy = url.searchParams.has('lazy') ? url.searchParams.get('lazy') !== '0' : null;
  // KV 开启时用真实流量（本月累计）与 114T 额度；关闭时沿用内置的展示值
  if (KV_ENABLED) {
    const snapshot = await statsSnapshot(env);
    if (snapshot) {
      context.traffic = { upload: snapshot.month.up, download: snapshot.month.down };
      context.trafficTotal = TRAFFIC_USED_BYTES;
    }
  }
  const body = yamlDocument(context, kind, meta);
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/yaml; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      // 客户端里显示的配置名：Trojan-cfn114.sdfwq.cc.cd
      'content-disposition': 'attachment; filename="' + (kind === 'trojan' ? 'Trojan' : 'VLESS') + '-' + context.hostName + '.yaml"',
      // 告诉客户端多久自动更新一次订阅（mihomo / Clash Verge 支持，单位小时）
      'profile-update-interval': String(UPDATE_INTERVAL_HOURS),
      'profile-web-page-url': 'https://' + context.hostName + '/' + PASSWORD + '/',
      // 客户端显示的流量与到期时间（Stash / Clash Verge / Shadowrocket 等会读取）
      'subscription-userinfo':
        'upload=' + (context.traffic ? context.traffic.upload : 0) +
        '; download=' + (context.traffic ? context.traffic.download : TRAFFIC_USED_BYTES) +
        '; total=' + (context.trafficTotal || TRAFFIC_TOTAL_BYTES) + '; expire=' + context.expireAt,
      'x-node-count': String(context.nodes.length),
      'x-region-count': String(context.regions.length),
      'x-generated-at': new Date().toISOString(),
    },
  });
}

/* ---------------- 流量统计：可选 KV ---------------- */
// 只在 KV_ENABLED 打开、且项目绑定了 STATS 命名空间时工作；关闭时数据面完全不碰 KV。
// 口径：Worker 侧实际读写的字节（客户端中途异常断开、没发 close 帧时，Worker 仍会把远端数据读完，
// 这部分也算进下行；正常客户端取消会发 close 帧，连接随即关闭，不会多算）。
// 计数方式：每个 isolate 一个随机 id，只往自己那个 key 写，读的时候按前缀列出来求和，
// 因此不会有“两个 isolate 抢同一个 key 互相覆盖”的丢数问题（KV 没有原子自增）。
// 写次数：请求满 300 次写一次；或攒够 4MB 且距上次写满 5 分钟；或距上次写满 30 分钟。日写上限约 450 次。
const statsState = {
  iso: Math.random().toString(36).slice(2, 8),
  req: 0,
  up: 0,
  down: 0,
  lastFlush: 0,
  busy: false,
  writes: 0,
  day: '',
  dayWrites: 0,
  cachedAt: 0,
  cached: null,
};

function statsKV(env) {
  const bind = (env || runtimeEnv || {})[STATS_BINDING];
  return bind && typeof bind.get === 'function' && typeof bind.put === 'function' ? bind : null;
}

function statsBlocked(env) {
  return KV_ENABLED && !statsKV(env);
}

function statsUTCDate(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

function statsDateShift(date, days) {
  const t = Date.parse(date + 'T00:00:00Z') + days * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

function statsMonthOf(date) {
  return date.slice(0, 7);
}

function statsAddReq() {
  if (!KV_ENABLED) return;
  statsState.req += 1;
}

function statsAddUp(bytes) {
  if (!KV_ENABLED || !bytes) return;
  statsState.up += bytes;
}

function statsAddDown(bytes) {
  if (!KV_ENABLED || !bytes) return;
  statsState.down += bytes;
}

// 一次 list 把整月的数据读出来，按日期分组：
//   d:<yyyy-mm-dd>         已经合并好的「当日合计」（今天之前的日期，权威值）
//   s:<yyyy-mm-dd>:<iso>   分片（今天还在写；历史日期是合并前的残留）
// 有 d: 的日期只认 d:，对应的 s: 分片一律忽略——合并删到一半也不会重复统计
async function statsMonthRows(kv, month) {
  const days = new Map();
  const mergedDates = new Set();
  const dayNames = [];
  let cursor;
  for (let i = 0; i < 8; i++) {
    const page = await kv.list({ prefix: 'd:' + month + '-', cursor });
    for (const key of page.keys || []) dayNames.push(key.name);
    if (page.list_complete || !page.cursor) break;
    cursor = page.cursor;
  }
  const chunk = 8;
  for (let i = 0; i < dayNames.length; i += chunk) {
    const batch = dayNames.slice(i, i + chunk);
    const rows = await Promise.all(batch.map((name) => kv.get(name, 'json').catch(() => null)));
    for (let j = 0; j < batch.length; j++) {
      const row = rows[j];
      if (!row) continue;
      const date = batch[j].slice(2, 12);
      mergedDates.add(date);
      days.set(date, { req: row.req || 0, up: row.up || 0, down: row.down || 0 });
    }
  }
  const shardNames = [];
  cursor = undefined;
  for (let i = 0; i < 8; i++) {
    const page = await kv.list({ prefix: 's:' + month + '-', cursor });
    for (const key of page.keys || []) shardNames.push(key.name);
    if (page.list_complete || !page.cursor) break;
    cursor = page.cursor;
  }
  const todo = shardNames.filter((name) => !mergedDates.has(name.slice(2, 12)));
  for (let i = 0; i < todo.length; i += chunk) {
    const batch = todo.slice(i, i + chunk);
    const rows = await Promise.all(batch.map((name) => kv.get(name, 'json').catch(() => null)));
    for (let j = 0; j < batch.length; j++) {
      const row = rows[j];
      if (!row) continue;
      const date = batch[j].slice(2, 12);
      const slot = days.get(date) || { req: 0, up: 0, down: 0 };
      slot.req += row.req || 0;
      slot.up += row.up || 0;
      slot.down += row.down || 0;
      days.set(date, slot);
    }
  }
  return { names: dayNames.concat(shardNames), days };
}

async function statsArchiveSum(kv) {
  const names = [];
  let cursor;
  for (let i = 0; i < 8; i++) {
    const page = await kv.list({ prefix: 'm:', cursor });
    for (const key of page.keys || []) names.push(key.name);
    if (page.list_complete || !page.cursor) break;
    cursor = page.cursor;
  }
  const out = statsZero();
  const chunk = 8;
  for (let i = 0; i < names.length; i += chunk) {
    const rows = await Promise.all(names.slice(i, i + chunk).map((name) => kv.get(name, 'json').catch(() => null)));
    for (const row of rows) {
      if (!row) continue;
      out.req += row.req || 0;
      out.up += row.up || 0;
      out.down += row.down || 0;
    }
  }
  return out;
}

function statsZero() {
  return { req: 0, up: 0, down: 0 };
}

function statsSumRows(names, days) {
  const out = statsZero();
  for (const slot of days.values()) {
    out.req += slot.req;
    out.up += slot.up;
    out.down += slot.down;
  }
  return out;
}

// 过去月份不保留每天的数据：把整月分片合成一条 m:<yyyy-mm>，然后删掉那些分片
async function statsCloseMonth(kv, month) {
  if (!month) return;
  const archived = await kv.get('m:' + month, 'json').catch(() => null);
  if (archived) return;
  const { names, days } = await statsMonthRows(kv, month);
  if (!names.length) return;
  await kv.put('m:' + month, JSON.stringify(statsSumRows(names, days)));
  const chunk = 8;
  for (let i = 0; i < names.length; i += chunk) {
    await Promise.all(names.slice(i, i + chunk).map((name) => kv.delete(name).catch(() => {})));
  }
}

async function statsFlush(env) {
  if (!KV_ENABLED || statsState.busy) return;
  const kv = statsKV(env);
  if (!kv) return;
  const now = Date.now();
  const today = statsUTCDate(now);
  const state = statsState;
  if (!state.req && !state.up && !state.down) return;
  // 模块初始化时拿到的 Date.now() 在部分运行时不可靠，第一次真正处理请求时再对齐
  if (!state.lastFlush) state.lastFlush = now;
  const since = now - state.lastFlush;
  const byCount = state.req >= STATS_FLUSH_REQ;
  const byBytes = state.up + state.down >= STATS_FLUSH_BYTES;
  // 只有存在流量时才按时间落盘：单纯的面板/订阅请求不该产生 KV 写入
  const byTime = since >= STATS_FLUSH_MS && state.up + state.down > 0;
  // 按次数：每 1000 次写一次，不受间隔限制
  // 按流量：本 isolate 第一次攒够 16MB 就写，之后至少隔 10 分钟
  // 按时间：攒了 30 分钟且有流量时写一次（同样受 10 分钟间隔与每日上限约束）
  // 同一天第一次写时把当日写入次数清零
  if (state.day !== today) {
    state.day = today;
    state.dayWrites = 0;
  }
  // 单 isolate 每日写入硬上限：到顶就只累计不落盘，第二天自然恢复
  if (state.dayWrites >= STATS_MAX_WRITES) return;
  const allow = byCount
    || (byBytes && (state.writes === 0 || since >= STATS_MIN_GAP))
    || (byTime && since >= STATS_MIN_GAP);
  if (!allow) return;

  const take = { req: state.req, up: state.up, down: state.down };
  const key = 's:' + today + ':' + state.iso;
  state.req = 0;
  state.up = 0;
  state.down = 0;
  state.lastFlush = now;
  state.busy = true;
  try {
    const previous = await kv.get(key, 'json').catch(() => null);
    const next = {
      req: (previous && previous.req || 0) + take.req,
      up: (previous && previous.up || 0) + take.up,
      down: (previous && previous.down || 0) + take.down,
    };
    await kv.put(key, JSON.stringify(next));
    state.writes += 1;
    state.dayWrites += 1;
  } catch (error) {
    // 写失败就把计数还回去，下次一起写
    state.req += take.req;
    state.up += take.up;
    state.down += take.down;
  } finally {
    state.busy = false;
  }
}

// 把「今天之前」的分片合并成当天的合计（幂等，可多 isolate 并发触发）：
//   1. 算出该日所有 s: 分片之和，写成一条 d:<日期>（绝对覆盖写，不是累加）
//   2. 确认 d: 在之后才删那些分片
// 并发安全：写入的是「求和后的定值」，谁写都一样；真正换手时，写之前会再看一眼 d:
// 是否已被别的 isolate 写好——分片只在 d: 之后才会被删，所以只要看见 d: 存在，
// 就连「边删边算」的那个进程也不会把残缺的和写进去。
let statsMergeAt = 0;
let statsMergeBusy = false;

async function statsMerge(env) {
  if (!KV_ENABLED || statsMergeBusy) return;
  const kv = statsKV(env);
  if (!kv) return;
  const now = Date.now();
  if (statsMergeAt && now - statsMergeAt < STATS_MERGE_EVERY) return;
  statsMergeAt = now;
  statsMergeBusy = true;
  try {
    const today = statsUTCDate(now);
    let ops = STATS_MERGE_OPS;
    const byDate = new Map();
    let cursor;
    for (let i = 0; i < 8 && ops > 0; i++) {
      const page = await kv.list({ prefix: 's:', cursor });
      ops -= 1;
      for (const key of page.keys || []) {
        const name = key.name;
        const date = name.slice(2, 12);
        if (date >= today) continue; // 当天的分片还要继续写，不合并
        const list = byDate.get(date);
        if (list) list.push(name); else byDate.set(date, [name]);
      }
      if (page.list_complete || !page.cursor) break;
      cursor = page.cursor;
    }
    for (const [date, list] of byDate) {
      if (ops <= 0) break;
      const dayKey = 'd:' + date;
      let ready = await kv.get(dayKey, 'json').catch(() => null);
      ops -= 1;
      if (!ready) {
        // 需要 list.length 次 get + 1 次复查 + 1 次 put，不够就留到下次
        if (ops < list.length + 2) continue;
        const sum = statsZero();
        const chunk = 8;
        for (let i = 0; i < list.length; i += chunk) {
          const batch = list.slice(i, i + chunk);
          const rows = await Promise.all(batch.map((name) => kv.get(name, 'json').catch(() => null)));
          for (const row of rows) {
            if (!row) continue;
            sum.req += row.req || 0;
            sum.up += row.up || 0;
            sum.down += row.down || 0;
          }
        }
        ops -= list.length;
        // 全 0 不写：分片可能刚好还没传播过来，写个 0 会盖掉别的 isolate 已经写好的正确合计
        if (!(sum.req || sum.up || sum.down)) continue;
        const again = await kv.get(dayKey, 'json').catch(() => null);
        ops -= 1;
        if (again) {
          ready = again;
        } else {
          try {
            await kv.put(dayKey, JSON.stringify({ req: sum.req, up: sum.up, down: sum.down, at: now }));
            ready = { req: sum.req, up: sum.up, down: sum.down, at: now };
            ops -= 1;
          } catch (error) {
            ready = null;
          }
        }
      }
      // 分片不立刻删：等 d: 存在满 STATS_MERGE_GRACE 之后再删（见常量处的说明）
      if (!ready || ops < list.length) continue;
      if (!ready.at || now - ready.at < STATS_MERGE_GRACE) continue;
      const chunk = 8;
      for (let i = 0; i < list.length; i += chunk) {
        await Promise.all(list.slice(i, i + chunk).map((name) => kv.delete(name).catch(() => {})));
      }
      ops -= list.length;
    }
  } finally {
    statsMergeBusy = false;
  }
}

function statsKick() {
  if (!KV_ENABLED) return;
  const run = () => Promise.all([statsFlush(runtimeEnv), statsMerge(runtimeEnv)]).catch(() => {});
  if (runtimeCtx && typeof runtimeCtx.waitUntil === 'function') runtimeCtx.waitUntil(run());
  else run();
}

// 面板读取：本 isolate 缓存 10 秒，避免一次刷新就打十几次 list
async function statsSnapshot(env) {
  const kv = statsKV(env);
  if (!kv) return null;
  const now = Date.now();
  if (statsState.cached && now - statsState.cachedAt < 10000) return statsState.cached;
  const today = statsUTCDate(now);
  const month = statsMonthOf(today);
  const dayOfMonth = Number(today.slice(8, 10));
  const weekday = (new Date(today + 'T00:00:00Z').getUTCDay() + 6) % 7; // 周一算 0
  const weekStart = statsDateShift(today, -weekday);
  const prevMonth = statsMonthOf(statsDateShift(today.slice(0, 7) + '-01', -1));

  const { days } = await statsMonthRows(kv, month);
  const at = (date) => days.get(date) || statsZero();
  const todaySum = at(today);
  const weekSum = statsZero();
  for (let date = weekStart; date <= today; date = statsDateShift(date, 1)) {
    const one = at(date);
    weekSum.req += one.req;
    weekSum.up += one.up;
    weekSum.down += one.down;
  }
  const monthSum = statsZero();
  for (const slot of days.values()) {
    monthSum.req += slot.req;
    monthSum.up += slot.up;
    monthSum.down += slot.down;
  }
  const archived = await kv.get('m:' + month, 'json').catch(() => null);
  if (archived) {
    monthSum.req += archived.req || 0;
    monthSum.up += archived.up || 0;
    monthSum.down += archived.down || 0;
  }

  // 上月：已归档的只读合计；还没归档的先算出来，再折成 m:<上月> 并删掉每日分片
  let prevSum = statsZero();
  const prevArchived = await kv.get('m:' + prevMonth, 'json').catch(() => null);
  if (prevArchived) {
    prevSum = { req: prevArchived.req || 0, up: prevArchived.up || 0, down: prevArchived.down || 0 };
  } else {
    const prevRows = await statsMonthRows(kv, prevMonth);
    prevSum = statsSumRows(prevRows.names, prevRows.days);
    if (prevRows.names.length) {
      await kv.put('m:' + prevMonth, JSON.stringify(prevSum));
      const chunk = 8;
      for (let i = 0; i < prevRows.names.length; i += chunk) {
        await Promise.all(prevRows.names.slice(i, i + chunk).map((name) => kv.delete(name).catch(() => {})));
      }
    }
  }

  const archive = await statsArchiveSum(kv);
  const total = {
    req: monthSum.req + archive.req,
    up: monthSum.up + archive.up,
    down: monthSum.down + archive.down,
  };

  const chart = [];
  for (let d = 1; d <= dayOfMonth; d++) {
    const date = month + '-' + (d < 10 ? '0' + d : String(d));
    const one = at(date);
    chart.push({ day: d, up: one.up, down: one.down });
  }

  const snap = {
    todayLabel: today,
    monthLabel: month,
    prevMonthLabel: prevMonth,
    today: todaySum,
    week: weekSum,
    month: monthSum,
    prev: prevSum,
    total,
    chart,
    hasPrev: !!(prevSum.req || prevSum.up || prevSum.down),
    at: now,
  };
  statsState.cached = snap;
  statsState.cachedAt = now;
  return snap;
}

function statsBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  const digits = value >= 100 || i === 0 ? 0 : 1;
  const text = value.toFixed(digits).replace(/\.0$/, '');
  return text + ' ' + units[i];
}

function statsCount(n) {
  return String(Math.round(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// 纵轴取整：步长按 1 / 2 / 2.5 / 5 × 10^n 找，保证刻度都是整数倍，顶上刚好包住最大值
function statsAxis(max) {
  const span = Math.max(max || 0, 1);
  // 先定单位（B/KB/MB/GB/TB），再在单位内取 1 / 2 / 5 / 10 的整倍步长，
  // 这样刻度永远是「25 MB / 50 MB / 75 MB」这种整数，不会出现 23.8 MB
  const units = [1, 1024, 1024 * 1024, 1024 * 1024 * 1024, 1024 * 1024 * 1024 * 1024];
  let unit = 1;
  for (const one of units) if (span / one >= 1) unit = one;
  const scale = span / unit;
  const target = scale / 4;
  const pow = Math.pow(10, Math.floor(Math.log10(target)));
  const norm = target / pow;
  const mult = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  const step = Math.max(1, mult * pow * unit);
  const axisMax = Math.ceil(span / step) * step;
  const ticks = [];
  for (let v = 0; v <= axisMax + step / 2; v += step) ticks.push(v);
  return { axisMax, ticks };
}

// 点上的数值用短单位，避免长标签压线
function statsCompact(bytes) {
  if (!bytes) return '0';
  const units = ['B', 'K', 'M', 'G', 'T'];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  const text = value >= 10 || i === 0 ? String(Math.round(value)) : String(Math.round(value * 10) / 10);
  return text + units[i];
}

// 单个系列画一张图：上行 / 下行 / 总计各一张，竖直排开
function chartSeries(items, pick, dash, showX) {
  let max = 0;
  for (const item of items) max = Math.max(max, pick(item));
  const { axisMax, ticks } = statsAxis(max);
  const n = items.length;
  const w = 720;
  const h = 150;
  const xPct = (i) => (100 * i) / (n - 1);
  const yPct = (v) => 100 - (100 * v) / axisMax;
  const xAt = (i) => (w * i) / (n - 1);
  const yAt = (v) => h - (h * v) / axisMax;

  const grid = ticks.map((value) =>
    '<line x1="0" y1="' + yAt(value).toFixed(1) + '" x2="' + w + '" y2="' + yAt(value).toFixed(1) +
    '" stroke="var(--line)" stroke-width="1" vector-effect="non-scaling-stroke"/>').join('');

  const ordered = ticks.slice().reverse();
  const yLabels = ordered.map((value, i) => {
    const shift = i === 0 ? '0' : i === ordered.length - 1 ? '-100%' : '-50%';
    return '<span style="top:' + yPct(value).toFixed(3) + '%;transform:translateY(' + shift + ')">' + statsBytes(value) + '</span>';
  }).join('');

  const dots = items.map((item, i) => {
    const v = pick(item);
    return '<i class="dot' + (dash ? ' hollow' : ' solid') + '" style="left:' + xPct(i).toFixed(3) + '%;top:' + yPct(v).toFixed(3) + '%"></i>' +
      '<span class="dot-tip" style="left:' + xPct(i).toFixed(3) + '%;top:' + yPct(v).toFixed(3) + '%" title="' +
      item.day + ' 日 · ' + statsBytes(v) + '"></span>';
  }).join('');

  // 每个点都显示数值（不再按天跳着标）
  const values = items.map((item, i) => {
    const last = i === n - 1;
    const shift = i === 0 ? '0' : last ? '-100%' : '-50%';
    return '<span class="val" style="left:' + xPct(i).toFixed(3) + '%;top:' + yPct(pick(item)).toFixed(3) + '%;transform:translate(' + shift + ',-150%)">' +
      statsCompact(pick(item)) + '</span>';
  }).join('');

  const xLabels = showX ? items.map((item, i) => {
    const last = i === n - 1;
    if (!(item.day === 1 || item.day % 5 === 0 || last)) return '';
    const shift = i === 0 ? '0' : last ? '-100%' : '-50%';
    return '<span style="left:' + xPct(i).toFixed(3) + '%;transform:translateX(' + shift + ')">' + item.day + '</span>';
  }).join('') : '';

  const path = items
    .map((item, i) => (i ? 'L' : 'M') + xAt(i).toFixed(1) + ' ' + yAt(pick(item)).toFixed(1))
    .join(' ');

  let out = '<div class="plot">' +
    '<div class="yaxis">' + yLabels + '</div>' +
    '<div class="canvas">' +
    '<svg class="svg" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" role="img">' +
    grid +
    '<path d="' + path + '" fill="none" stroke="var(--fg)" stroke-width="1.6"' +
    (dash ? ' stroke-dasharray="4 3"' : '') +
    ' vector-effect="non-scaling-stroke" stroke-linejoin="round"/>' +
    '</svg>' + dots + values +
    '</div></div>';
  if (showX) out += '<div class="xaxis">' + xLabels + '</div>';
  return out;
}

function trafficChart(chart) {
  if (!chart || chart.length < 2) {
    return '<p class="note">这个月还没有两天的数据，暂时画不出折线。</p>';
  }
  const part = (title, inner) => '<div class="chart-part"><h3>' + title + '</h3>' + inner + '</div>';
  return '<div class="charts">' +
    part('上行', chartSeries(chart, (item) => item.up, true, false)) +
    part('下行', chartSeries(chart, (item) => item.down, false, false)) +
    part('总计', chartSeries(chart, (item) => item.up + item.down, false, true)) +
    '</div>';
}

function statsRow(label, value) {
  return '<div class="kv"><span>' + escapeHtml(label) + '</span><b>' + value + '</b></div>';
}

function trafficBody(snapshot, blocked) {
  if (!KV_ENABLED) {
    return '<section><h2>流量统计</h2>' +
      statsRow('状态', '未开启') +
      '<p class="note">开启 KV 才能统计。关闭状态下不统计、也不写 KV：把文件顶部用户配置里的 <code>KV_ENABLED</code> 改成 <code>true</code>，' +
      '再给项目绑定一个变量名为 <code>STATS</code> 的 KV 命名空间，重新部署后本页开始累计。</p></section>';
  }
  if (blocked || !snapshot) {
    return '<section><h2>流量统计</h2>' +
      statsRow('状态', '已开启，但未绑定 KV') +
      '<p class="note">统计已经打开，但项目没有绑定名为 <code>STATS</code> 的 KV 命名空间，代理与订阅请求会直接返回 503。' +
      '绑定后重新部署即可。</p></section>';
  }
  const pct = Math.min(100, Math.round((snapshot.today.req / STATS_QUOTA) * 1000) / 10);
  const card = (title, item, extra = '') =>
    '<div class="card"><h3>' + title + '</h3>' +
    statsRow('上行', statsBytes(item.up)) +
    statsRow('下行', statsBytes(item.down)) +
    statsRow('合计', statsBytes(item.up + item.down)) +
    extra + '</div>';
  const quota =
    statsRow('请求次数', statsCount(snapshot.today.req) + ' / ' + statsCount(STATS_QUOTA)) +
    '<div class="meter"><i style="width:' + pct + '%"></i></div>';
  return '<section><h2>流量统计</h2>' +
    '<p class="note">统计日 ' + escapeHtml(snapshot.todayLabel) + '，按 UTC 自然日统计（北京时间早上 8 点换日）。' +
    '请求次数包含代理连接、订阅拉取与面板访问。</p>' +
    '<p class="note">口径：上行 = 客户端发往目标，下行 = 目标发回客户端（Worker 侧实际读写的字节）。</p>' +
    '</section>' +
    '<div class="cards">' +
    card('今日', snapshot.today, quota) +
    card('本周', snapshot.week) +
    card('本月（' + snapshot.monthLabel + '）', snapshot.month) +
    card('累计', snapshot.total) +
    (snapshot.hasPrev ? card('上月（' + snapshot.prevMonthLabel + '）', snapshot.prev) : '') +
    '</div>' +
    '<section><h2>本月每日</h2>' + trafficChart(snapshot.chart) + '</section>';
}

const escapeHtml = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[char]));

// 站点图标：Clash 小蓝猫（官方 logo 贝塞尔曲线描迹，纯矢量）；只在密码路径下提供
const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="Clash"><defs><linearGradient id="g" gradientUnits="objectBoundingBox" x1="0" y1="0.15" x2="0" y2="0.85"><stop offset="0.00" stop-color="#FBB86E"/><stop offset="0.14" stop-color="#F7AE62"/><stop offset="0.29" stop-color="#F4A254"/><stop offset="0.43" stop-color="#EE923F"/><stop offset="0.57" stop-color="#E87D26"/><stop offset="0.71" stop-color="#E1680C"/><stop offset="0.86" stop-color="#E0660A"/><stop offset="1.00" stop-color="#E0660A"/></linearGradient></defs><path fill="url(#g)" d="M357.9 83.7c5.1 -0.3 6 8.6 7.2 13.5c2.3 9.3 4.1 18.6 6 28c5.8 29.2 10.2 58.6 15 88c7.3 44.7 13.5 89.6 18.9 134.6c1.7 14 3.5 28 4.7 42.1c0.4 5 0.8 10 1 15.1c0.1 2.8 0.5 5.9 -1 8.3c-0.9 1.5 -3.2 1.4 -5 1.8c-3.4 0.7 -6.8 1.2 -10.2 1.6c-9.5 1 -19.1 1.3 -28.6 1.9c-29.8 1.9 -59.7 1.7 -89.5 1.9c-40.5 0.3 -81 0.2 -121.4 -2.8c-5.9 -0.4 -11.9 -0.9 -17.7 -2c-1.5 -0.3 -3.1 -0.5 -4.6 -1.2c-1.1 -0.5 -2.2 -1.5 -3.4 -1.5c-6.2 -0.3 -12.4 -0.3 -18.5 -1.3c-11.2 -1.8 -22.6 -6.2 -31.1 -13.6c-5.7 -4.9 -10.6 -11.2 -13.6 -18.2c-5.5 -12.9 -5.5 -29.1 0 -42c3.5 -8.4 10.3 -15.6 17.8 -20.7c6.4 -4.3 14.2 -8.1 21.8 -7.4c3.4 0.3 8 4 7.1 7.3c-1.3 4.4 -6.8 6.3 -10.6 8.9c-6.4 4.4 -12.9 9.6 -16.2 16.6c-2.4 5.2 -2.6 11.3 -2.2 17c0.6 7.4 5.2 14.6 10.8 19.4c5.3 4.5 12.4 6.8 19.3 8c4.3 0.7 8.6 1.2 12.9 1.5c1.2 0.1 3.2 0.6 3.6 -0.6c0.8 -1.8 0.3 -3.8 0.5 -5.7c0.6 -6.5 1.2 -13.1 1.9 -19.6c1.6 -15.6 3.3 -31.1 5.1 -46.7c6 -50.9 12.7 -101.7 20.6 -152.4c2.6 -17 5.5 -33.9 8.9 -50.8c1.2 -5.8 2.4 -11.6 4 -17.3c1 -3.8 1.7 -8.2 4.4 -11.1c1 -1.1 3 -0.8 4.4 -0.2c5.9 2.4 10.5 7.5 14.5 12.5c7 8.7 13 18.2 18.7 27.9c2.9 5 5.7 10.1 8.6 15.1c0.4 0.7 1.2 1.3 2 1.3c2.9 0 5.6 -1.3 8.4 -1.9c4.3 -0.8 8.6 -1.7 13 -2c12.2 -0.8 24.4 -1.4 36.6 -1c9.1 0.3 18.1 1.4 27.1 3c1.9 0.3 3.8 0.7 5.7 1.1c1.9 0.3 4.1 1.6 5.7 0.5c1.4 -1 1.7 -3 2.4 -4.6c1.5 -3.4 3.3 -6.7 5 -10c5.2 -10.1 10.4 -20.1 16.8 -29.4c3.4 -5 6.9 -11.9 12.9 -12.8z"/><g fill="#fff"><circle cx="211.5" cy="215" r="14.7"/><circle cx="334.5" cy="215" r="14.7"/><path d="M270.4 245.9c2.6 -0.4 4.1 3.3 6.1 5.1c0.7 0.7 1.7 1 2.6 1.3c2.8 1 5.9 -1 8.9 -0.8c0.6 0 1.5 0.7 1.3 1.3c-0.5 1.4 -2.5 1.6 -3.9 2.1c-3.1 1.1 -7 0.7 -9.8 -0.9c-1.8 -1 -3.6 -4.6 -5.3 -3.3c-2.1 1.6 -4 3.7 -6.6 4.6c-2.5 0.9 -5.5 0.6 -8 -0.4c-1.1 -0.4 -2.7 -0.8 -3 -2c-0.4 -1.5 3 -1 4.5 -0.5c1.5 0.5 3.2 0.2 4.9 0.2c3.6 -0.1 5.9 -4.1 8.4 -6.6z"/></g></svg>';

// ---------------- 客户端下载页（FlClash / Clash for Windows / Meta / Verge / v2rayN） ----------------
const CLIENTS = {
  flclash: {
    key: 'flclash',
    title: 'FlClash',
    repo: 'concord-net/FlClash',
    desc: 'Windows / macOS / Linux / Android，界面简洁，支持 Clash 订阅',
    platforms: 'Windows / macOS / Linux / Android',
  },
  cfw: {
    key: 'cfw',
    title: 'Clash for Windows',
    repo: 'Z-Siqi/Clash-for-Windows_Chinese',
    desc: 'Windows 桌面客户端，汉化改进版（支持 Mihomo 内核），支持 Clash 订阅',
    platforms: 'Windows',
  },
  meta: {
    key: 'meta',
    title: 'Clash Meta for Android',
    repo: 'MetaCubeX/ClashMetaForAndroid',
    desc: '仅 Android，Mihomo 内核，功能最全',
    platforms: 'Android',
  },
  verge: {
    key: 'verge',
    title: 'Clash Verge Rev',
    repo: 'clash-verge-rev/clash-verge-rev',
    desc: 'Windows / macOS / Linux 桌面客户端，Mihomo 内核',
    platforms: 'Windows / macOS / Linux',
  },
  v2rayn: {
    key: 'v2rayn',
    title: 'v2rayN',
    repo: '2dust/v2rayN',
    desc: 'Windows / macOS / Linux 桌面客户端，支持 v2ray / VLESS / Trojan 订阅',
    platforms: 'Windows / macOS / Linux',
  },
};
const CLIENT_ORDER = ['flclash', 'cfw', 'meta', 'verge', 'v2rayn'];
const RELEASE_CACHE = new Map();
const RELEASE_TTL = 10 * 60 * 1000;
const KEEP_EXT = ['.apk', '.exe', '.msi', '.zip', '.7z', '.dmg', '.pkg', '.deb', '.rpm', '.appimage', '.tar.gz'];
const SKIP_EXT_RE = /\.sig$|\.blockmap$|\.json$|\.ya?ml$|\.txt$/;

function keepAsset(name) {
  const lower = name.toLowerCase();
  if (SKIP_EXT_RE.test(lower)) return false;
  return KEEP_EXT.some((ext) => lower.endsWith(ext));
}

async function githubLatestTag(repo) {
  const res = await fetch('https://github.com/' + repo + '/releases/latest', {
    redirect: 'follow',
    headers: { 'user-agent': 'cfnode-worker' },
  });
  const finalUrl = res.url || '';
  const tag = finalUrl.split('/tag/')[1] || '';
  if (tag) return tag;
  const atom = await fetch('https://github.com/' + repo + '/releases.atom', { headers: { 'user-agent': 'cfnode-worker' } });
  if (!atom.ok) throw new Error('atom HTTP ' + atom.status);
  const xml = await atom.text();
  const link = xml.match(/<link[^>]+href="https:\/\/github\.com\/[^"]+\/releases\/tag\/([^"]+)"/);
  if (link) return link[1];
  const title = xml.match(/<title>([^<]+)<\/title>/g);
  if (title && title.length > 1) return title[1].replace(/<\/?title>/g, '');
  throw new Error('拿不到 latest tag');
}

async function assetsFromExpanded(repo, tag) {
  const res = await fetch('https://github.com/' + repo + '/releases/expanded_assets/' + tag, {
    headers: { 'user-agent': 'cfnode-worker' },
  });
  if (!res.ok) throw new Error('expanded_assets HTTP ' + res.status);
  const html = await res.text();
  const assets = [];
  const re = /href="(\/[^"]+\/releases\/download\/[^"]+)"[\s\S]{0,240}?<span class="text-bold">([^<]+)<\/span>/g;
  let match;
  while ((match = re.exec(html))) {
    const href = match[1];
    const name = match[2].trim();
    if (!keepAsset(name)) continue;
    const tail = html.slice(match.index, match.index + 260);
    const parsed = parseHumanSize(tail);
    assets.push({
      name,
      size: parsed >= 1024 && parsed <= 4 * 1024 * 1024 * 1024 ? parsed : 0,
      url: 'https://github.com' + href,
      dl: 0,
    });
  }
  return {
    tag,
    name: tag,
    published: '',
    htmlUrl: 'https://github.com/' + repo + '/releases/tag/' + tag,
    assets,
  };
}

async function loadReleaseViaApi(client) {
  const res = await fetch('https://api.github.com/repos/' + client.repo + '/releases/latest', {
    headers: { 'user-agent': 'cfnode-worker', accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error('GitHub API HTTP ' + res.status);
  const json = await res.json();
  return {
    tag: json.tag_name || '',
    name: json.name || json.tag_name || '',
    published: json.published_at || '',
    htmlUrl: json.html_url || ('https://github.com/' + client.repo + '/releases/latest'),
    assets: (json.assets || [])
      .filter((a) => keepAsset(a.name))
      .map((a) => ({ name: a.name, size: a.size, url: a.browser_download_url, dl: a.download_count || 0 })),
  };
}

async function loadRelease(client) {
  const cached = RELEASE_CACHE.get(client.key);
  if (cached && cached.data && Date.now() - cached.at < RELEASE_TTL) return cached;
  const entry = { at: Date.now(), data: null, error: '' };
  const problems = [];
  try {
    const tag = await githubLatestTag(client.repo);
    const html = await assetsFromExpanded(client.repo, tag);
    if (html.assets.length) {
      entry.data = html;
    } else {
      problems.push('发布页没有安装包');
    }
  } catch (error) {
    problems.push('发布页 ' + ((error && error.message) || error));
  }
  if (!entry.data) {
    try {
      const api = await loadReleaseViaApi(client);
      if (api.assets.length) entry.data = api;
      else problems.push('API 没有安装包');
    } catch (error) {
      problems.push('API ' + ((error && error.message) || error));
    }
  }
  if (entry.data && entry.data.assets.some((a) => !a.size)) {
    try { await fillSizes(entry.data.assets); } catch (error) {}
  }
  entry.error = entry.data ? '' : problems.join(' / ');
  RELEASE_CACHE.set(client.key, entry);
  return entry;
}

function parseHumanSize(text) {
  const m = String(text || '').match(/(\d+(?:\.\d+)?)\s*(GB|MB|KB|Bytes?|B)/i);
  if (!m) return 0;
  const value = Number(m[1]);
  const unit = m[2].toUpperCase();
  if (unit === 'GB') return Math.round(value * 1024 * 1024 * 1024);
  if (unit === 'MB') return Math.round(value * 1024 * 1024);
  if (unit === 'KB') return Math.round(value * 1024);
  return Math.round(value);
}

async function fillSizes(assets) {
  const targets = assets.filter((a) => !a.size).slice(0, 24);
  if (!targets.length) return;
  await Promise.all(targets.map(async (a) => {
    try {
      const res = await fetch(a.url, { method: 'HEAD', redirect: 'follow', headers: { 'user-agent': 'cfnode-worker' } });
      const len = Number(res.headers.get('content-length') || 0);
      if (len > 0) a.size = len;
    } catch (error) {}
  }));
}

function platformOf(name) {
  const n = name.toLowerCase();
  if (n.includes('android') || n.endsWith('.apk')) return 'Android';
  if (n.includes('linux') || /\.(deb|rpm|appimage)$/.test(n)) return 'Linux';
  if (n.includes('macos') || n.includes('darwin') || n.includes('osx') || /\.(dmg|pkg)$/.test(n) || n.includes('aarch64.app')) return 'macOS';
  if (n.includes('windows') || /\.(exe|msi)$/.test(n) || n.includes('win')) return 'Windows';
  return '其他';
}

function humanSize(bytes) {
  if (!bytes) return '';
  if (bytes >= 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  return Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

async function handleDownloadPage(request, clientKey) {
  const client = CLIENTS[clientKey] || CLIENTS.flclash;
  const url = new URL(request.url);
  const base = url.origin + '/' + PASSWORD;
  const cached = await loadRelease(client);
  const data = cached.data;
  const total = data ? data.assets.length : 0;

  const groups = ['Windows', 'macOS', 'Linux', 'Android', '其他'];
  const sections = [];
  if (total) {
    const bucket = new Map(groups.map((g) => [g, []]));
    for (const a of data.assets) bucket.get(platformOf(a.name)).push(a);
    for (const g of groups) {
      const list = bucket.get(g);
      if (!list.length) continue;
      const rows = list.map((a) => {
        const viaWorker = base + '/dl?u=' + encodeURIComponent(a.url);
        const size = humanSize(a.size);
        const tags = (size ? '<span class="tag">' + escapeHtml(size) + '</span>' : '') +
          (a.dl ? '<span class="tag">下载 ' + a.dl + ' 次</span>' : '');
        return '      <div class="row">\n' +
          '        <div class="meta"><span class="name">' + escapeHtml(a.name) + '</span>' + tags + '</div>\n' +
          '        <div class="act"><a class="btn solid" href="' + escapeHtml(viaWorker) + '">通过本站下载</a>' +
          '<a class="btn" href="' + escapeHtml(a.url) + '" target="_blank" rel="noopener">GitHub 直链</a></div>\n' +
          '      </div>';
      });
      sections.push('  <section>\n    <h2>' + escapeHtml(g) + ' · ' + list.length + ' 个文件</h2>\n    <div class="rows">\n' +
        rows.join('\n') + '\n    </div>\n  </section>');
    }
  }

  const releasesUrl = data ? data.htmlUrl : 'https://github.com/' + client.repo + '/releases/latest';
  const others = CLIENT_ORDER.filter((k) => k !== client.key)
    .map((k) => '<a class="btn" href="' + escapeHtml(base) + '/download/' + k + '">' + escapeHtml(CLIENTS[k].title) + '</a>')
    .join('');

  const facts = data
    ? '<div class="kv"><span class="k">版本</span><span class="v">' + escapeHtml(data.tag || data.name || '') + '</span></div>' +
      (data.published ? '<div class="kv"><span class="k">发布</span><span class="v">' + escapeHtml(data.published.slice(0, 10)) + '</span></div>' : '') +
      '<div class="kv"><span class="k">文件数</span><span class="v">' + total + '</span></div>'
    : '<div class="kv"><span class="k">状态</span><span class="v">读取失败：' + escapeHtml(cached.error || '未知原因') + '</span></div>';

  const body =
    '<div class="act" style="margin:0 0 14px;flex-wrap:wrap">' +
      '<a class="btn" href="' + escapeHtml(base) + '/download">← 返回下载客户端</a>' +
      others +
      '<a class="btn" href="' + escapeHtml(releasesUrl) + '" target="_blank" rel="noreferrer">GitHub 发布页</a>' +
    '</div>' +
    '<section><h2>' + escapeHtml(client.title) + '</h2>' + facts +
      '<div class="kv"><span class="k">说明</span><span class="v">' + escapeHtml(client.desc) + '</span></div></section>' +
    (total ? sections.join('\n') : '');

  return new Response(panelShell('download', client.title + ' 下载', body, ''), {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function handleDownloadProxy(url) {
  const target = url.searchParams.get('u') || '';
  // 只允许这几个客户端官方仓库的 release 资源
  const allowed = /^https:\/\/github\.com\/(?:(?:chen08209|concord-net)\/FlClash|Z-Siqi\/Clash-for-Windows_Chinese|MetaCubeX\/ClashMetaForAndroid|clash-verge-rev\/clash-verge-rev|2dust\/v2rayN)\/releases\/download\//i.test(target);
  if (!allowed) return new Response('只允许下载官方客户端安装包', { status: 400 });
  try {
    const res = await fetch(target, { headers: { 'user-agent': 'cfnode-worker' }, redirect: 'follow' });
    if (!res.ok) return new Response('下载失败：GitHub 返回 ' + res.status, { status: 502 });
    let name = 'download';
    try {
      name = decodeURIComponent(new URL(target).pathname.split('/').pop() || 'download');
    } catch (error) {}
    const headers = new Headers(res.headers);
    headers.set('content-disposition', 'attachment; filename="' + name.replace(/["\\]/g, '') + '"');
    headers.set('cache-control', 'no-store');
    return new Response(res.body, { status: 200, headers });
  } catch (error) {
    return new Response('下载失败：' + ((error && error.message) || error), { status: 502 });
  }
}

async function handleSelftest(request) {
  const hostName = request.headers.get('Host') || new URL(request.url).host;
  const checks = {};

  try {
    const probe = new ReadableStream({ start() {} });
    if (probe && typeof probe.cancel === 'function') probe.cancel().catch(() => {});
    checks.streamConstructors = 'ok（本文件不依赖它，仅供参考）';
  } catch (error) {
    checks.streamConstructors = 'blocked: ' + ((error && error.message) || error);
  }

  // 真连一次并收发数据：connect() 返回只是「拿到 socket」，握手要等第一次写
  async function probeTcp(hostname, port) {
    const label = 'tcp ' + hostname + ':' + port;
    const started = Date.now();
    let socket = null;
    try {
      socket = await connectWithTimeout({ hostname, port }, 8000);
      const writer = socket.writable.getWriter();
      await writer.write(textEncoder.encode('GET / HTTP/1.1\r\nHost: ' + hostname + '\r\nConnection: close\r\n\r\n'));
      writer.releaseLock();
      const reader = socket.readable.getReader();
      const race = await Promise.race([
        reader.read(),
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 6000)),
      ]);
      try { reader.releaseLock(); } catch (error) {}
      if (race && race.timeout) {
        checks[label] = 'fail: 读超时';
      } else if (race && race.value) {
        const head = new TextDecoder().decode(toBytes(race.value)).split('\r\n')[0];
        checks[label] = 'ok ' + (Date.now() - started) + 'ms 「' + head.slice(0, 40) + '」';
      } else {
        checks[label] = 'fail: 连接被关闭（没有返回数据）';
      }
    } catch (error) {
      checks[label] = 'fail: ' + ((error && error.message) || error);
    } finally {
      closeSocket(socket);
    }
  }

  // 故意选非 Cloudflare 的目标：Worker 的 connect() 不允许连 Cloudflare 自己的 IP
  const httpCount = httpProxyCache.list.length;
  const socksCount = (httpProxyCache.socks || []).length;
  checks.proxyList = (httpCount || socksCount)
    ? 'ok http ' + httpCount + ' / socks5 ' + socksCount + '（' + (httpProxyCache.geo ? '带地区，按就近排序' : '纯列表') + '，已缓存）'
    : '（尚未加载，首次访问需走代理的站点时才拉取）';

  await probeTcp('www.baidu.com', 80);
  await probeTcp('www.qq.com', 80);

  const failed = Object.values(checks).filter((value) => String(value).startsWith('fail')).length;
  return new Response(JSON.stringify({
    ok: failed === 0,
    host: hostName,
    uuid: userID,
    wsPath: WS_PATH,
    passwordPath: '/' + PASSWORD + '/',
    nodeMode: '每次请求重新生成（无缓存）',
    checks,
  }, null, 2), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
/* ---------------- 面板：侧栏 + 四个页面（下载页沿用旧版样式） ---------------- */
const REPO_SLUG = 'LhyCloud/Cloudflare-Free-Proxy';
const REPO_NAME = REPO_SLUG.split('/').pop();
const REPO_URL = 'https://github.com/' + REPO_SLUG;
const PANEL_BASE = '/' + PASSWORD;

const PANEL_MENU = [
  { key: 'home', label: '首页', href: PANEL_BASE + '/', icon: 'home' },
  { key: 'proxy', label: '节点列表', href: PANEL_BASE + '/proxy', icon: 'nodes' },
  { key: 'traffic', label: '流量统计', href: PANEL_BASE + '/traffic', icon: 'meter' },
  { key: 'download', label: '下载客户端', href: PANEL_BASE + '/download', icon: 'download' },
  { key: 'settings', label: '安全设置', href: PANEL_BASE + '/settings', icon: 'settings' },
  { key: 'github', label: '关于本站', href: PANEL_BASE + '/github', icon: 'info' },
];

const PANEL_ICONS = {
  home: '<path d="M3.2 10.6 12 3.2l8.8 7.4"/><path d="M5.6 9.6V20.8h12.8V9.6"/>',
  nodes: '<rect x="3.4" y="3.4" width="7.2" height="7.2" rx="1.6"/><rect x="13.4" y="3.4" width="7.2" height="7.2" rx="1.6"/><rect x="3.4" y="13.4" width="7.2" height="7.2" rx="1.6"/><rect x="13.4" y="13.4" width="7.2" height="7.2" rx="1.6"/>',
  meter: '<path d="M4.2 19.6h15.6"/><path d="M7.6 19.6v-7.2"/><path d="M12 19.6V5.4"/><path d="M16.4 19.6v-4.8"/>',
  download: '<path d="M12 3.4v11.2"/><path d="M7.6 10.4 12 14.8l4.4-4.4"/><path d="M4 19.6h16"/>',
  info: '<circle cx="12" cy="12" r="8.4"/><path d="M12 11.2v5.4"/><path d="M12 7.8v.9"/>',
  settings: '<path d="M12 3.4 5.4 6v5.6c0 4.1 2.7 7.3 6.6 9 3.9-1.7 6.6-4.9 6.6-9V6z"/><path d="M9.5 12.1l1.8 1.8 3.4-3.6"/>',
  fold: '<path d="M14.2 6.2 8.4 12l5.8 5.8"/>',
};

function panelIcon(name, size) {
  const body = PANEL_ICONS[name];
  if (!body) return '';
  const px = size || 18;
  return '<svg class="ico" width="' + px + '" height="' + px + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
}

const PANEL_CSS = `
/* 流量统计 / 提示条 */
.note{margin:10px 0 0;color:var(--dim);font-size:13px;line-height:1.75}
.note code{padding:1px 5px;border:1px solid var(--line);border-radius:5px;background:var(--fill);font-size:12px}
.warn{margin:0 0 14px;padding:10px 12px;border:1px solid var(--line);border-radius:9px;background:var(--fill);font-size:13px;line-height:1.7}
.cards{display:grid;gap:12px;grid-template-columns:repeat(4,minmax(0,1fr));margin:0 0 18px}
.cards .card{border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.cards .card h3{margin:0 0 8px;font-size:13px;font-weight:600;color:var(--dim)}
@media (max-width:1080px){.cards{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:640px){.cards{grid-template-columns:1fr}}
.charts{margin:2px 0 0}
.charts .chart-part{position:relative}
.charts .chart-part+.chart-part{margin-top:20px}
.charts .chart-part h3{margin:0 0 6px;font-size:12px;font-weight:600;color:var(--dim)}
.charts .plot{position:relative;height:150px;padding-left:54px}
.charts .canvas{position:relative;height:150px}
.charts .svg{display:block;width:100%;height:150px}
.charts .dot{position:absolute;box-sizing:content-box;width:5px;height:5px;min-width:0;padding:0;border:0;margin:-2.5px 0 0 -2.5px;border-radius:50%;background:var(--fg);z-index:2}
.charts .dot.solid{background:var(--fg)}
.charts .dot.hollow{background:var(--bg);border:1.5px solid var(--dim)}
.charts .val{position:absolute;font-size:10px;line-height:1;color:var(--dim);white-space:nowrap;z-index:2}
.charts .dot-tip{position:absolute;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;z-index:3}
.charts .yaxis{position:absolute;left:0;top:0;bottom:0;width:48px;font-size:11px;line-height:1;color:var(--dim)}
.charts .yaxis span{position:absolute;right:6px}
.charts .xaxis{position:relative;height:16px;margin:4px 0 0 54px;font-size:11px;line-height:1;color:var(--dim)}
.charts .xaxis span{position:absolute;top:0;white-space:nowrap}
.legend{display:flex;gap:16px;align-items:center;font-size:12px;color:var(--dim);margin-top:4px}
.legend .ln{display:inline-block;width:18px;height:0;border-top:2px solid var(--fg);vertical-align:middle;margin-right:6px}
.legend .ln.dash{border-top-style:dashed;border-top-color:var(--dim)}
.meter{height:6px;margin:10px 0 0;border-radius:99px;background:var(--fill);overflow:hidden}
.meter i{display:block;height:100%;background:var(--ink)}
:root{
  --bg:#fbfbfa;--fg:#1b1b1a;--dim:#75756f;--line:#e6e5e0;--fill:#f1f0ea;--ink:#1b1b1a;--inkfg:#fbfbfa;
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
}
@media (prefers-color-scheme:dark){
  :root{--bg:#111110;--fg:#e7e7e3;--dim:#8b8b84;--line:#282826;--fill:#1a1a19;--ink:#e7e7e3;--inkfg:#111110}
}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{background:var(--bg);color:var(--fg);font:14px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
a{color:inherit}
.app{display:flex;min-height:100vh;align-items:stretch}
.side{width:212px;flex:none;border-right:1px solid var(--line);background:var(--bg);display:flex;flex-direction:column;gap:2px;padding:14px 10px;position:sticky;top:0;height:100vh}
.brand{display:flex;align-items:center;gap:9px;padding:4px 8px 12px;min-width:0}
.brand img{width:24px;height:24px;flex:none}
.brand .t{font-weight:620;font-size:14px;letter-spacing:.2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.nav{display:flex;flex-direction:column;gap:2px}
.nav a{display:flex;align-items:center;gap:9px;padding:8px 9px;border-radius:8px;text-decoration:none;color:var(--dim);white-space:nowrap}
.nav a:hover{background:var(--fill);color:var(--fg)}
.nav a.on{background:var(--fill);color:var(--fg);font-weight:560}
.nav .lbl{overflow:hidden;text-overflow:ellipsis}
.ico{flex:none}
.spacer{flex:1}
.fold{display:flex;align-items:center;gap:9px;background:none;border:0;color:var(--dim);padding:8px 9px;border-radius:8px;cursor:pointer;font:inherit}
.fold:hover{background:var(--fill);color:var(--fg)}
.app.folded .side{width:58px}
.app.folded .brand .t,.app.folded .nav .lbl,.app.folded .fold .lbl{display:none}
.app.folded .nav a,.app.folded .fold,.app.folded .brand{justify-content:center;padding-left:0;padding-right:0}
.main{flex:1;min-width:0;padding:22px 24px 40px}
.two{display:grid;grid-template-columns:1fr 1fr;gap:0 30px}
#trace .two{border-bottom:1px solid var(--line)}
#trace .two .kv{border-top:1px solid var(--line)}
section.flat{border:0;background:none;padding:0;margin:0}
section.flat h2{display:none}
.badge.wait{color:var(--dim)}
.badge.ok{color:#157f3b;border-color:#b6ddc3}
@media (prefers-color-scheme:dark){.badge.ok{color:#7ee2a7;border-color:#264a34}}
@media (max-width:900px){.two{grid-template-columns:1fr}}
.sec{background:var(--fill);padding:1px 6px;border-radius:6px;word-break:break-all}
.btn.mini{padding:3px 9px;font-size:12px;margin-left:8px}
.steps{display:flex;flex-direction:column;gap:11px;padding:2px 0 12px}
.steps .st{display:grid;grid-template-columns:22px 1fr;gap:10px;align-items:start}
.steps .n{color:var(--dim);text-align:right;font-variant-numeric:tabular-nums}
.steps code{font-family:var(--mono);font-size:12.5px;background:var(--fill);padding:1px 5px;border-radius:5px;word-break:break-all}
h1{font-size:19px;margin:0 0 16px;font-weight:600;letter-spacing:.2px}
h2{font-size:13px;margin:20px 0 9px;color:var(--dim);font-weight:600;letter-spacing:.4px}
section{background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:16px 16px 6px;margin:0 0 16px}
section h2{margin-top:0}
.rows{display:flex;flex-direction:column}
.row{display:grid;grid-template-columns:1fr auto;gap:6px 16px;padding:11px 0;border-top:1px solid var(--line);align-items:center}
.row:first-child{border-top:0}
.meta{display:flex;align-items:baseline;gap:10px;min-width:0;flex-wrap:wrap}
.name{font-weight:560}
.tag{color:var(--dim);font-size:12.5px}
.pills{display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap}
.pill{display:inline-block;padding:1px 8px;border:1px solid var(--line);border-radius:999px;background:var(--fill);color:var(--dim);font-size:12px;line-height:18px;white-space:nowrap}
.pill.dark{background:#111;border-color:#111;color:#fff}
@media (prefers-color-scheme:dark){.pill.dark{background:var(--fg);border-color:var(--fg);color:var(--bg)}}
.blk .n .pill{flex:none}
.val{grid-column:1/-1;color:var(--dim);font-size:13px;word-break:break-all}
.kv{display:flex;justify-content:space-between;gap:14px;padding:9px 0;border-top:1px solid var(--line);font-size:13.5px;flex-wrap:wrap}
.kv:first-child{border-top:0}
.kv .k{color:var(--dim)}
.kv .v{font-family:var(--mono);word-break:break-all;text-align:right}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:6px 12px;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--fg);text-decoration:none;font:inherit;cursor:pointer;white-space:nowrap}
.btn:hover{background:var(--fill)}
.btn.solid{background:var(--ink);border-color:var(--ink);color:var(--inkfg)}
.btn.solid:hover{opacity:.88}
.act{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(236px,1fr));gap:10px}
.blk{border:1px solid var(--line);border-radius:10px;padding:11px 12px;min-width:0}
.blk .n{display:flex;align-items:center;justify-content:space-between;gap:8px;font-weight:550;min-width:0}
.blk .n span.t{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.blk .m{margin-top:6px;color:var(--dim);font-size:12.5px;font-family:var(--mono);word-break:break-all}
.badge{font-size:12px;padding:1px 8px;border-radius:999px;border:1px solid var(--line);color:var(--dim);flex:none}
.badge.off{color:#b42318;border-color:#e8b4af}
@media (prefers-color-scheme:dark){.badge.off{color:#ff9b90;border-color:#5b2a26}}
.chkrow{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.chkmeta{font-size:13px;color:var(--dim);word-break:break-word}
.chkmeta a{text-decoration:underline}
.out{margin-top:10px;font-size:13px;color:var(--dim);word-break:break-word}
pre.out{white-space:pre-wrap;font-family:var(--mono);font-size:12.5px;color:var(--fg);background:var(--fill);border-radius:8px;padding:10px;margin:10px 0 0}
@media (max-width:720px){
  .side{width:58px}
  .brand .t,.nav .lbl,.fold .lbl{display:none}
  .nav a,.fold,.brand{justify-content:center;padding-left:0;padding-right:0}
  .main{padding:16px 14px 32px}
  .row{grid-template-columns:1fr}
  .act{justify-content:flex-start}
}

.modal{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.42);padding:20px}
.modal[hidden]{display:none}
.modal-box{width:100%;max-width:430px;background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:18px}
.modal-box h3{margin:0 0 8px;font-size:15px;font-weight:600}
.modal-box p{margin:0 0 14px;font-size:13px;line-height:1.7;color:var(--dim)}
.modal-act{display:flex;gap:8px;justify-content:flex-end}
#trace h2{display:flex;align-items:center;justify-content:space-between;gap:12px}
#trace h2 .btn.mini{margin-left:auto;flex:0 0 auto}
h2 .btn.mini{vertical-align:middle}
`;

const PANEL_FOLD_JS = `
(function(){
  var app=document.getElementById('app'),btn=document.getElementById('fold');
  try{ if(localStorage.getItem('cfp-fold')==='1') app.classList.add('folded'); }catch(e){}
  btn.addEventListener('click',function(){
    app.classList.toggle('folded');
    try{ localStorage.setItem('cfp-fold', app.classList.contains('folded')?'1':'0'); }catch(e){}
  });
})();
`;

function panelShell(active, title, body, script) {
  const nav = PANEL_MENU.map((item) =>
    '<a href="' + item.href + '"' + (item.key === active ? ' class="on"' : '') + '>' +
      panelIcon(item.icon, 17) + '<span class="lbl">' + item.label + '</span></a>').join('');
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + escapeHtml(title) + ' | ' + escapeHtml(PANEL_TITLE) + '</title>' +
    '<link rel="icon" type="image/svg+xml" href="' + PANEL_BASE + '/icon.svg">' +
    '<style>' + PANEL_CSS + '</style></head><body>' +
    '<div class="app" id="app">' +
      '<aside class="side">' +
        '<div class="brand"><img src="' + PANEL_BASE + '/icon.svg" alt=""><span class="t">' + escapeHtml(PANEL_TITLE) + '</span></div>' +
        '<nav class="nav">' + nav + '</nav>' +
        '<div class="spacer"></div>' +
        '<button class="fold" id="fold" type="button">' + panelIcon('fold', 17) + '<span class="lbl">折叠</span></button>' +
      '</aside>' +
      '<main class="main"><h1>' + escapeHtml(title) + '</h1>' + body + '</main>' +
    '</div>' +
    '<script>' + PANEL_FOLD_JS + '</script>' +
    (script ? '<script>' + script + '</script>' : '') +
    '</body></html>';
}

const PANEL_GROUP_LABEL = { pure: '优质稳定中转', xhttp: '下载专线', relay: '中转', direct: '直连', proxy: '代理', fast: '高速' };

function panelNodes(context) {
  return (context.nodes || []).map((node) => ({
    name: String(node.name || ''),
    server: String(node.server || ''),
    port: Number(node.port || 443),
    group: String(node.group || 'relay'),
    region: String(node.region || ''),
    country: String(node.country || ''),
  }));
}

const PANEL_COPY_JS = `
(function(){
  document.addEventListener('click', function(event){
    var btn = event.target.closest('[data-copy]');
    if (!btn) return;
    if (btn.dataset.busy === '1') return;
    var value = btn.getAttribute('data-copy') || '';
    var before = btn.textContent;
    // 先把宽度锁死在原值：换成「已复制 / 复制失败」这种短文案时按钮不会缩一下
    var width = btn.offsetWidth;
    function done(ok){
      btn.dataset.busy = '1';
      btn.style.minWidth = width + 'px';
      btn.textContent = ok ? '已复制' : '复制失败';
      setTimeout(function(){
        btn.textContent = before;
        btn.style.minWidth = '';
        delete btn.dataset.busy;
      }, 1400);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(function(){ done(true); }).catch(function(){ done(false); });
      return;
    }
    var area = document.createElement('textarea');
    area.value = value; area.style.position = 'fixed'; area.style.opacity = '0';
    document.body.appendChild(area); area.select();
    var ok = false; try { ok = document.execCommand('copy'); } catch (error) { ok = false; }
    document.body.removeChild(area); done(ok);
  });
})();
`;

const PANEL_PROXY_JS = `
(function(){
  var initialCards = [].slice.call(document.querySelectorAll('.blk'));
  if (!initialCards.length) return;
  function stripMs(n){ return n.replace(/·\\d+ms$/, '').trim(); }
  function markAll(ok){
    var all = [].slice.call(document.querySelectorAll('.blk'));
    all.forEach(function(card){
      var badge = card.querySelector('.badge');
      if (!badge) return;
      if (ok === null) { badge.className = 'badge off'; badge.textContent = '离线'; return; }
      badge.className = 'badge ' + (ok ? 'ok' : 'off');
      badge.textContent = ok ? '在线' : '离线';
    });
  }
  function makeCard(name){
    var card = document.createElement('div');
    card.className = 'blk';
    card.setAttribute('data-name', name);
    var row = document.createElement('div');
    row.className = 'n';
    var title = document.createElement('span');
    title.className = 't';
    title.textContent = name;
    row.appendChild(title);
    var badge = document.createElement('span');
    badge.className = 'badge wait';
    badge.textContent = '测试中';
    row.appendChild(badge);
    var meta = document.createElement('div');
    meta.className = 'm';
    meta.textContent = '';
    card.appendChild(row);
    card.appendChild(meta);
    return card;
  }
  fetch('${PANEL_BASE}/vless', { cache: 'no-store' }).then(function(r){
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.text();
  }).then(function(text){
    var live = Object.create(null);
    var liveNames = [];
    var inProxies = false;
    text.split('\\n').forEach(function(line){
      if (line === 'proxies:') { inProxies = true; return; }
      if (inProxies && line === 'proxy-groups:') { inProxies = false; return; }
      if (!inProxies) return;
      var m = line.match(/^\\s*-\\s*name:\\s*(.+?)\\s*$/);
      if (!m) return;
      var name = m[1];
      if (name.length > 1 && (name.charAt(0) === '"' || name.charAt(0) === "'")) name = name.slice(1, -1);
      var key = stripMs(name);
      if (key === '不使用节点') return;
      if (live[key]) return;
      live[key] = true;
      liveNames.push(name);
    });
    var byKey = Object.create(null);
    initialCards.forEach(function(card){
      byKey[stripMs(card.getAttribute('data-name') || '')] = card;
    });
    var ordered = [];
    var used = Object.create(null);
    liveNames.forEach(function(name){
      var key = stripMs(name);
      var card = byKey[key] || makeCard(name);
      ordered.push(card);
      used[key] = true;
    });
    var offline = [];
    initialCards.forEach(function(card){
      var key = stripMs(card.getAttribute('data-name') || '');
      if (!used[key]) offline.push(card);
    });
    offline.forEach(function(card){
      var key = stripMs(card.getAttribute('data-name') || '');
      var base = key.replace(/\\s+\\d+$/, '').trim();
      var at = -1;
      for (var i = ordered.length - 1; i >= 0; i -= 1) {
        var other = stripMs(ordered[i].getAttribute('data-name') || '').replace(/\\s+\\d+$/, '').trim();
        if (other === base) { at = i; break; }
      }
      if (at >= 0) ordered.splice(at + 1, 0, card);
      else ordered.push(card);
    });
    var host = initialCards[0].parentNode;
    ordered.forEach(function(card){ host.appendChild(card); });
    ordered.forEach(function(card){
      var name = card.getAttribute('data-name') || '';
      var key = stripMs(name);
      var badge = card.querySelector('.badge');
      if (!badge) return;
      var on = !!live[key];
      if (!on && key.indexOf('🌍 优质稳定中转') === 0) {
        Object.keys(live).some(function(k){
          if (k.indexOf('🌍 优质稳定中转') === 0) { on = true; return true; }
          return false;
        });
      }
      badge.className = 'badge ' + (on ? 'ok' : 'off');
      badge.textContent = on ? '在线' : '离线';
    });
  }).catch(function(){ markAll(null); });
})();
`;

const PANEL_HOME_JS = `
(function(){
  var box=document.getElementById('trace');
  if(!box)return;
  function put(k,v){var el=box.querySelector('[data-k="'+k+'"]');if(el)el.textContent=v||'—';}
  function badge(k,text,kind){var el=box.querySelector('[data-k="'+k+'"]');if(!el)return;el.innerHTML='<span class="badge '+kind+'">'+text+'</span>';}
  function levelOf(score){
    if(score>=90)return '干净';
    if(score>=60)return '一般';
    if(score>=30)return '偏高';
    return '高';
  }
  function judgeasn(d){
    var p=d.privacy||{},a=d.asn||{},score=100,tags=[];
    if(p.is_bogon){score-=60;tags.push('保留地址');}
    if(p.is_tor){score-=55;tags.push('Tor 出口');}
    if(p.is_proxy){score-=35;tags.push('代理');}
    if(p.is_vpn){score-=30;tags.push('VPN');}
    if(p.is_icloud_relay){score-=25;tags.push('iCloud 中继');}
    if(p.is_anonymous){score-=20;tags.push('匿名网络');}
    if(p.is_hosting){score-=40;tags.push('机房');}
    if(p.is_abuser){score-=20;tags.push('滥用记录');}
    if(score<0)score=0;
    if(score>100)score=100;
    return {score:score,tags:tags,asnType:(a.type||'').toLowerCase()};
  }
  function typeOf(r){
    var all=r.tags.join(' ');
    if(all.indexOf('Tor')>=0)return ['Tor','bad'];
    if(all.indexOf('代理')>=0)return ['代理','bad'];
    if(all.indexOf('VPN')>=0)return ['VPN','bad'];
    if(all.indexOf('iCloud')>=0)return ['iCloud 中继','bad'];
    if(all.indexOf('机房')>=0)return ['机房','wait'];
    if(r.asnType==='isp')return ['家宽/运营商','ok'];
    if(r.asnType==='business')return ['企业专线','wait'];
    return ['原生','ok'];
  }
  function render(d){
    var a=d.asn||{},c=d.company||{},h=d.hosting||{};
    var place=[d.country||'',d.subdivision||'',d.city||''].filter(Boolean).join(' · ');
    put('geo',place||'未取到');
    put('asn',(a.asn?String(a.asn)+' ':'')+(a.name||'未取到'));
    put('isp',c.name||h.provider||a.name||'—');
    var r=judgeasn(d);
    var t=typeOf(r);
    badge('type',t[0],t[1]);
    var clean=box.querySelector('[data-k="clean"]');
    if(clean){
      var kind=r.score>=60?'ok':(r.score>=30?'wait':'bad');
      clean.innerHTML='<span class="badge '+kind+'">'+r.score+' / 100</span> <span class="dim">'+levelOf(r.score)+'</span>';
    }
    put('scoretip',r.tags.length?r.tags.join(' · '):'无异常标记');
  }
  function reset(){
    ['ip','loc','colo','http','tls','warp','geo','asn','isp','clean','scoretip'].forEach(function(k){put(k,'—');});
    badge('type','—','wait');
  }
  function load(){
    reset();
    put('ip','读取中');
    fetch('/cdn-cgi/trace',{cache:'no-store'}).then(function(r){return r.text();}).then(function(text){
      var map={};
      text.trim().split('\\n').forEach(function(line){
        var i=line.indexOf('=');
        if(i>0)map[line.slice(0,i)]=line.slice(i+1);
      });
      put('ip',map.ip);put('loc',map.loc);put('colo',map.colo);
      put('http',map.http);put('tls',map.tls);put('warp',map.warp);
      if(!map.ip)return;
      put('geo','查询中');
      var ctrl=typeof AbortController!=='undefined'?new AbortController():null;
      var timer=ctrl?setTimeout(function(){ctrl.abort();},7000):0;
      fetch('https://iplocate.io/api/lookup/'+map.ip,{cache:'no-store',headers:{'Accept':'application/json'},signal:ctrl?ctrl.signal:undefined})
        .then(function(r){if(timer)clearTimeout(timer);return r.ok?r.json():null;})
        .then(function(d){
          if(!d||d.error){put('geo','查询失败');put('asn','—');put('isp','—');put('clean','—');put('scoretip','—');badge('type','未知','wait');return;}
          render(d);
        })
        .catch(function(){if(timer)clearTimeout(timer);put('geo','接口不可达');put('asn','—');put('isp','—');put('clean','—');put('scoretip','—');badge('type','未知','wait');});
    }).catch(function(){put('ip','读取失败');});
  }
  var refresh=document.getElementById('traceRefresh');
  if(refresh)refresh.addEventListener('click',function(){
    if(refresh.disabled)return;
    refresh.disabled=true;
    load();
    setTimeout(function(){refresh.disabled=false;},1200);
  });
  load();

  var modal=document.getElementById('warnModal');
  var textEl=document.getElementById('warnText');
  var okBtn=document.getElementById('warnOk');
  var cancelBtn=document.getElementById('warnCancel');
  var pending=null;
  function closeModal(){if(modal)modal.hidden=true;pending=null;}
  document.addEventListener('click',function(e){
    var el=e.target&&e.target.closest?e.target.closest('[data-warn]'):null;
    if(!el||!modal)return;
    e.preventDefault();
    e.stopPropagation();
    pending=el;
    if(textEl)textEl.textContent=el.getAttribute('data-warn')||'';
    modal.hidden=false;
  },true);
  if(okBtn)okBtn.addEventListener('click',function(){
    var el=pending;
    closeModal();
    if(!el)return;
    el.removeAttribute('data-warn');
    el.click();
  });
  if(cancelBtn)cancelBtn.addEventListener('click',closeModal);
  if(modal)modal.addEventListener('click',function(e){if(e.target===modal)closeModal();});
})();
`;function panelTraceRow(key, label) {
  return '<div class="kv"><span class="k">' + label + '</span><span class="v" data-k="' + key + '">—</span></div>';
}

function homeBody(context) {
  const host = context.hostName || '';
  const origin = 'https://' + host;
  const expire = context.expireAt ? new Date(context.expireAt * 1000) : null;
  const expireText = expire
    ? expire.getFullYear() + '-' + String(expire.getMonth() + 1).padStart(2, '0') + '-' + String(expire.getDate()).padStart(2, '0') +
      ' ' + String(expire.getHours()).padStart(2, '0') + ':' + String(expire.getMinutes()).padStart(2, '0') + '（' + EXPIRE_LABEL + '）'
    : '—';
  const fetched = context.fetchedAt ? new Date(context.fetchedAt).toLocaleString('zh-CN', { hour12: false }) : '—';
  const vless = origin + PANEL_BASE + '/vless';
  const trojan = origin + PANEL_BASE + '/trojan';
  const pool = origin + PANEL_BASE + '/pool';

  const subRow = (label, url, tags, warn, imports = []) => {
    const attr = warn ? ' data-warn="' + escapeHtml(warn) + '"' : '';
    const pillOf = (t) => Array.isArray(t)
      ? '<span class="pill ' + escapeHtml(t[1] || '') + '">' + escapeHtml(t[0]) + '</span>'
      : '<span class="pill">' + escapeHtml(t) + '</span>';
    return '<div class="row" data-row="' + escapeHtml(label) + '">' +
      '<div class="meta"><span class="name">' + label + '</span>' +
        '<span class="pills">' + tags.map(pillOf).join('') + '</span>' +
      '</div>' +
      '<div class="act">' +
        imports.map((item) => '<a class="btn solid" href="' + escapeHtml(item[1]) + '"' + attr + '>' + escapeHtml(item[0]) + '</a>').join('') +
        '<button class="btn" type="button" data-copy="' + escapeHtml(url) + '"' + attr + '>复制订阅链接</button>' +
      '</div>' +
      '<div class="val">' + escapeHtml(url) + '</div>' +
    '</div>';
  };
  const clashImport = (value) => ['导入Clash', 'clash://install-config?url=' + encodeURIComponent(value)];
  const v2rayUrl = origin + PANEL_BASE + '/v2ray';
  const singboxUrl = origin + PANEL_BASE + '/singbox';
  const surgeUrl = origin + PANEL_BASE + '/surge';
  const qxUrl = origin + PANEL_BASE + '/qx';
  const loonUrl = origin + PANEL_BASE + '/loon';

  return '<section id="trace"><h2>当前上网<button class="btn mini" type="button" id="traceRefresh">刷新</button></h2><div class="two">' +
      panelTraceRow('ip', '出口 IP') + panelTraceRow('loc', '地区') +
      panelTraceRow('geo', '定位') + panelTraceRow('asn', 'ASN') +
      panelTraceRow('isp', '运营商') + panelTraceRow('clean', '纯净度') +
      panelTraceRow('type', '类型') + panelTraceRow('scoretip', '质量') +
      panelTraceRow('colo', '机房') + panelTraceRow('http', 'HTTP') +
      panelTraceRow('tls', 'TLS') + panelTraceRow('warp', 'WARP') +
    '</div></section>' +
    '<section><h2>订阅</h2>' +
      subRow('Trojan', trojan, ['Clash for Windows', 'Clash Verge', 'FlClash'], '', [clashImport(trojan)]) +
      subRow('VLESS', vless, [['下载专线', 'dark'], 'Clash Verge', 'FlClash'], '', [clashImport(vless)]) +
      subRow('v2ray', v2rayUrl, ['v2rayN', 'v2rayNG', 'NekoBox', 'Shadowrocket'], '', [
        ['导入 v2rayNG', 'v2rayng://install-sub?url=' + encodeURIComponent(v2rayUrl)],
        ['导入 Shadowrocket', 'shadowrocket://add/sub://' + altBase64(v2rayUrl)],
        ['导入 NekoBox', 'sn://subscription?url=' + encodeURIComponent(v2rayUrl)],
      ]) +
      subRow('sing-box', singboxUrl, ['sing-box', 'Hiddify', 'Karing'], '', [
        ['导入 sing-box', 'sing-box://import-remote-profile?url=' + encodeURIComponent(singboxUrl)],
      ]) +
      subRow('Surge', surgeUrl, ['Surge'], '', [['导入 Surge', 'surge:///install-config?url=' + encodeURIComponent(surgeUrl)]]) +
      subRow('Quantumult X', qxUrl, ['Quantumult X'], '', [['导入 Quantumult X', 'quantumult-x:///update-configuration?remote-resource=' + encodeURIComponent(qxUrl)]]) +
      subRow('Loon', loonUrl, ['Loon'], '', [['导入 Loon', 'loon://import?sub=' + encodeURIComponent(loonUrl)]]) +
      subRow('免费代理池', pool, ['Clash for Windows', 'Clash Verge', 'FlClash'], '免费代理池里的服务器由第三方提供：对方能看到你访问的域名与内容，也可能记录、篡改或注入广告。请不要用它登录账号、支付或传输敏感数据。', [clashImport(pool)]) +
    '</section>' +
    '<section><h2>站点</h2>' +
      '<div class="kv"><span class="k">节点数</span><span class="v">' + String((context.nodes || []).length) + '</span></div>' +
      '<div class="kv"><span class="k">到期</span><span class="v">' + escapeHtml(expireText) + '</span></div>' +
      '<div class="kv"><span class="k">更新时间</span><span class="v">' + escapeHtml(fetched) + '</span></div>' +
    '</section>' +
    '<div class="modal" id="warnModal" hidden><div class="modal-box">' +
      '<h3>风险提示</h3>' +
      '<p id="warnText"></p>' +
      '<div class="modal-act">' +
        '<button class="btn" type="button" id="warnCancel">取消</button>' +
        '<button class="btn solid" type="button" id="warnOk">我了解，继续</button>' +
      '</div>' +
    '</div></div>';
}

// 面板节点列表用「见过的最多节点」：名字一旦出现就留在列表里，本次没生成的在浏览器里标离线
const panelNameHistory = [];
function panelRememberNames(names) {
  for (const name of names) {
    if (name && panelNameHistory.indexOf(name) < 0) panelNameHistory.push(name);
  }
  if (panelNameHistory.length > 400) panelNameHistory.splice(0, panelNameHistory.length - 400);
  return panelNameHistory;
}

function proxyBody(context) {
  const actual = new Map();
  for (const node of panelNodes(context)) actual.set(node.name, node);
  const expected = Array.isArray(context.expectedNames) ? context.expectedNames : [];
  // 先按本次 Clash 配置顺序拼当前节点，再把历史出现过、这次没生成的节点放最后（离线）
  const list = [];
  const seen = new Set();
  const push = (name) => {
    if (name && !seen.has(name)) { seen.add(name); list.push(name); }
  };
  expected.forEach(push);
  actual.forEach((node, name) => push(name));
  for (const name of panelNameHistory.slice()) push(name);
  panelRememberNames(list);

  const cards = list.map((name) => {
    const node = actual.get(name) || null;
    const entry = node ? node.server + ':' + node.port : '';
    return '<div class="blk" data-name="' + escapeHtml(name) + '"><div class="n"><span class="t">' + escapeHtml(name) + '</span>' +
      '<span class="badge wait">测试中</span></div>' +
      '<div class="m">' + escapeHtml(entry) + '</div></div>';
  });

  return '<section class="flat"><div class="grid">' + cards.join('') + '</div></section>';
}

function downloadBody(request) {
  const url = new URL(request.url);
  const base = url.origin + PANEL_BASE;
  const rows = CLIENT_ORDER.map((key) => {
    const client = CLIENTS[key];
    return '<div class="row">' +
      '<div class="meta"><span class="name">' + escapeHtml(client.title) + '</span>' +
      '<span class="tag">' + escapeHtml(client.platforms || '') + '</span></div>' +
      '<div class="act"><a class="btn solid" href="' + escapeHtml(base) + '/download/' + key + '">查看安装包</a></div>' +
      '<div class="val">' + escapeHtml(client.desc) + '</div>' +
    '</div>';
  });
  return '<section><h2>选择客户端</h2><div class="rows">' + rows.join('') + '</div></section>';
}

function githubBody() {
  return '<section><h2>仓库</h2>' +
      '<div class="kv"><span class="k">GitHub</span><span class="v"><a href="' + REPO_URL + '" target="_blank" rel="noreferrer">' + REPO_NAME + '</a></span></div>' +
      '<div class="kv"><span class="k">当前版本</span><span class="v">' + escapeHtml(PAGE_VERSION) + '</span></div>' +
    '</section>' +
    '<section><h2>更新</h2>' +
      '<div class="chkrow">' +
        '<button class="btn solid" id="chk" type="button">检查更新</button>' +
        '<span class="chkmeta" id="chkMeta"></span>' +
      '</div>' +
      '<div id="chkOut"></div>' +
    '</section>';
}

const PANEL_GITHUB_JS = `
(function(){
  var btn=document.getElementById('chk'),meta=document.getElementById('chkMeta'),out=document.getElementById('chkOut'),cur='${PAGE_VERSION}';
  btn.addEventListener('click',function(){
    btn.disabled=true;meta.textContent='读取中…';out.textContent='';
    fetch('https://api.github.com/repos/${REPO_SLUG}/releases/latest',{headers:{Accept:'application/vnd.github+json'}})
      .then(function(r){ if(!r.ok) throw new Error('HTTP '+r.status); return r.json(); })
      .then(function(data){
        var tag=data.tag_name||'',name=data.name||'';
        var body=(data.body||'').trim();
        meta.textContent='最新 '+tag+(name?' · '+name:'')+(tag===cur?'（已是最新）':'')+(data.published_at?' · '+data.published_at.slice(0,10):'');
        var link=data.html_url||('${REPO_URL}/releases/tag/'+tag);
        var a=document.createElement('a');
        a.href=link;a.target='_blank';a.rel='noreferrer';a.textContent='发布页';
        meta.appendChild(document.createTextNode(' · '));
        meta.appendChild(a);
        out.textContent='';
        if(body){var pre=document.createElement('pre');pre.className='out';pre.textContent=body;out.appendChild(pre);}
      })
      .catch(function(err){ meta.textContent='读取失败：'+err.message; })
      .then(function(){ btn.disabled=false; });
  });
})();
`;

function settingsBody(context) {
  const origin = 'https://' + (context.hostName || '');
  const secret = (label, value) =>
    '<div class="kv"><span class="k">' + label + '</span><span class="v">' +
      '<code class="sec">' + escapeHtml(value) + '</code>' +
      '<button class="btn mini" type="button" data-copy="' + escapeHtml(value) + '">复制</button>' +
    '</span></div>';
  const item = (label, value) =>
    '<div class="kv"><span class="k">' + label + '</span><span class="v"><code class="sec">' + escapeHtml(value) + '</code></span></div>';

  const steps = [
    '打开 <code>_worker.js</code>，改文件顶部「用户配置」里的 <code>const PASSWORD = \'…\'</code> 这一行，保存后重新部署（Pages 上传新的 <code>_worker.js</code>；Worker 里粘贴后保存）。',
    '部署完成后面板地址变成 <code>/新密码/</code>，旧地址与旧订阅链接立即 404，两份订阅要重新导入客户端。',
    '<code>const UUID</code> 是 VLESS 的 id，<code>const TROJAN_PASSWORD</code> 是 Trojan 口令，都直接换成新字符串即可（UUID 用标准 36 位 v4 格式），改完同样重新部署并重新导入订阅。',
    '不想改文件里的 UUID，也可以在 Pages 项目的「环境变量」里加 <code>uuid</code>（或 <code>UUID</code>），运行时覆盖常量；密码与 Trojan 口令只认文件里的常量。',
    '只换其中一项时对应协议单独更新：换 UUID 只影响 VLESS 节点，换 Trojan 口令只影响 Trojan 节点，换密码两份订阅一起失效（路径变了）。',
    '本页明文显示以上值，能打开本页的人都能看到；换掉密码后只把新地址发给自己。',
  ];

  return '<section><h2>密钥</h2>' +
      secret('面板密码', PASSWORD) +
      secret('VLESS UUID', UUID) +
      secret('Trojan 口令', TROJAN_PASSWORD) +
    '</section>' +
    '<section><h2>路径</h2>' +
      item('面板', origin + PANEL_BASE + '/') +
      item('WebSocket', PANEL_BASE + '/ws?ed=2560') +
      item('Trojan 订阅', origin + PANEL_BASE + '/trojan') +
      item('免费代理池订阅', origin + PANEL_BASE + '/pool') +
      item('VLESS 订阅', origin + PANEL_BASE + '/vless') +
    '</section>' +
    '<section><h2>其它参数</h2>' +
      item('页面标题', PANEL_TITLE) +
      item('版本', PAGE_VERSION) +
      item('每区节点', String(PER_REGION)) +
      item('节点上限', String(MAX_NODES)) +
      item('订阅到期', EXPIRE_LABEL) +
    '</section>' +
    '<section><h2>泄露后怎么改</h2><div class="steps">' +
      steps.map((line, index) =>
        '<div class="st"><span class="n">' + (index + 1) + '</span><span>' + line + '</span></div>').join('') +
    '</div></section>';
}

async function renderAdminPage(request, pageKey, context, env) {
  const titleOf = { home: '首页', proxy: '节点列表', traffic: '流量统计', download: '下载客户端', settings: '安全设置', github: '关于本站' };
  const title = titleOf[pageKey] || '首页';
  let body = '';
  let script = '';
  if (pageKey === 'proxy') { body = proxyBody(context); script = PANEL_PROXY_JS; }
  else if (pageKey === 'download') body = downloadBody(request);
  else if (pageKey === 'settings') { body = settingsBody(context); script = PANEL_COPY_JS; }
  else if (pageKey === 'github') { body = githubBody(); script = PANEL_GITHUB_JS; }
  else if (pageKey === 'traffic') { body = trafficBody(await statsSnapshot(env), statsBlocked(env)); }
  else { body = homeBody(context); script = PANEL_HOME_JS + PANEL_COPY_JS; }
  const warn = statsBlocked(env)
    ? '<div class="warn">KV 开关已打开，但没有绑定名为 ' + STATS_BINDING + ' 的 KV 命名空间：订阅与代理已停止服务。</div>'
    : '';
  return new Response(panelShell(pageKey, title, warn + body, script), {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}
