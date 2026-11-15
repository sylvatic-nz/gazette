---
title: Gazette document using Auspice
authors:
  - name: Ada Lovelace
    affiliations: [demo, inst]
  - name: Charles Babbage
    affiliations: [inst]
affiliations:
  - id: demo
    name: Gazette Example Lab, Somewhere, Earth
  - id: inst
    name: Analytical Institute, Elsewhere
pdf-download: false
date: 2026-10-28
---

## Auspice.js is vendored

Auspice is configured to produce an embeddable single JS file which conforms to
Gazette's `render` contract.


## Figures


:::figure{#fig:auspice-example-1}
```yaml gazette
component: auspice.js
standalone: true
data:
  main: https://nextstrain.org/seasonal-flu/h3n2/ha/12y@2026-11-16
opts:
  panels: ["tree"]
  query: '?dmax=2020-11-03&l=scatter&regression=show&scatterY=mutationCount:HA1'
  heightMultiplier: 1
```


