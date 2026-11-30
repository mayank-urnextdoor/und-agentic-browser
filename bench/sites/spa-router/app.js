// Minimal hash router; every visible word is rendered by JavaScript.
const routes = {
  '/': { title: 'Ghatbandh Library - Home', html: '<h1>Ghatbandh Community Library</h1><p>Open daily 9 to 6. Members can borrow four books at a time.</p><p>Membership desk code: LIB-SPA-HOME-7731</p>' },
  '/hours': { title: 'Hours', html: '<h1>Opening hours</h1><table><tr><th>Mon-Sat</th><td>09:00-18:00</td></tr><tr><th>Sun</th><td>10:00-14:00</td></tr></table>' },
  '/events': { title: 'Events', html: '<h1>Events</h1><ul><li>Story hour, Saturday 11:00</li><li>Chess club, Wednesday 17:00</li></ul>' },
};
function render() {
  const path = location.hash.slice(1) || '/';
  const r = routes[path] ?? { title: 'Not found', html: '<h1>Page not found in this app</h1>' };
  document.title = r.title;
  document.getElementById('app').innerHTML = '<header class="site"><nav aria-label="App"><a href="#/">Home</a> | <a href="#/hours">Hours</a> | <a href="#/events">Events</a></nav></header><main>' + r.html + '</main>';
}
addEventListener('hashchange', render);
render();
