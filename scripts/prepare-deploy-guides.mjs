import fs from 'fs';
import path from 'path';

export async function prepareDeployGuides(options = {}) {
  const fetchFn = options.fetchFn || fetch;
  const isDryRun = Boolean(options.dryRun);

  console.log('=== PREPARE DEPLOY GUIDES ===');

  let publishedGuides = [];

  // If mockGuides is supplied (e.g. during unit tests / dry run), use it directly
  if (options.mockGuides !== undefined) {
    publishedGuides = options.mockGuides;
  } else {
    // Query remote D1 for published guides
    const cfToken = process.env.CLOUDFLARE_API_TOKEN;
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const dbId = process.env.CLOUDFLARE_D1_DATABASE_ID || '0563bb85-f6d2-483f-8b0f-0784e3d604c7';

    if (!cfToken || !accountId) {
      throw new Error('D1_CREDENTIALS_MISSING: CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required to query published guides.');
    }

    let res;
    try {
      res = await fetchFn(`https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${dbId}/query`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${cfToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          sql: "SELECT id, title, slug, content_markdown as body, created_at FROM commission_content_assets WHERE status = 'PUBLISHED' ORDER BY created_at DESC;"
        })
      });
    } catch (networkErr) {
      throw new Error(`D1_QUERY_FAILED: Network error connecting to Cloudflare D1: ${networkErr.message}`);
    }

    if (!res.ok) {
      throw new Error(`D1_QUERY_FAILED: Cloudflare D1 API returned HTTP ${res.status}: ${res.statusText}`);
    }

    const data = await res.json();
    if (!data.success) {
      const errMsgs = (data.errors || []).map(e => e.message).join('; ');
      throw new Error(`D1_QUERY_FAILED: Cloudflare D1 query error: ${errMsgs || 'Unknown error'}`);
    }

    publishedGuides = data.result?.[0]?.results || [];
  }

  // Rule: Must fail with NO_PUBLISHED_GUIDE when none exist (unless allowEmpty is specified)
  if (publishedGuides.length === 0) {
    if (options.allowEmpty) {
      console.log('SKIPPED — no approved/published guides to deploy');
      if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, 'skipped=true\n', 'utf8');
      }
      return {
        publishedCount: 0,
        skipped: true,
        indexNowPayload: null,
        sitemapUrls: []
      };
    }
    throw new Error('NO_PUBLISHED_GUIDE: Zero published guides found in database. Deployment halted.');
  }

  console.log(`Found ${publishedGuides.length} PUBLISHED guide(s).`);

  let defaultPublicDir = 'packages/frontend/dist';
  try {
    const firebaseConfigPath = path.resolve('firebase.json');
    if (fs.existsSync(firebaseConfigPath)) {
      const fbConfig = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf8'));
      if (fbConfig.hosting?.public) {
        defaultPublicDir = fbConfig.hosting.public;
      }
    }
  } catch {}

  const publicDir = options.outputDir ? path.resolve(options.outputDir) : path.resolve(defaultPublicDir);
  if (!fs.existsSync(publicDir)) {
    fs.mkdirSync(publicDir, { recursive: true });
  }

  // Step 4d: IndexNow key file
  const indexNowKey = process.env.INDEXNOW_KEY || 'indexnow-key-38f9d0c2';
  fs.writeFileSync(path.join(publicDir, `${indexNowKey}.txt`), indexNowKey, 'utf8');

  // Step 4e: Google Search Console verification meta tag
  const gscVerification = process.env.GOOGLE_SITE_VERIFICATION?.trim() || '';
  const gscMetaTag = gscVerification ? `<meta name="google-site-verification" content="${gscVerification}" />\n` : '';

  // Canonical base URL (prefer PUBLIC_BASE_URL over legacy PUBLIC_SITE_URL)
  const siteUrl = (
    process.env.PUBLIC_BASE_URL ||
    process.env.PUBLIC_SITE_URL ||
    'https://ai-marketing-organization.onrender.com'
  ).trim().replace(/\/+$/, '');

  // Generate static index.html
  const guideLinks = publishedGuides.map(g => `<li><a href="/guides/${g.slug}.html">${g.title}</a></li>`).join('\n');
  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  ${gscMetaTag}  <link rel="canonical" href="${siteUrl}/guides/" />
  <title>Multi-Sector Indian Buying, Card &amp; Travel Comparison Platform — Objective Product Buyer Guides</title>
</head>
<body>
  <h1>Multi-Sector Indian Buying, Card &amp; Travel Comparison Platform — Objective Product Buyer Guides</h1>
  <p>Disclosure: #Affiliate #Ad — This catalog contains tracked partner links. We may earn a commission from qualifying purchases or applications at no additional cost to you.</p>
  <ul>
    ${guideLinks}
  </ul>
</body>
</html>`;

  // Generate guide pages
  const guidesDir = path.join(publicDir, 'guides');
  if (!fs.existsSync(guidesDir)) {
    fs.mkdirSync(guidesDir, { recursive: true });
  }

  // Preserve existing web app homepage (e.g. React root) if already present at publicDir/index.html
  const rootIndexPath = path.join(publicDir, 'index.html');
  const existingRootContent = fs.existsSync(rootIndexPath) ? fs.readFileSync(rootIndexPath, 'utf8') : '';
  const isExistingAppHomepage = existingRootContent.includes('<div id="root">') || existingRootContent.includes('id="root"');

  if (!isExistingAppHomepage) {
    fs.writeFileSync(rootIndexPath, indexHtml, 'utf8');
  } else {
    console.log('Preserving existing public homepage (React application) at index.html');
  }

  // Always write catalog index to guides/index.html
  fs.writeFileSync(path.join(guidesDir, 'index.html'), indexHtml, 'utf8');

  for (const g of publishedGuides) {
    const guideHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  ${gscMetaTag}  <link rel="canonical" href="${siteUrl}/guides/${g.slug}.html" />
  <title>${g.title}</title>
</head>
<body>
  <div class="guide-content">
    ${g.body || g.title}
  </div>
</body>
</html>`;
    fs.writeFileSync(path.join(guidesDir, `${g.slug}.html`), guideHtml, 'utf8');
  }

  // Generate sitemap.xml
  const urls = [
    `${siteUrl}/`,
    ...publishedGuides.map(g => `${siteUrl}/guides/${g.slug}.html`)
  ];

  const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  ${urls.map(u => `<url><loc>${u}</loc></url>`).join('\n  ')}
</urlset>`;
  fs.writeFileSync(path.join(publicDir, 'sitemap.xml'), sitemapXml, 'utf8');

  // Generate robots.txt
  const robotsTxt = `User-agent: *
Allow: /
Sitemap: ${siteUrl}/sitemap.xml
`;
  fs.writeFileSync(path.join(publicDir, 'robots.txt'), robotsTxt, 'utf8');

  // Step 4d: IndexNow submission payload
  const host = new URL(siteUrl).host;
  const indexNowPayload = {
    host,
    key: indexNowKey,
    keyLocation: `${siteUrl}/${indexNowKey}.txt`,
    urlList: urls
  };

  let indexNowSubmitted = false;
  let indexNowStatusCode = 0;

  if (isDryRun) {
    console.log('[DRY RUN] Deploy command: npx firebase deploy --only hosting');
    console.log('[DRY RUN] IndexNow payload:', JSON.stringify(indexNowPayload, null, 2));
  } else if (urls.length > 0 && options.submitIndexNow !== false) {
    try {
      const inRes = await fetchFn('https://api.indexnow.org/indexnow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(indexNowPayload)
      });
      indexNowStatusCode = inRes.status;
      indexNowSubmitted = inRes.status === 200 || inRes.status === 202;
      console.log(`[IndexNow] HTTP submission result: HTTP ${inRes.status}`);
    } catch (inErr) {
      console.warn(`[IndexNow] Submission notice: ${inErr.message}`);
    }
  }

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, 'skipped=false\n', 'utf8');
  }

  return {
    publishedCount: publishedGuides.length,
    indexNowPayload,
    indexNowSubmitted,
    indexNowStatusCode,
    sitemapUrls: urls,
    outputDir: publicDir
  };
}

if (process.argv[1] && process.argv[1].endsWith('prepare-deploy-guides.mjs')) {
  prepareDeployGuides({
    dryRun: process.argv.includes('--dry-run'),
    allowEmpty: process.argv.includes('--allow-empty')
  }).then(result => {
    if (result.skipped) {
      process.exit(0);
    }
    console.log(`Successfully prepared ${result.publishedCount} guide(s) for deployment.`);
    process.exit(0);
  }).catch(err => {
    console.error(`❌ PREPARE DEPLOY FAILED: ${err.message}`);
    process.exit(1);
  });
}
