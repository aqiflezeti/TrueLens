// TrueLens content script — MANUAL MODE ONLY (no auto-run)

console.log('TrueLens content script ready (manual mode)');

var currentUrl = window.location.href;

// ── Ad blocking patterns ─────────────────────────────────────────────────────
var AD_SELECTORS = [
  '.ad', '.ads', '.advertisement', '.google-adsense',
  '[id*="ad-"]', '[id*="ads-"]', '[class*="ad-"]', '[class*="ads-"]',
  '[data-ad]', '[data-ad-id]', '.taboola', '.outbrain',
  'iframe[src*="doubleclick.net"]', 'iframe[src*="googlesyndication.com"]',
  'iframe[src*="amazon-adsystem.com"]', 'script[src*="googletagmanager.com"]'
];

function blockAds() {
  var removed = 0;
  AD_SELECTORS.forEach(function(selector) {
    document.querySelectorAll(selector).forEach(function(el) {
      if (!el.classList.contains('truelens-preserved')) {
        el.style.display = 'none';
        removed++;
      }
    });
  });
  if (removed > 0) console.log('TrueLens: blocked', removed, 'ad elements');
}

// Run ad blocking once, then observe DOM changes
blockAds();
var observer = new MutationObserver(function() { blockAds(); });
observer.observe(document.documentElement, { childList: true, subtree: true });

// ── Message listener ───────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener(function(request, sender, sendResponse) {

  // Background asks for page text (triggered by user clicking Analyze)
  if (request.action === 'getContent') {
    var text = document.body ? document.body.innerText : '';
    console.log('getContent: returning', text.length, 'chars');
    sendResponse({ content: text });
    return true; // keep channel open
  }

  // Sidebar triggers re-analysis
  if (request.action === 'reanalyze') {
    console.log('Re-analyzing page content');
    var text = document.body ? document.body.innerText : '';
    chrome.runtime.sendMessage({ action: 'factCheck', content: text });
    sendResponse({ ok: true });
  }

  // Background sends highlights after analysis
  if (request.action === 'highlight') {
    console.log('Highlighting', request.flags.length, 'flags');
    removeHighlights();
    highlightFlags(request.flags);
    sendResponse({ ok: true });
  }

  // Sidebar or background asking to clear highlights
  if (request.action === 'clearHighlights') {
    removeHighlights();
    sendResponse({ ok: true });
  }
});

// ── URL change: clear stale highlights (but never auto-analyze) ────────────
function getPageBase(url) {
  try { var u = new URL(url); return u.origin + u.pathname + u.search; }
  catch(e) { return url.split('#')[0]; }
}

setInterval(function() {
  var newUrl  = window.location.href;
  if (getPageBase(newUrl) !== getPageBase(currentUrl)) {
    console.log('Navigation detected, clearing highlights');
    currentUrl = newUrl;
    removeHighlights();
    // Tell background to clear stored flags for this tab
    chrome.runtime.sendMessage({ action: 'clearTab' }).catch(function(){});
    blockAds();
  }
}, 2000);

// ── Highlight helpers ──────────────────────────────────────────────────────
function removeHighlights() {
  document.querySelectorAll('.truelens-hl').forEach(function(el) {
    el.parentNode.replaceChild(document.createTextNode(el.textContent), el);
  });
  if (document.body) document.body.normalize();
}

function highlightFlags(flags) {
  flags.forEach(function(flag) {
    highlightText(flag.text, flag.type === 'red' ? 'red' : 'yellow', flag.reason || '', flag.source || '');
  });
}

function highlightText(text, color, reason, source) {
  text = (text || '').trim();
  if (!text || text.length < 3) return;

  var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode: function(node) {
      var tag = node.parentElement && node.parentElement.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT;
      if (node.parentElement && node.parentElement.classList.contains('truelens-hl')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });

  var matches = [], node;
  while ((node = walker.nextNode())) {
    var idx = node.nodeValue.toLowerCase().indexOf(text.toLowerCase());
    if (idx !== -1) { matches.push({ node: node, idx: idx }); if (matches.length >= 5) break; }
  }

  matches.forEach(function(m) {
    try {
      var before  = m.node.nodeValue.substring(0, m.idx);
      var matched = m.node.nodeValue.substring(m.idx, m.idx + text.length);
      var after   = m.node.nodeValue.substring(m.idx + text.length);
      var span    = document.createElement('span');
      span.className   = 'truelens-hl truelens-hl--' + color;
      span.textContent = matched;
      span.title       = reason + (source ? '\nSource: ' + source : '');
      var p = m.node.parentNode;
      if (before) p.insertBefore(document.createTextNode(before), m.node);
      p.replaceChild(span, m.node);
      if (after) p.insertBefore(document.createTextNode(after), span.nextSibling);
    } catch(e) { console.log('highlight error:', e.message); }
  });
}