// Background script for TrueLens

console.log('TrueLens background script loaded');

// Update ad-blocking rules on startup
chrome.runtime.onStartup.addListener(() => {
  chrome.declarativeNetRequest.updateEnabledRulesets({
    enableRulesetIds: ['adblock_rules']
  }).catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.declarativeNetRequest.updateEnabledRulesets({
    enableRulesetIds: ['adblock_rules']
  }).catch(() => {});
});

// Open sidebar when action is clicked
chrome.action.onClicked.addListener(function(tab) {
  console.log('Extension icon clicked, opening sidebar for tab:', tab.id);
  chrome.sidePanel.open({ tabId: tab.id });
});

// Handle messages from content script
chrome.runtime.onMessage.addListener(function(request, sender, sendResponse) {

  // ── Fact-check request ──────────────────────────────────────────────────
  if (request.action === 'factCheck') {
    var tabId = sender.tab.id;
    console.log('Fact-check requested for tab:', tabId, '| Length:', request.content.length);

    factCheck(request.content)
      .then(function(result) {
        console.log('Fact-check complete:', result.flags.length, 'flags | engine:', result.engine);

        var entry = {};
        entry[tabId.toString()] = result.flags;
        chrome.storage.local.set(entry);

chrome.tabs.sendMessage(tabId, { action: 'highlight', flags: result.flags })
          .catch(function(e) { console.log('highlight send failed:', e.message); });

    chrome.runtime.sendMessage({
      action: 'updateSidebar',
      flags:  result.flags,
      engine: result.engine,
      tabId:  tabId
    }).catch(function() {});

    sendResponse({ success: true });
  })
  .catch(function(error) {
    var msg = error.message || 'Unknown error';
    console.error('Fact-check error:', msg);

    var errorFlags = [{ type: 'red', text: 'Fact-check failed', reason: msg }];
    var entry = {};
    entry[tabId.toString()] = errorFlags;
    chrome.storage.local.set(entry);

    chrome.runtime.sendMessage({
      action: 'updateSidebar',
      flags:  errorFlags,
      engine: 'error',
      tabId:  tabId
    }).catch(function() {});

    sendResponse({ success: false, error: msg });
  });

  return true; // async

  // ── Clear tab request ───────────────────────────────────────────────────
  } else if (request.action === 'clearTab') {
    var tabId = sender.tab ? sender.tab.id : null;
    if (!tabId) return;

    chrome.storage.local.remove([tabId.toString()], function() {
      chrome.runtime.sendMessage({
        action: 'updateSidebar',
        flags:  null, // null = re-analyzing signal
        tabId:  tabId
      }).catch(function() {});
    });
  }
});

// ── Main fact-check function: tries DuckDuckGo+Ollama first ─────────────────
function factCheck(content) {
  return factCheckOllama(content)
    .then(function(result) {
      result.engine = 'ollama';
      return result;
    })
    .catch(function(ollamaErr) {
      console.warn('Ollama failed (' + ollamaErr.message + ')');
      throw ollamaErr;
    });
}

// ── Engine: Ollama / Mistral (with DuckDuckGo search via proxy) ─────────────────
function factCheckOllama(content) {
  console.log('Calling fact-check endpoint (DuckDuckGo + Ollama)...');

  var controller = new AbortController();
  var tid = setTimeout(function() { controller.abort(); }, 120000);

  return fetch('http://127.0.0.1:3333/api/factcheck', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ content: content }),
    signal:  controller.signal
  })
  .then(function(res) {
    clearTimeout(tid);
    if (!res.ok) {
      return res.json().then(function(d) {
        throw new Error(d.error || 'Proxy error ' + res.status);
      });
    }
    return res.json();
  })
  .then(function(data) {
    if (data.error) throw new Error(data.error);
    if (!Array.isArray(data.flags)) data.flags = [];
    console.log('Fact-check returned', data.flags.length, 'flags');
    return data;
  });
}
