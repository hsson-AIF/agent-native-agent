#!/bin/sh
# ana-screenshot: see sandbox/screenshot.js (headless Chromium from the image, puppeteer-core installed globally).
NODE_PATH=/usr/local/lib/node_modules exec node /usr/local/lib/ana/screenshot.js "$@"
