/**
 * TrueLens Proxy Server
 *
 * Endpoints:
 *   POST /api/factcheck   → DuckDuckGo + Ollama fact-checking  (PRIMARY)
 *   POST /api/generate    → Ollama / Mistral                    (FALLBACK)
 *   GET  /                → health check page
 *
 * Setup:
 *   1. Install Ollama: https://ollama.com
 *   2. Pull model: ollama pull mistral
 *   3. node proxy.js
 */

const http  = require('http');
const https = require('https');

// ── Config ─────────────────────────────────────────────────────────────────
const PORT         = 3333;
const OLLAMA_HOST  = '127.0.0.1';
const OLLAMA_PORT  = 11434;

// ── CORS helper ────────────────────────────────────────────────────────────
function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Content-Type', 'application/json');
}

// ── Read full request body ─────────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk.toString(); });
    req.on('end',  ()    => { resolve(body); });
    req.on('error', err  => { reject(err);   });
  });
}

// ── DuckDuckGo search (no API key required) ────────────────────────────────
function ddgSearch(query) {
  return new Promise((resolve, reject) => {
    const encoded = encodeURIComponent(query);
    const url = `https://api.duckduckgo.com/?q=${encoded}&format=json&no_html=1&skip_disambig=1`;
    
    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          const sources = [];
          
          if (parsed.AbstractURL) {
            sources.push({
              title: parsed.Heading || 'DuckDuckGo Result',
              url: parsed.AbstractURL
            });
          }
          
          (parsed.RelatedTopics || []).slice(0, 3).forEach(t => {
            if (t.FirstURL) {
              sources.push({
                title: t.Text ? t.Text.substring(0, 100) : 'Related',
                url: t.FirstURL
              });
            }
          });
          
          resolve({
            abstract: parsed.Abstract || parsed.AbstractText || '',
            abstractURL: parsed.AbstractURL || '',
            sources: sources
          });
        } catch (e) {
          resolve({ abstract: '', abstractURL: '', sources: [] });
        }
      });
    }).on('error', reject);
  });
}

// ── Extract claims from text for searching ─────────────────────────────────
function extractClaims(text) {
  const sentences = text.match(/[^.!?]+[.!?]+/g) || [text.substring(0, 500)];
  const claims = [];
  
  sentences.forEach(s => {
    s = s.trim();
    if (s.length < 20) return;
    
    if (/\b\d{4}\b/.test(s) || 
        /\b(is|was|are|were)\b/i.test(s) || 
        /\b(always|never|all|none|every)\b/i.test(s) ||
        /\b\d+%|\d+ percent\b/i.test(s)) {
      claims.push(s);
    }
  });
  
  return claims.slice(0, 5);
}

// ── Ollama fact-check with web search context ───────────────────────────────
async function factcheckWithSearch(content) {
  const claims = extractClaims(content);
  
  // Search for each claim and collect context
  const searchContext = [];
  for (const claim of claims.slice(0, 3)) {
    try {
      const result = await ddgSearch(claim);
      if (result.abstract || result.sources.length > 0) {
        searchContext.push({ claim, abstract: result.abstract, sources: result.sources });
      }
    } catch (e) { /* ignore search errors */ }
  }
  
  // Build a simpler prompt
  const contextStr = searchContext.map(s => 
    `${s.claim}: ${s.abstract || s.sources.map(x => x.title).join('; ')}`
  ).join('\n');
  
  const prompt = [
    'Fact-check this text. For each false or misleading claim, copy the EXACT phrase word-for-word from the TEXT below.',
    'Return ONLY valid JSON: {"flags":[{"type":"red","text":"exact phrase copied from text","reason":"explanation"}]}',
    'type: red=factually false, yellow=misleading/unverified. Return {"flags":[]} if no issues.',
    'IMPORTANT: "text" must be a verbatim substring of the TEXT. Do NOT paraphrase.',
    '',
    'Context from search:',
    contextStr,
    '',
    'TEXT:',
    content.substring(0, 1500)
  ].join('\n');
  
  const result = await callOllama(prompt);
  
  // Collect sources
  const allSources = [];
  const seen = new Set();
  for (const sc of searchContext) {
    for (const src of sc.sources) {
      if (src.url && !seen.has(src.url)) {
        seen.add(src.url);
        allSources.push(src);
      }
    }
  }
  
  return { flags: result.flags || [], sources: allSources.slice(0, 3) };
}

// ── Call Ollama API ─────────────────────────────────────────────────────────
function callOllama(prompt) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      model: 'mistral',
      prompt: prompt,
      stream: false,
      options: { temperature: 0.1, max_tokens: 512 }
    });
    
    const options = {
      hostname: OLLAMA_HOST,
      port: OLLAMA_PORT,
      path: '/api/generate',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    };
    
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (!parsed.response) throw new Error('Empty Ollama response');
          
          let text = parsed.response.trim()
            .replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
          
          // Try to find JSON object
          let jsonMatch = text.match(/\{[\s\S]*\}/);
          if (!jsonMatch) {
            // Return empty flags if no JSON found
            return resolve({ flags: [] });
          }
          
          let jsonStr = jsonMatch[0];
          
          // Try to fix common JSON issues
          try {
            const result = JSON.parse(jsonStr);
            if (!Array.isArray(result.flags)) result.flags = [];
            resolve(result);
          } catch (parseErr) {
            // Try fixing unquoted keys
            jsonStr = jsonStr.replace(/([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g, '$1"$2":');
            // Try fixing single quotes
            jsonStr = jsonStr.replace(/'/g, '"');
            try {
              const result = JSON.parse(jsonStr);
              if (!Array.isArray(result.flags)) result.flags = [];
              resolve(result);
            } catch (e2) {
              // Last resort: return empty flags
              resolve({ flags: [] });
            }
          }
        } catch (e) {
          // On any error, return empty flags instead of failing
          console.error('Ollama parse error:', e.message);
          resolve({ flags: [] });
        }
      });
    });
    
    req.on('error', err => {
      console.error('Ollama request error:', err.message);
      resolve({ flags: [] });
    });
    
    req.write(payload);
    req.end();
  });
}

// ── Ad blocking patterns ─────────────────────────────────────────────────────
const AD_PATTERNS = {
  domains: [
    'doubleclick.net', 'googlesyndication.com', 'googleadservices.com',
    'adservice.google.com', 'ads.youtube.com', 'googleads.g.doubleclick.net',
    'pagead2.googlesyndication.com', 'securepubads.g.doubleclick.net',
    'taboola.com', 'outbrain.com', 'amazon-adsystem.com',
    'facebook.com/tr', 'analytics.google.com', 'googletagmanager.com'
  ],
  resourceTypes: ['image', 'script', 'iframe', 'link']
};

// ── HTTP server ────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  console.log(`\n[${new Date().toLocaleTimeString()}] ${req.method} ${req.url}`);
  
  setCors(res);
  
  // Pre-flight
  if (req.method === 'OPTIONS') {
    res.writeHead(200); res.end(); return;
  }
  
  // ── Health check ────────────────────────────────────────────────────────
  if (req.url === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!DOCTYPE html>
<html>
<head><title>TrueLens Proxy</title></head>
<body>
  <h1>TrueLens Proxy Server</h1>
  <p><strong>Search Engine:</strong> DuckDuckGo (no API key required)</p>
  <p><strong>LLM Provider:</strong> <a href="http://${OLLAMA_HOST}:${OLLAMA_PORT}">http://${OLLAMA_HOST}:${OLLAMA_PORT}</a></p>
  <p><strong>Endpoints:</strong></p>
  <ul>
    <li>POST /api/factcheck — Fact-checking with sources</li>
    <li>POST /api/generate — Ollama proxy</li>
  </ul>
</body>
</html>`);
    return;
  }
  
  // ── /api/factcheck  →  DuckDuckGo + Ollama (PRIMARY) ─────────────────────
  if (req.url === '/api/factcheck' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch { res.writeHead(400); res.end(JSON.stringify({ error: 'Invalid JSON' })); return; }
    
    if (!body.content || body.content.length < 10) {
      res.writeHead(200); res.end(JSON.stringify({ flags: [], sources: [] })); return;
    }
    
    console.log('→ Fact-checking with DuckDuckGo + Ollama, content length:', body.content.length);
    
    try {
      const result = await factcheckWithSearch(body.content);
      console.log('← Returned', result.flags.length, 'flags,', result.sources?.length || 0, 'sources');
      res.writeHead(200);
      res.end(JSON.stringify(result));
    } catch (err) {
      console.error('Fact-check error:', err.message);
      res.writeHead(500);
      res.end(JSON.stringify({ error: err.message, flags: [], sources: [] }));
    }
    return;
  }
  
  // ── /api/generate  →  Ollama (FALLBACK) ──────────────────────────────────
  if (req.url === '/api/generate' && req.method === 'POST') {
    const rawBody = await readBody(req);
    console.log('→ Forwarding to Ollama, body length:', rawBody.length);
    
    const options = {
      hostname: OLLAMA_HOST,
      port:     OLLAMA_PORT,
      path:     '/api/generate',
      method:   'POST',
      headers: {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(rawBody)
      }
    };
    
    const proxyReq = http.request(options, (proxyRes) => {
      console.log('← Ollama status:', proxyRes.statusCode);
      res.writeHead(proxyRes.statusCode, {
        ...proxyRes.headers,
        'Access-Control-Allow-Origin':  '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      proxyRes.pipe(res);
    });
    
    proxyReq.on('error', (err) => {
      console.error('Ollama error:', err.message);
      res.writeHead(502);
      res.end(JSON.stringify({ error: 'Ollama unreachable: ' + err.message }));
    });
    
    proxyReq.write(rawBody);
    proxyReq.end();
    return;
  }
  
  // ── /api/adblock  →  Ad patterns for content script ─────────────────────
  if (req.url === '/api/adblock' && req.method === 'GET') {
    res.writeHead(200);
    res.end(JSON.stringify(AD_PATTERNS));
    return;
  }
  
  // ── Unknown route ───────────────────────────────────────────────────────
  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n✅ TrueLens proxy running on http://127.0.0.1:${PORT}`);
  console.log(`   Search: DuckDuckGo (no API key required)`);
  console.log(`   Ollama target: http://${OLLAMA_HOST}:${OLLAMA_PORT}\n`);
});

server.on('error', (err) => { console.error('Server error:', err); });