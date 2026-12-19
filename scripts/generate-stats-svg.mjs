#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ASSETS_DIR = path.join(ROOT_DIR, 'assets');
const USERNAME = process.env.GITHUB_USERNAME || 'HuiDuw';

/**
 * 转义 XML 文本特殊字符，保证生成的 SVG 严格通过 XML 校验。
 *
 * @param {string|number} val 原始值
 * @returns {string}
 */
function escapeXml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * 获取可用的 GitHub API Token（优先 GITHUB_TOKEN 环境变量，其次回落到本机 gh auth token）。
 *
 * @returns {string}
 */
function resolveToken() {
  if (process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN.trim()) {
    return process.env.GITHUB_TOKEN.trim();
  }
  try {
    const token = execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (token) return token;
  } catch (_) {}
  throw new Error('缺少 GITHUB_TOKEN，请设置环境变量或先登录 gh CLI');
}

/**
 * 通过 GitHub GraphQL API 拉取真实公开账户统计与近 30 天贡献数据。
 *
 * @param {string} login GitHub 用户名
 * @param {string} token GitHub 访问令牌
 * @returns {Promise<object>}
 */
async function fetchGitHubStats(login, token) {
  const query = `query($login: String!) {
    user(login: $login) {
      followers { totalCount }
      repositories(first: 100, ownerAffiliations: OWNER, privacy: PUBLIC) {
        totalCount
        nodes {
          name
          isFork
          stargazerCount
          languages(first: 10, orderBy: {field: SIZE, direction: DESC}) {
            edges {
              size
              node { name color }
            }
          }
        }
      }
      contributionsCollection {
        totalCommitContributions
        totalPullRequestContributions
        totalIssueContributions
        contributionCalendar {
          totalContributions
          weeks {
            contributionDays {
              contributionCount
              date
            }
          }
        }
      }
    }
  }`;

  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'HuiDuw-Profile-Stats-Generator',
    },
    body: JSON.stringify({ query, variables: { login } }),
  });

  if (!res.ok) {
    throw new Error(`GitHub GraphQL 请求失败: HTTP ${res.status}`);
  }
  const payload = await res.json();
  if (payload.errors && payload.errors.length > 0) {
    throw new Error(`GitHub GraphQL 返回错误: ${payload.errors.map((e) => e.message).join('; ')}`);
  }

  const user = payload?.data?.user;
  if (!user) {
    throw new Error(`未找到用户 ${login}`);
  }

  const repos = user.repositories?.nodes || [];
  const sourceRepos = repos.filter((r) => !r.isFork);
  const totalStars = repos.reduce((sum, r) => sum + (r.stargazerCount || 0), 0);

  // 语言分布优先聚合原创公开仓库字节数，更真实反映个人主力技术栈
  const langMap = new Map();
  for (const repo of sourceRepos) {
    for (const edge of repo.languages?.edges || []) {
      const name = edge?.node?.name;
      if (!name) continue;
      const prev = langMap.get(name) || { size: 0, color: edge.node.color || '#68B5E8' };
      prev.size += edge.size || 0;
      langMap.set(name, prev);
    }
  }

  const sortedLangs = [...langMap.entries()].sort((a, b) => b[1].size - a[1].size);
  const totalLangBytes = sortedLangs.reduce((sum, [, v]) => sum + v.size, 0) || 1;
  const topLangs = sortedLangs.slice(0, 6).map(([name, v]) => ({
    name,
    color: v.color || '#68B5E8',
    pct: Number(((v.size * 100) / totalLangBytes).toFixed(1)),
  }));

  const allDays = (user.contributionsCollection?.contributionCalendar?.weeks || []).flatMap(
    (w) => w.contributionDays || []
  );
  const last30 = allDays.slice(-30).map((d) => ({
    date: d.date || '',
    count: Number(d.contributionCount ?? d.count ?? 0),
  }));

  return {
    login,
    followers: user.followers?.totalCount || 0,
    publicRepos: user.repositories?.totalCount || 0,
    sourceRepos: sourceRepos.length,
    totalStars,
    totalContributions: user.contributionsCollection?.contributionCalendar?.totalContributions || 0,
    commits: user.contributionsCollection?.totalCommitContributions || 0,
    prs: user.contributionsCollection?.totalPullRequestContributions || 0,
    issues: user.contributionsCollection?.totalIssueContributions || 0,
    topLangs,
    last30,
  };
}

/**
 * 格式化北京时间（UTC+8）日期时间字符串，便于追踪自动更新时效。
 *
 * @returns {string}
 */
function formatBeijingTimestamp() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const hh = String(now.getUTCHours()).padStart(2, '0');
  const mi = String(now.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi} UTC+8`;
}

/**
 * 生成自托管动效综合数据看板 `assets/stats-dashboard.svg`。
 *
 * @param {object} stats GitHub 统计对象
 * @returns {string} SVG XML 源码
 */
function renderStatsDashboardSvg(stats) {
  const cards = [
    { label: 'Total Stars', value: String(stats.totalStars), sub: '获赞星标', accent: '#F4C15D' },
    { label: 'Contributions (1Y)', value: String(stats.totalContributions), sub: `含 ${stats.commits} 次提交`, accent: '#68B5E8' },
    { label: 'Original / Public', value: `${stats.sourceRepos} / ${stats.publicRepos}`, sub: '原创与公开仓库', accent: '#FF9A9E' },
    { label: 'Followers', value: String(stats.followers), sub: '关注者同行', accent: '#86efac' },
  ];

  const cardEls = cards
    .map((c, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const x = 14 + col * 198;
      const y = 44 + row * 68;
      return `
      <g transform="translate(${x}, ${y})">
        <rect x="0" y="0" width="186" height="58" rx="9" fill="#0d172c" fill-opacity="0.9" stroke="#22314d" stroke-width="1" />
        <rect x="0" y="10" width="3" height="38" rx="1.5" fill="${escapeXml(c.accent)}" />
        <circle class="pulse-dot" style="animation-delay:${(idx * 0.6).toFixed(1)}s" cx="170" cy="14" r="3" fill="${escapeXml(c.accent)}" />
        <text x="14" y="21" fill="#94a3b8" font-family="'Segoe UI','Microsoft YaHei',sans-serif" font-size="10.5">${escapeXml(c.label)}</text>
        <text x="14" y="42" fill="#f8fafc" font-family="'Cascadia Code','Segoe UI',sans-serif" font-size="18" font-weight="700">${escapeXml(c.value)}</text>
        <text x="174" y="45" text-anchor="end" fill="#64748b" font-family="'Segoe UI','Microsoft YaHei',sans-serif" font-size="9.5">${escapeXml(c.sub)}</text>
      </g>`;
    })
    .join('');

  const langRows = (stats.topLangs || [])
    .map((lang, idx) => {
      const y = 46 + idx * 26;
      const barMaxW = 240;
      const barW = Math.max(8, Math.round((barMaxW * Math.min(100, lang.pct)) / 100));
      return `
      <g transform="translate(18, ${y})">
        <circle cx="5" cy="7" r="4" fill="${escapeXml(lang.color)}" />
        <text x="16" y="10.5" fill="#e2e8f0" font-family="'Segoe UI','Microsoft YaHei',sans-serif" font-size="11.5" font-weight="600">${escapeXml(lang.name)}</text>
        <rect x="115" y="2" width="${barMaxW}" height="9" rx="4.5" fill="#17233b" />
        <rect x="115" y="2" width="${barW}" height="9" rx="4.5" fill="${escapeXml(lang.color)}" opacity="0.92" />
        <rect class="bar-shine" style="animation-delay:${(idx * 0.35).toFixed(2)}s" x="115" y="2" width="${barW}" height="9" rx="4.5" fill="url(#shimmerGrad)" />
        <text x="410" y="10.5" text-anchor="end" fill="#94a3b8" font-family="'Cascadia Code','Consolas',monospace" font-size="11">${escapeXml(lang.pct.toFixed(1))}%</text>
      </g>`;
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 225" width="900" height="225" role="img" aria-label="HuiDuw GitHub 活动统计与主力语言分布">
  <defs>
    <linearGradient id="dashBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0b1324" />
      <stop offset="55%" stop-color="#121e36" />
      <stop offset="100%" stop-color="#192138" />
    </linearGradient>
    <linearGradient id="dashBorder" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#68B5E8" stop-opacity="0.75" />
      <stop offset="50%" stop-color="#F4C15D" stop-opacity="0.65" />
      <stop offset="100%" stop-color="#FF9A9E" stop-opacity="0.75" />
    </linearGradient>
    <linearGradient id="shimmerGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0" />
      <stop offset="50%" stop-color="#ffffff" stop-opacity="0.45" />
      <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
    </linearGradient>
    <radialGradient id="dashGlowL" cx="15%" cy="20%" r="45%">
      <stop offset="0%" stop-color="#68B5E8" stop-opacity="0.16" />
      <stop offset="100%" stop-color="#68B5E8" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="dashGlowR" cx="85%" cy="80%" r="48%">
      <stop offset="0%" stop-color="#FF9A9E" stop-opacity="0.15" />
      <stop offset="100%" stop-color="#FF9A9E" stop-opacity="0" />
    </radialGradient>
    <clipPath id="dashClip">
      <rect x="2" y="2" width="896" height="221" rx="14" />
    </clipPath>
    <style>
      @keyframes pulseDot {
        0%, 100% { opacity: 0.45; transform: scale(0.9); }
        50% { opacity: 1; transform: scale(1.2); }
      }
      @keyframes barShine {
        0% { opacity: 0.1; }
        50% { opacity: 0.65; }
        100% { opacity: 0.1; }
      }
      .pulse-dot { transform-box: fill-box; transform-origin: center; animation: pulseDot 3s ease-in-out infinite; }
      .bar-shine { animation: barShine 3.6s ease-in-out infinite; }
    </style>
  </defs>

  <rect x="1.5" y="1.5" width="897" height="222" rx="14" fill="url(#dashBg)" stroke="url(#dashBorder)" stroke-width="1.4" />
  <g clip-path="url(#dashClip)">
    <rect x="2" y="2" width="896" height="221" fill="url(#dashGlowL)" />
    <rect x="2" y="2" width="896" height="221" fill="url(#dashGlowR)" />
  </g>

  <!-- 左面板：侍奉部活动实绩 -->
  <g transform="translate(18, 16)">
    <rect x="0" y="0" width="414" height="193" rx="11" fill="#09101f" fill-opacity="0.72" stroke="#1e2d4a" stroke-width="1" />
    <text x="16" y="26" fill="#68B5E8" font-family="'Segoe UI','Microsoft YaHei',sans-serif" font-size="13" font-weight="700">☕ 侍奉部活动实绩 · GitHub Stats</text>
    <text x="398" y="26" text-anchor="end" fill="#64748b" font-family="'Cascadia Code','Consolas',monospace" font-size="10">@${escapeXml(stats.login)}</text>
    ${cardEls}
  </g>

  <!-- 右面板：主力语言分布 -->
  <g transform="translate(448, 16)">
    <rect x="0" y="0" width="434" height="193" rx="11" fill="#09101f" fill-opacity="0.72" stroke="#1e2d4a" stroke-width="1" />
    <text x="18" y="26" fill="#F4C15D" font-family="'Segoe UI','Microsoft YaHei',sans-serif" font-size="13" font-weight="700">⚡ 常用技术语言分布 · Top Languages</text>
    <text x="416" y="26" text-anchor="end" fill="#64748b" font-family="'Segoe UI','Microsoft YaHei',sans-serif" font-size="10">原创公开仓库</text>
    ${langRows}
  </g>
</svg>
`;
}

/**
 * 生成自托管近 30 天贡献脉冲图 `assets/activity-wave.svg`。
 *
 * @param {object} stats GitHub 统计对象
 * @returns {string} SVG XML 源码
 */
function renderActivityWaveSvg(stats) {
  const rawDays = stats.last30 && stats.last30.length > 0 ? stats.last30 : [{ date: '', count: 0 }];
  const days = rawDays.map((d) => ({
    date: d.date || '',
    count: Number(d.count ?? d.contributionCount ?? 0),
  }));
  const realMaxCount = Math.max(0, ...days.map((d) => d.count));
  const scaleMax = Math.max(1, realMaxCount);

  const chartLeft = 48;
  const chartRight = 862;
  const chartTop = 52;
  const chartBottom = 166;
  const chartW = chartRight - chartLeft;
  const chartH = chartBottom - chartTop;

  const points = days.map((d, idx) => {
    const x = days.length === 1
      ? chartLeft + chartW / 2
      : chartLeft + (idx * chartW) / (days.length - 1);
    const ratio = d.count / scaleMax;
    const y = chartBottom - ratio * chartH;
    return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), count: d.count, date: d.date };
  });

  // 使用 Catmull-Rom 风格二次贝塞尔平滑折线
  let linePath = `M ${points[0].x} ${points[0].y}`;
  for (let i = 0; i < points.length - 1; i++) {
    const curr = points[i];
    const next = points[i + 1];
    const midX = Number(((curr.x + next.x) / 2).toFixed(1));
    linePath += ` C ${midX} ${curr.y}, ${midX} ${next.y}, ${next.x} ${next.y}`;
  }
  const areaPath = `${linePath} L ${points[points.length - 1].x} ${chartBottom} L ${points[0].x} ${chartBottom} Z`;

  // 水平网格线（realMaxCount <= 1 时去重避免出现两个 "1"）
  const gridLevels = realMaxCount <= 1
    ? [
        { y: chartBottom, label: '0' },
        { y: chartTop, label: String(scaleMax) },
      ]
    : [
        { y: chartBottom, label: '0' },
        { y: Number((chartTop + chartH / 2).toFixed(1)), label: String(Math.ceil(realMaxCount / 2)) },
        { y: chartTop, label: String(realMaxCount) },
      ];
  const gridEls = gridLevels
    .map(
      (g) => `
    <line x1="${chartLeft}" y1="${g.y}" x2="${chartRight}" y2="${g.y}" stroke="#334155" stroke-opacity="0.45" stroke-width="1" stroke-dasharray="4 4" />
    <text x="${chartLeft - 10}" y="${g.y + 3.5}" text-anchor="end" fill="#64748b" font-family="'Cascadia Code','Consolas',monospace" font-size="10">${escapeXml(g.label)}</text>`
    )
    .join('');

  // 有贡献的峰值点加呼吸光环；数值标签按重要度优先并防重叠避让
  const nonZeroPoints = points.filter((p) => p.count > 0);
  const labeledPoints = [];
  const candidatesByPriority = [...nonZeroPoints].sort((a, b) => b.count - a.count || a.x - b.x);
  const showLabelSet = new Set();
  for (const cand of candidatesByPriority) {
    const collides = labeledPoints.some(
      (other) => Math.abs(cand.x - other.x) < 26 && Math.abs(cand.y - other.y) < 14
    );
    if (!collides) {
      labeledPoints.push(cand);
      showLabelSet.add(cand);
    }
  }

  const peakDots = nonZeroPoints
    .map((p, idx) => {
      const color = p.count === realMaxCount ? '#F4C15D' : '#FF9A9E';
      const labelEl = showLabelSet.has(p)
        ? `\n      <text x="${p.x}" y="${Math.max(38, p.y - 10)}" text-anchor="middle" fill="${color}" font-family="'Cascadia Code','Consolas',monospace" font-size="10" font-weight="700">${escapeXml(p.count)}</text>`
        : '';
      return `
      <circle class="peak-ring" style="animation-delay:${(idx * 0.45).toFixed(2)}s" cx="${p.x}" cy="${p.y}" r="8" fill="${color}" fill-opacity="0.22" />
      <circle cx="${p.x}" cy="${p.y}" r="3.6" fill="${color}" stroke="#0b1324" stroke-width="1.4" />${labelEl}`;
    })
    .join('');

  // 日期刻度（首、中、尾）
  const tickIndices = [0, Math.floor((points.length - 1) / 2), points.length - 1];
  const tickEls = [...new Set(tickIndices)]
    .map((idx) => {
      const p = points[idx];
      const anchor = idx === 0 ? 'start' : idx === points.length - 1 ? 'end' : 'middle';
      return `<text x="${p.x}" y="185" text-anchor="${anchor}" fill="#64748b" font-family="'Cascadia Code','Consolas',monospace" font-size="10">${escapeXml(p.date)}</text>`;
    })
    .join('');

  const last30Total = points.reduce((sum, p) => sum + p.count, 0);
  const updatedAt = formatBeijingTimestamp();

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 215" width="900" height="215" role="img" aria-label="HuiDuw 近 30 天贡献波形图">
  <defs>
    <linearGradient id="actBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0b1324" />
      <stop offset="100%" stop-color="#172038" />
    </linearGradient>
    <linearGradient id="actLine" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#68B5E8" />
      <stop offset="55%" stop-color="#F4C15D" />
      <stop offset="100%" stop-color="#FF9A9E" />
    </linearGradient>
    <linearGradient id="actArea" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#68B5E8" stop-opacity="0.34" />
      <stop offset="70%" stop-color="#FF9A9E" stop-opacity="0.10" />
      <stop offset="100%" stop-color="#FF9A9E" stop-opacity="0" />
    </linearGradient>
    <style>
      @keyframes ringPulse {
        0%, 100% { transform: scale(0.85); opacity: 0.35; }
        50% { transform: scale(1.35); opacity: 0.85; }
      }
      @keyframes lineGlow {
        0%, 100% { stroke-opacity: 0.88; }
        50% { stroke-opacity: 1; }
      }
      .peak-ring { transform-box: fill-box; transform-origin: center; animation: ringPulse 2.8s ease-in-out infinite; }
      .wave-stroke { animation: lineGlow 3.6s ease-in-out infinite; }
    </style>
  </defs>

  <rect x="1.5" y="1.5" width="897" height="212" rx="14" fill="url(#actBg)" stroke="#334155" stroke-width="1.3" />

  <text x="24" y="28" fill="#e2e8f0" font-family="'Segoe UI','Microsoft YaHei',sans-serif" font-size="13.5" font-weight="700">🌸 放学后提交脉冲 · 30-Day Contribution Wave</text>
  <text x="876" y="28" text-anchor="end" fill="#68B5E8" font-family="'Cascadia Code','Microsoft YaHei',sans-serif" font-size="11">近 30 天贡献: ${escapeXml(last30Total)} 次 · 最高单日 ${escapeXml(realMaxCount)} 次</text>

  ${gridEls}
  <path d="${areaPath}" fill="url(#actArea)" />
  <path class="wave-stroke" d="${linePath}" fill="none" stroke="url(#actLine)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />
  ${peakDots}
  ${tickEls}

  <text x="876" y="203" text-anchor="end" fill="#475569" font-family="'Cascadia Code','Consolas',monospace" font-size="9.5">Auto-updated via GitHub Actions · ${escapeXml(updatedAt)}</text>
</svg>
`;
}

async function main() {
  const token = resolveToken();
  const stats = await fetchGitHubStats(USERNAME, token);
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  fs.writeFileSync(path.join(ASSETS_DIR, 'stats-dashboard.svg'), renderStatsDashboardSvg(stats), 'utf8');
  fs.writeFileSync(path.join(ASSETS_DIR, 'activity-wave.svg'), renderActivityWaveSvg(stats), 'utf8');
  console.log(`Updated stats-dashboard.svg and activity-wave.svg for ${USERNAME} (${stats.totalContributions} contributions, ${stats.totalStars} stars)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
