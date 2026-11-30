/**
 * Live view page shell. Static markup only: everything dynamic is rendered by the client
 * script with textContent (never innerHTML), so page-controlled strings cannot inject markup.
 * No inline scripts or styles (the CSP forbids them), no external resources.
 */
export const LIVE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>und live view</title>
<link rel="stylesheet" href="/assets/app.css">
<script src="/assets/app.js" defer></script>
</head>
<body>
<a class="skip" href="#approvals-region">Skip to approvals</a>
<header class="bar">
  <div class="brand"><span class="brand-name">und</span> live view</div>
  <p class="conn" id="conn" role="status" aria-live="polite">Connecting</p>
  <button type="button" class="ghost" id="theme" aria-label="Colour theme: system">Theme: system</button>
</header>

<section class="context" aria-label="Current page">
  <div class="context-main">
    <p class="page-title" id="page-title">No page yet</p>
    <p class="page-url" id="page-url" title="">Waiting for the agent to open a page.</p>
  </div>
  <dl class="facts">
    <div><dt>Engine</dt><dd id="engine">-</dd></div>
    <div class="wide"><dt>Router</dt><dd id="router">-</dd></div>
  </dl>
</section>

<main class="layout">
 <div class="col-side">
  <section class="approvals" id="approvals-region" aria-label="Approvals" aria-live="polite" hidden>
    <h2 class="section-title">Needs your approval</h2>
    <p class="trust-note">Shown by und, outside the page. Values typed into fields are never displayed.</p>
    <div id="approvals"></div>
  </section>
 </div>
 <div class="col-main">
  <section class="handoff" id="handoff" aria-label="Human control" hidden>
    <div class="handoff-head">
      <div>
        <h2 class="section-title">You have control</h2>
        <p class="handoff-reason" id="handoff-reason"></p>
      </div>
      <button type="button" class="primary" id="handoff-done">Done, resume agent</button>
    </div>
    <p class="hint" id="handoff-hint">Click or tap the page to interact. With the page focused, typing goes straight to it. What you type is sent to the page only: it is not shown to the agent, logged or recorded.</p>
    <form class="type-row" id="type-form" autocomplete="off">
      <label for="type-input">Send text to the focused field</label>
      <div class="type-controls">
        <input id="type-input" type="password" autocomplete="off" spellcheck="false" inputmode="text">
        <button type="submit" class="secondary">Send</button>
      </div>
    </form>
    <div class="keys" role="group" aria-label="Keys and scrolling">
      <button type="button" class="secondary" data-key="Enter">Enter</button>
      <button type="button" class="secondary" data-key="Tab">Tab</button>
      <button type="button" class="secondary" data-key="Backspace">Backspace</button>
      <button type="button" class="secondary" data-key="Escape">Esc</button>
      <button type="button" class="secondary" data-scroll="-600">Scroll up</button>
      <button type="button" class="secondary" data-scroll="600">Scroll down</button>
    </div>
  </section>

  <section class="viewer" aria-label="Live page">
    <div class="screen" id="screen" tabindex="-1" aria-describedby="viewer-note">
      <img id="frame" alt="Live picture of the agent's page" hidden>
      <div class="empty" id="frame-empty">
        <p class="empty-title">No picture yet</p>
        <p class="empty-body" id="frame-empty-body">The page appears here once the agent opens one with a rendering engine.</p>
      </div>
    </div>
    <p class="viewer-note" id="viewer-note">-</p>
  </section>
 </div>
 <div class="col-side col-side-2">

  <section class="panels" aria-label="Session details">
    <div class="tabs" role="tablist" aria-label="Details">
      <button type="button" role="tab" id="tab-timeline" aria-controls="panel-timeline" aria-selected="true">Timeline</button>
      <button type="button" role="tab" id="tab-snapshot" aria-controls="panel-snapshot" aria-selected="false" tabindex="-1">Snapshot</button>
      <button type="button" role="tab" id="tab-audit" aria-controls="panel-audit" aria-selected="false" tabindex="-1">Audit log</button>
    </div>
    <div class="panel" role="tabpanel" id="panel-timeline" aria-labelledby="tab-timeline">
      <ol class="timeline" id="timeline"></ol>
      <p class="empty-inline" id="timeline-empty">No actions yet.</p>
    </div>
    <div class="panel" role="tabpanel" id="panel-snapshot" aria-labelledby="tab-snapshot" hidden>
      <p class="panel-meta" id="snapshot-meta">The agent has not taken a snapshot yet.</p>
      <pre class="snapshot" id="snapshot" tabindex="0"></pre>
    </div>
    <div class="panel" role="tabpanel" id="panel-audit" aria-labelledby="tab-audit" hidden>
      <ol class="audit" id="audit"></ol>
      <p class="empty-inline" id="audit-empty">No audit entries yet.</p>
    </div>
  </section>
 </div>
</main>
</body>
</html>
`;
