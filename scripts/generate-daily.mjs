import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const REPORTS_DIR = path.join(ROOT, 'reports');
const BASE_URL = (process.env.ASOAPI_BASE_URL || 'https://asoapi.dev').replace(/\/+$/, '');
const COUNTRY = (process.env.COUNTRY || 'us').trim().toLowerCase();
const API_KEY = (process.env.ASOAPI_KEY || '').trim();
const REPO_SLUG = process.env.GITHUB_REPOSITORY || 'Weld00/daily-appstore-breakouts';
const TODAY = process.env.REPORT_DATE || new Date().toISOString().slice(0, 10);

function cleanCell(str) {
  return String(str ?? '')
    .replace(/\|/g, '\\|')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function fetchJson(url, headers = {}) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'daily-appstore-breakouts/1.0 (+https://github.com/Weld00/daily-appstore-breakouts)',
      ...headers,
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} for ${url}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

async function fetchCandidates() {
  const [soloDeck, painDeck] = await Promise.all([
    fetchJson(`${BASE_URL}/api/public/discover/deck?country=${COUNTRY}&mode=breakout_solo&limit=10`),
    fetchJson(`${BASE_URL}/api/public/discover/deck?country=${COUNTRY}&mode=pain_goldmine&limit=16`),
  ]);

  const soloPool = Array.isArray(soloDeck?.cards) ? soloDeck.cards : [];
  const painPool = Array.isArray(painDeck?.cards) ? painDeck.cards : [];

  const chosen = [];
  const seen = new Set();

  // Pick 3 Breakout Indie / Solo Apps
  const sortedSolo = [...soloPool].sort((a, b) => {
    const indA = a.isIndividual ? 2 : a.indieLikelihood === 'high' ? 1 : 0;
    const indB = b.isIndividual ? 2 : b.indieLikelihood === 'high' ? 1 : 0;
    if (indB !== indA) return indB - indA;
    return (a.ratingCount ?? 999999) - (b.ratingCount ?? 999999);
  });

  for (const app of sortedSolo) {
    if (chosen.length >= 3) break;
    if (!app?.appId || seen.has(app.appId)) continue;
    seen.add(app.appId);
    chosen.push({ ...app, bucket: 'Breakout Solo / Indie' });
  }

  // Pick 2 Cash Cows with Pain (prefer apps with written negative reviews / enough rating volume)
  const sortedPain = [...painPool].sort((a, b) => {
    const hasPainA = (a.recentNegativeRate ?? 0) > 0 || Boolean(a.topPainTheme) ? 1 : 0;
    const hasPainB = (b.recentNegativeRate ?? 0) > 0 || Boolean(b.topPainTheme) ? 1 : 0;
    if (hasPainB !== hasPainA) return hasPainB - hasPainA;
    const volA = (a.ratingCount ?? 0) >= 30 ? 1 : 0;
    const volB = (b.ratingCount ?? 0) >= 30 ? 1 : 0;
    if (volB !== volA) return volB - volA;
    const rA = a.averageRating > 0 ? a.averageRating : 5;
    const rB = b.averageRating > 0 ? b.averageRating : 5;
    return rA - rB;
  });

  // Probe top 5 pain candidates and prefer the ones with actual written 1-2★ reviews
  const painCandidates = sortedPain.filter((a) => a?.appId && !seen.has(a.appId)).slice(0, 5);
  const probedPain = [];
  for (const app of painCandidates) {
    try {
      const pain = await fetchPainAnalysis(app.appId);
      probedPain.push({ app: { ...app, bucket: 'Cash Cow with Pain' }, pain });
    } catch {
      probedPain.push({
        app: { ...app, bucket: 'Cash Cow with Pain' },
        pain: { negativeAnalyzed: 0, themes: [], topPhrases: [], opportunityAngles: [], quotes: [] },
      });
    }
  }
  probedPain.sort((a, b) => {
    const qa = a.pain.quotes.length > 0 ? 1 : 0;
    const qb = b.pain.quotes.length > 0 ? 1 : 0;
    if (qb !== qa) return qb - qa;
    return b.pain.negativeAnalyzed - a.pain.negativeAnalyzed;
  });

  const preAnalyzed = new Map();
  for (const item of probedPain.slice(0, 2)) {
    seen.add(item.app.appId);
    chosen.push(item.app);
    preAnalyzed.set(item.app.appId, item.pain);
  }

  // Backfill up to 5 if either pool was small
  for (const app of [...sortedSolo, ...sortedPain]) {
    if (chosen.length >= 5) break;
    if (!app?.appId || seen.has(app.appId)) continue;
    seen.add(app.appId);
    chosen.push({ ...app, bucket: 'Breakout Pick' });
  }

  return { chosen, preAnalyzed };
}

async function fetchPainAnalysis(appId) {
  if (API_KEY) {
    try {
      const report = await fetchJson(
        `${BASE_URL}/v1/apps/${encodeURIComponent(appId)}/pain-points?country=${COUNTRY}&pages=3&maxRating=2`,
        { 'X-API-Key': API_KEY }
      );
      return normalizePainReport(report);
    } catch {
      // Fallback to public endpoint if key fails or runs low
    }
  }

  const rev = await fetchJson(
    `${BASE_URL}/api/public/reviews?appId=${encodeURIComponent(appId)}&country=${COUNTRY}&pages=2&maxRating=2`
  );
  return normalizePublicReviewReport(rev);
}

function collectUniqueQuotes(themes, fallbackReviews) {
  const quotes = [];
  const seen = new Set();

  for (const t of themes) {
    for (const q of t.sampleQuotes || []) {
      if (quotes.length >= 3) break;
      const key = String(q.excerpt || '').trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      quotes.push({
        rating: q.rating ?? 1,
        version: q.version || '',
        title: q.title || '',
        excerpt: q.excerpt || '',
      });
    }
    if (quotes.length >= 3) break;
  }

  if (quotes.length === 0 && Array.isArray(fallbackReviews)) {
    for (const r of fallbackReviews) {
      if (quotes.length >= 3) break;
      const excerpt = String(r.content || '').slice(0, 220);
      const key = excerpt.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      quotes.push({
        rating: r.rating ?? 1,
        version: r.version || '',
        title: r.title || '',
        excerpt,
      });
    }
  }

  return quotes;
}

function normalizePainReport(report) {
  const themes = Array.isArray(report?.themes) ? report.themes : [];
  const topPhrases = Array.isArray(report?.topPhrases) ? report.topPhrases : [];
  const opportunityAngles = Array.isArray(report?.opportunityAngles) ? report.opportunityAngles : [];
  const quotes = collectUniqueQuotes(themes, []);

  return {
    negativeAnalyzed: report?.sampleSize?.negativeAnalyzed ?? 0,
    themes,
    topPhrases,
    opportunityAngles,
    quotes,
  };
}

function normalizePublicReviewReport(rev) {
  const summary = rev?.painSummary || {};
  const themes = Array.isArray(summary.themes) ? summary.themes : [];
  const topPhrases = Array.isArray(summary.topPhrases) ? summary.topPhrases : [];
  const opportunityAngles = Array.isArray(summary.opportunityAngles) ? summary.opportunityAngles : [];
  const quotes = collectUniqueQuotes(themes, rev?.reviews);

  return {
    negativeAnalyzed: summary.negativeAnalyzed ?? (Array.isArray(rev?.reviews) ? rev.reviews.length : 0),
    themes,
    topPhrases,
    opportunityAngles,
    quotes,
  };
}

function formatAge(ageDays) {
  if (typeof ageDays !== 'number' || Number.isNaN(ageDays)) return 'N/A';
  if (ageDays < 30) return `${ageDays}d`;
  const months = (ageDays / 30).toFixed(1).replace(/\.0$/, '');
  return `${ageDays}d (~${months}mo)`;
}

function formatIndieSignal(app) {
  if (app.isIndividual) return 'Solo / Individual Dev';
  if (app.indieLikelihood === 'high') return 'High Indie Signal';
  if (app.indieLikelihood === 'medium') return 'Small Studio';
  return 'Established';
}

function buildReportMarkdown(day, entries) {
  const lines = [];
  lines.push(`# Daily App Store Breakout & Pain-Point Brief — ${day}`);
  lines.push('');
  lines.push(
    `> Automated daily intelligence on **${COUNTRY.toUpperCase()} App Store Top Grossing** apps: pre-filtered to remove mega-publishers & hardware companions, pairing rising indie breakouts with verbatim 1–2★ customer complaints.`
  );
  lines.push('');
  lines.push('## Today at a Glance');
  lines.push('');
  lines.push('| # | Bucket | App | Category | Rank (7d) | Rating | Age | Top Pain Signal |');
  lines.push('| ---: | --- | --- | --- | --- | --- | --- | --- |');

  entries.forEach((entry, idx) => {
    const { app, pain } = entry;
    const rankStr = `#${app.rank ?? '?'}${
      typeof app.rankDelta === 'number' && app.rankDelta !== 0
        ? ` (${app.rankDelta > 0 ? `+${app.rankDelta}` : app.rankDelta})`
        : ''
    }`;
    const ratingStr = `${app.averageRating > 0 ? app.averageRating.toFixed(2) : 'N/A'}★ (${(app.ratingCount ?? 0).toLocaleString()})`;
    const topTheme = pain.themes[0]
      ? `${pain.themes[0].label} (${pain.themes[0].sharePercent}%)`
      : pain.negativeAnalyzed > 0
        ? `${pain.negativeAnalyzed} negative ${pain.negativeAnalyzed === 1 ? 'review' : 'reviews'} sampled`
        : 'Early traction (0 text 1–2★ reviews in feed)';

    lines.push(
      `| ${idx + 1} | ${cleanCell(app.bucket)} | [${cleanCell(app.name)}](${app.storeUrl}) | ${cleanCell(app.genreName || app.genre)} | ${rankStr} | ${ratingStr} | ${formatAge(app.ageDays)} | ${cleanCell(topTheme)} |`
    );
  });

  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## Detailed Teardowns');
  lines.push('');

  entries.forEach((entry, idx) => {
    const { app, pain } = entry;
    lines.push(`### ${idx + 1}. ${cleanCell(app.name)} — ${app.bucket}`);
    lines.push('');
    lines.push(
      `- **App Store:** [${cleanCell(app.name)}](${app.storeUrl}) (\`appId: ${app.appId}\`)`
    );
    lines.push(
      `- **Developer:** ${cleanCell(app.developer)} · **Signal:** ${formatIndieSignal(app)}`
    );
    lines.push(
      `- **Category & Chart:** ${cleanCell(app.genreName || app.genre)} · Top Grossing #${app.rank ?? '?'}${
        typeof app.rankDelta === 'number' && app.rankDelta !== 0
          ? ` (${app.rankDelta > 0 ? `+${app.rankDelta} 7d` : `${app.rankDelta} 7d`})`
          : ''
      }`
    );
    lines.push(
      `- **Traction & Age:** ${app.averageRating > 0 ? `${app.averageRating.toFixed(2)}★` : 'Unrated'} across **${(app.ratingCount ?? 0).toLocaleString()}** ratings · Released **${formatAge(app.ageDays)}** ago · Price: **${cleanCell(app.formattedPrice || 'Free')}**`
    );

    if (pain.themes.length > 0) {
      const themeSummary = pain.themes
        .slice(0, 3)
        .map((t) => `${t.label} (**${t.sharePercent}%**)`)
        .join(', ');
      lines.push(`- **Clustered 1–2★ Pain Themes (${pain.negativeAnalyzed} analyzed):** ${themeSummary}`);
    } else {
      lines.push(
        `- **1–2★ Sample:** ${pain.negativeAnalyzed} low-star reviews found in recent ${COUNTRY.toUpperCase()} feed.`
      );
    }

    if (pain.topPhrases.length > 0) {
      const phrases = pain.topPhrases
        .slice(0, 5)
        .map((p) => `\`${cleanCell(p.phrase)}\` (${p.count}x)`)
        .join(', ');
      lines.push(`- **Recurring Complaint Phrases:** ${phrases}`);
    }

    if (pain.quotes.length > 0) {
      lines.push('');
      lines.push('**Verbatim 1–2★ User Quotes:**');
      for (const q of pain.quotes) {
        const ver = q.version ? ` · v${cleanCell(q.version)}` : '';
        const title = q.title ? `**${cleanCell(q.title)}** — ` : '';
        lines.push(`> [${q.rating}★${ver}] ${title}${cleanCell(q.excerpt)}`);
      }
    }

    const rawAngle = pain.opportunityAngles[0] || '';
    const wedge =
      rawAngle && !rawAngle.startsWith('No 1–2★ reviews found')
        ? rawAngle
        : `Early ${formatAge(app.ageDays)} entrant already #${app.rank ?? '?'} Top Grossing in ${app.genreName || app.genre} with only ${(app.ratingCount ?? 0).toLocaleString()} ratings — run full multi-country review & keyword research before competition catches up.`;
    lines.push('');
    lines.push(`- **Opportunity Wedge:** ${cleanCell(wedge)}`);
    lines.push(
      `- **Run Live Full Teardown:** \`npx github:Weld00/open-aso teardown ${app.appId} --country ${COUNTRY}\``
    );
    lines.push('');
  });

  lines.push('---');
  lines.push('');
  lines.push(
    `Powered by [asoapi.dev](https://asoapi.dev) — query this live from Cursor / Claude Code via [open-aso](https://github.com/Weld00/open-aso) or [remote MCP](https://asoapi.dev/mcp).`
  );
  lines.push('');

  return lines.join('\n');
}

function listAllReports() {
  if (!fs.existsSync(REPORTS_DIR)) return [];
  const items = [];
  for (const monthDir of fs.readdirSync(REPORTS_DIR)) {
    const fullMonth = path.join(REPORTS_DIR, monthDir);
    if (!fs.statSync(fullMonth).isDirectory()) continue;
    for (const file of fs.readdirSync(fullMonth)) {
      if (!file.endsWith('.md')) continue;
      const day = file.replace(/\.md$/, '');
      const relPath = `reports/${monthDir}/${file}`;
      const content = fs.readFileSync(path.join(fullMonth, file), 'utf8');
      items.push({ day, relPath, content });
    }
  }
  items.sort((a, b) => b.day.localeCompare(a.day));
  return items;
}

function buildRootReadme(latestDay, latestEntries, allReports) {
  const latestRel = `reports/${latestDay.slice(0, 7)}/${latestDay}.md`;
  const lines = [];

  lines.push('# Daily App Store Breakouts & User Pain Points');
  lines.push('');
  lines.push(
    'Automated daily intelligence for **indie app builders**: every day at `00:15 UTC`, GitHub Actions pulls live **US App Store Top Grossing** data, filters out mega-publishers & hardware companions, and pairs breakout solo apps with verbatim **1–2★ user complaints**.'
  );
  lines.push('');
  lines.push(
    '[![Auto-Updated Daily](https://img.shields.io/badge/Updated-Daily%20via%20GitHub%20Actions-1D4ED8)](./.github/workflows/daily.yml) [![Open ASO CLI](https://img.shields.io/badge/CLI%20%26%20Skill-open--aso-0E7490)](https://github.com/Weld00/open-aso) [![RSS Feed](https://img.shields.io/badge/RSS-feed.xml-B45309)](./feed.xml)'
  );
  lines.push('');
  lines.push(`## Latest Issue: ${latestDay}`);
  lines.push('');
  lines.push(`Full teardowns & verbatim 1–2★ quotes: **[Read ${latestDay} Brief →](./${latestRel})**`);
  lines.push('');
  lines.push('| # | Bucket | App | Category | Rank (7d) | Rating | Top Pain / Opportunity |');
  lines.push('| ---: | --- | --- | --- | --- | --- | --- |');

  latestEntries.forEach((entry, idx) => {
    const { app, pain } = entry;
    const rankStr = `#${app.rank ?? '?'}${
      typeof app.rankDelta === 'number' && app.rankDelta !== 0
        ? ` (${app.rankDelta > 0 ? `+${app.rankDelta}` : app.rankDelta})`
        : ''
    }`;
    const ratingStr = `${app.averageRating > 0 ? app.averageRating.toFixed(2) : 'N/A'}★ (${(app.ratingCount ?? 0).toLocaleString()})`;
    const highlight = pain.themes[0]
      ? `${pain.themes[0].label} (${pain.themes[0].sharePercent}%)`
      : pain.quotes[0]
        ? `"${cleanCell(pain.quotes[0].excerpt).slice(0, 70)}..."`
        : formatIndieSignal(app);
    lines.push(
      `| ${idx + 1} | ${cleanCell(app.bucket)} | [${cleanCell(app.name)}](${app.storeUrl}) | ${cleanCell(app.genreName || app.genre)} | ${rankStr} | ${ratingStr} | ${cleanCell(highlight)} |`
    );
  });

  lines.push('');
  lines.push('## Run This on Any Competitor in 30 Seconds');
  lines.push('');
  lines.push('Want to tear down a specific niche or competitor inside **Claude Code**, **Cursor**, or **Codex**?');
  lines.push('');
  lines.push('```bash');
  lines.push('# Installs the open-aso skill + gets 100 free non-expiring credits');
  lines.push('npx github:Weld00/open-aso init');
  lines.push('');
  lines.push('# Pull 1-2 star pain points, keyword gaps, and ASO audit for any app');
  lines.push('npx github:Weld00/open-aso teardown 389801252 --country us');
  lines.push('```');
  lines.push('');
  lines.push('Or browse pre-filtered ideas visually with zero login at **[asoapi.dev/discover](https://asoapi.dev/discover)**.');
  lines.push('');
  lines.push('## Brief Archive');
  lines.push('');
  for (const r of allReports.slice(0, 30)) {
    lines.push(`- [${r.day} — Daily App Store Breakout & Pain-Point Brief](./${r.relPath})`);
  }
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push(
    'Powered by [asoapi.dev](https://asoapi.dev) — query this live from Cursor / Claude Code via [open-aso](https://github.com/Weld00/open-aso) or [remote MCP](https://asoapi.dev/mcp).'
  );
  lines.push('');

  return lines.join('\n');
}

function buildRssFeed(allReports) {
  const itemsXml = allReports
    .slice(0, 20)
    .map((r) => {
      const link = `https://github.com/${REPO_SLUG}/blob/main/${r.relPath}`;
      const pubDate = new Date(`${r.day}T00:15:00Z`).toUTCString();
      const firstLines = r.content
        .split('\n')
        .filter((l) => l.startsWith('### '))
        .map((l) => l.replace(/^###\s+/, ''))
        .join(' | ');
      return `    <item>
      <title>${escapeXml(`App Store Breakout & Pain-Point Brief — ${r.day}`)}</title>
      <link>${escapeXml(link)}</link>
      <guid isPermaLink="true">${escapeXml(link)}</guid>
      <pubDate>${escapeXml(pubDate)}</pubDate>
      <description>${escapeXml(firstLines || `Daily App Store breakout indie apps brief for ${r.day}`)}</description>
    </item>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Daily App Store Breakouts &amp; User Pain Points</title>
    <link>${escapeXml(`https://github.com/${REPO_SLUG}`)}</link>
    <description>Automated daily App Store breakout indie apps and 1-2 star user pain points powered by asoapi.dev</description>
    <language>en-us</language>
    <lastBuildDate>${escapeXml(new Date().toUTCString())}</lastBuildDate>
${itemsXml}
  </channel>
</rss>
`;
}

async function main() {
  console.log(`Generating App Store breakout brief for ${TODAY} (${COUNTRY.toUpperCase()})...`);
  const { chosen: candidates, preAnalyzed } = await fetchCandidates();
  if (candidates.length === 0) {
    throw new Error('No candidate apps returned from ASOAPI discover deck.');
  }

  const entries = [];
  for (const app of candidates) {
    console.log(`  Analyzing ${app.name} (${app.appId}) [${app.bucket}]...`);
    let pain = preAnalyzed.get(app.appId);
    if (!pain) {
      try {
        pain = await fetchPainAnalysis(app.appId);
      } catch (err) {
        console.warn(`  Warning: failed pain analysis for ${app.appId}: ${err.message}`);
        pain = {
          negativeAnalyzed: 0,
          themes: [],
          topPhrases: [],
          opportunityAngles: [],
          quotes: [],
        };
      }
    }
    entries.push({ app, pain });
  }

  const monthDir = path.join(REPORTS_DIR, TODAY.slice(0, 7));
  fs.mkdirSync(monthDir, { recursive: true });
  const reportPath = path.join(monthDir, `${TODAY}.md`);
  fs.writeFileSync(reportPath, buildReportMarkdown(TODAY, entries), 'utf8');

  const allReports = listAllReports();
  fs.writeFileSync(path.join(ROOT, 'README.md'), buildRootReadme(TODAY, entries, allReports), 'utf8');
  fs.writeFileSync(path.join(ROOT, 'feed.xml'), buildRssFeed(allReports), 'utf8');

  console.log(`Done! Wrote ${reportPath}, README.md, and feed.xml (${allReports.length} archive issue(s)).`);
}

main().catch((err) => {
  console.error('Generator failed:', err);
  process.exit(1);
});
