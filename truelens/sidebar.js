// Sidebar script for TrueLens

var flagsContainer = document.getElementById('flags');
var statusBar      = document.getElementById('statusBar');
var statusText     = document.getElementById('statusText');
var engineBadge    = document.getElementById('engineBadge');
var summary        = document.getElementById('summary');
var redCountEl     = document.getElementById('redCount');
var yellowCountEl  = document.getElementById('yellowCount');
var analyzeBtn     = document.getElementById('analyzeBtn');
var disclaimer     = document.getElementById('disclaimer');

var currentTabId = null;

// ── Helpers ────────────────────────────────────────────────────────────────
function setStatus(type, text, spinning) {
  statusBar.className = type;
  statusText.textContent = text;
  var spinner = statusBar.querySelector('.status-spinner');
  if (spinner) spinner.style.display = spinning ? '' : 'none';
}

function setEngineBadge(engine) {
  if (!engine || engine === 'error') {
    engineBadge.style.display = 'none';
    disclaimer.className = 'disclaimer';
    disclaimer.textContent = '';
    return;
  }
  engineBadge.style.display = '';
  engineBadge.className = 'engine-badge local';
  engineBadge.textContent = '💾 DuckDuckGo + Ollama';
  disclaimer.className = 'disclaimer training-only';
  disclaimer.textContent = '🔍 Fact-checked using DuckDuckGo search results and Ollama LLM. Always verify claims independently.';
}

function setBtnLoading(loading) {
  if (loading) {
    analyzeBtn.classList.add('loading');
    analyzeBtn.disabled = true;
  } else {
    analyzeBtn.classList.remove('loading');
    analyzeBtn.disabled = false;
  }
}

function escapeHtml(text) {
  var d = document.createElement('div');
  d.textContent = text || '';
  return d.innerHTML;
}

// ── Load flags on open ─────────────────────────────────────────────────────
chrome.tabs.query({ active: true, currentWindow: true }, function(tabs) {
  if (!tabs || !tabs[0]) {
    setStatus('error', 'No active tab found.', false);
    return;
  }
  currentTabId = tabs[0].id;
  chrome.storage.local.get([currentTabId.toString()], function(result) {
    var stored = result[currentTabId.toString()];
    if (stored !== undefined) {
      displayFlags(stored, null, []);
      // Re-apply highlights on the page (lost on sidebar reopen / page reload)
      chrome.tabs.sendMessage(currentTabId, { action: 'highlight', flags: stored })
        .catch(function() {});
    } else {
      // No stored flags, start analysis automatically
      setStatus('analyzing', 'Analyzing page… (may take up to 60s)', true);
      setBtnLoading(true);
      chrome.tabs.sendMessage(currentTabId, { action: 'reanalyze' }, function(response) {
        if (chrome.runtime.lastError) {
          setStatus('error', 'Could not reach the page. Try refreshing it.', false);
          setBtnLoading(false);
        }
      });
    }
  });
});

// ── Re-analyze button ──────────────────────────────────────────────────────
analyzeBtn.addEventListener('click', function() {
  if (!currentTabId) return;
  setBtnLoading(true);
  setStatus('analyzing', 'Re-analyzing…', true);
  summary.classList.remove('visible');
  flagsContainer.innerHTML = '';
  engineBadge.style.display = 'none';

  chrome.storage.local.remove([currentTabId.toString()], function() {
    chrome.tabs.sendMessage(currentTabId, { action: 'reanalyze' }, function(response) {
      if (chrome.runtime.lastError) {
        setStatus('error', 'Could not reach the page. Try refreshing it.', false);
        setBtnLoading(false);
      }
    });
  });
});

// ── Listen for updates ─────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener(function(request) {
  if (request.action !== 'updateSidebar') return;

  if (request.flags === null || request.flags === undefined) {
    // Page cleared, new analysis starting
    summary.classList.remove('visible');
    flagsContainer.innerHTML = '';
    engineBadge.style.display = 'none';
    setStatus('analyzing', 'Analyzing page…', true);
    setBtnLoading(true);
    return;
  }

  setBtnLoading(false);
  displayFlags(request.flags, request.engine || null, request.sources || []);
});

// ── Display flags ──────────────────────────────────────────────────────────
function displayFlags(flags, engine, sources) {
  flagsContainer.innerHTML = '';
  setEngineBadge(engine);

  if (!flags || flags.length === 0) {
    summary.classList.remove('visible');
    setStatus('clean', 'No issues detected on this page.', false);
    flagsContainer.innerHTML = [
      '<div class="empty-state">',
      '  <div class="empty-icon">✅</div>',
      '  <h3>All Clear</h3>',
      '  <p>No red or yellow flags found.<br>The content appears factually sound.</p>',
      '</div>'
    ].join('');
    return;
  }

  // Error flag
  var isError = flags.length === 1 && flags[0].type === 'red' && flags[0].text === 'Fact-check failed';
  if (isError) {
    summary.classList.remove('visible');
    setStatus('error', 'Analysis failed.', false);
    flagsContainer.innerHTML = [
      '<div class="empty-state">',
      '  <div class="empty-icon">⚠️</div>',
      '  <h3>Analysis Failed</h3>',
      '  <p>' + escapeHtml(flags[0].reason) + '</p>',
      '  <p style="margin-top:10px;font-size:11px;color:#6b7280;">',
      '    Make sure the proxy is running:<br><code style="background:#f3f4f6;padding:2px 5px;border-radius:3px;">node proxy.js</code>',
      '  </p>',
      '</div>'
    ].join('');
    return;
  }

  var reds    = flags.filter(function(f) { return f.type === 'red';    }).length;
  var yellows = flags.filter(function(f) { return f.type === 'yellow'; }).length;

  redCountEl.textContent    = reds;
  yellowCountEl.textContent = yellows;
  summary.classList.add('visible');

  var total = flags.length;
  setStatus('done', 'Found ' + total + ' flag' + (total !== 1 ? 's' : '') + '.', false);

  flags.forEach(function(flag) {
    var card = document.createElement('div');
    card.className = 'flag-card ' + (flag.type === 'red' ? 'red' : 'yellow');

    var icon  = flag.type === 'red' ? '🚨' : '⚠️';
    var label = flag.type === 'red' ? 'Red Flag' : 'Yellow Flag';

    var sourceLink = '';
    if (sources && sources.length > 0) {
      var src = sources[0];
      sourceLink = '<div class="flag-source"><a href="' + escapeHtml(src.url) + '" target="_blank" rel="noopener">🔗 ' + escapeHtml(src.title) + '</a></div>';
    }

    card.innerHTML = [
      '<div class="flag-card-header"><span>' + icon + '</span><span>' + label + '</span></div>',
      '<div class="flag-card-body">',
      '  <div class="flag-quoted">' + escapeHtml(flag.text) + '</div>',
      '  <div class="flag-reason"><span class="flag-reason-label">Why: </span>' + escapeHtml(flag.reason) + '</div>',
      sourceLink,
      '</div>'
    ].join('');

    flagsContainer.appendChild(card);
  });
}
