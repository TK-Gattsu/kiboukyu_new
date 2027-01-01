// ============================================================
// 配置表アプリ（病院薬剤部のホワイトボードの代わり）- Google Apps Script バックエンド
// ============================================================
// 勤務管理アプリ（希望休・勤務表・勤務変更）とは別のプロジェクトとして動かします。
// 出勤・休みと、ログインのID・パスワードは、勤務管理アプリのスプレッドシート「勤務管理データ」を【読むだけ】で使います。
// 配置・書き込み・札・付箋・設定は、このアプリ専用のスプレッドシート「配置表データ」に保存します。
//
// 【はじめて使うとき】勤務管理アプリと同じGoogleアカウントで行います
// 1. script.google.com で新規プロジェクトを作成（勤務管理アプリのプロジェクトには貼り付けない）
// 2. このファイルの内容を「コード.gs」に貼り付け
// 3. 「＋」→「HTML」で「index」という名前のファイルを作り、index.html の内容を貼り付け
// 4. Googleドライブで「勤務管理データ」を開き、そのURLを、すぐ下の KINMU_SHEET の引用符の中に貼って保存
// 5. 上の関数選択で「初期設定」を選んで実行（初回は権限の許可を求められます。
//    許可の画面にチェック欄が出たら、「すべて選択」にチェックを付けます）→ 実行ログに結果が出ます
// 6. 「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」
//    - 次のユーザーとして実行: 自分　／　アクセスできるユーザー: 全員
// 7. 表示されたURLを開き、勤務管理アプリと同じID・パスワードでログインする
//    （はじめは、システム管理者だけが開けます。「設定」で広げられます）
//
// あとでこのファイルを新しい内容に貼り替えるとき、KINMU_SHEET は空のままでかまいません（初期設定のときに覚えています）
// ============================================================
const KINMU_SHEET = '';

const KINMU_PROP = 'KINMU_SHEET_ID';    // 勤務管理データ（読むだけ）
const DB_PROP = 'HAICHI_DB_ID';         // 配置表データ（このアプリ専用）
const SESSION_SECONDS = 6 * 60 * 60;    // ログインの有効時間（操作するたびに延長。画面を開いている間は切れない）
const LOGIN_MAX_FAIL = 5;               // パスワードを続けて間違えられる回数
const LOGIN_LOCK_SECONDS = 15 * 60;     // 間違えすぎたときにログインできない時間
const HASH_ROUNDS = 500;                // 勤務管理アプリと同じにする（変えるとログインできない）
const DAY_CACHE_SECONDS = 120;          // 勤務表を読み直す間隔（この時間は前に読んだ内容を使う）
const USER_CACHE_SECONDS = 300;         // 権限・有効かどうかを読み直す間隔

// このアプリのシートの列（1行目が見出し）
const TABLES = {
  // 1日1行。text は {pos, memo, tags} のJSON。date が notes の行は、日をまたぐ付箋
  boards: ['date', 'text', 'updatedAt', 'by'],
  docs:   ['key', 'part', 'text', 'updatedAt'],   // 設定（キー board）
  log:    ['at', 'userId', 'userName', 'action', 'detail'],
};

const HOLIDAYS = {
  '2025-01-01':'元日','2025-01-13':'成人の日','2025-02-11':'建国記念の日','2025-02-23':'天皇誕生日','2025-02-24':'振替休日',
  '2025-03-20':'春分の日','2025-04-29':'昭和の日','2025-05-03':'憲法記念日','2025-05-04':'みどりの日','2025-05-05':'こどもの日','2025-05-06':'振替休日',
  '2025-07-21':'海の日','2025-08-11':'山の日','2025-09-15':'敬老の日','2025-09-22':'振替休日','2025-09-23':'秋分の日',
  '2025-10-13':'スポーツの日','2025-11-03':'文化の日','2025-11-23':'勤労感謝の日','2025-11-24':'振替休日',
  '2026-01-01':'元日','2026-01-12':'成人の日','2026-02-11':'建国記念の日','2026-02-23':'天皇誕生日','2026-03-20':'春分の日','2026-04-29':'昭和の日',
  '2026-05-03':'憲法記念日','2026-05-04':'みどりの日','2026-05-05':'こどもの日','2026-05-06':'振替休日','2026-07-20':'海の日','2026-08-11':'山の日',
  '2026-09-21':'敬老の日','2026-09-22':'国民の休日','2026-09-23':'秋分の日','2026-10-12':'スポーツの日','2026-11-03':'文化の日','2026-11-23':'勤労感謝の日',
  '2027-01-01':'元日','2027-01-11':'成人の日','2027-02-11':'建国記念の日','2027-02-23':'天皇誕生日','2027-03-21':'春分の日','2027-03-22':'振替休日','2027-04-29':'昭和の日',
  '2027-05-03':'憲法記念日','2027-05-04':'みどりの日','2027-05-05':'こどもの日','2027-07-19':'海の日','2027-08-11':'山の日','2027-09-20':'敬老の日',
  '2027-09-23':'秋分の日','2027-10-11':'スポーツの日','2027-11-03':'文化の日','2027-11-23':'勤労感謝の日',
};

// 場所の枠（area）は決まった7つ。その中の場所（病棟など）は、システム管理者が「配置表の設定」で足す・直す。
// central と disp を合わせて「セントラル」、team を「チーム医療」、peri を「周術期薬剤管理課」（はじめの場所の名前が見出しになる）として、画面で枠で囲む
const BOARD_AREAS = { left: '左の上の段', peri: '周術期薬剤管理課の枠', central: 'セントラル（薬事管理課の段）', disp: 'セントラル：調剤製剤課の中', top: '右の上の段', team: 'チーム医療', ward: '病棟課' };
// 勤務表から自動で決まる欄。x_none＝いつもの場所が決まっていない人、x_rest＝土日祝の休み
const BOARD_AUTO = { x_ake: '明け', x_iri: '入り', x_furi: '代休', x_yu: '有休等', x_out: '出張・研修など', x_etc: '産休・育休・その他', x_rest: '休み', x_none: '場所が決まっていない人' };
const BOARD_COLORS = ['white', 'yellow', 'yline', 'red', 'blue', 'green', 'orange'];
const BOARD_VIEW = { sysadmin: 'システム管理者だけ（準備中・試験用）', approver: '承認者・システム管理者だけ', all: 'ログインした人はだれでも' };
const BOARD_EDIT = { all: 'ログインした人はだれでも', approver: '承認者・システム管理者だけ' };
// 兼任の組み合わせが、名前の数字の階とは違う病棟（階の数字か、病棟の名前）
const BOARD_PAIR = { '7A': '3', NICU: '4A' };
// はじめの場所。内線番号はここに書かず、「配置表の設定」で入れる（このファイルは公開の場所にも置かれるため）
const BOARD_DEFAULT = {
  v: 5, viewBy: 'sysadmin', editBy: 'all', people: {},
  places: [['p1', '部長', 'left'], ['p6', '周術期薬剤管理課', 'peri'], ['p7', '支援センター', 'peri'], ['p9', '事務', 'left'],
    ['p2', '薬事管理課', 'central'], ['p8', '調剤室', 'disp'], ['p10', '注射管理室', 'disp'], ['p11', 'ミキシング', 'disp'],
    ['p4', '外来ケモ室', 'top'], ['p3', 'NST', 'team'], ['p5', '緩和', 'team'], ['p12', '感染', 'team']]
    .concat(['3A', '4A', '5A', '6A', '3B', '4B', '5B', '6B', '3C・D', '4C', '5C', '6C', '7A', '4D', '5D', '6D', 'NICU'].map((n, i) => ['w' + (i + 1), n, 'ward']))
    .map(a => ({ id: a[0], name: a[1], area: a[2], phone: '', floor: has_(BOARD_PAIR, a[1]) ? BOARD_PAIR[a[1]] : '' })),
  tags: ['NST午前', 'NST午後', 'ICT 10:00〜12:00', 'AST 14:00〜', 'APS 8:30〜10:00', 'ミキシング電話番'].map((t, i) => ({ id: 't' + (i + 1), text: t, wd: {}, place: i === 5 ? 'p11' : '' })),
};

// ------------------------------------------------------------
// 画面の配信
// ------------------------------------------------------------
function doGet() {
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('今日の配置表')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// ------------------------------------------------------------
// 初期設定（スクリプトエディタから実行。何度実行してもよい）
// ------------------------------------------------------------
// 名前が _ で終わらない関数は画面から呼べてしまうので、必ずはじめに editorOnly_() を呼ぶ
function editorOnly_() {
  const who = Session.getActiveUser().getEmail(), owner = Session.getEffectiveUser().getEmail();
  if (!who || who !== owner) throw new Error('この処理は、スクリプトエディタからだけ実行できます。');
}
function 初期設定() {
  // 許可の画面でチェックを付け忘れた項目があれば、ここで止まって、もう一度許可の画面が出る
  if (ScriptApp.requireAllScopes) ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL);
  editorOnly_();
  const props = PropertiesService.getScriptProperties();
  if (KINMU_SHEET) {
    const m = KINMU_SHEET.match(/\/d\/([A-Za-z0-9_-]+)/);
    const id = m ? m[1] : KINMU_SHEET.trim();
    if (id === props.getProperty(DB_PROP)) throw new Error('KINMU_SHEET に「配置表データ」のURLが入っています。「勤務管理データ」のURLを貼ってください。');
    props.setProperty(KINMU_PROP, id);
  }
  if (!props.getProperty(KINMU_PROP)) throw new Error('コード.gs の上のほうの KINMU_SHEET に、「勤務管理データ」のスプレッドシートのURLを貼って保存してから、もう一度実行してください。');
  const users = kinmuRows_('users');
  if (!users.length) { props.deleteProperty(KINMU_PROP); throw new Error('このスプレッドシートには、勤務管理アプリのスタッフの登録がありません。URLが「勤務管理データ」のものか確かめてください。'); }
  db_();
  Object.keys(TABLES).forEach(sheet_);
  CacheService.getScriptCache().remove('day_' + todayJst_());
  const day = kinmuDay_(todayJst_());
  Logger.log('準備ができました。勤務管理アプリのスタッフ ' + users.length + '人、' + (day.label ? '今日の勤務表「' + day.label + '」を読めました。' : '今日を含む確定した勤務表はまだありません。'));
  Logger.log('次は「デプロイ」→「新しいデプロイ」→「ウェブアプリ」です。');
  return { users: users.length, label: day.label };
}

// ------------------------------------------------------------
// ログインと操作の受付
// ------------------------------------------------------------
function login(id, password) {
  try {
    id = String(id || '').trim();
    const cache = CacheService.getScriptCache();
    const failKey = 'fail_' + id;
    const fails = Number(cache.get(failKey) || 0);
    if (fails >= LOGIN_MAX_FAIL) throw new Error('パスワードを続けて間違えたため、15分ほどログインできません。');
    const u = kinmuRows_('users').find(x => x.id === id);
    if (!u || u.active !== '1' || hash_(u.salt, String(password || '')) !== u.hash) {
      cache.put(failKey, String(fails + 1), LOGIN_LOCK_SECONDS);
      throw new Error('IDまたはパスワードが違います。');
    }
    cache.remove(failKey);
    if (needsSetup_(u)) throw new Error('先に勤務管理アプリにログインして、パスワードと職員番号の登録を済ませてください。');
    const me = profile_(u);
    checkOpen_(me);
    const token = Utilities.getUuid() + Utilities.getUuid();
    cache.put('sess_' + token, me.id, SESSION_SECONDS);
    cache.put('user_' + me.id, JSON.stringify(me), USER_CACHE_SECONDS);
    return { ok: true, data: { token: token, me: me } };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 画面からの操作はすべてここを通す（ログインと権限をサーバー側で確認）
function api(token, action, payload) {
  try {
    const def = has_(ACTIONS, action) ? ACTIONS[action] : null;
    if (!def) throw new Error('不明な操作です: ' + action);
    const me = requireSession_(token);
    if (def.role && !hasRole_(me, def.role)) throw new Error('この操作をする権限がありません。');
    return { ok: true, data: def.run(me, payload || {}, token) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

const ACTIONS = {
  me: { run: me => me },

  logout: { run: (me, p, token) => { CacheService.getScriptCache().remove('sess_' + token); return true; } },

  // 勤務表（確定版＋承認された変更）から出勤・休みを決め、出勤の人は「いつもの場所」に置く。その日に動かした分を重ねて返す
  // fresh＝勤務管理アプリをすぐに読み直す
  boardView: { run: (me, p) => {
    const date = boardDate_(p.date);
    if (p.fresh) CacheService.getScriptCache().remove('day_' + date);
    return boardView_(me, date);
  } },

  // 変わったかどうかの確認（画面を開いている間、くり返し呼ぶ）。変わっていなければ same だけを返す
  boardPoll: { run: (me, p) => {
    const date = boardDate_(p.date);
    if (p.stamp && p.stamp === boardStampOf_(kinmuDay_(date)) && p.shown === date) return { same: true };
    return boardView_(me, date);
  } },

  // 1回の操作（動かす・ひとこと・札・付箋など）。ほかの人の操作を消さないように、変えたところだけを受け取って重ねる
  boardDo: { run: (me, p) => withLock_(() => {
    const date = boardDate_(p.date), cfg = boardCfg_();
    if (!boardCanEdit_(me, cfg)) throw new Error('配置表を動かせるのは、' + BOARD_EDIT[cfg.editBy] + 'です。');
    if (date < todayJst_()) throw new Error('過ぎた日の配置は変えられません。');
    if (p.op === 'noteAdd' || p.op === 'noteDel') {
      const row = boardRow_('notes'), list = (row.data.list || []).filter(n => n.to >= todayJst_());   // 期限の過ぎた付箋は消す
      if (p.op === 'noteAdd') {
        const text = String(p.text || '').trim().slice(0, 200), to = String(p.to || date);
        if (!text) throw new Error('付箋に書く内容を入れてください。');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(to) || to < date) throw new Error('付箋をはる最後の日は、この日以降にしてください。');
        if (list.length >= 30) throw new Error('付箋は30枚までです。いらない付箋をはがしてください。');
        list.push({ id: Utilities.getUuid().slice(0, 8), text: text, from: date, to: to, by: me.name });
      }
      boardPutRow_(row, { list: p.op === 'noteDel' ? list.filter(n => n.id !== String(p.id)) : list }, me);
      return boardView_(me, date);
    }
    const row = boardRow_(date), b = row.data, view = boardBuild_(date, cfg, b);
    const who = n => { const x = view.people.find(q => q.name === String(n)); if (!x) throw new Error('「' + n + '」さんが名簿にいません。'); return x; };
    b.pos = b.pos || {}; b.memo = b.memo || {}; b.tags = b.tags || {};
    if (p.op === 'move') {
      const x = who(p.name), to = String(p.to || '');
      if (!cfg.places.some(q => q.id === to) && (!has_(BOARD_AUTO, to) || to === 'x_none')) throw new Error('その場所には置けません。画面を開き直してください。');
      // k＝動かしたときの勤務表の欄。あとで勤務表が変わったら（急な休みなど）、動かした分は使わず勤務表に合わせる
      if (to === x.auto) delete b.pos[x.name]; else b.pos[x.name] = { p: to, k: x.kind };
    } else if (p.op === 'memo') {
      const x = who(p.name), t = String(p.text || '').trim().slice(0, 60);
      if (t) b.memo[x.name] = t; else delete b.memo[x.name];
    } else if (p.op === 'tag') {
      const t = cfg.tags.find(q => q.id === String(p.tag)), x = p.name ? who(p.name) : null;
      if (!t) throw new Error('その札はありません。画面を開き直してください。');
      b.tags[t.id] = x ? x.name : '';
      if (x && t.place && x.kind === 'work') delete b.pos[x.name];   // 場所の決まった札は、その場所へ動かす
    } else if (p.op === 'cover') {
      // 空いた病棟の兼任。{病棟のid: 名前}、空文字は「空きのまま」、なければ画面が同じフロアの人から自動で決める（boardCovers）
      const w = cfg.places.find(q => q.id === String(p.place) && q.area === 'ward');
      if (!w) throw new Error('その病棟はありません。画面を開き直してください。');
      b.cover = b.cover || {};
      if (p.auto) delete b.cover[w.id];
      else {
        const x = p.name ? who(p.name) : null;
        if (x && !x.atWork) throw new Error(x.name + 'さんは出勤ではないので、兼任にできません。');
        b.cover[w.id] = x ? x.name : '';
      }
    } else if (p.op === 'reset') {
      const x = who(p.name);
      delete b.pos[x.name]; delete b.memo[x.name];
    } else if (p.op === 'resetAll') {
      b.pos = {}; b.memo = {}; b.tags = {}; b.cover = {};
    } else if (p.op === 'copyPrev') {
      // 前の平日の置き場所を写す。今日出勤の人だけ（休みの人は勤務表どおりのまま）
      if (view.rest) throw new Error('土日祝の配置表には、前の平日の配置を写せません。');
      let d = date;
      do { d = addDays_(d, -1); } while (kinmuDay_(d).rest && daysBetween_(d, date) < 15);
      const prev = boardBuild_(d, cfg, boardRow_(d).data), isWork = id => cfg.places.some(q => q.id === id);
      view.people.forEach(x => {
        const y = prev.people.find(q => q.name === x.name);
        if (x.kind !== 'work' || !y || !isWork(y.place) || x.fix || y.fix) return;   // 札・予定表で場所が決まった人は写さない
        if (y.place === x.auto) delete b.pos[x.name]; else b.pos[x.name] = { p: y.place, k: x.kind };
      });
    } else throw new Error('不明な操作です。');
    boardPutRow_(row, b, me);
    return boardView_(me, date);
  }) },

  // システム管理者: 場所・内線・スタッフのマグネット・札の設定
  boardCfgGet: { role: 'sysadmin', run: () => ({ cfg: boardCfg_(), teams: kinmuDay_(todayJst_()).teams, areas: BOARD_AREAS, edit: BOARD_EDIT, view: BOARD_VIEW }) },

  // 書き出した設定のファイルを、今の形に直して返す（まだ保存はしない）
  boardCfgRead: { role: 'sysadmin', run: (me, p) => boardUp_(p.cfg || {}) },

  boardCfgSave: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    const cfg = boardClean_(p.cfg || {});
    boardPutCfg_(cfg);
    log_(me, '配置表の設定', '場所' + cfg.places.length + '・札' + cfg.tags.length + '・開ける人: ' + BOARD_VIEW[cfg.viewBy] + '・動かせる人: ' + BOARD_EDIT[cfg.editBy]);
    return cfg;
  }) },

  // 予定表（週ごとのローテーション・日ごとの担当）
  rotaGet: { role: 'sysadmin', run: () => { const c = boardCfg_(); return { rota: rota_(), places: c.places, tags: c.tags.map(t => ({ id: t.id, text: t.text })), teams: kinmuDay_(todayJst_()).teams, holidays: HOLIDAYS, today: todayJst_() }; } },
  rotaSave: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    const r = rotaClean_(p.rota || {}, boardCfg_());
    docPut_('rota', r);
    SpreadsheetApp.flush();   // 書き込みを済ませてからキャッシュを消す
    CacheService.getScriptCache().remove('rota');
    boardTouch_();
    log_(me, '配置表の予定表', '週' + Object.keys(r.week).length + '・日' + Object.keys(r.day).length);
    return r;
  }) },

  // この日の配置を、出勤の人の「いつもの場所」として覚える（はじめに全員をホワイトボードどおりに置いてから使う）
  boardSetBase: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    const date = boardDate_(p.date), cfg = boardCfg_(), view = boardBuild_(date, cfg, boardRow_(date).data);
    if (view.rest) throw new Error('土日祝の配置は「いつもの場所」にできません。平日の配置表を開いてください。');
    let n = 0;
    view.people.forEach(x => {
      if (x.kind !== 'work' || x.fix || x.place === x.auto || !cfg.places.some(q => q.id === x.place)) return;
      const c = cfg.people[x.name] = Object.assign({}, cfg.people[x.name]);
      const wd = Object.assign({}, c.wd), dw = String(dowOf_(date));
      if (wd[dw]) { wd[dw] = x.place; c.wd = wd; } else c.base = x.place;   // 曜日ごとの場所がある人は、その曜日を直す
      n++;
    });
    if (n) { boardPutCfg_(cfg); log_(me, '配置表のいつもの場所', date + ' の配置から' + n + '人'); }
    return { n: n, view: boardView_(me, date) };
  }) },
};

// ------------------------------------------------------------
// 内部の処理（画面からは呼べない）
// ------------------------------------------------------------
function requireSession_(token) {
  if (!token) throw new Error('ログインしてください。');
  const cache = CacheService.getScriptCache();
  const id = cache.get('sess_' + token);
  if (!id) throw new Error('ログインの有効時間が切れました。もう一度ログインしてください。');
  let me = null;
  const c = cache.get('user_' + id);
  if (c) me = JSON.parse(c);
  else {
    const u = kinmuRows_('users').find(x => x.id === id);
    if (!u || u.active !== '1') { cache.remove('sess_' + token); throw new Error('ログインし直してください（IDが変わったか、使えなくなっています）。'); }
    me = profile_(u);
    cache.put('user_' + id, JSON.stringify(me), USER_CACHE_SECONDS);
  }
  checkOpen_(me);
  cache.put('sess_' + token, id, SESSION_SECONDS);   // 操作するたびに延長
  return me;
}
// 開ける人（準備中はシステム管理者だけ、などを「設定」で決める）
function checkOpen_(me) {
  const v = boardCfg_().viewBy;
  if (v === 'all' || hasRole_(me, 'sysadmin') || (v === 'approver' && hasRole_(me, 'approver'))) return;
  throw new Error('配置表は準備中のため、まだログインできません。');
}
function hasRole_(u, role) { return u.roles.indexOf(role) >= 0; }
function profile_(u) { return { id: u.id, name: u.name, team: u.team, roles: String(u.roles || '').split(',').filter(Boolean) }; }
function isStaffNo_(id) {
  return /^[0-9]{6}$/.test(String(id || ''));
}
// 勤務管理アプリでのはじめの登録が済んでいない人（システム管理者だけの共用IDは除く）
function needsSetup_(u) {
  const roles = String(u.roles || '').split(',');
  return u.mustChange === '1' || (!isStaffNo_(u.id) && !(roles.indexOf('sysadmin') >= 0 && !u.team));
}
function hash_(salt, pw) {
  let h = salt + ':' + pw;
  for (let i = 0; i < HASH_ROUNDS; i++) {
    const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, h, Utilities.Charset.UTF_8);
    h = bytes.map(b => ('0' + ((b + 256) % 256).toString(16)).slice(-2)).join('');
  }
  return h;
}
function log_(u, action, detail) {
  writeRow_('log', { at: new Date().toISOString(), userId: u ? u.id : '', userName: u ? u.name : '（システム）',
    action: action, detail: detail || '' });
}

// ============================================================
// 勤務管理アプリのデータの読み取り（このまとまりでは、絶対に書き込まない）
// 統合するときは、kinmuDay_ を勤務管理アプリの中の処理（activeConfs_・actual_ など）に置きかえる
// ============================================================
function kinmuRows_(name) {
  const id = PropertiesService.getScriptProperties().getProperty(KINMU_PROP);
  if (!id) throw new Error('勤務管理アプリとの接続がまだです。スクリプトエディタで「初期設定」を実行してください。');
  let vals;
  try {
    const sh = SpreadsheetApp.openById(id).getSheetByName(name);
    if (!sh) return [];
    vals = sh.getDataRange().getValues();
  } catch (e) { throw new Error('勤務管理アプリのデータを読めませんでした。少し待ってから、もう一度開いてください。（' + e.message + '）'); }
  const head = vals[0].map(String), out = [];   // 列は見出しの名前で探す（勤務管理アプリに列が足されてもずれないように）
  for (let i = 1; i < vals.length; i++) {
    if (!vals[i].some(v => v !== '')) continue;
    const o = {};
    head.forEach((k, j) => { if (k) o[k] = vals[i][j] === undefined || vals[i][j] === null ? '' : String(vals[i][j]); });
    out.push(o);
  }
  return out;
}
function kinmuDoc_(rows, key) {
  const parts = rows.filter(r => r.key === key).sort((a, b) => Number(a.part) - Number(b.part));
  return parts.length ? JSON.parse(parts.map(r => r.text).join('')) : null;
}
// その日の出勤情報 {label, provisional, rest, holiday, teams, marks: {名前: 記号}, leaves: {名前: 長期休暇の最後の日}, readAt, ver}
function kinmuDay_(date) {
  const cache = CacheService.getScriptCache(), c = cache.get('day_' + date);
  if (c) return JSON.parse(c);
  const docs = kinmuRows_('docs'), today = todayJst_(), has = d => !!d && periodDates_(d.period).indexOf(date) >= 0;
  const cur = kinmuDoc_(docs, 'confirmed'), prev = kinmuDoc_(docs, 'confirmedPrev');
  let conf = has(cur) ? cur : has(prev) ? prev : null;
  if (!conf && date < today) conf = kinmuPast_(has);
  const w = dowOf_(date), weekend = w === 0 || w === 6, marks = {}, leaves = {};
  if (conf) {
    Object.keys(conf.data || {}).forEach(n => { if (conf.data[n][date]) marks[n] = String(conf.data[n][date]); });
    // 確定したあとに承認された勤務変更を、承認された順に重ねる
    kinmuRows_('changes').filter(r => r.status === 'approved' && r.appliedAt > conf.confirmedAt && (r.label ? r.label === conf.label : true))
      .sort((a, b) => (a.appliedAt < b.appliedAt ? -1 : 1))
      .forEach(r => JSON.parse(r.cells || '[]').filter(x => x.date === date).forEach(x => { if (x.after) marks[x.name] = String(x.after); else delete marks[x.name]; }));
    (conf.leaves || []).filter(l => l.from <= date && date <= l.to).forEach(l => { leaves[l.name] = l.to; });
  }
  // 名簿: その日の確定版 → 最新の確定版 → 作成中の勤務表 → 登録スタッフのチーム
  let teams = (conf || cur || prev || {}).teams;
  if (!Array.isArray(teams)) teams = ((kinmuDoc_(docs, 'state') || {}).settings || {}).teams;
  if (!Array.isArray(teams) || !teams.length) {
    const map = {};
    kinmuRows_('users').filter(u => u.active === '1' && u.team).forEach(u => { (map[u.team] = map[u.team] || []).push(u.name); });
    teams = Object.keys(map).map(k => [k, map[k]]);
  }
  const hol = conf ? (conf.holidays || {})[date] : HOLIDAYS[date];
  const day = { label: conf ? conf.label : '', provisional: !!(conf && conf.provisional), rest: weekend || !!hol, holiday: hol || '',
    teams: teams.map(t => [String(t[0]), (t[1] || []).map(String)]), marks: marks, leaves: leaves };
  day.ver = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, JSON.stringify(day), Utilities.Charset.UTF_8).slice(0, 6).map(b => ('0' + ((b + 256) % 256).toString(16)).slice(-2)).join('');
  day.readAt = new Date().toISOString();
  cache.put('day_' + date, JSON.stringify(day), DAY_CACHE_SECONDS);
  return day;
}
// 終わった期間の確定版（あとで確定したものを優先し、同じ期間なら新しい版）
function kinmuPast_(has) {
  const rows = kinmuRows_('archives').filter(r => String(r.key).indexOf('confirmed:') === 0), keys = {};
  rows.forEach(r => { keys[r.key] = 1; });
  return Object.keys(keys).map(k => { try { return kinmuDoc_(rows, k); } catch (e) { return null; } }).filter(has)
    .sort((a, b) => (a.confirmedAt < b.confirmedAt ? 1 : -1))[0] || null;
}

// ============================================================
// 配置表の中身
// ============================================================
function has_(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
function boardDate_(d) { d = String(d || ''); return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : todayJst_(); }
// 配置表・設定が変わるたびに変わる印。勤務表の内容から作った印（ver）とつなげて、画面が「変わったかどうか」を見る
function boardStamp_() {
  const c = CacheService.getScriptCache();
  let v = c.get('board_stamp');
  if (!v) { v = Utilities.getUuid().slice(0, 12); c.put('board_stamp', v, SESSION_SECONDS); }
  return v;
}
function boardStampOf_(day) { return boardStamp_() + '.' + day.ver; }
function boardTouch_() {
  SpreadsheetApp.flush();   // 書き込みを済ませてから印を変える（ほかの人が古い内容を読まないように）
  CacheService.getScriptCache().put('board_stamp', Utilities.getUuid().slice(0, 12), SESSION_SECONDS);
}
function boardCfg_() {
  const cache = CacheService.getScriptCache(), hit = cache.get('cfg5');
  if (hit) return JSON.parse(hit);
  const d = docGet_('board'), c = Object.assign(JSON.parse(JSON.stringify(BOARD_DEFAULT)), d ? boardUp_(d) : {});
  try { cache.put('cfg5', JSON.stringify(c), SESSION_SECONDS); } catch (e) { /* 大きすぎるときは毎回シートから読む */ }
  return c;
}
// 前の形の設定を、今の形に直す
function boardUp_(old) {
  if (Number(old.v) >= 5) return old;
  const c = Number(old.v) >= 2 ? JSON.parse(JSON.stringify(old)) : boardUp2_(old);
  // v3: 7A・NICU の兼任の組み合わせ（空欄のときだけ入れる）
  if (Number(c.v) < 3) (Array.isArray(c.places) ? c.places : []).forEach(x => { if (x && x.area === 'ward' && !x.floor && has_(BOARD_PAIR, x.name)) x.floor = BOARD_PAIR[x.name]; });
  // v4: 部長を左の上の段のはじめへ
  const P = Array.isArray(c.places) ? c.places : [], i = Number(c.v) < 4 ? P.findIndex(x => x && x.name === '部長' && x.area === 'top') : -1;
  if (i >= 0) {
    const x = P.splice(i, 1)[0], j = P.findIndex(y => y && y.area === 'left');
    x.area = 'left';
    P.splice(j < 0 ? 0 : j, 0, x);
  }
  // v5: 支援センターは周術期薬剤管理課に含まれる（同じ枠に入れ、周術期薬剤管理課をはじめにする）
  const head = P.findIndex(x => x && x.area === 'left' && (x.id === 'p6' || String(x.name).indexOf('周術期') >= 0));
  if (head >= 0) {
    const h = P[head], sub = P.filter(x => x && x !== h && x.area === 'left' && x.name === '支援センター');
    h.area = 'peri';
    sub.forEach(x => { x.area = 'peri'; P.splice(P.indexOf(x), 1); P.splice(P.indexOf(h) + 1, 0, x); });
  }
  c.v = 5;
  return c;
}
// v2: 枠が top・left・center・office・ward の5つだったもの（v なし）から
function boardUp2_(old) {
  const c = JSON.parse(JSON.stringify(old)), P = (Array.isArray(c.places) ? c.places : []).filter(x => x), people = c.people = c.people || {};
  const by = name => P.find(x => x.name === name), add = (at, x) => { P.splice(at < 0 ? P.length : at, 0, Object.assign({ phone: '', floor: '' }, x)); };
  P.forEach(x => {
    if (x.area === 'office') x.area = 'left';
    if (x.area === 'center') {
      x.area = 'disp';
      if (x.name === 'セントラル' || x.name === '調剤製剤課') x.name = '調剤室';   // id はそのままなので、いつもの場所も引き継ぐ
    }
    if (x.name === '薬事管理課') x.area = 'central';
    if (x.name === '調剤室' || x.name === '注射管理室' || x.name === 'ミキシング') x.area = 'disp';
    if (x.name === 'NST' || x.name === '緩和' || x.name === '感染') x.area = 'team';
  });
  const last = area => { let n = -1; P.forEach((x, i) => { if (x.area === area) n = i + 1; }); return n; };
  if (P.length) {
    if (!by('注射管理室')) add(last('disp'), { id: 'p10', name: '注射管理室', area: 'disp' });
    if (!by('ミキシング')) add(last('disp'), { id: 'p11', name: 'ミキシング', area: 'disp' });
    if (!by('感染')) add(last('team'), { id: 'p12', name: '感染', area: 'team' });
  }
  // マグネットに「感染 ○○○○」と書いていた人は、番号を場所のほうへ移し、いつもの場所が決まっていなければ「感染」にする
  const inf = by('感染');
  Object.keys(people).forEach(n => {
    const m = String((people[n] || {}).phone || '').match(/^感染\s*(\d+)$/);
    if (!m || !inf) return;
    if (!inf.phone) inf.phone = m[1];
    people[n].phone = '';
    if (!people[n].base) people[n].base = inf.id;
  });
  const mix = by('ミキシング');
  (Array.isArray(c.tags) ? c.tags : []).forEach(t => { if (t && mix && !t.place && String(t.text).indexOf('ミキシング') >= 0) t.place = mix.id; });
  c.places = P; c.v = 2;
  return c;
}
// 予定表 {people: [週ごとの表に出す名前], week: {月曜の日付: {名前: 場所id}}, cols: [{id, title, to: 場所id か tag:札id}], day: {日付: {列id: 名前}}}
function rota_() {
  const cache = CacheService.getScriptCache(), hit = cache.get('rota');
  if (hit) return JSON.parse(hit);
  const r = docGet_('rota') || { people: [], week: {}, cols: [], day: {} };
  try { cache.put('rota', JSON.stringify(r), SESSION_SECONDS); } catch (e) { /* 大きすぎるときは毎回シートから読む */ }
  return r;
}
function rotaClean_(r, cfg) {
  const str = (v, n) => String(v === undefined || v === null ? '' : v).trim().slice(0, n), ids = new Set(cfg.places.map(p => p.id)), tags = new Set(cfg.tags.map(t => 'tag:' + t.id));
  const okDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && daysBetween_(d, todayJst_()) < 400;   // 1年より前の予定は消す
  const people = (Array.isArray(r.people) ? r.people : []).map(n => str(n, 30)).filter((n, i, a) => n && a.indexOf(n) === i).slice(0, 60);
  const cols = (Array.isArray(r.cols) ? r.cols : []).slice(0, 12).map(c => ({ id: str(c.id, 16), title: str(c.title, 30), to: str(c.to, 20) }));
  cols.forEach(c => {
    if (!/^[A-Za-z0-9]{1,16}$/.test(c.id) || !c.title) throw new Error('日ごとの担当の列に、名前を入れてください。');
    if (!ids.has(c.to) && !tags.has(c.to)) throw new Error('日ごとの担当の「' + c.title + '」で、置く場所か付ける札を選んでください。');
  });
  if (new Set(cols.map(c => c.id)).size !== cols.length) throw new Error('同じ番号の列があります。予定表を開き直してください。');
  const week = {}, day = {};
  Object.keys(r.week || {}).filter(d => okDate(d) && dowOf_(d) === 1).forEach(d => {
    const o = {};
    people.forEach(n => { const v = has_(r.week[d] || {}, n) ? str(r.week[d][n], 16) : ''; if (ids.has(v)) o[n] = v; });
    if (Object.keys(o).length) week[d] = o;
  });
  Object.keys(r.day || {}).filter(okDate).forEach(d => {
    const o = {};
    cols.forEach(c => { const v = str((r.day[d] || {})[c.id], 30); if (v) o[c.id] = v; });
    if (Object.keys(o).length) day[d] = o;
  });
  return { people: people, week: week, cols: cols, day: day };
}
// その日の予定 {place: {名前: 場所id}, tags: {札id: 名前}, list: [日ごとの担当の {place, name}]}。日ごとの担当は、週ごとのローテーションより先に使う
function rotaOf_(date, ids) {
  const r = rota_(), o = { place: {}, tags: {}, list: [] }, wk = (r.week || {})[addDays_(date, -((dowOf_(date) + 6) % 7))] || {}, dy = (r.day || {})[date] || {};
  Object.keys(wk).forEach(n => { if (ids.has(wk[n])) o.place[n] = wk[n]; });
  const set = {};
  (r.cols || []).forEach(c => {
    const n = dy[c.id];
    if (!n) return;
    if (c.to.indexOf('tag:') === 0) { o.tags[c.to.slice(4)] = n; return; }
    if (!ids.has(c.to) || has_(set, n)) return;   // 同じ人が2つの場所に入っていたら、左の列の場所
    set[n] = 1; o.place[n] = c.to; o.list.push({ place: c.to, name: n });
  });
  return o;
}
function boardPutCfg_(cfg) {
  docPut_('board', cfg);
  SpreadsheetApp.flush();   // 書き込みを済ませてからキャッシュを消す
  CacheService.getScriptCache().remove('cfg5');
  boardTouch_();
}
function boardCanEdit_(me, cfg) { return cfg.editBy === 'all' || hasRole_(me, 'approver') || hasRole_(me, 'sysadmin'); }
function boardRow_(key) {
  const r = rows_('boards').find(x => x.date === key) || { date: key, text: '' };
  let data = {};
  try { data = JSON.parse(r.text || '{}'); } catch (e) { /* 壊れていたら空から */ }
  return { row: r, data: data };
}
function boardPutRow_(x, data, me) {
  Object.assign(x.row, { text: JSON.stringify(data), updatedAt: new Date().toISOString(), by: me.name });
  writeRow_('boards', x.row);
  boardTouch_();
}
// 勤務表の記号 → 配置表の欄（work＝出勤）
function boardKind_(mk, rest) {
  if (mk === '○') return 'work';
  if (mk === '入') return 'x_iri';
  if (mk === '明') return 'x_ake';
  if (mk === '業' || mk === '出' || mk === '研') return 'x_out';
  if (mk.indexOf('振') >= 0) return 'x_furi';
  if (!mk || mk === '残' || isHourly_(mk)) return rest ? (mk === '残' ? 'work' : 'x_rest') : 'work';
  return rest && mk === '×' ? 'x_rest' : 'x_yu';
}
function boardBuild_(date, cfg, b) {
  const day = kinmuDay_(date), rest = day.rest, dw = String(dowOf_(date)), ids = new Set(cfg.places.map(x => x.id));
  const central = (cfg.places.find(x => x.area === 'disp') || cfg.places.find(x => x.area === 'central') || {}).id || 'x_none';
  const pos = b.pos || {}, memo = b.memo || {}, tset = b.tags || {}, people = [], seen = {};
  const rota = rest ? { place: {}, tags: {}, list: [] } : rotaOf_(date, ids);
  // 札（NSTなど）を付ける人: その日に付けた人、なければ予定表の担当、なければ曜日ごとの担当。場所の決まった札（ミキシング電話番）は、付けた人の置き場所も決める
  const owner = {}, tagAt = {};
  cfg.tags.forEach(t => {
    const n = owner[t.id] = has_(tset, t.id) ? tset[t.id] : rest ? '' : (has_(rota.tags, t.id) ? rota.tags[t.id] : (t.wd || {})[dw] || '');
    if (n && t.place && ids.has(t.place) && !has_(tagAt, n)) tagAt[n] = t.place;
  });
  day.teams.forEach(t => (t[1] || []).forEach(name => {
    if (seen[name]) return;
    seen[name] = 1;
    const mk = day.marks[name] || '', pc = cfg.people[name] || {};
    const leaveTo = day.leaves[name] || '';   // 長期休暇の最後の日
    const kind = leaveTo ? 'x_etc' : boardKind_(mk, rest), 
      tp = kind !== 'work' ? '' : has_(tagAt, name) ? tagAt[name] : has_(rota.place, name) ? rota.place[name] : '';   // 札・予定表で決まる場所
    const usual = (pc.wd || {})[dw] || pc.base || '';
    // 土日祝の日直は、いつもの場所ではなくセントラル（調剤製剤課のはじめの場所）に置く
    const auto = kind !== 'work' ? kind : tp ? tp : rest ? central : ids.has(usual) || usual === 'x_etc' ? usual : 'x_none';
    const m = pos[name], ok = m && m.k === kind && (ids.has(m.p) || has_(BOARD_AUTO, m.p));
    const place = ok ? m.p : auto, atWork = ids.has(place) || place === 'x_none' || (place === 'x_etc' && kind === 'work');
    const o = { name: name, team: String(t[0]), kind: kind, auto: auto, place: place, fix: !!tp, atWork: atWork, moved: place !== auto, memo: memo[name] || '',
      color: pc.color || 'white', phone: pc.phone || '', hours: pc.hours || '', duty: mk === '○' ? '日直' : mk === '残' ? '残り当番' : '', off: '', until: '', diff: '' };
    const h = parseHourly_(mk);
    if (h && !leaveTo) o.off = fmtClock_(h.from) + '〜' + fmtClock_(h.to) + ' 休み';
    if (leaveTo > date) o.until = md_(leaveTo) + 'まで';
    if (atWork !== (kind === 'work')) o.diff = '勤務表では' + (kind === 'work' ? '出勤' : '「' + BOARD_AUTO[kind] + '」');
    people.push(o);
  }));
  // 札の担当が休みのときは外して、だれが休みかを知らせる
  const tags = cfg.tags.map(t => {
    const n = owner[t.id], x = people.find(q => q.name === n), here = x && x.atWork;
    return { id: t.id, text: t.text, place: ids.has(t.place) ? t.place : '', name: here ? n : '', away: x && !here ? n : '' };
  });
  // 予定表の日ごとの担当が休みのとき（場所の中に「○○さん不在」と出す）
  const away = rota.list.filter(a => { const x = people.find(q => q.name === a.name); return x && !x.atWork; });
  return { day: day, rest: rest, people: people, tags: tags, away: away };
}
function boardView_(me, date) {
  const own = boardStamp_();   // 読む前の印を返す（読んでいる間に変わったら、次の確認で読み直す）
  const cfg = boardCfg_(), row = boardRow_(date), v = boardBuild_(date, cfg, row.data), today = todayJst_();
  return { stamp: own + '.' + v.day.ver, readAt: v.day.readAt, date: date, today: today, dow: dowOf_(date), rest: v.rest, holiday: v.day.holiday,
    schedule: v.day.label ? { label: v.day.label, provisional: v.day.provisional } : null,
    canEdit: date >= today && boardCanEdit_(me, cfg), canSetup: hasRole_(me, 'sysadmin'),
    areas: BOARD_AREAS, auto: BOARD_AUTO, places: cfg.places, people: v.people, tags: v.tags, away: v.away, cover: row.data.cover || {},
    notes: (boardRow_('notes').data.list || []).filter(n => n.from <= date && date <= n.to),
    updatedAt: row.row.updatedAt || '', by: row.row.by || '' };
}
// 設定の確認（決まった形の項目だけを残す）
function boardClean_(cfg) {
  const c = boardUp_(cfg);
  const str = (v, n) => String(v === undefined || v === null ? '' : v).trim().slice(0, n);
  const okId = v => /^[A-Za-z0-9]{1,16}$/.test(v);
  const places = (Array.isArray(c.places) ? c.places : []).map(x => ({ id: str(x.id, 16), name: str(x.name, 30), area: str(x.area, 10), phone: str(x.phone, 20), floor: str(x.floor, 10) }));
  if (!places.length || places.length > 80) throw new Error('場所は1〜80か所にしてください。');
  places.forEach(x => { if (!x.name) throw new Error('名前のない場所があります。'); if (!okId(x.id) || !has_(BOARD_AREAS, x.area)) throw new Error('場所「' + x.name + '」の設定が正しくありません。'); });
  const ids = new Set(places.map(x => x.id));
  if (ids.size !== places.length) throw new Error('同じ番号の場所があります。設定を開き直してください。');
  const okPlace = v => ids.has(v) || v === 'x_etc';
  const wdOf = (w, ok) => { const o = {}; ['1', '2', '3', '4', '5'].forEach(k => { const v = str((w || {})[k], 30); if (v && ok(v)) o[k] = v; }); return o; };
  const people = {};
  Object.keys(c.people || {}).slice(0, 300).forEach(n => {
    const x = c.people[n] || {}, base = str(x.base, 16);
    people[str(n, 30)] = { color: BOARD_COLORS.indexOf(x.color) >= 0 ? x.color : 'white', phone: str(x.phone, 20), hours: str(x.hours, 20),
      base: okPlace(base) ? base : '', wd: wdOf(x.wd, okPlace) };
  });
  const tags = (Array.isArray(c.tags) ? c.tags : []).slice(0, 60).map(t => ({ id: str(t.id, 16), text: str(t.text, 30), wd: wdOf(t.wd, () => true), place: ids.has(str(t.place, 16)) ? str(t.place, 16) : '' })).filter(t => t.text && okId(t.id));
  if (new Set(tags.map(t => t.id)).size !== tags.length) throw new Error('同じ番号の札があります。設定を開き直してください。');
  return { v: 5, viewBy: has_(BOARD_VIEW, c.viewBy) ? c.viewBy : 'sysadmin', editBy: has_(BOARD_EDIT, c.editBy) ? c.editBy : 'all', places: places, people: people, tags: tags };
}

// ---- 日付・時間休の記号 ----
function md_(iso) { return Number(iso.slice(5, 7)) + '/' + Number(iso.slice(8, 10)); }
function addDays_(iso, n) {
  const a = iso.split('-').map(Number);
  const d = new Date(a[0], a[1] - 1, a[2] + n);
  return d.getFullYear() + '-' + pad2_(d.getMonth() + 1) + '-' + pad2_(d.getDate());
}
function daysBetween_(a, b) { return Math.round((new Date(b) - new Date(a)) / 86400000); }
function todayJst_() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); }
function pad2_(n) { return ('0' + n).slice(-2); }
function dowOf_(iso) { const a = iso.split('-').map(Number); return new Date(a[0], a[1] - 1, a[2]).getDay(); }
function periodDates_(p) {
  if (!p || !p.months || !p.months.length) return [];
  const out = [], seen = {};
  p.months.forEach(m => {
    const y = m >= p.months[0] ? p.year : p.year + 1;
    let from = 1, to = new Date(y, m, 0).getDate();
    if (p.start) { const s = p.start.split('-').map(Number); if (s[0] === y && s[1] === m) from = s[2]; }
    if (p.end) { const e = p.end.split('-').map(Number); if (e[0] === y && e[1] === m) to = e[2]; }
    for (let d = from; d <= to; d++) { const iso = y + '-' + pad2_(m) + '-' + pad2_(d); out.push(iso); seen[iso] = 1; }
  });
  (p.extraDates || []).forEach(iso => { if (!seen[iso]) out.push(iso); });
  return out;
}
function parseHourly_(mk) {
  const m = String(mk || '').match(/^有(\d{1,2})(?::(\d{2}))?-(\d{1,2})(?::(\d{2}))?$/);
  return m ? { from: Number(m[1]) * 60 + Number(m[2] || 0), to: Number(m[3]) * 60 + Number(m[4] || 0) } : null;
}
function isHourly_(mk) { return !!parseHourly_(mk); }
function fmtClock_(min) { return Math.floor(min / 60) + ':' + pad2_(min % 60); }                                     // 12:00

// ---- このアプリのスプレッドシート（配置表データ）の読み書き ----
function db_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty(DB_PROP);
  if (id) {
    // 開けないときに作り直すと、一時的な不調で空のデータに切り替わってしまうため、エラーにする
    try { return SpreadsheetApp.openById(id); } catch (e) { throw new Error('「配置表データ」のスプレッドシートを開けませんでした。少し待ってから、もう一度開いてください。（' + e.message + '）'); }
  }
  const ss = SpreadsheetApp.create('配置表データ');
  props.setProperty(DB_PROP, ss.getId());
  return ss;
}
const SHEET_CHECKED = {};
function sheet_(name) {
  const ss = db_();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, TABLES[name].length).setValues([TABLES[name]]);
  } else if (!SHEET_CHECKED[name]) {
    // 列を足したときは見出しも足す（前からあるシートでも、新しい列に名前が付くように）
    const head = sh.getRange(1, 1, 1, TABLES[name].length).getValues()[0];
    if (TABLES[name].some((k, i) => String(head[i] || '') !== k)) sh.getRange(1, 1, 1, TABLES[name].length).setValues([TABLES[name]]);
  }
  SHEET_CHECKED[name] = true;
  return sh;
}
function rows_(name) {
  const vals = sheet_(name).getDataRange().getValues();
  const head = TABLES[name];
  const out = [];
  for (let i = 1; i < vals.length; i++) {
    if (!vals[i].some(v => v !== '')) continue;
    const o = { _row: i + 1 };
    head.forEach((k, j) => { o[k] = vals[i][j] === undefined || vals[i][j] === null ? '' : String(vals[i][j]); });
    out.push(o);
  }
  return out;
}
function writeRow_(name, obj) {
  const sh = sheet_(name);
  const head = TABLES[name];
  const vals = [head.map(k => obj[k] === undefined || obj[k] === null ? '' : String(obj[k]))];
  withLock_(() => {
    // 書式を文字列にしてから書く（IDの先頭の0や日時が、数値・日付に変換されないように）
    const row = obj._row || sh.getLastRow() + 1;
    sh.getRange(row, 1, 1, head.length).setNumberFormat('@').setValues(vals);
    obj._row = row;
  });
}
// 同時に複数の人が動かしても食い違わないよう、読み取り→確認→書き込みをまとめて排他にする
let LOCK_DEPTH = 0;
function withLock_(fn) {
  if (LOCK_DEPTH) return fn();
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  LOCK_DEPTH++;
  try { return fn(); } finally { LOCK_DEPTH--; lock.releaseLock(); }
}
const DOC_CHUNK = 40000;   // 1マスの上限（5万文字）より少なく
function docGet_(key) {
  const parts = rows_('docs').filter(r => r.key === key).sort((a, b) => Number(a.part) - Number(b.part));
  return parts.length ? JSON.parse(parts.map(r => r.text).join('')) : null;
}
function docPut_(key, obj) {
  withLock_(() => {
    const text = JSON.stringify(obj), chunks = [], now = new Date().toISOString();
    for (let i = 0; i < text.length; i += DOC_CHUNK) chunks.push(text.slice(i, i + DOC_CHUNK));
    const old = rows_('docs').filter(r => r.key === key).sort((a, b) => Number(a.part) - Number(b.part));
    chunks.forEach((t, i) => writeRow_('docs', Object.assign(old[i] || {}, { key: key, part: String(i), text: t, updatedAt: now })));
    old.slice(chunks.length).forEach(r => writeRow_('docs', Object.assign(r, { key: '', part: '', text: '', updatedAt: '' })));
  });
}
