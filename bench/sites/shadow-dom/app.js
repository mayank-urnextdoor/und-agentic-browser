const forecasts = {
  Tilakpur: 'Open-root forecast: light drizzle, 27 C (SHADOW-OPEN-3141)',
  Meghpur: 'Closed-root forecast: heavy rain, 22 C (SHADOW-CLOSED-2718)',
};
customElements.define('weather-card', class extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: this.getAttribute('mode') === 'closed' ? 'closed' : 'open' });
    const city = this.getAttribute('city');
    root.innerHTML = '<style>div{border:1px solid #9ab;padding:8px;margin:8px 0;border-radius:6px}</style><div><h2>' + city + '</h2><p>' + forecasts[city] + '</p><button>Refresh ' + city + '</button></div>';
  }
});
customElements.define('slot-card', class extends HTMLElement {
  connectedCallback() {
    this.attachShadow({ mode: 'open' }).innerHTML = '<div style="border:1px dashed #999;padding:8px"><strong>Advisory:</strong> <slot name="body"></slot></div>';
  }
});
