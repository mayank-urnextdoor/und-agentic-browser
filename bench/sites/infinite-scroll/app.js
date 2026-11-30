// Infinite scroll: 15 items per page from /infinite-scroll/api; the next page loads when the sentinel enters the viewport.
const feed = document.getElementById('feed');
const sentinel = document.getElementById('sentinel');
let page = 0;
let loading = false;
let more = true;
async function load() {
  if (loading || !more) return;
  loading = true;
  const j = await (await fetch('/infinite-scroll/api?page=' + page)).json();
  for (const it of j.items) {
    const li = document.createElement('li');
    li.textContent = it.title;
    feed.appendChild(li);
  }
  more = j.more;
  page++;
  loading = false;
  feed.setAttribute('aria-busy', 'false');
  if (!more) sentinel.textContent = 'End of feed.';
}
new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) load(); }).observe(sentinel);
load();
