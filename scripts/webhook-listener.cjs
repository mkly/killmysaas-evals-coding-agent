const http = require('http');
const fs = require('fs');

const LOG_FILE = '/tmp/sbek-magic-links.json';

function writePrivate(file, data) {
  const fd = fs.openSync(
    file,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0),
    0o600,
  );
  try {
    fs.fchmodSync(fd, 0o600);
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

writePrivate(LOG_FILE, JSON.stringify([]));

const server = http.createServer((req, res) => {
  if (req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        console.log('[Webhook Listener] Received email:', data.to);
        const match = (data.html || data.text || '').match(/https?:\/\/[^\s"'<>]+/);
        const link = match ? match[0] : null;
        
        let logs = [];
        try { logs = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8') || '[]'); } catch (e) {}
        logs.push({
          to: data.to,
          subject: data.subject,
          link: link,
          body: data,
          timestamp: new Date().toISOString()
        });
        writePrivate(LOG_FILE, JSON.stringify(logs, null, 2));
        console.log('[Webhook Listener] Saved link for:', data.to, '->', link);
      } catch (e) {
        console.error('[Webhook Listener] Error parsing request:', e);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  } else {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Webhook listener active');
  }
});

server.listen(9999, '0.0.0.0', () => {
  console.log('[Webhook Listener] Running on http://localhost:9999');
});
