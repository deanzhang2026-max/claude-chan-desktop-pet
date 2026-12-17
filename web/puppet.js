// ============================================================
//  分层人偶模式 —— 画师手绘分层稿 + WebGL 网格变形（自己写的，不依赖 Cubism）
//
//  素材：puppet/claude/atlas.webp + model.json，由 tools/本地生图/make_puppet.py 从画师 PSD 导出。
//  图层靠“组名 / 图层名”识别；画师更新 PSD 后重跑导出即可。
//
//  变形 = 一组对整张画布连续的“场”，所有图层用同一套，所以部件之间不会裂开：
//    身体场   呼吸、整体起伏、左右倾 —— 越往上越强，桌面高度为 0（手因此留在书上）
//    头部场   歪头 / 转头 / 低头 —— 头上为 1，沿长发往下渐弱到 0
//    发束     每束一个带阻尼的弹簧，跟着头走、慢半拍，发梢最明显
//    手臂     小臂绕肘、手绕腕转（画师在关节处留了重叠）
//
//  对外接口和 rig-driver.js 一样：PetPuppet.mount(cfg, container) -> { setFace, setStatus, talk }
//  配置（model-config.js 的 puppet 字段）：
//    dir      素材目录
//    layout   { widthFrac, anchorX }  画布宽占窗口宽的比例、画布哪个 x 对准窗口中线
//    motions  状态 -> MOTIONS 的名字
//    faces    表情名 -> { eL,eR 眼开 0~1, mo 嘴开, mf 嘴角, br 眉, ax/ay/az 头, ex/ey 视线,
//                        fx:'heart'|'spiral'|'star', blush 0~1 }
// ============================================================
(function () {
  'use strict';

  // ---- 骨骼（画布坐标，量自 PSD）---------------------------------------
  var NECK = [1110, 610];                     // 歪头的轴心
  var AHOGE = [940, 72];                      // 呆毛根部
  // 每套右手动作：elbow 肘、wrist 腕；fore 小臂（只绕肘）、hand 手（绕肘再绕腕）
  var ARMS = {
    read:  { group: '动作1_看书_右手',  elbow: [1010, 1262], wrist: [738, 1272], fore: [1], hand: [2] },
    think: { group: '动作2_思考_右手',  elbow: [690, 1215],  wrist: [815, 850],  fore: [], hand: [1] },
    write: { group: '动作3_写书_右手',  elbow: [945, 1232],  wrist: [662, 1242], fore: [1], hand: [2, 3, 4] },
    flip:  { group: '动作4_翻书_右手',  elbow: [1045, 1226], wrist: [768, 1232], fore: [2], hand: [0, 4], page: 3 },
    hold:  { group: '动作5_捧书_右手',  elbow: [985, 1205],  wrist: [650, 1215], fore: [], hand: [1, 3], book: 2 }
  };
  var LEFT = {
    rest: { group: '动作1~动作4通用_看书_左手', elbow: [1215, 1500], wrist: [850, 1585], fore: [0], hand: [1] },
    hold: { group: '动作5_捧书_左手',           elbow: [1180, 1500], wrist: [765, 1500], fore: [], hand: [0] }
  };
  var PAGE_HINGE = 1432;                      // 翻页那张纸的装订边（y）

  // ---- 发束 / 会晃的布：y0 起点, len 长度, amp 风幅, k 弹性, c 阻尼, lag 甩动量 ----
  var STRANDS = {
    '图层7':        { y0: 520, len: 1100, amp: 5,  k: 26, c: 6.5, lag: 0.7 },
    '鬓发_画面左':   { y0: 420, len: 480,  amp: 5,  k: 42, c: 6,   lag: 1.0 },
    '鬓发2_画面右':  { y0: 420, len: 800,  amp: 7,  k: 30, c: 6,   lag: 0.9 },
    '鬓发_画面右':   { y0: 380, len: 760,  amp: 6,  k: 34, c: 6,   lag: 0.9 },
    '刘海_画面左':   { y0: 260, len: 320,  amp: 2.5, k: 60, c: 8,  lag: 0.6 },
    '刘海_画面右':   { y0: 200, len: 200,  amp: 1.2, k: 70, c: 9,  lag: 0.4 },
    '刘海_中':       { y0: 240, len: 230,  amp: 2,  k: 64, c: 8,   lag: 0.5 },
    '白色发褶':      { y0: 330, len: 210,  amp: 3,  k: 50, c: 6,   lag: 0.7 },
    '胸前黑褶':      { y0: 760, len: 290,  amp: 2,  k: 50, c: 7,   lag: 0.5 }
  };
  // 头部各层的前后深度（转头时的视差，1 = 脸）；没写的 1
  var DEPTH = { '图层7': 0.45, '鬓发_画面左': 0.8, '耳朵': 0.75, '脖子': 0.5, '眉毛': 1.1,
                '刘海_画面左': 1.2, '刘海_画面右': 1.25, '刘海_中': 1.3, '呆毛': 1.1,
                '鬓发_画面右': 1.1, '鬓发2_画面右': 0.95, '花朵': 1.05, '白色发褶': 0.95 };

  // ---- 表情 / 动作 -----------------------------------------------------
  var NEUTRAL = { ax: 0, ay: 0, az: 0, eL: 1, eR: 1, mo: 0, ex: 0, ey: 0, br: 0, mf: 0 };
  // 嘴只有 4 张图：mo > .55 大张，> .18 小张，否则 mf > .35 微笑，再否则抿嘴
  var VOWELS = [{ mo: 0.95 }, { mo: 0.35 }, { mo: 0.3 }, { mo: 0.4 }, { mo: 0.8 }];
  // 能动的量：表情那些，加上 bob 起伏(画布 px，负 = 上) lean 左右倾(画布 px，正 = 往右)
  //   e 右肘角度(正 = 手抬起)  w 右腕角度  tx/ty 右手平移  le/lw 左肘 / 左腕  pg 翻页 0~1  bk 捧书抬高
  var KEYS = ['ax', 'ay', 'az', 'eL', 'eR', 'mo', 'ex', 'ey', 'br', 'mf',
              'bob', 'lean', 'e', 'w', 'tx', 'ty', 'le', 'lw', 'pg', 'bk'];
  // 动作 = 关键帧 [[秒, {量: 偏移}], …]，从 0 开始；pose = 做这个动作时换成哪套手臂
  var G = {
    lookAround: { f: [[0.6, { ax: -0.5, ex: -0.8 }], [1.2, { ax: -0.5, ex: -0.8 }], [2.0, { ax: 0.5, ex: 0.7 }], [2.6, { ax: 0.5, ex: 0.7 }], [3.3, {}]] },
    glance:     { f: [[0.35, { ex: 0.6, ey: -0.5, ay: -0.2, br: 0.2 }], [1.8, { ex: 0.6, ey: -0.5, ay: -0.2, br: 0.2, mf: 0.5 }], [2.3, {}]] },
    smile:      { f: [[0.4, { mf: 0.7, br: 0.3, az: 0.25 }], [2.0, { mf: 0.7, br: 0.3, az: 0.25 }], [2.6, {}]] },
    hum:        { f: [[0.4, { az: 0.35, mf: 0.6, lean: 6 }], [0.9, { az: -0.3, mf: 0.6, lean: -6 }], [1.4, { az: 0.35, mf: 0.6, lean: 6 }], [1.9, { az: -0.3, mf: 0.6, lean: -6 }], [2.5, {}]] },
    nod:        { f: [[0.25, { ay: 0.7 }], [0.5, { ay: 0 }], [0.75, { ay: 0.6 }], [1.1, {}]] },
    yawn:       { f: [[0.5, { mo: 0.8, eL: -1, eR: -1, az: 0.3, ay: -0.3, bob: -6, br: 0.5 }], [1.7, { mo: 0.9, eL: -1, eR: -1, az: 0.3, ay: -0.3, bob: -8, br: 0.5 }], [2.4, {}]] },
    stretch:    { f: [[0.7, { bob: -14, eL: -1, eR: -1, br: 0.4, az: -0.4, lean: 10, e: 5, w: 6 }], [1.6, { bob: -14, eL: -1, eR: -1, br: 0.4, az: -0.4, lean: 10, e: 5, w: 6 }], [2.4, {}]] },
    tapHand:    { f: [[0.12, { w: 7 }], [0.24, { w: 0 }], [0.4, { w: 7 }], [0.52, { w: 0 }], [0.68, { w: 7 }], [0.8, { w: 0 }], [1.2, {}]] },
    traceLine:  { f: [[0.5, { w: 3, e: 1.5, ex: -0.6, ey: 0.5 }], [2.0, { tx: 34, w: -2, ex: 0.4, ey: 0.5 }], [2.3, { tx: 0, w: 4, e: 2, ex: -0.6, ey: 0.6 }], [3.8, { tx: 34, ty: 8, w: -2, ex: 0.4, ey: 0.6 }], [4.4, {}]] },
    readLines:  { f: [[0.3, { ex: -0.6, ey: 0.4 }], [1.4, { ex: 0.4, ey: 0.4 }], [1.6, { ex: -0.6, ey: 0.5 }], [2.7, { ex: 0.4, ey: 0.5 }], [2.9, { ex: -0.6, ey: 0.6 }], [4.0, { ex: 0.4, ey: 0.6 }], [4.4, {}]] },
    // 翻一页：捏住纸角 → 抬起 → 翻过去（pg 到 1 时纸已落到另一边），手收回
    flipPage:   { pose: 'flip', f: [[0.7, { ey: 0.5, pg: 0 }], [1.2, { ey: 0.5, pg: 0.16, e: 3, w: 4, ax: -0.15 }], [1.9, { ey: 0.6, pg: 1, e: 5, w: -4, ty: 14, ax: 0.15 }], [2.2, { ey: 0.6, pg: 1, e: 2 }]] },
    // 把书捧起来读一会儿
    holdBook:   { pose: 'hold', f: [[0.6, { bk: 10, ay: 0.2 }], [1.0, { bk: 0, ex: -0.5, ey: 0.3 }], [2.4, { ex: 0.3, ey: 0.3 }], [2.6, { ex: -0.5, ey: 0.4 }], [4.0, { ex: 0.3, ey: 0.4, bk: 5 }], [4.2, { ex: -0.5, ey: 0.5 }], [5.6, { ex: 0.3, ey: 0.5 }], [6.6, { ex: 0.5, ey: -0.4, mf: 0.5 }], [7.4, { bk: -4 }]] },
    // 写字（笔尖的抖动另外叠加，见 armTick）
    lookUpThink:{ f: [[0.5, { ey: -0.8, ex: 0.5, br: 0.4, ay: -0.5, w: 8, e: 3 }], [2.0, { ey: -0.8, ex: 0.5, br: 0.4, ay: -0.5, w: 8, e: 3 }], [2.5, {}]] },
    dipPause:   { f: [[0.4, { e: 5, w: 5, ey: 0.2 }], [0.9, { e: 5, w: 5, ey: 0.2, az: 0.2 }], [1.3, {}]] },
    // 思考
    ponderUp:   { f: [[0.6, { ey: -0.9, ex: 0.6, ay: -0.5, az: 0.35, br: 0.5, e: -1 }], [2.6, { ey: -0.9, ex: 0.6, ay: -0.5, az: 0.35, br: 0.5, e: -1 }], [3.2, {}]] },
    hmm:        { f: [[0.5, { br: -0.6, az: -0.35, eL: -0.5, eR: -0.5, e: 1.5 }], [2.0, { br: -0.6, az: -0.35, eL: -0.5, eR: -0.5, e: 1.5 }], [2.5, {}]] },
    chinTap:    { f: [[0.2, { w: 5 }], [0.4, { w: 0 }], [0.6, { w: 5 }], [0.8, { w: 0 }], [1.0, { w: 5 }], [1.2, { w: 0 }], [1.5, {}]] },
    aha:        { f: [[0.15, { br: 0.9, bob: -14, mo: 0.4, ey: -0.3, e: -4, w: -6 }], [1.0, { br: 0.8, mf: 0.7, e: -3, w: -4 }], [1.5, {}]] },
    // 其他
    sigh:       { f: [[0.6, { eL: -0.6, eR: -0.6, mo: 0.35, bob: 7, ay: 0.4 }], [1.6, { eL: -0.6, eR: -0.6, mo: 0.25, bob: 9, ay: 0.5 }], [2.3, {}]] },
    dozeNod:    { f: [[1.4, { ay: 0.9, bob: 8, az: -0.3 }], [1.7, { ay: 0.1 }], [2.0, {}]] },
    hop:        { f: [[0.22, { bob: -26, e: 10, w: 10, le: 4, az: 0.3 }], [0.45, { bob: 5 }], [0.65, { bob: -12, e: 5, w: 5, az: -0.2 }], [0.9, {}]] },
    jolt:       { f: [[0.15, { bob: -12, br: 0.6 }], [0.5, {}]] },
    shake:      { f: [[0.2, { ax: -0.6 }], [0.45, { ax: 0.6 }], [0.7, { ax: -0.5 }], [0.95, { ax: 0.3 }], [1.2, {}]] }
  };
  // 状态的动作：pose 平时用哪套手臂，hold 一直保持的偏移，enter 切进来先做一次，pool 每隔 every 秒随机一个
  var MOTIONS = {
    calm:   { pose: 'read', pool: ['lookAround', 'glance', 'smile', 'hum', 'holdBook', 'stretch', 'yawn', 'traceLine'], every: [3, 7] },
    read:   { pose: 'read', hold: { ey: 0.35, ay: 0.15 }, enter: 'readLines', pool: ['flipPage', 'readLines', 'holdBook', 'traceLine', 'nod', 'flipPage'], every: [1.2, 3] },
    write:  { pose: 'write', hold: { ey: 0.5, ay: 0.25 }, pool: ['lookUpThink', 'dipPause', 'nod', 'smile'], every: [3, 6] },
    ponder: { pose: 'think', hold: { az: 0.15 }, pool: ['ponderUp', 'hmm', 'chinTap', 'aha', 'lookAround'], every: [1.5, 4] },
    ask:    { pose: 'read', hold: { ex: 0.4, ey: -0.3 }, enter: 'glance', pool: ['glance', 'tapHand', 'smile', 'nod'], every: [2, 5] },
    busy:   { pose: 'read', hold: { ey: 0.2 }, enter: 'jolt', pool: ['tapHand', 'nod', 'tapHand', 'traceLine', 'glance'], every: [1.5, 4] },
    search: { pose: 'read', hold: { ey: 0.2 }, enter: 'flipPage', pool: ['flipPage', 'traceLine', 'flipPage', 'lookAround'], every: [0.8, 2] },
    cheer:  { pose: 'read', enter: 'hop', pool: ['smile', 'hum', 'hop', 'glance'], every: [2, 5] },
    slump:  { pose: 'read', hold: { bob: 8, ay: 0.3 }, enter: 'shake', pool: ['sigh', 'shake', 'sigh'], every: [3, 6] },
    stuck:  { pose: 'think', hold: { bob: 5, ay: 0.2 }, pool: ['hmm', 'sigh', 'chinTap', 'ponderUp'], every: [2, 5] },
    doze:   { pose: 'read', hold: { bob: 8, ay: 0.4, az: -0.15 }, pool: ['dozeNod', 'dozeNod', 'yawn'], every: [2, 5] },
    wave:   { pose: 'read', enter: 'hum', pool: ['glance', 'smile', 'hum', 'tapHand'], every: [2, 5] }
  };

  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function sstep(a, b, x) { var t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }
  function sample(frames, t) {
    var pt = 0, pv = {};
    for (var i = 0; i < frames.length; i++) {
      var ft = frames[i][0], fv = frames[i][1];
      if (t <= ft) {
        var k = sstep(pt, ft, t), out = {};
        KEYS.forEach(function (n) { out[n] = (pv[n] || 0) + ((fv[n] || 0) - (pv[n] || 0)) * k; });
        return out;
      }
      pt = ft; pv = fv;
    }
    return null;
  }
  function rand(r) { return r[0] + Math.random() * (r[1] - r[0]); }

  // ---- WebGL -----------------------------------------------------------
  var VS = 'attribute vec2 p;attribute vec2 m;attribute vec2 t;uniform vec2 S;uniform vec2 A;varying vec2 vt;varying vec2 vm;' +
    'void main(){vt=t/A;vm=m;vec2 q=p/S*2.0-1.0;gl_Position=vec4(q.x,-q.y,0.0,1.0);}';
  // 眼珠按眼白裁切：vm = 眼珠（含视线偏移）落在画布哪里，M = 眼白的画布框，MU = 它在图集的左上角
  var FS = 'precision highp float;varying vec2 vt;varying vec2 vm;uniform sampler2D T;uniform float a;uniform vec4 M;uniform vec2 MU;uniform vec2 A;' +
    'void main(){vec4 c=texture2D(T,vt)*a;if(M.z>0.0){vec2 d=vm-M.xy;float k=0.0;' +
    'if(d.x>0.0&&d.y>0.0&&d.x<M.z&&d.y<M.w)k=texture2D(T,(d+MU)/A).a;c*=k;}gl_FragColor=c;}';

  function mount(cfg, container) {
    return fetch(cfg.dir + 'model.json', { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('model.json ' + r.status);
      return r.json();
    }).then(function (model) {
      return new Promise(function (ok, bad) {
        var img = new Image();
        img.onload = function () { ok([model, img]); };
        img.onerror = function () { bad(new Error('图集加载失败')); };
        img.src = cfg.dir + 'atlas.webp';
      });
    }).then(function (a) { return start(cfg, container, a[0], a[1]); });
  }

  function start(cfg, container, model, img) {
    var CW = model.size[0], CH = model.size[1];
    var cv = document.createElement('canvas');
    cv.id = 'puppet';
    cv.style.cssText = 'position:absolute;bottom:0;pointer-events:none;';
    container.insertBefore(cv, container.firstChild);
    var gl = cv.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: true });
    if (!gl) { cv.remove(); throw new Error('没有 WebGL2'); }

    function sh(type, src) {
      var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    }
    var pr, U, dynBuf, uvBuf, ixBuf;

    // ---- 图层 → 网格 ----
    var byGroup = {};
    var layers = model.layers.map(function (L) {
      var g = L.group.split('/');
      byGroup[L.group] = byGroup[L.group] || [];
      var o = { L: L, name: L.name, top: g[0], sub: g[1] || '', idx: byGroup[L.group].length, alpha: 1 };
      byGroup[L.group].push(o);
      return o;
    });
    var nv = 0, ni = 0;
    layers.forEach(function (o) {
      var L = o.L, small = o.top === '表情' ? 14 : 36;
      o.nx = Math.max(1, Math.ceil(L.w / small)); o.ny = Math.max(1, Math.ceil(L.h / small));
      o.v0 = nv; o.i0 = ni; o.nv = (o.nx + 1) * (o.ny + 1); o.ni = o.nx * o.ny * 6;
      nv += o.nv; ni += o.ni;
    });
    var rest = new Float32Array(nv * 2), uv = new Float32Array(nv * 2), dyn = new Float32Array(nv * 4), ix = new Uint32Array(ni);
    layers.forEach(function (o) {
      var L = o.L, v = o.v0, i = o.i0;
      for (var y = 0; y <= o.ny; y++) for (var x = 0; x <= o.nx; x++, v++) {
        var fx = L.w * x / o.nx, fy = L.h * y / o.ny;
        rest[v * 2] = L.x + fx; rest[v * 2 + 1] = L.y + fy;
        uv[v * 2] = L.u + fx; uv[v * 2 + 1] = L.v + fy;
      }
      for (y = 0; y < o.ny; y++) for (x = 0; x < o.nx; x++) {
        var a = o.v0 + y * (o.nx + 1) + x, b = a + 1, c = a + o.nx + 1, d = c + 1;
        ix[i++] = a; ix[i++] = b; ix[i++] = c; ix[i++] = b; ix[i++] = d; ix[i++] = c;
      }
    });

    // ---- 每层属于哪种部件 ----
    var HEAD_TOPS = { '表情': 1, '前发': 1, '头饰': 1 };
    var whites = {};                                        // '睁眼_右' -> 眼白图层
    layers.forEach(function (o) {
      var n = o.name;
      o.head = HEAD_TOPS[o.top] || n === '脸' || n === '脖子' || n === '图层7' || n === '鬓发_画面左';
      o.depth = DEPTH[n] || 1;
      o.strand = STRANDS[n] ? n : null;
      o.side = /_右$/.test(n) ? 'R' : /_左$/.test(n) ? 'L' : '';
      if (o.sub === '睁眼' || o.sub === '眯眼' || o.sub === '闭眼') o.eye = o.sub;
      if (/^眼里/.test(n)) o.fx = n.indexOf('爱心') > 0 ? 'heart' : n.indexOf('晕圈') > 0 ? 'spiral' : 'star';
      if (/眼白/.test(n)) whites[o.eye + o.side] = o;
      o.iris = /眼珠|高光/.test(n) || !!o.fx;
      o.lid = o.eye === '睁眼' && /眼皮|上眼睑/.test(n);      // 眯眼那套画师已经画好了，不再压
      if (o.sub === '嘴') o.mouth = /大/.test(n) ? 'big' : /小/.test(n) ? 'small' : n;
      Object.keys(ARMS).forEach(function (p) { if (ARMS[p].group === o.top) setArm(o, ARMS[p], 'R', p); });
      Object.keys(LEFT).forEach(function (p) { if (LEFT[p].group === o.top) setArm(o, LEFT[p], 'L', p); });
      o.desk = n === '桌子' || /^书（/.test(n);
      o.tableBook = /^书（/.test(n);
    });
    function setArm(o, A, side, pose) {
      o.arm = A; o.armSide = side; o.pose = pose;
      o.bone = A.hand.indexOf(o.idx) >= 0 ? 2 : A.fore.indexOf(o.idx) >= 0 ? 1 : 0;
      o.page = A.page === o.idx; o.book = A.book === o.idx;
    }

    function initGL() {
      pr = gl.createProgram();
      gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS));
      gl.linkProgram(pr); gl.useProgram(pr);
      U = {}; ['S', 'A', 'T', 'a', 'M', 'MU'].forEach(function (n) { U[n] = gl.getUniformLocation(pr, n); });
      var tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 3);      // 再小就会和图集里的邻居串色
      gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MAX_LOD, 3);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      var lp = gl.getAttribLocation(pr, 'p'), lm = gl.getAttribLocation(pr, 'm'), lt = gl.getAttribLocation(pr, 't');
      uvBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf); gl.bufferData(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(lt); gl.vertexAttribPointer(lt, 2, gl.FLOAT, false, 0, 0);
      ixBuf = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ixBuf); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ix, gl.STATIC_DRAW);
      dynBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, dynBuf); gl.bufferData(gl.ARRAY_BUFFER, dyn, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(lp); gl.vertexAttribPointer(lp, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(lm); gl.vertexAttribPointer(lm, 2, gl.FLOAT, false, 16, 8);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.clearColor(0, 0, 0, 0);
      gl.uniform2f(U.S, CW, CH); gl.uniform2f(U.A, model.atlas[0], model.atlas[1]); gl.uniform1i(U.T, 0);
    }
    initGL();
    var lost = false;
    cv.addEventListener('webglcontextlost', function (e) { e.preventDefault(); lost = true; });
    cv.addEventListener('webglcontextrestored', function () { initGL(); lost = false; });

    function layout() {
      var lay = cfg.layout || {}, W = window.innerWidth;
      var w = W * (lay.widthFrac || 1), h = w * CH / CW, dpr = Math.min(window.devicePixelRatio || 1, 3);
      cv.style.width = w + 'px'; cv.style.height = h + 'px';
      cv.style.left = (W / 2 - w * (lay.anchorX === undefined ? 0.5 : lay.anchorX)) + 'px';
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      gl.viewport(0, 0, cv.width, cv.height);
    }
    layout();
    window.addEventListener('resize', layout);

    // ---- 状态 ----
    var target = Object.assign({}, NEUTRAL), faceName = null, fx = null, blushTo = 0, blush = 0;
    var cur = {}; KEYS.forEach(function (k) { cur[k] = NEUTRAL[k] || 0; });
    var motion = MOTIONS.calm, playing = null, lastG = null, nextG = performance.now() + 2500;
    var blinkUntil = 0, nextBlink = performance.now() + 2500, talkUntil = 0, nextSyl = 0, syl = 0;
    var pose = 'read', poseFrom = null, poseT = 1;          // 手臂切换：poseT 0→1
    var springs = {}; Object.keys(STRANDS).forEach(function (n, i) { springs[n] = { s: 0, v: 0, ph: i * 1.7 }; });
    var ah = { s: 0, v: 0 };
    var t0 = performance.now(), last = t0, pgHide = false;

    function setFace(name) {
      faceName = name || null;
      var f = (name && cfg.faces && cfg.faces[name]) || {};
      target = Object.assign({}, NEUTRAL); Object.keys(NEUTRAL).forEach(function (k) { if (f[k] !== undefined) target[k] = f[k]; });
      fx = f.fx || null; blushTo = f.blush || 0;
    }
    function play(n) { if (G[n]) { playing = { g: G[n], at: performance.now() }; lastG = n; } }
    function setStatus(st) {
      var m = MOTIONS[(cfg.motions && cfg.motions[st]) || 'calm'] || MOTIONS.calm;
      if (m === motion) return;
      motion = m; playing = null;
      if (m.enter) play(m.enter);
      nextG = performance.now() + rand(m.every) * 600;
    }
    function talk() { talkUntil = performance.now() + 900 + Math.random() * 600; }

    function update(now, dt) {
      var t = (now - t0) / 1000, want = {}, act = null;
      if (playing) {
        act = sample(playing.g.f, (now - playing.at) / 1000);
        if (!act) { playing = null; nextG = now + rand(motion.every) * 1000; }
      } else if (now > nextG && !manual) {
        var pool = motion.pool.filter(function (g) { return g !== lastG; });
        play(pool[Math.floor(Math.random() * pool.length)]);
      }
      KEYS.forEach(function (k) { want[k] = (target[k] || 0) + ((motion.hold && motion.hold[k]) || 0) + (act ? act[k] : 0); });

      // 底噪：很轻的摆头和倾身
      want.ax += Math.sin(t * 0.47) * 0.10 + Math.sin(t * 1.01) * 0.04;
      want.ay += Math.sin(t * 0.39 + 1.3) * 0.08;
      want.az += Math.sin(t * 0.31 + 0.7) * 0.10;
      want.lean += Math.sin(t * 0.36 + 2) * 3;

      // 眨眼
      if (target.eL > 0.6 && now > nextBlink) {
        blinkUntil = now + 130;
        nextBlink = now + (Math.random() < 0.18 ? 330 : 2400 + Math.random() * 3600);
      }
      if (now < blinkUntil) want.eL = want.eR = 0;
      // 说话
      if (now < talkUntil && target.mo < 0.2) {
        if (now > nextSyl) { syl = Math.random() < 0.28 ? 0 : VOWELS[Math.floor(Math.random() * VOWELS.length)].mo; nextSyl = now + 100 + Math.random() * 90; }
        want.mo = syl;
      }
      // 翻页动作结束后手还在淡出：纸保持翻过去的样子，别弹回来
      if (!(playing && playing.g.pose === 'flip') && (pose === 'flip' || (poseFrom === 'flip' && poseT < 1))) want.pg = cur.pg;
      KEYS.forEach(function (k) {
        // pg（翻页）、写字的手直接跟关键帧；眼和嘴快；头和身体慢
        var r = k === 'pg' ? 1 : (k === 'eL' || k === 'eR' || k === 'mo') ? 26 : (k === 'e' || k === 'w' || k === 'tx' || k === 'ty' || k === 'bob' || k === 'ex' || k === 'ey') ? 14 : 6;
        cur[k] += (want[k] - cur[k]) * (r === 1 ? 1 : 1 - Math.exp(-r * dt));
      });
      blush += (blushTo - blush) * (1 - Math.exp(-5 * dt));

      // 手臂姿势
      var wp = manualPose || (playing && playing.g.pose) || motion.pose;
      if (wp !== pose && poseT >= 1) { poseFrom = pose; pose = wp; poseT = 0; }
      if (poseT < 1) poseT = Math.min(1, poseT + dt / 0.32);

      // 头部位移（给弹簧当驱动）
      var hx = headX();
      Object.keys(springs).forEach(function (n) {
        var q = springs[n], S = STRANDS[n];
        for (var i = 0; i < 2; i++) { q.v += (S.k * (hx - q.s) - S.c * q.v) * dt / 2; q.s += q.v * dt / 2; }
        q.off = (q.s - hx) * S.lag + S.amp * (Math.sin(t * 0.9 + q.ph) * 0.7 + Math.sin(t * 1.63 + q.ph * 2.1) * 0.3);
      });
      // 呆毛：角度弹簧，带阻尼地追头的动作
      var at = -hx * 0.10 + cur.bob * 0.12 + Math.sin(t * 1.1) * 1.2;
      for (var i = 0; i < 2; i++) { ah.v += (70 * (at - ah.s) - 7 * ah.v) * dt / 2; ah.s += ah.v * dt / 2; }
    }
    // 头顶附近的水平位移：转头 + 歪头 + 倾身
    function headX() { return cur.ax * 15 + cur.az * 4.2 * Math.PI / 180 * 420 + cur.lean; }

    function rot(x, y, c, cs, sn, out) { var dx = x - c[0], dy = y - c[1]; out[0] = c[0] + dx * cs - dy * sn; out[1] = c[1] + dx * sn + dy * cs; }

    // ---- 变形 ----
    var P = [0, 0];
    function deform(t) {
      var br = Math.sin(t * 1.55), D = Math.PI / 180;
      var az = cur.az * 4.2 * D, caz = Math.cos(az) - 1, saz = Math.sin(az);
      var wr = pose === 'write' || poseFrom === 'write';
      // 写字：笔尖沿行走 + 小幅抖动；抬笔（dipPause / lookUpThink 的 e）时停
      var writing = wr ? 1 - sstep(1, 3, Math.abs(cur.e)) : 0;
      var lineP = (t % 3.4) / 3.4, sweep = lineP < 0.86 ? lineP / 0.86 : 1 - (lineP - 0.86) / 0.14;
      layers.forEach(function (o) {
        if (o.alpha <= 0) return;
        var A = o.arm, q = o.strand && springs[o.strand], S = o.strand && STRANDS[o.strand], isR = o.armSide === 'R';
        var ea = 0, wa = 0, tx = 0, ty = 0;
        if (A) {
          ea = isR ? cur.e : cur.le; wa = isR ? cur.w : cur.lw;
          if (isR) { tx = cur.tx; ty = cur.ty; }
          if (o.pose === 'think') { ea += Math.sin(t * 0.8) * 0.5; }
          if (isR && o.pose === 'write') {
            tx += (sweep - 0.3) * 46 * writing;
            wa += (Math.sin(t * 17) * 1.6 + Math.sin(t * 11.3) * 1.1) * writing;
            ty += Math.sin(t * 14) * 2 * writing;
            if (lineP > 0.86) ea += Math.sin((lineP - 0.86) / 0.14 * Math.PI) * 1.5 * writing;
          }
          if (o.pose === 'hold') { ty += -cur.bk + br * -2; }
          // 换姿势时新手臂从低一点的位置抬上来，旧的落下去
          if (isR && poseT < 1) ea += (o.pose === pose ? -(1 - poseT) : -poseT) * (o.pose === 'think' ? 5 : 3);
        }
        var ce = Math.cos(ea * D), se = Math.sin(ea * D), cw = Math.cos(wa * D), sw = Math.sin(wa * D);
        var gx = 0, gy = 0;
        if (o.iris) { var es = o.side === 'L' ? 0.65 : 1; gx = cur.ex * 8 * es; gy = cur.ey * (o.eye === '眯眼' ? 1.5 : 4.5) * es; }
        for (var v = o.v0, e = o.v0 + o.nv; v < e; v++) {
          var x0 = rest[v * 2], y0 = rest[v * 2 + 1], x = x0, y = y0;
          if (o.desk) { put(v, x, y, 0, 0); continue; }

          // 1. 部件自己的动作
          if (o.iris) { x += gx; y += gy; }
          var mx = x, my = y;                                   // 眼白裁切用的坐标（头部变形之前）
          if (o.lid) y += (1 - clamp(o.side === 'L' ? cur.eL : cur.eR, 0.6, 1)) * 14;
          if (o.name === '眉毛') y -= cur.br * 7;
          if (o.name === '呆毛') {
            var ad = Math.sqrt((x - AHOGE[0]) * (x - AHOGE[0]) + (y - AHOGE[1]) * (y - AHOGE[1]));
            var aa = ah.s * D * sstep(0, 300, ad); rot(x, y, AHOGE, Math.cos(aa), Math.sin(aa), P); x = P[0]; y = P[1];
          }
          if (A && o.bone) {
            if (o.bone === 2) { rot(x, y, A.wrist, cw, sw, P); x = P[0]; y = P[1]; }
            rot(x, y, A.elbow, ce, se, P); x = P[0]; y = P[1];
            // 手的平移从肘到腕逐渐加权，小臂跟着伸缩
            var dx = A.wrist[0] - A.elbow[0], dy = A.wrist[1] - A.elbow[1];
            var along = clamp(((x0 - A.elbow[0]) * dx + (y0 - A.elbow[1]) * dy) / (dx * dx + dy * dy), 0, 1);
            x += tx * along; y += ty * along;
          }
          if (o.book) { y += ty; x += tx; }
          if (o.page) {
            // 翻页：绕装订边把高度从 1 压到 -0.7（翻到下面那页），纸中间鼓起来一点
            var ph = cur.pg * Math.PI * 0.94, kk = Math.cos(ph), up = PAGE_HINGE - y0;
            var lift = Math.sin(ph), fy = up / 250;
            y = PAGE_HINGE - up * (kk > 0 ? kk : kk * 0.66) - lift * 120 * fy * fy;
            x = x0 + (1 - kk) * 30 * fy + lift * 18 * fy;
          }

          // 2. 发束
          if (q) { var f = clamp((y0 - S.y0) / S.len, 0, 1.15); x += q.off * f * f; }

          // 3. 头
          if (o.head) {
            var hw = o.name === '脖子' ? 1 - sstep(470, 700, y0) : 1 - sstep(430, 1080, y0);
            if (hw > 0) {
              var rx = x - NECK[0], ry = y - NECK[1];
              x += (rx * caz - ry * saz) * hw + cur.ax * 15 * o.depth * hw;
              y += (rx * saz + ry * caz) * hw + cur.ay * 9 * o.depth * hw;
            }
          }

          // 4. 身体：呼吸、起伏、倾斜（桌面高度以下为 0）
          var u = 1 - sstep(720, 1330, y0);
          y += (cur.bob - br * 3.2) * u;
          if (y0 < 1500) x += cur.lean * Math.pow((1500 - y0) / 1100, 1.4);
          var cx = (x0 - 950) / 260, cy = (y0 - 930) / 220, ch = Math.exp(-(cx * cx + cy * cy));   // 胸口起伏
          x -= br * 2.4 * ch; y -= br * 1.2 * ch;
          put(v, x, y, mx, my);
        }
      });
    }
    function put(v, x, y, mx, my) { v *= 4; dyn[v] = x; dyn[v + 1] = y; dyn[v + 2] = mx; dyn[v + 3] = my; }

    // ---- 哪些图层显示 ----
    function show() {
      function eyeOf(e) { return e > 0.68 ? '睁眼' : e > 0.22 ? '眯眼' : '闭眼'; }
      var eR = eyeOf(cur.eR), eL = eyeOf(cur.eL);
      var mouth = cur.mo > 0.55 ? 'big' : cur.mo > 0.18 ? 'small' : cur.mf > 0.35 ? '微笑' : '抿嘴';
      // 先淡入新的再淡出旧的，中途不会两边都半透明
      function poseA(p) { return p === pose ? Math.min(1, poseT * 2) : (p === poseFrom && poseT < 1) ? Math.min(1, 2 - poseT * 2) : 0; }
      var holdA = poseA('hold');
      layers.forEach(function (o) {
        var a = 1;
        if (o.eye) a = o.eye === (o.side === 'L' ? eL : eR) ? 1 : 0;
        else if (o.fx) a = o.fx === fx && (o.side === 'L' ? eL : eR) === '睁眼' ? 1 : 0;
        else if (o.mouth) a = o.mouth === mouth ? 1 : 0;
        else if (o.name === '脸红') a = blush;
        else if (o.armSide === 'R') a = poseA(o.pose);
        else if (o.armSide === 'L') a = o.pose === 'hold' ? holdA : holdA >= 1 ? 0 : poseT < 1 && (pose === 'hold' || poseFrom === 'hold') ? Math.min(1, pose === 'hold' ? 2 - poseT * 2 : poseT * 2) : 1;
        else if (o.tableBook) a = holdA >= 1 ? 0 : poseT < 1 && (pose === 'hold' || poseFrom === 'hold') ? Math.min(1, pose === 'hold' ? 2 - poseT * 2 : poseT * 2) : 1;
        if (o.page) a *= 1 - sstep(0.9, 1, cur.pg);
        o.alpha = a;
      });
      var fxOn = !!fx;
      layers.forEach(function (o) { if (fxOn && o.eye === '睁眼' && /高光/.test(o.name)) o.alpha = 0; });
    }

    function draw() {
      if (lost) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, dynBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, dyn);
      gl.clear(gl.COLOR_BUFFER_BIT);
      layers.forEach(function (o) {
        if (o.alpha <= 0.003) return;
        gl.uniform1f(U.a, o.alpha);
        var w = o.iris && whites[(o.eye || '睁眼') + o.side];
        if (w) { gl.uniform4f(U.M, w.L.x, w.L.y, w.L.w, w.L.h); gl.uniform2f(U.MU, w.L.u, w.L.v); }
        else gl.uniform4f(U.M, 0, 0, 0, 0);
        gl.drawElements(gl.TRIANGLES, o.ni, gl.UNSIGNED_INT, o.i0 * 4);
      });
    }

    var manual = false, manualPose = null, frozen = false;
    function step(now, dt) { update(now, dt); show(); deform((now - t0) / 1000); draw(); }
    // 定时器而不是 rAF：页面不在前台时 rAF 会停
    var timer = setInterval(function () {
      if (frozen) return;
      var now = performance.now(), dt = Math.min(0.1, (now - last) / 1000); last = now;
      step(now, dt);
    }, 1000 / 36);

    return {
      setFace: setFace, setStatus: setStatus, talk: talk, canvas: cv,
      get face() { return faceName; },
      // 调试：停掉自动动作 / 指定姿势 / 播动作 / 定格到某一组参数
      dbg: {
        G: G, MOTIONS: MOTIONS, cur: cur, play: play,
        manual: function (on) { manual = !!on; if (on) playing = null; },
        pose: function (p) { manualPose = p || null; },
        // 定格：直接给 cur 赋值再画一帧，供截图对比
        freeze: function (p, values, T) {
          frozen = true; pose = p; poseT = 1; poseFrom = null;
          KEYS.forEach(function (k) { cur[k] = NEUTRAL[k] || 0; }); Object.assign(cur, values || {});
          Object.keys(springs).forEach(function (n) { springs[n].off = (values && values.sway) || 0; }); ah.s = (values && values.ah) || 0;
          blush = blushTo; show(); deform(T || 0); draw();
        },
        snap: function (fn) { draw(); fn(cv); },          // 画一帧后立刻读（WebGL 画布过了这一刻就清空）
        cost: function (n) { var a = performance.now(); for (var i = 0; i < n; i++) step(performance.now(), 0.028); return (performance.now() - a) / n; },
        unfreeze: function () { frozen = false; last = performance.now(); },
        stop: function () { clearInterval(timer); }
      }
    };
  }

  window.PetPuppet = { mount: mount };
})();
