// Debounced search: waits 400 ms after the last keystroke, then fetches /search-xhr/api (server adds 350 ms).
const q = document.getElementById('q');
const ul = document.getElementById('results');
const st = document.getElementById('status');
let timer;
let seq = 0;
async function run() {
  const my = ++seq;
  st.textContent = 'Searching...';
  const r = await fetch('/search-xhr/api?q=' + encodeURIComponent(q.value));
  const j = await r.json();
  if (my !== seq) return; // drop stale responses
  ul.innerHTML = '';
  for (const t of j.results) {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.textContent = t;
    ul.appendChild(li);
  }
  q.setAttribute('aria-expanded', String(j.results.length > 0));
  st.textContent = j.results.length + ' results for "' + j.q + '"';
}
q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 400); });
timer = setTimeout(run, 400); // initial query from the prefilled value
