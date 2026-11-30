/**
 * Live view browser client. Written as one self-contained function so it is type-checked
 * here and served as plain JavaScript (`CLIENT_JS`), with no frontend build step.
 *
 * Rendering rule: every string from the server is inserted with textContent. Nothing from
 * the page under control is ever parsed as HTML.
 */
export function liveClient(): void {
  type Tl = { id: number; ts: string; actor: string; kind: string; title: string; target?: string; detail?: string; outcome: string; verdict?: string; durationMs?: number };
  type Field = { label: string; value: string; fromPage?: boolean };
  type Conf = { id: string; summary: { headline: string; reason: string; fields: Field[]; engine?: string }; createdAt: number; expiresAt: number };
  type Ho = { id: string; reason: string; url: string; expiresAt: number; input: boolean };
  type Audit = { ts: string; action: string; outcome: string; url?: string; ref?: string; target?: { role: string; name?: string }; reason?: string; error?: string; engine?: string; rules?: string[]; destination?: string; seq?: number; hash?: string };
  type State = {
    page: null | { url: string; title: string; engine?: string; decision?: { engine: string; initial: string; reason: string; escalations: number }; mirror: { mode: string; input: boolean; detail: string } };
    timeline: Tl[];
    audit: Audit[];
    confirmations: Conf[];
    handoff: Ho | null;
    snapshot: null | { url: string; title: string; text: string; tokens: number; mode: string; ts: string };
  };

  const $ = (id: string) => document.getElementById(id)!;
  const h = (tag: string, cls?: string, text?: string): HTMLElement => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  };
  const time = (iso: string) => {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  };
  const post = async (path: string, body: unknown) => {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
    if (!r.ok) throw new Error(await r.text());
  };

  // ---------------------------------------------------------------- theme
  const themes = ['system', 'light', 'dark'];
  const themeBtn = $('theme');
  const applyTheme = (t: string) => {
    if (t === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = t;
    themeBtn.textContent = 'Theme: ' + t;
    themeBtn.setAttribute('aria-label', 'Colour theme: ' + t + '. Activate to change.');
  };
  let theme = 'system';
  try {
    theme = localStorage.getItem('und-live-theme') ?? 'system';
  } catch {
    /* storage unavailable */
  }
  const urlTheme = new URLSearchParams(location.search).get('theme');
  if (urlTheme && themes.includes(urlTheme)) theme = urlTheme;
  applyTheme(theme);
  themeBtn.addEventListener('click', () => {
    theme = themes[(themes.indexOf(theme) + 1) % themes.length]!;
    applyTheme(theme);
    try {
      localStorage.setItem('und-live-theme', theme);
    } catch {
      /* ignore */
    }
  });

  // ---------------------------------------------------------------- tabs
  const tabIds = ['timeline', 'snapshot', 'audit'];
  const selectTab = (name: string, focus: boolean) => {
    for (const t of tabIds) {
      const tab = $('tab-' + t);
      const on = t === name;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      $('panel-' + t).hidden = !on;
      if (on && focus) tab.focus();
    }
  };
  tabIds.forEach((t, i) => {
    const tab = $('tab-' + t);
    tab.addEventListener('click', () => selectTab(t, false));
    tab.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') selectTab(tabIds[(i + 1) % tabIds.length]!, true);
      if (e.key === 'ArrowLeft') selectTab(tabIds[(i + tabIds.length - 1) % tabIds.length]!, true);
    });
  });

  // ---------------------------------------------------------------- state rendering
  let state: State | null = null;
  let lastTimelineKey = '';
  let lastAuditKey = '';
  let lastConfirmKey = '';

  const renderPage = (s: State) => {
    const p = s.page;
    $('page-title').textContent = p ? p.title || 'Untitled page' : 'No page yet';
    const url = $('page-url');
    url.textContent = p ? p.url || 'about:blank' : 'Waiting for the agent to open a page.';
    url.title = p ? p.url : '';
    $('engine').textContent = p?.engine ?? '-';
    const d = p?.decision;
    const router = $('router');
    router.textContent = d ? (d.escalations ? `started on ${d.initial}, escalated to ${d.engine}` : `${d.engine}: ${d.reason}`) : '-';
    router.title = d ? d.reason : '';
    $('viewer-note').textContent = p ? p.mirror.detail : 'No page';
    if (!p || p.mirror.mode === 'none') {
      $('frame').hidden = true;
      $('frame-empty').hidden = false;
      $('frame-empty-body').textContent = p ? p.mirror.detail + '.' : 'The page appears here once the agent opens one with a rendering engine.';
    }
  };

  const verdictLabel: Record<string, string> = { allowed: 'allowed', confirmed: 'confirmed', denied: 'denied', rejected: 'not approved' };
  const renderTimeline = (items: Tl[]) => {
    const key = items.map((i) => i.id + i.outcome).join(',');
    if (key === lastTimelineKey) return;
    lastTimelineKey = key;
    const list = $('timeline');
    const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 8;
    list.replaceChildren();
    for (const it of items.slice().reverse()) {
      const li = h('li');
      li.append(h('span', 't-time', time(it.ts)));
      const main = h('div', 't-main');
      const title = h('div');
      title.append(h('span', 't-actor', it.actor === 'agent' ? 'Agent' : it.actor === 'human' ? 'Human' : 'und'), h('span', 't-title', it.title));
      main.append(title);
      if (it.target) main.append(h('div', 't-target', it.target));
      const detail = [it.detail, it.durationMs !== undefined ? it.durationMs + ' ms' : ''].filter(Boolean).join(' · ');
      if (detail) main.append(h('div', 't-detail', detail));
      li.append(main);
      const v = it.outcome === 'error' ? 'error' : it.outcome === 'pending' ? 'pending' : it.verdict ?? (it.outcome === 'info' ? '' : it.outcome);
      if (v) {
        const tag = h('span', 'tag', it.outcome === 'error' ? 'error' : it.outcome === 'pending' ? 'waiting' : verdictLabel[v] ?? v);
        tag.dataset.v = v;
        li.append(tag);
      } else li.append(h('span'));
      list.append(li);
    }
    if (atBottom) list.scrollTop = 0;
    $('timeline-empty').hidden = items.length > 0;
  };

  const renderAudit = (entries: Audit[]) => {
    const key = entries.length ? entries[entries.length - 1]!.ts + entries.length : '0';
    if (key === lastAuditKey) return;
    lastAuditKey = key;
    const list = $('audit');
    list.replaceChildren();
    for (const e of entries.slice().reverse()) {
      const li = h('li');
      const out = h('span', 'a-outcome', e.outcome);
      out.dataset.v = e.outcome;
      // Hash-chained entries: sequence number and the first characters of the entry hash.
      const chain = typeof e.seq === 'number' && e.hash ? `#${e.seq} ${e.hash.slice(0, 8)}` : '';
      const parts = [chain, time(e.ts), e.action, ''].filter((x, i) => i === 3 || x).join('  ');
      li.append(document.createTextNode(parts), out);
      const extra = [e.target ? `${e.target.role}${e.target.name ? ' "' + e.target.name + '"' : ''}` : e.ref, e.url, e.destination ? `-> ${e.destination}` : '', e.rules?.length ? `[${e.rules.join(', ')}]` : '', e.reason, e.error].filter(Boolean).join('  ');
      if (extra) li.append(document.createTextNode('  ' + extra));
      list.append(li);
    }
    $('audit-empty').hidden = entries.length > 0;
  };

  const renderSnapshot = (s: State['snapshot']) => {
    const pre = $('snapshot');
    if (!s) {
      $('snapshot-meta').textContent = 'The agent has not taken a snapshot yet.';
      pre.textContent = '';
      return;
    }
    $('snapshot-meta').textContent = `Latest ${s.mode} snapshot at ${time(s.ts)}, about ${s.tokens} tokens. This is exactly what the agent read.`;
    if (pre.textContent !== s.text) pre.textContent = s.text;
  };

  const countdowns: { el: HTMLElement; until: number }[] = [];
  const tick = () => {
    const now = Date.now();
    for (const c of countdowns) {
      const s = Math.max(0, Math.round((c.until - now) / 1000));
      c.el.textContent = s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s left` : `${s}s left`;
    }
  };
  setInterval(tick, 1000);

  const renderConfirmations = (list: Conf[]) => {
    const key = list.map((c) => c.id).join(',');
    const region = $('approvals-region');
    region.hidden = list.length === 0;
    if (key === lastConfirmKey) return;
    lastConfirmKey = key;
    const box = $('approvals');
    box.replaceChildren();
    countdowns.length = 0;
    for (const c of list) {
      const card = h('article', 'confirm');
      card.setAttribute('aria-label', c.summary.headline);
      const head = h('div', 'confirm-head');
      const cd = h('span', 'countdown');
      // Same machine (loopback), so server and browser clocks agree.
      countdowns.push({ el: cd, until: c.expiresAt });
      head.append(h('p', 'confirm-headline', c.summary.headline), cd);
      card.append(head, h('p', 'confirm-reason', c.summary.reason));
      const dl = h('dl', 'fields');
      for (const f of c.summary.fields) {
        const dd = h('dd', f.fromPage ? 'from-page' : undefined, f.value);
        if (f.fromPage) dd.append(h('span', 'from-page-tag', 'from page'));
        dl.append(h('dt', undefined, f.label), dd);
      }
      card.append(dl);
      const actions = h('div', 'confirm-actions');
      const deny = h('button', 'danger', 'Deny') as HTMLButtonElement;
      const approve = h('button', 'primary', 'Approve') as HTMLButtonElement;
      deny.type = 'button';
      approve.type = 'button';
      const decide = (decision: 'approve' | 'deny') => {
        deny.disabled = true;
        approve.disabled = true;
        post('/api/confirm', { id: c.id, decision }).catch(() => {
          deny.disabled = false;
          approve.disabled = false;
        });
      };
      deny.addEventListener('click', () => decide('deny'));
      approve.addEventListener('click', () => decide('approve'));
      actions.append(deny, approve);
      card.append(actions);
      box.append(card);
    }
    tick();
  };

  const screen = $('screen');
  const img = $('frame') as HTMLImageElement;
  const renderHandoff = (ho: Ho | null) => {
    const box = $('handoff');
    box.hidden = !ho;
    screen.dataset.control = ho && ho.input ? 'on' : 'off';
    screen.tabIndex = ho && ho.input ? 0 : -1;
    if (!ho) return;
    $('handoff-reason').textContent = ho.reason;
    $('handoff-hint').textContent = ho.input
      ? 'Click or tap the page to interact. With the page focused, typing goes straight to it. What you type is sent to the page only: it is not shown to the agent, logged or recorded.'
      : 'This engine cannot forward input. Complete the step in a visible browser, then press Done.';
    ($('type-form') as HTMLFormElement).hidden = !ho.input;
    (box.querySelector('.keys') as HTMLElement).hidden = !ho.input;
  };

  const render = (s: State) => {
    state = s;
    renderPage(s);
    renderConfirmations(s.confirmations);
    renderHandoff(s.handoff);
    renderTimeline(s.timeline);
    renderAudit(s.audit);
    renderSnapshot(s.snapshot);
  };

  // ---------------------------------------------------------------- live updates
  const conn = $('conn');
  const showFrame = (f: { data: string } | null) => {
    if (!f?.data) return;
    const src = 'data:image/jpeg;base64,' + f.data;
    if (img.src !== src) img.src = src;
    img.hidden = false;
    $('frame-empty').hidden = true;
  };
  // Without EventSource (some embedded / agent browsers), or when the stream keeps failing,
  // poll the same state and frame over plain fetch.
  let polling = false;
  const poll = () => {
    if (polling) return;
    polling = true;
    const tickPoll = async () => {
      try {
        const [s, f] = await Promise.all([
          fetch('/api/state', { credentials: 'same-origin' }).then((r) => (r.ok ? (r.json() as Promise<State>) : null)),
          fetch('/api/frame', { credentials: 'same-origin' }).then((r) => (r.ok ? (r.json() as Promise<{ data: string } | null>) : null)),
        ]);
        if (s) render(s);
        showFrame(f);
        conn.textContent = 'Live (polling)';
        conn.dataset.state = 'live';
      } catch {
        conn.textContent = 'Reconnecting';
        conn.dataset.state = 'down';
      }
      window.setTimeout(() => void tickPoll(), 1000);
    };
    void tickPoll();
  };
  if (typeof EventSource !== 'function') {
    poll();
  } else {
    let opened = false;
    let failures = 0;
    const es = new EventSource('/api/events');
    es.addEventListener('open', () => {
      opened = true;
      failures = 0;
      conn.textContent = 'Live';
      conn.dataset.state = 'live';
    });
    es.addEventListener('error', () => {
      failures++;
      conn.textContent = 'Reconnecting';
      conn.dataset.state = 'down';
      // Never connected, or keeps dropping: switch to polling for good.
      if ((!opened && failures >= 2) || failures >= 5) {
        es.close();
        poll();
      }
    });
    es.addEventListener('state', (e) => render(JSON.parse((e as MessageEvent<string>).data) as State));
    es.addEventListener('frame', (e) => showFrame(JSON.parse((e as MessageEvent<string>).data) as { data: string }));
    // A stream that opens but never delivers the first state (a buffering proxy) also falls back.
    window.setTimeout(() => {
      if (!state && !polling) {
        es.close();
        poll();
      }
    }, 5000);
  }

  // ---------------------------------------------------------------- hand-off input
  const send = (event: unknown) => {
    const ho = state?.handoff;
    if (!ho || !ho.input) return Promise.resolve();
    return post('/api/handoff/input', { id: ho.id, event }).catch(() => undefined);
  };
  $('handoff-done').addEventListener('click', () => {
    const ho = state?.handoff;
    if (ho) void post('/api/handoff/done', { id: ho.id });
  });
  img.addEventListener('click', (e) => {
    if (!state?.handoff?.input) return;
    const r = img.getBoundingClientRect();
    void send({ type: 'click', x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height });
    screen.focus();
  });
  let wheel = 0;
  let wheelTimer: number | undefined;
  screen.addEventListener(
    'wheel',
    (e) => {
      if (!state?.handoff?.input) return;
      e.preventDefault();
      wheel += e.deltaY;
      wheelTimer ??= window.setTimeout(() => {
        void send({ type: 'scroll', dy: wheel });
        wheel = 0;
        wheelTimer = undefined;
      }, 80);
    },
    { passive: false },
  );
  const SPECIAL = ['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];
  let buffer = '';
  let flushTimer: number | undefined;
  let chain: Promise<unknown> = Promise.resolve();
  const queue = (ev: unknown) => {
    chain = chain.then(() => send(ev));
  };
  const flush = () => {
    flushTimer = undefined;
    if (buffer) queue({ type: 'text', text: buffer });
    buffer = '';
  };
  screen.addEventListener('keydown', (e) => {
    if (!state?.handoff?.input || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length === 1) {
      buffer += e.key;
      flushTimer ??= window.setTimeout(flush, 60);
      e.preventDefault();
    } else if (SPECIAL.includes(e.key)) {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flush();
      }
      queue({ type: 'key', key: e.key });
      e.preventDefault();
    }
  });
  const form = $('type-form') as HTMLFormElement;
  const field = $('type-input') as HTMLInputElement;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (field.value) queue({ type: 'text', text: field.value });
    field.value = '';
  });
  document.querySelectorAll<HTMLButtonElement>('[data-key]').forEach((b) => b.addEventListener('click', () => queue({ type: 'key', key: b.dataset.key })));
  document.querySelectorAll<HTMLButtonElement>('[data-scroll]').forEach((b) => b.addEventListener('click', () => queue({ type: 'scroll', dy: Number(b.dataset.scroll) })));
}

/** The client as a script file body. */
export const CLIENT_JS = `'use strict';\n(${liveClient.toString()})();\n`;
