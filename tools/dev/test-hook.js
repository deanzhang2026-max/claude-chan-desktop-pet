// Dev：node tools/dev/test-hook.js [hook 文件]   在临时目录里用模拟事件测 hook，不影响真桌宠
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const HOOK = path.resolve(process.argv[2] || path.join(ROOT, 'hooks/pet-hook.next.js'));
const DIR = path.join(ROOT, 'tools', '_tmp_hook');
const STATE = path.join(DIR, 'state.json');
const env = Object.assign({}, process.env, { CLAUDE_PET_STATE: STATE });
fs.rmSync(DIR, { recursive: true, force: true }); fs.mkdirSync(DIR, { recursive: true });
let bad = 0;
const ok = (c, m) => { if (!c) bad++; console.log((c ? 'ok   ' : 'FAIL ') + m); };
const read = () => JSON.parse(fs.readFileSync(STATE, 'utf8'));
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function send(sid, name, extra, raw) {
  const r = spawnSync(process.execPath, [HOOK], { env, encoding: 'utf8', input: raw !== undefined ? raw : JSON.stringify(Object.assign({ session_id: sid, hook_event_name: name }, extra)) });
  if (r.status !== 0 || r.stdout || r.stderr) ok(false, name + ' 必须 exit 0 且无输出：' + r.status + r.stdout + r.stderr);
  return fs.existsSync(STATE) ? read() : null;
}
const tool = (n, i) => ({ tool_name: n, tool_input: i || {} });

(async () => {
  let s = send('A', 'UserPromptSubmit'); const a0 = s.turnStart; pause(1200);
  s = send('B', 'UserPromptSubmit'); const b0 = s.turnStart;
  ok(b0 - a0 > 1000, 'B 有自己的开始时间');
  s = send('A', 'PreToolUse', tool('Read', { file_path: 'x/a.js' }));
  ok(s.turnStart === a0 && s.status === 'reading', '切回 A 时用 A 的开始时间，不被 B 覆盖');
  s = send('C', 'SessionStart'); ok(s.status === 'reading', '别的会话启动不打断正在忙的');
  s = send('B', 'SessionEnd'); ok(s.status === 'reading', '别的会话关闭不打断正在忙的');
  s = send('A', 'Stop'); ok(s.status === 'done', 'Stop → done');
  s = send('A', 'StopFailure', { error: 'rate_limit' }); ok(s.status === 'interrupted' && /额度/.test(s.bubble), '额度用完 → ' + s.bubble);
  s = send('A', 'SessionEnd'); ok(s.status === 'idle', '自己关闭 → idle');
  send('D', 'PreToolUse', tool('Bash')); send('D', 'PostToolUseFailure', tool('Bash'));
  s = send('D', 'PostToolUseFailure', tool('Bash')); ok(s.status === 'struggling', '连错两次 → struggling');
  send('', '', {}, ''); send('', '', {}, 'not json'); send('../../x', 'Stop');
  ok(!fs.existsSync(path.join(DIR, '..', 'x.json')), '坏输入 / 怪会话名安全');

  // 一边有人不停地读，一边 40 个事件：最后一个必须写进去，不留 .tmp
  const reader = spawn(process.execPath, ['-e', 'const fs=require("fs");for(;;){try{fs.readFileSync(process.argv[1])}catch(e){}}', STATE]);
  let lost = 0;
  for (let i = 0; i < 40; i++) { s = send('E', 'PreToolUse', tool('Read', { file_path: 'f' + i })); if (!s.bubble.endsWith('f' + i)) lost++; }
  reader.kill();
  ok(lost === 0, '边读边写 40 次，丢失 ' + lost);
  ok(!fs.readdirSync(DIR).some((n) => n.endsWith('.tmp')), '没有残留 .tmp');
  fs.rmSync(DIR, { recursive: true, force: true });
  console.log(bad ? 'FAILED ' + bad : 'ALL PASS'); process.exit(bad ? 1 : 0);
})();
