#!/usr/bin/env node
'use strict';
/*
 * sync-from-upstream.js  (五源版)
 * 自动同步五类上游到本项目 data.json：
 *   源1：JS-banana/ai-opportunity-radar 的公开 snapshot.json（airadar.laifuyou.com 同源，字段完整）
 *   源2：LucianaiB 飞书多维表格「AI 活动推荐」(宋欣个人策展，字段较薄：标题/链接/状态/起止/备注)
 *   源3：events.waytoagi.com 社区活动 API
 *   源4：星匣 / 神游（网易大神旗下小游戏平台）官网进行中活动 API
 *   源5：Lumi 幻光文游（橙光旗下 lumi.66rpg.com）官网赛季页与当前活动帖
 * 各源按「归一化标题 / 链接 / 包含关系」去重，冲突时优先保留字段更完整的 JS-banana。
 *
 * 流程：拉取两源 → 映射为中文 activity → 合并去重 → 安全阈值校验 →
 *       写 data.json（无变化则跳过）→ git 提交并推送（GitHub Pages 生效）。
 * 设计原则：与当前已上线 data.json 的字段逐一对齐；LucianaiB 拉取失败不致命（仅告警并用源1继续）。
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

// 项目根目录按脚本位置动态推导（scripts/ 的上一级），避免仓库移动/改名后路径失效
const PROJECT_DIR = path.resolve(__dirname, '..');
const OUT_REAL = path.join(PROJECT_DIR, 'data.json');
const DRY = process.argv.includes('--dry-run');
const OUT = DRY ? '/tmp/data_merged_dry.json' : OUT_REAL;
const MSG_FILE = '/tmp/sync_commit_msg.txt';

// —— 源1：JS-banana 开源快照 ——
const REPO = 'JS-banana/ai-opportunity-radar';
const SNAP_PATH = 'src/data/snapshot.json';

// —— 源2：LucianaiB 飞书多维表格 ——
const LUC_APP = 'N2H8bkae1aBvULsrBedc1TtGnBd';
const LUC_TBL = 'tblbwA8TGM8eHLRA';
const LUC_KEEP_STATUS = ['进行中', '长期', '待参加', '等待结果']; // 剔除 结束 / 结束且差评
// JS-banana 源黑名单（已下架 / 用户要求剔除）
const JB_BLOCKLIST_IDS = ['recvqRXpBMVKBC', 'recvrLhFxlaOQs'];
const JB_BLOCKLIST_TITLES = ['外滩大会 - 黑客松2026 · AI Coding大赛'];
// LucianaiB 源黑名单（已下架 / 用户要求剔除，飞书源状态未更新时强制跳过）
const LUC_BLOCKLIST_IDS = ['recvu9WTrZHBEM', 'luc_recvsP0ON1KFbi', 'luc_recvtkjt2XuJfK'];
const LUC_BLOCKLIST_TITLES = ['SkillHub 线上挑战赛', '飞书 AI 绝活大会', '智见价值：寻找100位财报价值捕手'];
// 手工补录黑名单（官网已接入自动源 / 活动已结束，不再保留旧手工记录）
const MANUAL_BLOCKLIST_IDS = ['starletter-gamejam-0907', 'watcha-63'];
const MANUAL_BLOCKLIST_TITLES = ['星匣的 GameJam 0907', '星匣AI游戏创作 热浪来袭！星匣夏季赛'];
// LucianaiB 记录人工备注覆盖（飞书表无写权限，人工核实的信息在此维护，同步时覆盖清洗后的备注）
const LUC_NOTE_OVERRIDES = {
  'recvvgtJXLOl4u': '⚠️ 参赛门槛：需公司/企业资格。腾讯云 WorkBuddy 平台需企业实名认证后方可使用，个人身份无法直接参与本活动。',
  'recvvguoAzGeHz': '✅ 适合小白：主题A零基础入门向，新手手把手教程即可参赛。💰 人人可得60元：前300篇合格文章每篇20元京东卡、单人最多3篇（20×3=60），需CSDN首发≥800字、阅读量200+、质量分80+；人气激励（200/150/50元）可叠加。活动9/14-10/18。',
};
// LucianaiB 记录「字段级」人工修正表。
// 飞书表只有「起止日期」、没有「报名截止」，其 endAt 常是活动/决赛结束日而非真实报名截止；
// 且每天 08:00 同步会用上游覆盖 data.json —— 所以任何日期/标题/厂商修正必须登记在此，不能手改 data.json。
// 口径：中国区活动一律存「当日T23:59:59+08:00」（"X月X日截止"= 截止日 24:00）。
const LUC_FIELD_OVERRIDES = {
  recvuGvnhCApUd: {
    title: '安克创新 Anker 首届黑客松挑战赛',
    vendor: '安克创新 Anker',
    endAt: '2026-09-27T23:59:59+08:00', // 飞书「结束日期」是决赛日 10-17，真实报名截止为 9-27
  },
};

// —— 枚举 → 中文（对齐上游 enums.ts 的 zh label，与已上线 data.json 一致）——
// —— 源3：WaytoAGI Events（events.waytoagi.com 公开 REST API）——
const WAG_API = 'https://events.waytoagi.com/api/events';
const WAG_SITE = 'https://events.waytoagi.com';
// 网站 eventKind → 本站类型（meetup/workshop/conference/livestream 统一归入「社区活动」）
const WAG_TYPE_ZH = { hackathon: '黑客松', meetup: '社区活动', workshop: '社区活动', conference: '社区活动', livestream: '社区活动', other: '其他' };
const WAG_MODE_ZH = { offline: '线下', online: '线上', hybrid: '线上+线下' };
// 拉取失败时兜底：低于此条数视作异常，不据此删除已有 waytoagi 记录
const WAG_MIN_ITEMS = 3;

const TYPE_ZH = { hackathon: '黑客松', 'dev-challenge': '开发挑战', 'dev-incentive': '开发激励', 'ai-competition': 'AI竞赛', 'beta-access': '内测资格', benefit: '权益福利', 'content-creation': '内容创作', other: '其他' };
const REGION_ZH = { global: '全球', china: '中国', 'north-america': '北美', apac: '亚太', europe: '欧洲', japan: '日本', other: '其他' };
const REWARD_ZH = { cash: '奖金', 'api-credits': 'API积分', membership: '会员权益', physical: '实物', certificate: '证书', other: '其他' };
const OFFICIAL_ZH = { confirmed: '官方确认', suspected: '待确认', unofficial: '非官方' };
const SUGGEST_ZH = { 'act-now': '立即行动', 'worth-doing': '值得参加', watch: '先关注', skip: '跳过' };
const IMG_BY_TYPE = { '黑客松': 'event-pass-macro.png', '开发挑战': 'path-prize-envelope.png', '开发激励': 'path-api-credits-card.png', 'AI竞赛': 'coding-workshop-duotone.png', '权益福利': 'path-member-benefits-card.png', '内容创作': 'path-submission-stage.png', '内测资格': 'path-api-credits-card.png', '社区活动': 'event-pass-macro.png', other: 'path-prize-envelope.png' };

// 飞书源没有类型字段，按标题关键词推断类型（页面类型筛选依赖它）
function inferType(title) {
  const t = String(title || '');
  if (/黑客松|黑客马拉松|Hackathon/i.test(t)) return '黑客松';
  if (/内测|体验官|beta/i.test(t)) return '内测资格';
  if (/征文|创作|内容 |征集|图文/.test(t)) return '内容创作';
  if (/激励|免费领取|送会员|额度|积分|福利/.test(t)) return '权益福利';
  if (/挑战赛|开发挑战|应用开发|智能体开发/.test(t)) return '开发挑战';
  if (/大赛|竞赛|比赛|赛事|榜单/.test(t)) return 'AI竞赛';
  return '其他';
}

// 活动一句话中文简介（按类型给出保守、不虚构细节的说明，用于飞书源无有效中文备注时）
const TYPE_INTRO_ZH = {
  '黑客松': '限时组队开发 AI 作品的黑客松活动',
  '开发挑战': '面向开发者的 AI 技术挑战活动',
  'AI竞赛': '围绕 AI 主题展开的竞赛与评比活动',
  '内容创作': '围绕 AI 主题征集文章、视频等原创内容的活动',
  '开发激励': '面向开发者的 AI 开发激励计划',
  '权益福利': '面向用户开放的 AI 权益或福利领取活动',
  '内测资格': '产品内测与体验官招募活动',
  '社区活动': 'AI 主题社区交流或分享活动',
  '其他': 'AI 相关活动',
};
function briefChineseIntro(type) {
  return `${TYPE_INTRO_ZH[type] || TYPE_INTRO_ZH['其他']}，具体规则见活动页`;
}

// 清洗备注中的链接：剔除 Markdown 链接与裸 URL，只保留可读中文说明；
// 飞书「参考及注意事项」列常堆满参考文章/视频链接，不能原样进入页面。
function stripLinks(s) {
  if (!s) return '';
  let t = String(s);
  t = t.replace(/\[([^\]]*)\]\(([^)]+)\)/g, (m, label) => /https?:\/\//i.test(label) ? '' : label);
  t = t.replace(/\b(?:https?:\/\/|www\.)[^\s<>()\[\]，。；、）】]+/gi, '');
  t = t.replace(/(?:原活动页|详情|参考|文章|视频|链接|地址|原文|活动页|示例|作品|教程|资料|来源)\s*[:：]/g, ' ');
  t = t.replace(/[\[\]()（）]+/g, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  t = t.replace(/^[\s，,、;；:：·\-—]+|[\s，,、;；:：·\-—]+$/g, '');
  return t;
}

// 链接域名 → 友好厂商名（仅用于 LucianaiB 薄字段补全）
const HOST_VENDOR = {
  'modelscope.cn': 'ModelScope', 'gitcode.com': 'GitCode', 'atomgit.com': 'AtomGit',
  'csdn.net': 'CSDN', 'juejin.cn': '掘金', 'mp.weixin.qq.com': '微信公众号',
  'university.aliyun.com': '阿里云', 'qianwenai.com': '千问', 'tch.cloud.tencent.com': '腾讯云',
  'cloud.tencent.com': '腾讯云', 'builderx.csdn.net': 'CSDN', 'lucianaib.feishu.cn': 'LucianaiB',
};

// 本地日历日期，不用 UTC：+08:00 的零点会被 toISOString 算成前一天
function toDateOnly(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
// 中国区来源常把"X月X日截止"写成当日 00:00:00+08:00，按项目时效口径归一为当日 23:59:59
function normCNDeadline(iso) {
  if (!iso) return null;
  const m = String(iso).match(/^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?\+08:00$/);
  return m ? `${m[1]}T23:59:59+08:00` : iso;
}
function norm(s) {
  if (!s) return '';
  return s.toString().toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[\[\]()（）【】“”"'`'·,，。、:：!！?？\-_/\\|~…]/g, '')
    .replace(/\n/g, '');
}
function extractUrl(link) {
  if (!link) return '';
  const m = String(link).match(/\]\(([^)]+)\)/); // [text](url)
  let u = m ? m[1] : String(link).trim();
  return u.split(/\s+/)[0];
}
function normUrl(u) {
  if (!u) return '';
  try {
    const url = new URL(u);
    let p = url.pathname.replace(/\/+$/, '');
    const drop = ['ref', 'from', 'utm_source', 'utm_medium', 'utm_campaign', 'spm', 'share'];
    const q = new URLSearchParams(url.search);
    let changed = false;
    for (const k of drop) if (q.has(k)) { q.delete(k); changed = true; }
    const qs = changed ? q.toString() : url.search.replace(/^\?/, '');
    return (url.host + p + (qs ? '?' + qs : '')).toLowerCase();
  } catch (e) { return u.toLowerCase().replace(/\s+/g, ''); }
}
function contains(a, b) {
  if (!a || !b || a.length < 6 || b.length < 6) return false;
  return a.includes(b) || b.includes(a);
}
function deriveVendor(url) {
  try {
    const h = new URL(url).host.replace(/^www\./, '');
    return HOST_VENDOR[h] || HOST_VENDOR[h.split('.').slice(-2).join('.')] || '';
  } catch (e) { return ''; }
}

// 通过 curl 拉取（自动遵循 HTTP_PROXY 环境变量）
function fetchText(url) {
  try {
    return execSync(`curl -sSL --max-time 40 ${JSON.stringify(url)}`, {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (e) { return null; }
}

// —— 源1 拉取 ——
function getSnapshotJson() {
  const jsd = fetchText(`https://cdn.jsdelivr.net/gh/${REPO}@main/${SNAP_PATH}`);
  if (jsd) { try { return JSON.parse(jsd); } catch (e) { /* fallthrough */ } }
  const api = fetchText(`https://api.github.com/repos/${REPO}/contents/${SNAP_PATH}?ref=main`);
  if (api) {
    try {
      const j = JSON.parse(api);
      if (j && j.content) return JSON.parse(Buffer.from(j.content.replace(/\n/g, ''), 'base64').toString('utf8'));
    } catch (e) { /* fallthrough */ }
  }
  return null;
}
function mapOpp(o) {
  return {
    id: o.id,
    title: o.title,
    vendor: o.vendor || '',
    type: TYPE_ZH[o.type] || o.type || '其他',
    score: o.score || 0,
    difficulty: o.difficulty ?? null,
    difficultyNote: o.difficultyNote || null,
    reward: o.rewardSummary || '',
    rewardDetail: o.rewardDetail || null,
    rewardTypes: (o.rewardTypes || []).map(r => REWARD_ZH[r] || r),
    format: o.format || null,
    participation: o.participation || null,
    winningCriteria: o.winningCriteria || null,
    timelineNotes: o.timelineNotes || null,
    startAt: o.startAt || null,
    endAt: o.endAt || null,
    deadline_date: toDateOnly(o.endAt),
    region: REGION_ZH[o.region] || o.region || '其他',
    officialStatus: OFFICIAL_ZH[o.officialStatus] || o.officialStatus || '',
    url: o.registrationUrl || '',
    source: o.sourceChannel || null,
    estimatedEffort: o.estimatedEffort || null,
    suggestion: SUGGEST_ZH[o.suggestion] || null,
    discoveredAt: o.discoveredAt || null,
    slug: o.slug || null,
    image: IMG_BY_TYPE[TYPE_ZH[o.type] || '其他'] || 'path-prize-envelope.png',
  };
}

// —— 源2 拉取（lark-cli，--as user；失败不致命）——
function resolveLarkCli() {
  const cand = ['/Users/hope/.workbuddy/binaries/node/cli-connector-packages/bin/lark-cli', 'lark-cli'];
  for (const c of cand) { if (c === 'lark-cli') return c; if (fs.existsSync(c)) return c; }
  return 'lark-cli';
}
function getLucianaiBRecords() {
  const LARK = resolveLarkCli();
  const out = 'luc_tmp.ndjson';
  const outPath = path.join(PROJECT_DIR, out);
  const manifest = path.join(PROJECT_DIR, 'luc_tmp.manifest.json');
  const cleanup = () => { for (const f of [outPath, manifest]) { try { fs.unlinkSync(f); } catch (e) {} } };
  try {
    execSync(`${JSON.stringify(LARK)} base +record-list --base-token ${LUC_APP} --table-id ${LUC_TBL} --as user --format ndjson --output ${out}`, { cwd: PROJECT_DIR, stdio: 'ignore' });
    if (!fs.existsSync(outPath)) { cleanup(); return null; }
    const lines = fs.readFileSync(outPath, 'utf8').split('\n').filter(l => l.trim());
    const recs = lines.map(l => JSON.parse(l));
    cleanup();
    return recs;
  } catch (e) {
    cleanup();
    return null;
  }
}
function mapLucRecord(r) {
  const status = Array.isArray(r['状态']) ? r['状态'][0] : (r['状态'] || '');
  const title = (r['活动标题'] || '').replace(/\n/g, '').trim();
  let url = extractUrl(r['活动链接']);
  if (!url) url = extractUrl(r['参考及注意事项']); // 部分记录链接写在备注里
  const rawNotes = LUC_NOTE_OVERRIDES[r.record_id] || stripLinks(r['参考及注意事项']);
  const notes = rawNotes && rawNotes.length >= 4 ? rawNotes.slice(0, 120) : null;
  const type = inferType(title);
  // 页面 SUG_CLASS 只认中文枚举，这里必须直接写中文，不能留下英文 key
  const suggestion = (status === '进行中' || status === '长期') ? '值得参加'
    : (status === '待参加' || status === '等待结果') ? '先关注' : null;
  const rec = {
    id: 'luc_' + (r.record_id || title),
    title,
    vendor: deriveVendor(url),
    type,
    score: 0,
    difficulty: null,
    difficultyNote: null,
    reward: '',
    rewardDetail: null, // 飞书备注含大量参考链接，清洗后作为中文简介放进 participation，不再塞进奖励框
    rewardTypes: [],
    format: null,
    participation: notes || briefChineseIntro(type),
    winningCriteria: null,
    timelineNotes: null,
    startAt: r['开始日期'] || null,
    endAt: normCNDeadline(r['结束日期']) || null,
    deadline_date: toDateOnly(r['结束日期']),
    // 注意：飞书表只有「起止日期」，没有「报名截止」，此处的 endAt 可能是活动/决赛结束日而非报名截止，
    // 发现偏差时需手工修正 endAt（参考 "X月X日截止" 的报名口径）
    region: /\.cn($|\/|:)/.test(url) ? '中国' : '其他',
    officialStatus: '',
    url,
    source: 'lucianaib',
    estimatedEffort: null,
    suggestion,
    discoveredAt: null,
    slug: null,
    image: IMG_BY_TYPE[inferType(title)] || IMG_BY_TYPE['其他'],
  };
  // 应用人工修正（日期/标题/厂商）；endAt 被改时同步重算 deadline_date
  const ov = LUC_FIELD_OVERRIDES[r.record_id];
  if (ov) {
    Object.assign(rec, ov);
    if (ov.endAt) rec.deadline_date = toDateOnly(ov.endAt);
  }
  return rec;
}

// —— 源3 拉取（events.waytoagi.com 公开 REST API，失败不致命）——
function getWaytoAGIEvents() {
  const raw = fetchText(WAG_API);
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    if (!j || !Array.isArray(j.items)) return null;
    return j.items;
  } catch (e) { return null; }
}
// 本站只用北京时间判断"今天"，避免服务器时区导致活动提前/延后一天出冰
function todayCN() {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const g = t => p.find(x => x.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')}`;
}
// 站点只提供活动日，不提供报名截止；活动日当天视为最后报名时间。
// 因此只纳入「活动末日 >= 今天」的记录，过站会自动退出 data.json（天然清理过期活动）。
const WAG_REGMODE_ZH = { external: '站外链接报名', external_mp: '公众号报名', station: '站内报名', display_only: '仅展示，无需报名' };
// 英文品牌补中文：否则中文搜索检索不到（页面按标题/厂商全文匹配）
const WAG_TITLE_ZH = { 'Anker': '安克创新 Anker' };
// —— 源4：星匣 / 神游（网易大神旗下独立小游戏平台）官网活动接口 ——
// 官网活动页 https://game.virtualoverapp.com/home 的数据来源，仅取 activityStatus=ongoing
const SY_API = 'https://game.virtualoverapp.com/api/activity/ongoing';
function toCNISO(ms) {
  if (!ms) return null;
  return new Date(Number(ms) + 8 * 3600000).toISOString().replace(/\.\d{3}Z$/, '+08:00');
}
function getShenyouActivities() {
  const raw = fetchText(SY_API);
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    return Array.isArray(j.data) ? j.data : null;
  } catch (e) { return null; }
}
function syIntro(name) {
  if (/主题瓜分池/.test(name)) return '按本期主题创作并提交小游戏，发布时勾选参与即可瓜分现金奖池。';
  if (/一起玩|社交裂变/.test(name)) return '接入社交裂变 SDK 创作可邀请好友同玩的新作品，发布时勾选参与活动，可参与创作瓜分池与推广榜单。';
  return '在星匣（神游）平台按活动页要求创作或投稿，勾选参与本活动，具体规则见活动页。';
}
function syRewardFromDetail(url) {
  const html = fetchText(url);
  if (!html) return '现金奖池与平台曝光扶持，具体规则见活动页';
  const text = String(html).replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const money = [...new Set((text.match(/\d[\d,]*\s*元/g) || []).map(s => s.replace(/\s+/g, '')))].slice(0, 4);
  return money.length ? `现金奖励含 ${money.join(' / ')} 等档位，具体规则见活动页` : '现金奖池与平台曝光扶持，具体规则见活动页';
}
function mapShenyouRecord(it) {
  const name = String(it.name || '').trim();
  const url = it.activityUrl || '';
  const endISO = toCNISO(it.endTime);
  const isJam = /GameJam|黑客松|Hackathon/i.test(name);
  const type = isJam ? '黑客松' : '开发激励';
  return {
    id: 'sy_' + it.activityId,
    title: name,
    vendor: '星匣（神游）',
    type,
    score: 4,
    difficulty: 2,
    difficultyNote: '线上创作/投稿',
    reward: syRewardFromDetail(url),
    rewardDetail: null,
    rewardTypes: ['奖金'],
    format: '线上',
    participation: syIntro(name),
    winningCriteria: null,
    timelineNotes: null,
    startAt: toCNISO(it.startTime),
    endAt: endISO,
    deadline_date: endISO ? endISO.slice(0, 10) : null,
    region: '中国',
    officialStatus: '官方确认',
    url,
    source: '星匣官网',
    estimatedEffort: null,
    suggestion: '值得参加',
    discoveredAt: null,
    slug: null,
    image: IMG_BY_TYPE[type] || IMG_BY_TYPE['其他'],
    firstSeen: null,
  };
}

// —— 源5：Lumi 幻光文游（橙光旗下 lumi.66rpg.com）官网赛季与当前活动 ——
// 官网 /works 仅为作品列表，活动实际发布在 /season/s{n} 赛季页与侧栏「当前活动」帖子。
// 赛季页为服务端渲染（SSR），匿名 curl 即可抓取；侧栏接口需登录态，因此当前活动帖用官方帖子 URL 校验有效期。
const LUMI_BASE = 'https://lumi.66rpg.com';
const LUMI_ACTIVITY_POSTS = [
  '5055f8bk4kcg', // 6 万推广额度｜独家作品推广扶持计划（2026-12-25 ~ 2027-02-15）
];
function lumiPlainText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function lumiDate(y, m, d) {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function lumiRec(o) {
  const type = o.type || '内容创作';
  return {
    id: o.id,
    title: o.title,
    vendor: '幻光文游（橙光 Lumi）',
    type,
    score: 4,
    difficulty: 2,
    difficultyNote: o.difficultyNote || '线上创作/投稿',
    reward: o.reward,
    rewardDetail: null,
    rewardTypes: ['奖金'],
    format: '线上',
    participation: o.participation,
    winningCriteria: null,
    timelineNotes: null,
    startAt: o.startAt || null,
    endAt: o.endAt ? `${o.endAt}T23:59:59+08:00` : null,
    deadline_date: o.endAt || null,
    region: '中国',
    officialStatus: '官方确认',
    url: o.url,
    source: '幻光文游官网',
    estimatedEffort: null,
    suggestion: o.suggestion || '值得参加',
    discoveredAt: null,
    slug: null,
    image: IMG_BY_TYPE[type] || IMG_BY_TYPE['其他'],
    firstSeen: null,
  };
}
function getLumiActivities() {
  const out = [];
  const today = todayCN();
  // 1) 赛季创作大赛：s1..s8 逐个探测，直到出现「页面未找到」
  for (let i = 1; i <= 8; i++) {
    const sid = 's' + i;
    const url = `${LUMI_BASE}/season/${sid}`;
    const html = fetchText(url);
    if (!html || /页面未找到/.test(html)) break;
    const title = (html.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
    if (!/创作大赛/.test(title)) break;
    const desc = (html.match(/<meta\s+name="description"\s+content="([^"]*)"/) || [])[1] || '';
    const dm = desc.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日[^\d]{0,12}(\d{1,2})\s*日/);
    if (!dm) continue;
    const y = +dm[1], mo = +dm[2], d = +dm[3], endD = +dm[4];
    const start = lumiDate(y, mo, d), end = lumiDate(y, mo, endD);
    if (end < today) continue; // 已结束赛季自动退出
    const text = lumiPlainText(html);
    const pool = text.match(/总计\s*([\d.]+)\s*万\s*元奖金池/);
    const reward = pool ? `现金奖池 ${pool[1]} 万元，含点赞瓜分与金银铜大奖` : '现金奖池与赛季荣誉，具体规则见活动页';
    const intro = desc.replace(/查看活动规则.*$/, '').trim();
    out.push(lumiRec({
      id: 'lumi_season_' + sid,
      title: title.split(' - ')[0].trim(),
      type: '内容创作',
      reward,
      participation: intro || `在幻光文游发布原创文游作品并报名 ${sid.toUpperCase()} 赛季，通过审核即可参与奖池瓜分与评奖。`,
      startAt: start,
      endAt: end,
      url,
      suggestion: start > today ? '先关注' : '值得参加',
    }));
  }
  // 2) 侧栏「当前活动」帖子：核对正文起止日期，过期自动剔除
  for (const pid of LUMI_ACTIVITY_POSTS) {
    const url = `${LUMI_BASE}/discover/${pid}`;
    const html = fetchText(url);
    if (!html) continue;
    const title = ((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '').split(' - ')[0].trim();
    if (!title || /页面未找到/.test(title)) continue;
    const text = lumiPlainText(html);
    const dm = text.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*[-–—]\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
    if (!dm) continue;
    const start = lumiDate(+dm[1], +dm[2], +dm[3]);
    const end = lumiDate(+dm[4], +dm[5], +dm[6]);
    if (end < today) continue;
    const amount = (text.match(/(\d[\d.]*\s*万)\s*元?\s*(?:推广额度|推广)/) || [])[1];
    const reward = amount ? `${amount.replace(/\s+/g, '')}元推广额度报销，单人基础 200 元起` : '推广费用报销扶持，详见活动页';
    const intro = /推广扶持/.test(title)
      ? '幻光文游独家作品在自媒体投放推广后，凭订单申请报销；作品需达 L2 及以上，先联系版主确认再下单。'
      : text.slice(0, 120);
    out.push(lumiRec({
      id: 'lumi_post_' + pid,
      title,
      type: '权益福利',
      reward,
      participation: intro,
      startAt: start,
      endAt: end,
      url,
      suggestion: start > today ? '先关注' : '值得参加',
    }));
  }
  return out;
}

function mapWagRecord(it) {
  let title = String(it.title || '').trim();
  for (const [en, zh] of Object.entries(WAG_TITLE_ZH)) {
    if (title.startsWith(en) && !zh.startsWith(title)) title = zh + title.slice(en.length);
  }
  const startDay = it.date || null;
  const endDay = it.endDate || startDay; // 多日活动取末日
  const type = WAG_TYPE_ZH[it.eventKind] || inferType(title);
  const mode = WAG_MODE_ZH[it.eventMode] || null;
  const city = it.city || it.venue || '';
  const url = it.externalRegUrl || (it.id ? `${WAG_SITE}/events/${encodeURIComponent(it.title)}-${it.id}` : '');
  const guests = Array.isArray(it.guests) ? it.guests : [];
  const guestNote = guests.length
    ? `拟邀/出席嘉宾：${guests.slice(0, 4).map(g => (g.title ? `${g.name}（${g.title}）` : g.name)).filter(Boolean).join('、')}${guests.length > 4 ? ` 等 ${guests.length} 位` : ''}`
    : null;
  const bits = [];
  if (mode) bits.push(mode);
  if (city) bits.push(city);
  if (it.capacity) bits.push(`规模约 ${it.capacity} 人`);
  if (it.organizerName) bits.push(`主办 ${it.organizerName}`);
  const reg = WAG_REGMODE_ZH[it.regMode] || '';
  const tags = Array.isArray(it.tags) ? it.tags.filter(Boolean) : [];
  return {
    id: 'wag_' + it.id,
    title,
    vendor: it.organizerName || deriveVendor(url) || 'WaytoAGI 社区',
    type,
    score: 0,
    difficulty: null,
    difficultyNote: guestNote,
    reward: '',
    rewardDetail: tags.length ? `标签：${tags.slice(0, 8).join(' / ')}` : null,
    rewardTypes: [],
    format: mode,
    participation: [reg, bits.join(' · ')].filter(Boolean).join('；'),
    winningCriteria: null,
    timelineNotes: it.time || null,
    startAt: startDay,
    endAt: normCNDeadline(`${endDay}T00:00:00+08:00`),
    deadline_date: toDateOnly(normCNDeadline(`${endDay}T00:00:00+08:00`)),
    region: '中国',
    officialStatus: '官方确认',
    url,
    source: 'waytoagi',
    estimatedEffort: null,
    suggestion: '值得参加',
    discoveredAt: it.createdAt || null,
    slug: null,
    image: IMG_BY_TYPE[type] || IMG_BY_TYPE['其他'],
  };
}

// —— 合并去重：与已有记录冲突时优先保留已有的（JS-banana > LucianaiB > WaytoAGI）——
function mergeActivities(jb, luc) {
  const result = jb.slice();
  const jbNorm = jb.map(a => ({ nT: norm(a.title), nU: normUrl(a.url) }));
  let dropped = 0, kept = 0;
  for (const l of luc) {
    const nT = norm(l.title), nU = normUrl(l.url);
    let dup = false;
    for (const j of jbNorm) {
      if (nT && j.nT && nT === j.nT) { dup = true; break; }
      if (nU && j.nU && nU === j.nU) { dup = true; break; }
      if (contains(nT, j.nT)) { dup = true; break; }
    }
    if (dup) { dropped++; continue; }
    result.push(l); kept++;
  }
  return { result, dropped, kept };
}

function activeCount(list, now) {
  const CUTOFF = 1 * 864e5; // 与前端一致：只保留未截止或已结束 ≤1 天的活动
  let n = 0;
  for (const x of list) {
    const s = x.endAt || x.deadline_date;
    if (!s) { n++; continue; }
    const t = new Date(s).getTime();
    if (isNaN(t)) { n++; continue; }
    if (now - t > CUTOFF) continue;
    n++;
  }
  return n;
}

function main() {
  // 源1
  const snap = getSnapshotJson();
  if (!snap || !Array.isArray(snap.opportunities)) {
    console.error('✗ 无法获取上游 snapshot.json（jsDelivr 与 GitHub API 均失败）');
    process.exit(2);
  }
  const mappedJB = snap.opportunities
    .filter(o => {
      if (JB_BLOCKLIST_IDS.includes(o.id)) return false;
      if (JB_BLOCKLIST_TITLES.includes(o.title)) return false;
      return true;
    })
    .map(mapOpp);

  // 源2（失败不致命）
  let mappedLuc = [];
  const rawLuc = getLucianaiBRecords();
  if (rawLuc && rawLuc.length) {
    mappedLuc = rawLuc
      .filter(r => {
        const st = Array.isArray(r['状态']) ? r['状态'][0] : (r['状态'] || '');
        if (!LUC_KEEP_STATUS.includes(st)) return false;
        if (LUC_BLOCKLIST_IDS.includes(r.record_id)) return false;
        if (LUC_BLOCKLIST_TITLES.includes(r['活动标题'])) return false;
        return true;
      })
      .map(mapLucRecord);
    console.log(`✓ LucianaiB 表拉取成功：${rawLuc.length} 条，保留非结束 ${mappedLuc.length} 条`);
  } else {
    console.warn('⚠ LucianaiB 表拉取失败（飞书 token 可能过期），仅用 JS-banana 源继续。');
  }

  // 源3（WaytoAGI Events，失败不致命；拉取异常时保留上一轮记录而非误删）
  let mappedWag = null;
  const rawWag = getWaytoAGIEvents();
  if (rawWag && rawWag.length >= WAG_MIN_ITEMS) {
    const today = todayCN();
    mappedWag = rawWag
      .filter(e => {
        if (e.timeStatus === 'ended') return false;
        const d = e.endDate || e.date;
        if (!d) return false;
        return String(d) >= today; // 活动末日 >= 今天（站点不提供报名截止，按活动日口径）
      })
      .map(mapWagRecord);
    console.log(`✓ WaytoAGI Events 拉取成功：${rawWag.length} 条，筛选未结束 ${mappedWag.length} 条`);
  } else {
    console.warn(`⚠ WaytoAGI Events 拉取失败或条数过少（${rawWag ? rawWag.length : 'null'}），本轮不以此更新该源`);
  }

  // 源4（星匣/神游官网，失败不致命）
  let mappedSy = null;
  const rawSy = getShenyouActivities();
  if (rawSy && rawSy.length) {
    const nowMs = Date.now();
    mappedSy = rawSy
      .filter(e => e.activityStatus === 'ongoing' && (!e.endTime || Number(e.endTime) >= nowMs))
      .map(mapShenyouRecord);
    console.log(`✓ 星匣/神游官网拉取成功：${rawSy.length} 条，进行中 ${mappedSy.length} 条`);
  } else {
    console.warn('⚠ 星匣/神游官网活动接口拉取失败，本轮不更新该源');
  }

  // 源5（Lumi 幻光文游官网，失败不致命）
  let mappedLumi = null;
  const rawLumi = getLumiActivities();
  if (rawLumi && rawLumi.length) {
    mappedLumi = rawLumi;
    console.log(`✓ 幻光文游官网拉取成功：${mappedLumi.length} 条未结束活动`);
  } else {
    console.warn('⚠ 幻光文游官网活动页拉取失败，本轮不更新该源');
  }

  // 合并去重
  const base = mergeActivities(mappedJB, mappedLuc);
  let result = base.result;
  let dropped = base.dropped, kept = base.kept;
  let wagKept = 0, wagDropped = 0, wagFallback = 0;
  if (mappedWag) {
    const w = mergeActivities(result, mappedWag);
    result = w.result; dropped += w.dropped; kept += w.kept;
    wagKept = w.kept; wagDropped = w.dropped;
  }
  let syKept = 0, syDropped = 0;
  if (mappedSy) {
    const s = mergeActivities(result, mappedSy);
    result = s.result; dropped += s.dropped; kept += s.kept;
    syKept = s.kept; syDropped = s.dropped;
  }
  let lumiKept = 0, lumiDropped = 0;
  if (mappedLumi) {
    const l = mergeActivities(result, mappedLumi);
    result = l.result; dropped += l.dropped; kept += l.kept;
    lumiKept = l.kept; lumiDropped = l.dropped;
  }
  console.log(`✓ 合并：JS-banana ${mappedJB.length} + LucianaiB 新纳入 ${base.kept}（去重 ${base.dropped}）` + (mappedWag ? ` + WaytoAGI 新纳入 ${wagKept}（去重 ${wagDropped}）` : '') + (mappedSy ? ` + 星匣官网 新纳入 ${syKept}（去重 ${syDropped}）` : '') + (mappedLumi ? ` + 幻光文游官网 新纳入 ${lumiKept}（去重 ${lumiDropped}）` : '') + ` = 共 ${result.length}`);

  // 安全阈值（以 JS-banana 为主源）
  let currentCount = 0;
  let existing = null;
  if (fs.existsSync(OUT_REAL)) {
    try {
      existing = JSON.parse(fs.readFileSync(OUT_REAL, 'utf8'));
      currentCount = (existing.activities || []).length;
    } catch (e) { existing = null; }
  }

  if (!mappedWag && existing) {
    // 兜底：源3 拉取异常时保留上一轮 waytoagi 记录，避免一次性清空
    const prevWag = (existing.activities || [])
      .filter(a => a.source === 'waytoagi' && !result.some(r => r.id === a.id));
    result = [...result, ...prevWag];
    wagFallback = prevWag.length;
    console.log(`ℹ 保留上一轮 WaytoAGI 记录 ${prevWag.length} 条`);
  }
  // 安全阈值以主源 JS-banana 自身的历史重叠数为准：其它源增长后若仍按总记录数 50%，
  // 会出现 168 < ceil(349*0.5)=175 而误中止。主源低于历史半数才视为上游异常。
  const jbIds = new Set(mappedJB.map(a => a.id));
  const prevJbCount = existing ? (existing.activities || []).filter(a => jbIds.has(a.id)).length : 0;
  const minCount = prevJbCount ? Math.ceil(prevJbCount * 0.5) : (currentCount ? Math.ceil(currentCount * 0.5) : 50);
  if (mappedJB.length < minCount) {
    console.error(`✗ 上游记录数 ${mappedJB.length} 低于安全阈值 ${minCount}（主源历史 ${prevJbCount} / 现有总数 ${currentCount}），中止以免误覆盖`);
    process.exit(3);
  }

  // 保留手工补录（非自动源来源）：source 不属于 lucianaib / 上游映射产生的记录
  // 这些是人工补录的（观猹/抖音/本地扩充等），同步不应冲掉它们
  const manualRecords = (existing && existing.activities ? existing.activities : [])
    .filter(a => {
      // 黑名单优先：即使之前被误标为手工补录，也强制剔除
      if (JB_BLOCKLIST_IDS.includes(a.id) || JB_BLOCKLIST_TITLES.includes(a.title)) return false;
      if (LUC_BLOCKLIST_IDS.includes(a.id) || LUC_BLOCKLIST_TITLES.includes(a.title)) return false;
      if (MANUAL_BLOCKLIST_IDS.includes(a.id) || MANUAL_BLOCKLIST_TITLES.includes(a.title)) return false;
      const s = a.source || '';
      // 自动源（每轮重拉），不可当作手工补录保留，否则会逐日堆积
      if (s === 'waytoagi' || s === '星匣官网' || s === '幻光文游官网') return false;
      return s !== 'lucianaib' && !s.startsWith(REPO.split('/')[1]) && !['Devpost','天池','DoraHacks','CompeteHub','lablab.ai','AgentDeadlines','HuggingFace','V2EX','Twitter','官网'].includes(s);
    })
    .filter(a => a.id && !result.some(r => r.id === a.id)); // 与双源去重（按 id）
  const merged = [...result, ...manualRecords];
  console.log(`ℹ 保留手工补录 ${manualRecords.length} 条（来源: ${[...new Set(manualRecords.map(a=>a.source||'?'))].join(', ') || '无'}）`);

  // —— 新活动标识 firstSeen（前端右上角"3 天五角星"用）——
  // 首次部署（已上线 data.json 尚无任何 firstSeen 字段）时，把所有现有活动 seeding 到远古日期，
  //   避免一次性给全部历史活动打上"新"星；之后仅在现有活动集合里"新出现"的 id 才标记当天。
  // 口径与 WaytoAGI 一致：以 Asia/Shanghai 本地日历日为准。
  (function assignFirstSeen(){
    const prevFS = {};
    if (existing && existing.activities) {
      for (const a of existing.activities) if (a.id && a.firstSeen) prevFS[a.id] = a.firstSeen;
    }
    const firstDeploy = !!(existing && existing.activities && existing.activities.length &&
      existing.activities.every(a => !a.firstSeen));
    const SEED_PAST = '2000-01-01';
    const todayStr = todayCN(); // YYYY-MM-DD（Asia/Shanghai）
    for (const a of merged) {
      if (a.firstSeen) continue;              // 已有值（如手工补录沿用）保持
      a.firstSeen = firstDeploy ? SEED_PAST : (prevFS[a.id] || todayStr);
    }
  })();

  const data = {
    site_name: 'AI 活动雷达',
    tagline: '在时间截止前找到 AI 机会',
    // 开放数据署名许可：引用/转载须署名并附主站链接（仿 isaifree 的「引用即外链」口径）
    site_url: 'https://token-fbi.com/ai-pick/',
    license: 'CC BY 4.0',
    license_url: 'https://creativecommons.org/licenses/by/4.0/',
    attribution: 'AI 活动雷达（https://token-fbi.com/ai-pick/）',
    updated_at: new Date().toISOString(),
    source: `${REPO} (airadar.laifuyou.com) + LucianaiB 飞书表「AI 活动推荐」+ events.waytoagi.com + 星匣/神游官网 + 幻光文游（Lumi）官网 五源合并` + (manualRecords.length ? ` + 手工补录 ${manualRecords.length} 条` : ''),
    activities: merged,
  };

  if (DRY) {
    fs.writeFileSync(OUT, JSON.stringify(data, null, 2));
    console.log(`✓ [dry-run] 已写入 ${OUT}（共 ${merged.length} 条，含手工 ${manualRecords.length} 条），未提交。`);
    process.exit(0);
  }

  // 无变化则跳过
  if (existing && JSON.stringify(existing.activities) === JSON.stringify(merged)) {
    console.log('✓ 双源均无变化，data.json 无需更新');
    process.exit(0);
  }

  const prevIds = new Set((existing ? existing.activities : []).map(a => a.id));
  const newIds = new Set(merged.map(a => a.id));
  let added = 0, removed = 0;
  for (const id of newIds) if (!prevIds.has(id)) added++;
  for (const id of prevIds) if (!newIds.has(id)) removed++;

  fs.writeFileSync(OUT_REAL, JSON.stringify(data, null, 2));

  const now = Date.now();
  const active = activeCount(merged, now);
  console.log(`✓ 已写入 data.json：${merged.length} 条（新增 ${added} / 移除 ${removed}），页面活跃展示约 ${active} 条`);

  const byType = {}, bySrc = {};
  for (const a of merged) { byType[a.type] = (byType[a.type] || 0) + 1; bySrc[a.source || '?'] = (bySrc[a.source || '?'] || 0) + 1; }
  console.log('类型分布：', JSON.stringify(byType));
  console.log('来源分布：', JSON.stringify(bySrc));

  const msg = `chore(sync): 五源同步 JS-banana(${mappedJB.length}) + LucianaiB(${base.kept},去重${base.dropped}) + WaytoAGI(${wagKept}${wagFallback ? `,兜底${wagFallback}` : ''},去重${wagDropped}) + 星匣官网(${syKept},去重${syDropped}) + 幻光文游官网(${lumiKept},去重${lumiDropped}) — 共${merged.length}条（含手工${manualRecords.length}，新增${added} 移除${removed}），活跃约${active}`;
  try {
    fs.writeFileSync(MSG_FILE, msg, 'utf8');
    execSync(`git -C ${JSON.stringify(PROJECT_DIR)} add data.json`, { stdio: 'ignore' });
    execSync(`git -C ${JSON.stringify(PROJECT_DIR)} commit -F ${JSON.stringify(MSG_FILE)}`, { stdio: 'ignore' });
    execSync(`git -C ${JSON.stringify(PROJECT_DIR)} push origin main`, { stdio: 'ignore' });
    console.log('✓ 已提交并推送：', msg);
  } catch (e) {
    console.error('✗ git 提交/推送失败：', e.message);
    process.exit(4);
  }
}

main();
