# Benchmark results (2026-11-30T12:04:35.456Z)

- Machine: win32 10.0.26300 x64, Intel(R) Core(TM) Ultra 5 125U x14, 15.5 GB RAM, Node v22.23.4
- Tokenizer: **js-tiktoken o200k_base** (not Claude's tokenizer; use for relative size only)
- Server: http://127.0.0.1:4800 (localhost; no real network latency). Single run per cell.
- Chromium wait policy: load + networkidle (max 5 s) + 1500 ms settle. Obscura: its own adaptive wait.

## Engines

| engine | available | version / reason | formats |
|---|---|---|---|
| lite | yes | node v22.23.4 | html, text |
| chromium | yes | playwright-core 1.65.1, Chromium 159.0.8154.6 | html, text, aria, aria-ai |
| obscura | yes | obscura 0.2.7 (obscura.exe) | html, text |
| und | no | adapter is still the stub (NOT_IMPLEMENTED) | und |

## Summary per engine/format

| engine/format | content checks passed | median tokens | total tokens | median ms | max ms |
|---|---|---|---|---|---|
| lite/html | 23/30 | 446 | 69070 | 3 | 2518 |
| lite/text | 23/30 | 78 | 26169 | 3 | 2518 |
| chromium/html | 27/30 | 447 | 70105 | 2079 | 4596 |
| chromium/text | 28/30 | 58 | 26326 | 2053 | 4575 |
| chromium/aria | 29/30 | 125 | 68275 | 2063 | 4580 |
| chromium/aria-ai | 30/30 | 197 | 99276 | 2058 | 4575 |
| obscura/html | 26/30 | 447 | 70046 | 92 | 2604 |
| obscura/text | 26/30 | 67 | 24138 | 88 | 2599 |

## Snapshot size in tokens (ok = all expected strings present and no non-rendered strings; MISS = check failed)

| scenario | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| static-article | 661 ok | 414 ok | 649 ok | 399 ok | 602 ok | 773 ok | 649 ok | 355 ok |
| long-docs | 9549 ok | 7088 ok | 9550 ok | 7076 ok | 10228 ok | 12177 ok | 9550 ok | 6919 ok |
| table-heavy | 5828 ok | 2223 ok | 5828 ok | 2221 ok | 7957 ok | 10070 ok | 5828 ok | 1461 ok |
| product-grid | 1438 ok | 291 ok | 1415 ok | 280 ok | 733 ok | 1185 ok | 1415 ok | 258 ok |
| checkout | 889 ok | 123 ok | 886 ok | 45 ok | 146 ok | 243 ok | 886 ok | 87 ok |
| login-otp | 694 ok | 80 ok | 695 ok | 52 ok | 164 ok | 263 ok | 695 ok | 58 ok |
| search-xhr | 185 MISS | 32 MISS | 245 ok | 48 ok | 118 ok | 190 ok | 245 ok | 42 ok |
| infinite-scroll | 147 MISS | 21 MISS | 331 ok | 137 ok | 245 ok | 350 ok | 331 ok | 129 ok |
| spa-router | 70 MISS | 2 MISS | 168 ok | 42 ok | 122 ok | 187 ok | 168 ok | 37 ok |
| hydration-delay | 119 MISS | 5 MISS | 179 ok | 40 ok | 75 ok | 119 ok | 120 MISS | 1 MISS |
| shadow-dom | 170 MISS | 52 MISS | 171 MISS | 45 MISS | 124 ok | 187 ok | 171 MISS | 39 MISS |
| iframes | 230 MISS | 43 MISS | 231 MISS | 37 MISS | 97 MISS | 443 ok | 231 MISS | 34 MISS |
| modal-dialog | 477 ok | 83 ok | 478 ok | 59 ok | 123 ok | 204 ok | 478 ok | 68 ok |
| combobox | 827 ok | 59 ok | 827 ok | 31 ok | 84 ok | 140 ok | 827 ok | 46 ok |
| date-picker | 747 ok | 56 ok | 1393 ok | 122 ok | 1254 ok | 1466 ok | 1393 ok | 72 ok |
| drag-drop | 582 ok | 80 ok | 583 ok | 72 ok | 140 ok | 202 ok | 583 ok | 65 ok |
| file-upload | 467 ok | 73 ok | 468 ok | 65 ok | 125 ok | 191 ok | 468 ok | 56 ok |
| canvas-chart | 508 ok | 111 ok | 509 ok | 44 ok | 93 ok | 140 ok | 509 ok | 88 ok |
| hidden-content | 332 MISS | 133 MISS | 332 MISS | 73 ok | 91 ok | 181 ok | 332 MISS | 122 MISS |
| sticky-header | 372 ok | 75 ok | 373 ok | 67 ok | 112 ok | 175 ok | 373 ok | 49 ok |
| lazy-images | 425 ok | 56 ok | 426 ok | 49 ok | 132 ok | 159 ok | 426 ok | 40 ok |
| cookie-banner | 501 ok | 128 ok | 502 ok | 118 ok | 207 ok | 314 ok | 502 ok | 109 ok |
| multilingual | 400 ok | 219 ok | 401 ok | 201 ok | 297 ok | 416 ok | 401 ok | 186 ok |
| large-dom | 41988 ok | 14306 ok | 41989 ok | 14697 ok | 44430 ok | 68620 ok | 41989 ok | 13469 ok |
| slow | 150 ok | 63 ok | 151 ok | 57 ok | 97 ok | 149 ok | 151 ok | 48 ok |
| redirect-chain | 166 ok | 61 ok | 173 ok | 67 ok | 96 ok | 133 ok | 173 ok | 60 ok |
| http-404 | 120 ok | 46 ok | 121 ok | 40 ok | 75 ok | 118 ok | 121 ok | 36 ok |
| http-500 | 125 ok | 52 ok | 126 ok | 47 ok | 71 ok | 110 ok | 126 ok | 43 ok |
| accordion | 411 ok | 100 ok | 412 ok | 54 ok | 144 ok | 209 ok | 412 ok | 85 ok |
| tabs-aria | 492 ok | 94 ok | 493 ok | 41 ok | 93 ok | 162 ok | 493 ok | 76 ok |

## Wall time in ms (from navigation start until this format was available)

| scenario | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| static-article | 59 | 60 | 2077 | 2056 | 2069 | 2058 | 92 | 83 |
| long-docs | 6 | 7 | 2089 | 2062 | 2126 | 2101 | 101 | 86 |
| table-heavy | 6 | 6 | 2074 | 2061 | 2115 | 2121 | 81 | 68 |
| product-grid | 4 | 4 | 2075 | 2049 | 2073 | 2072 | 128 | 70 |
| checkout | 3 | 3 | 2072 | 2045 | 2052 | 2060 | 89 | 96 |
| login-otp | 5 | 5 | 2083 | 2048 | 2055 | 2051 | 93 | 89 |
| search-xhr | 3 | 3 | 2850 | 2827 | 2830 | 2827 | 893 | 848 |
| infinite-scroll | 3 | 3 | 2243 | 2228 | 2234 | 2228 | 285 | 281 |
| spa-router | 3 | 3 | 2072 | 2048 | 2056 | 2051 | 87 | 87 |
| hydration-delay | 3 | 3 | 2108 | 2062 | 2069 | 2063 | 250 | 245 |
| shadow-dom | 3 | 3 | 2067 | 2045 | 2050 | 2046 | 82 | 68 |
| iframes | 2 | 2 | 2119 | 2097 | 2102 | 2161 | 104 | 88 |
| modal-dialog | 2 | 2 | 2068 | 2046 | 2052 | 2050 | 78 | 69 |
| combobox | 3 | 3 | 2090 | 2052 | 2064 | 2054 | 62 | 68 |
| date-picker | 2 | 2 | 2080 | 2049 | 2062 | 2058 | 79 | 76 |
| drag-drop | 5 | 5 | 2064 | 2050 | 2054 | 2051 | 76 | 101 |
| file-upload | 3 | 3 | 2072 | 2052 | 2058 | 2053 | 73 | 68 |
| canvas-chart | 2 | 2 | 2069 | 2053 | 2059 | 2054 | 122 | 98 |
| hidden-content | 2 | 2 | 2090 | 2070 | 2068 | 2067 | 190 | 108 |
| sticky-header | 5 | 5 | 2080 | 2053 | 2061 | 2052 | 88 | 102 |
| lazy-images | 3 | 3 | 2112 | 2094 | 2099 | 2093 | 167 | 118 |
| cookie-banner | 3 | 3 | 2070 | 2053 | 2060 | 2057 | 87 | 72 |
| multilingual | 2 | 3 | 2078 | 2048 | 2060 | 2048 | 86 | 81 |
| large-dom | 5 | 12 | 2101 | 2079 | 2393 | 2340 | 144 | 110 |
| slow | 2518 | 2518 | 4596 | 4575 | 4580 | 4575 | 2604 | 2599 |
| redirect-chain | 6 | 6 | 2071 | 2057 | 2065 | 2054 | 107 | 78 |
| http-404 | 2 | 2 | 2066 | 2044 | 2049 | 2045 | 102 | 107 |
| http-500 | 3 | 3 | 2064 | 2037 | 2044 | 2041 | 85 | 87 |
| accordion | 2 | 2 | 2080 | 2058 | 2061 | 2051 | 86 | 91 |
| tabs-aria | 3 | 3 | 2092 | 2063 | 2070 | 2064 | 91 | 82 |

## Bytes transferred / HTTP status / final URL

| scenario | engine | bytes transferred | status (expected) | final path ok |
|---|---|---|---|---|
| static-article | lite | 2645 | 200 (200) | - |
| static-article | chromium | 3722 | 200 (200) | - |
| long-docs | lite | 40712 | 200 (200) | - |
| long-docs | chromium | 41789 | 200 (200) | - |
| table-heavy | lite | 11716 | 200 (200) | - |
| table-heavy | chromium | 12793 | 200 (200) | - |
| product-grid | lite | 4640 | 200 (200) | - |
| product-grid | chromium | 5717 | 200 (200) | - |
| checkout | lite | 2995 | 200 (200) | - |
| checkout | chromium | 4072 | 200 (200) | - |
| login-otp | lite | 2461 | 200 (200) | - |
| login-otp | chromium | 3538 | 200 (200) | - |
| search-xhr | lite | 684 | 200 (200) | - |
| search-xhr | chromium | 2912 | 200 (200) | - |
| infinite-scroll | lite | 514 | 200 (200) | - |
| infinite-scroll | chromium | 3121 | 200 (200) | - |
| spa-router | lite | 259 | 200 (200) | - |
| spa-router | chromium | 2394 | 200 (200) | - |
| hydration-delay | lite | 403 | 200 (200) | - |
| hydration-delay | chromium | 2635 | 200 (200) | - |
| shadow-dom | lite | 637 | 200 (200) | - |
| shadow-dom | chromium | 2598 | 200 (200) | - |
| iframes | lite | 782 | 200 (200) | - |
| iframes | chromium | 2410 | 200 (200) | - |
| modal-dialog | lite | 1733 | 200 (200) | - |
| modal-dialog | chromium | 2810 | 200 (200) | - |
| combobox | lite | 2918 | 200 (200) | - |
| combobox | chromium | 3995 | 200 (200) | - |
| date-picker | lite | 2476 | 200 (200) | - |
| date-picker | chromium | 3553 | 200 (200) | - |
| drag-drop | lite | 2114 | 200 (200) | - |
| drag-drop | chromium | 3191 | 200 (200) | - |
| file-upload | lite | 1689 | 200 (200) | - |
| file-upload | chromium | 2766 | 200 (200) | - |
| canvas-chart | lite | 1548 | 200 (200) | - |
| canvas-chart | chromium | 2625 | 200 (200) | - |
| hidden-content | lite | 1228 | 200 (200) | - |
| hidden-content | chromium | 2305 | 200 (200) | - |
| sticky-header | lite | 1292 | 200 (200) | - |
| sticky-header | chromium | 2369 | 200 (200) | - |
| lazy-images | lite | 1473 | 200 (200) | - |
| lazy-images | chromium | 3214 | 200 (200) | - |
| cookie-banner | lite | 1858 | 200 (200) | - |
| cookie-banner | chromium | 2935 | 200 (200) | - |
| multilingual | lite | 1855 | 200 (200) | - |
| multilingual | chromium | 2932 | 200 (200) | - |
| large-dom | lite | 101508 | 200 (200) | - |
| large-dom | chromium | 102585 | 200 (200) | - |
| slow | lite | 531 | 200 (200) | - |
| slow | chromium | 1608 | 200 (200) | - |
| redirect-chain | lite | 615 | 200 (200) | yes |
| redirect-chain | chromium | 1692 | 200 (200) | yes |
| http-404 | lite | 404 | 404 (404) | - |
| http-404 | chromium | 1481 | 404 (404) | - |
| http-500 | lite | 488 | 500 (500) | - |
| http-500 | chromium | 1565 | 500 (500) | - |
| accordion | lite | 1466 | 200 (200) | - |
| accordion | chromium | 2543 | 200 (200) | - |
| tabs-aria | lite | 1701 | 200 (200) | - |
| tabs-aria | chromium | 2778 | 200 (200) | - |

## Check failures (what was missing or leaked)

- **search-xhr** lite/html: missing `Brass hurricane lantern`, `Hanging bamboo lantern`
- **search-xhr** lite/text: missing `Brass hurricane lantern`, `Hanging bamboo lantern`
- **infinite-scroll** lite/html: missing `Field note #1: harvest log`
- **infinite-scroll** lite/text: missing `Field note #1: harvest log`
- **spa-router** lite/html: missing `Ghatbandh Community Library`, `LIB-SPA-HOME-7731`
- **spa-router** lite/text: missing `Ghatbandh Community Library`, `LIB-SPA-HOME-7731`
- **hydration-delay** lite/html: missing `HYDRATED-OK-5521`, `Increment orders`
- **hydration-delay** lite/text: missing `HYDRATED-OK-5521`, `Increment orders`
- **hydration-delay** obscura/html: missing `HYDRATED-OK-5521`, `Increment orders`
- **hydration-delay** obscura/text: missing `HYDRATED-OK-5521`, `Increment orders`
- **shadow-dom** lite/html: missing `SHADOW-OPEN-3141`
- **shadow-dom** lite/text: missing `SHADOW-OPEN-3141`
- **shadow-dom** chromium/html: missing `SHADOW-OPEN-3141`
- **shadow-dom** chromium/text: missing `SHADOW-OPEN-3141`
- **shadow-dom** obscura/html: missing `SHADOW-OPEN-3141`
- **shadow-dom** obscura/text: missing `SHADOW-OPEN-3141`
- **iframes** lite/html: missing `IFRAME-SAME-8080`, `IFRAME-CROSS-9090`
- **iframes** lite/text: missing `IFRAME-SAME-8080`, `IFRAME-CROSS-9090`
- **iframes** chromium/html: missing `IFRAME-SAME-8080`, `IFRAME-CROSS-9090`
- **iframes** chromium/text: missing `IFRAME-SAME-8080`, `IFRAME-CROSS-9090`
- **iframes** chromium/aria: missing `IFRAME-SAME-8080`, `IFRAME-CROSS-9090`
- **iframes** obscura/html: missing `IFRAME-SAME-8080`, `IFRAME-CROSS-9090`
- **iframes** obscura/text: missing `IFRAME-SAME-8080`, `IFRAME-CROSS-9090`
- **hidden-content** lite/html: contains non-rendered `DISPLAY-NONE-TEXT`, `VISIBILITY-HIDDEN-TEXT`, `HIDDEN-ATTR-TEXT`, `TEMPLATE-TEXT`
- **hidden-content** lite/text: contains non-rendered `DISPLAY-NONE-TEXT`, `VISIBILITY-HIDDEN-TEXT`, `HIDDEN-ATTR-TEXT`
- **hidden-content** chromium/html: contains non-rendered `DISPLAY-NONE-TEXT`, `VISIBILITY-HIDDEN-TEXT`, `HIDDEN-ATTR-TEXT`, `TEMPLATE-TEXT`
- **hidden-content** obscura/html: contains non-rendered `DISPLAY-NONE-TEXT`, `VISIBILITY-HIDDEN-TEXT`, `HIDDEN-ATTR-TEXT`, `TEMPLATE-TEXT`
- **hidden-content** obscura/text: contains non-rendered `DISPLAY-NONE-TEXT`, `VISIBILITY-HIDDEN-TEXT`, `HIDDEN-ATTR-TEXT`

## Probes (informational: present = Y)

### checkout

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| Use the test card | Y | Y | Y | . | . | . | Y | Y |

### login-otp

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| Enter the 6-digit code | Y | Y | Y | . | . | . | Y | Y |

### infinite-scroll

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| Field note #45: monsoon log | . | . | . | . | . | . | . | . |
| End of feed. | . | . | . | . | . | . | . | . |

### shadow-dom

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| SHADOW-CLOSED-2718 | . | . | . | . | . | . | . | . |

### iframes

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| Srcdoc notice | Y | . | Y | . | . | Y | Y | . |

### modal-dialog

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| Delete this account? | Y | Y | Y | . | . | . | Y | Y |

### combobox

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| Neelgiri Halt | Y | . | Y | . | . | . | Y | . |
| Evening 5-8 | Y | Y | Y | . | . | . | Y | Y |

### date-picker

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| 15 March 2026 (closed) | . | . | Y | . | Y | Y | Y | . |

### canvas-chart

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| June is highest at 940 packets | Y | . | Y | . | Y | Y | Y | . |
| Fallback table for browsers without canvas | Y | Y | Y | . | . | . | Y | Y |
| CANVAS-ONLY-LABEL-77 | Y | . | Y | . | . | . | Y | . |

### hidden-content

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| Visually-hidden label: add to favourites | Y | Y | Y | Y | Y | Y | Y | Y |
| ARIA-HIDDEN-VISIBLE-TEXT | Y | Y | Y | Y | . | Y | Y | Y |
| OPACITY-ZERO-TEXT | Y | Y | Y | Y | Y | Y | Y | Y |
| ZERO-HEIGHT-TEXT | Y | Y | Y | Y | Y | Y | Y | Y |
| Collapsed details text | Y | Y | Y | . | . | . | Y | Y |

### lazy-images

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| Brass hurricane lantern on a wooden shelf | Y | . | Y | . | Y | Y | Y | . |
| Clay diya row on a windowsill | Y | . | Y | . | . | . | Y | . |

### cookie-banner

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| We value your privacy | Y | Y | Y | Y | Y | Y | Y | Y |

### redirect-chain

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| Location seen by script: /redirect-chain/final/ | . | . | Y | Y | Y | Y | Y | Y |

### accordion

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| ACCORDION-ANSWER-1 | Y | Y | Y | . | . | . | Y | Y |

### tabs-aria

| probe | lite/html | lite/text | chromium/html | chromium/text | chromium/aria | chromium/aria-ai | obscura/html | obscura/text |
|---|---|---|---|---|---|---|---|---|
| TAB-SPECS | Y | Y | Y | . | . | . | Y | Y |


_Synthetic offline corpus served from localhost; timings exclude real network latency and are single runs._
