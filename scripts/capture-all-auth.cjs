const { chromium } = require('playwright');
const fs = require('fs');
const { randomUUID } = require('node:crypto');
const http = require('http');
const LOG_FILE = process.env.SBEK_WEBHOOK_LOG_FILE || '/tmp/sbek-magic-links.json';
const WAIT_MS = Number(process.env.SBEK_CAPTURE_WAIT_MS || 1500);

const PERSONAS = [
  { name: 'organizer', email: 'sbek-organizer@example.com' },
  { name: 'speaker', email: 'sbek-speaker@example.com' },
  { name: 'speaker2', email: 'sbek-speaker2@example.com' },
  { name: 'reviewer', email: 'sbek-reviewer@example.com' },
];

async function requestMagicLink(email) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: 'localhost',
      port: 3000,
      path: '/api/auth/sign-in/magic-link',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.write(JSON.stringify({ email }));
    req.end();
  });
}

function getLatestLinkFor(email) {
  try {
    const logs = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8') || '[]');
    const matching = logs.filter(l => l.to === email && l.link);
    if (matching.length === 0) return null;
    let rawLink = matching[matching.length - 1].link;
    return rawLink ? rawLink.replace(/&amp;/g, '&') : null;
  } catch (e) {
    return null;
  }
}

async function capture() {
  const authDir = fs.lstatSync('.auth', { throwIfNoEntry: false });
  if (authDir?.isSymbolicLink()) {
    throw new Error('Refusing auth-state directory symlink: .auth');
  }
  if (authDir && !authDir.isDirectory()) {
    throw new Error('Auth-state path is not a directory: .auth');
  }
  if (!authDir) fs.mkdirSync('.auth', { mode: 0o700 });
  fs.chmodSync('.auth', 0o700);

  const browser = await chromium.launch({ headless: true });

  for (const persona of PERSONAS) {
    console.log(`\n--- Capturing session for ${persona.name} (${persona.email}) ---`);
    await requestMagicLink(persona.email);
    await new Promise(r => setTimeout(r, WAIT_MS));

    const link = getLatestLinkFor(persona.email);
    if (!link) {
      console.error(`Could not capture magic link for ${persona.name}`);
      continue;
    }

        console.log(`Opening received magic link for ${persona.name}.`);
    const context = await browser.newContext();
    const page = await context.newPage();
    
    await page.goto(link, { waitUntil: 'networkidle' });
    await page.waitForTimeout(WAIT_MS);
    
        console.log(`Session capture completed for ${persona.name}.`);
    const outPath = `.auth/localhost_3000.${persona.name}.json`;
    const existing = fs.lstatSync(outPath, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) throw new Error(`Refusing auth-state symlink: ${outPath}`);
    const temporaryPath = `${outPath}.${randomUUID()}.tmp`;
    const fd = fs.openSync(
      temporaryPath,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW || 0),
      0o600,
    );
    fs.closeSync(fd);
    await context.storageState({ path: temporaryPath });
    fs.chmodSync(temporaryPath, 0o600);
    fs.renameSync(temporaryPath, outPath);
    console.log(`Saved auth state to ${outPath}`);
    await context.close();
  }

  await browser.close();
  console.log('\nAll persona sessions captured successfully!');
}

capture().catch(err => {
  console.error('Error during auth capture:', err);
  process.exit(1);
});
