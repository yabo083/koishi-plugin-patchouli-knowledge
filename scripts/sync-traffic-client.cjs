// 在 tsc 后生成 Console 客户端监控片段，与独立页共用同一更新器和绘图函数。
const fs = require('node:fs');
const path = require('node:path');
const { trafficRuntime } = require('../lib/web/traffic-runtime.js');
const { buildTrafficPath } = require('../lib/web/organic.js');
const file = path.resolve(__dirname, '../client/dist/index.js');
const source = fs.readFileSync(file, 'utf8');
const begin = '// BEGIN GENERATED TRAFFIC RUNTIME';
const end = '// END GENERATED TRAFFIC RUNTIME';
const start = source.indexOf(begin);
const stop = source.indexOf(end, start);
if (start < 0 || stop < 0) throw new Error('Console traffic runtime generation markers missing');
const runtime = trafficRuntime()
  .replaceAll('IDS.tuneBurst', "'ptxClientTuneBurst'")
  .replaceAll('IDS.tuneQuiet', "'ptxClientTuneQuiet'")
  .replaceAll('head(', 'renderHead(')
  .replaceAll('svg(', 'organicIcon(')
  .replace('function metricsHtml()', 'function renderMetrics()');
const generated = begin + '\n' + buildTrafficPath.toString() + '\nfunction monitorViewport() { return viewportEl; }\n' + runtime + '\n';
fs.writeFileSync(file, source.slice(0, start) + generated + source.slice(stop));
