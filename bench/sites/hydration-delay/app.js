// Imitates a client-rendered framework: renders a skeleton, "hydrates" 1200 ms after script run,
// and the button only becomes interactive at that point. No network activity during the wait,
// so "network idle" alone is not a sufficient readiness signal.
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  Object.assign(el, props || {});
  for (const k of kids) el.append(k);
  return el;
}
setTimeout(async () => {
  const data = await (await fetch('data.json')).json();
  const root = document.getElementById('root');
  root.innerHTML = '';
  const counter = h('output', { id: 'n' }, '0');
  root.append(
    h('header', { className: 'site' }, 'Seedline Co-op dashboard (fictional)'),
    h('main', {}, h('h1', {}, data.heading),
      h('p', {}, 'Members this season: ' + data.members),
      h('p', {}, 'Hydration marker: ' + data.marker),
      h('button', { className: 'primary', onclick: () => { counter.textContent = String(+counter.textContent + 1); } }, 'Increment orders'), ' ', counter));
  document.title = data.heading;
}, 1200);
