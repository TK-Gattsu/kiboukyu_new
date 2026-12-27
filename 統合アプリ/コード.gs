// ============================================================
// 勤務管理アプリ（希望休申請＋勤務表＋勤務変更）- Google Apps Script バックエンド
// ============================================================
// 【はじめて使うとき】
// 1. script.google.com で新規プロジェクトを作成
// 2. このファイルの内容を「コード.gs」に貼り付け
// 3. 「＋」→「HTML」で「index」という名前のファイルを作り、index.html の内容を貼り付け
// 4. 上の関数選択で「初期設定」を選んで実行（初回は権限の許可を求められます）
//    → 実行ログに、システム管理者のIDと初期パスワードが表示されます
// 5. 「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」
//    - 次のユーザーとして実行: 自分
//    - アクセスできるユーザー: 全員
// 6. 表示されたURLを開き、システム管理者でログインしてスタッフを登録する
//
// 【データの置き場所】
// 初期設定を実行したアカウントのGoogleドライブに「勤務管理データ」というスプレッドシートができます。
// スタッフにこのスプレッドシートを共有しないでください（アプリ経由でだけ読み書きします）。
//
// 【安全のしくみ】
// - パスワードはそのまま保存せず、ハッシュ（元に戻せない値）にして保存します
// - ログイン中かどうか・権限があるかは、すべてサーバー側（このファイル）で確認します
// - 名前の最後が「_」の関数は、画面側から呼び出せません
// ============================================================

const DB_PROP = 'KINMU_DB_ID';
const SESSION_SECONDS = 6 * 60 * 60;   // ログインの有効時間（操作するたびに延長）
const LOGIN_MAX_FAIL = 5;               // パスワードを続けて間違えられる回数
const LOGIN_LOCK_SECONDS = 15 * 60;     // 間違えすぎたときにログインできない時間
const HASH_ROUNDS = 500;
const ROLE_LABELS = { sysadmin: 'システム管理者', approver: '承認者' };

// シートの列（1行目が見出し）
const TABLES = {
  users:    ['id', 'name', 'team', 'roles', 'salt', 'hash', 'active', 'mustChange', 'createdAt', 'updatedAt', 'email', 'mailOn'],   // email・mailOn＝承認者へのメール通知
  log:      ['at', 'userId', 'userName', 'action', 'detail'],
  docs:     ['key', 'part', 'text', 'updatedAt'],   // 勤務表の内容・設定（大きいので分割して保存）
  archives: ['key', 'part', 'text', 'updatedAt'],   // 過去の勤務表（読む回数が少ないので別シート）
  requests: ['id', 'name', 'userId', 'date', 'type', 'kind', 'fromDate', 'status', 'createdAt', 'updatedAt', 'by'],
  // 勤務変更（確定後の交代・振休の交換・自分の勤務の変更）。cells は [{name, date, before, after}] のJSON
  changes:  ['id', 'kind', 'requester', 'requesterId', 'partner', 'status', 'cells', 'summary', 'deviations', 'reason',
             'createdAt', 'updatedAt', 'partnerAt', 'partnerBy', 'approverAt', 'approverBy', 'rejectedBy', 'note', 'appliedAt',
             'revertOf', 'revertedBy', 'want', 'offeredAt', 'requesterAt', 'label', 'absence', 'furiAdj'],
  // absence＝急な休みの内容 {cause, mark, note, from, to, covers:[{date, name}], by} のJSON
  // furiAdj＝期間より前（紙の勤務表）の振休との交換で、前回繰越・期間の外で使った振休を直す内容 {carryAdd, carryDel, outAdd, outDel} のJSON
  // label＝どの勤務表（確定版の期間名）への変更か（今の勤務表と次の勤務表（仮）を同時に扱うため。古い行は空で、日付から決める）
  // want＝募集の元の内容 {date, accept, note, cells, summary} のJSON／offeredAt＝だれかが申し出た日時／requesterAt＝交代の申し出を募集した人が受けた日時
  // 配置表（1日1行）。text は {pos, memo, tags} のJSON。date が notes の行は、日をまたぐ付箋
  boards:   ['date', 'text', 'updatedAt', 'by'],
  // アプリ内のお知らせ（勤務変更の承認依頼・承認・却下・取り消しなど）。to は名前、link は開く画面
  notices:  ['id', 'to', 'at', 'text', 'link', 'changeId', 'read'],   // revertOf＝取り消す元の申請のID（承認後の取り消しの申請）／revertedBy＝取り消した申請のID
};

// ---- 勤務表のきまり（勤務表作成アプリと同じ）----
const DAY_CAP = 5;                                   // 平日の休みは1日5人まで
const COUNT_MARKS = ['特', '夏', '有', '業', '出'];   // ＋「振」を含むもの（×・研は数えない）
const ADMIN_ONLY_TYPES = ['業', '研', '出'];          // スタッフ本人は申請できない（システム管理者が入れる）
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

// ---- 作成の流れと申請の受付 ----
// flow: 'request_first'＝希望休を先に受け付ける／'duty_first'＝日直・夜勤・振休を先に決めてから受け付ける
// split: 当番が先の流れで、申請を「土日祝の×」と「平日の希望休」の2回に分けるか（あとから切り替え可）
const FLOW_LABELS = { request_first: '希望休が先（希望休 → 日直・夜勤 → 振休）', duty_first: '当番が先（日直・夜勤 → 振休 → 希望休）' };
// 受付の状態: 受付前 → 受付中（5人を超えても申請できる）→ 調整中（超えた日の当該者だけが変更できる）→ 締め切り
// 受付期間・調整期間の日付を入れると、その日付で自動的に切り替わる（ボタンで手動に切り替えることもできる）
const ROUND_STATUS = ['before', 'open', 'adjust', 'closed'];

// ---- 勤務変更 ----
// kind: swap＝交代（自分の勤務と相手の勤務を同時に入れ替える）／hand＝受け渡し（日直・夜勤・残り当番を、交換せずに一方へ渡す）
//       furi＝振休の交換（2人の振休の日を入れ替える。片方は次回への繰越の振休でもよい）／self＝自分の勤務の変更
//       hourly＝時間休／revert＝承認後の取り消し（承認済みの申請を元に戻す。元の申請と同じ人の承認が必要）
//       want＝募集（相手を決めずに、自分の日直・夜勤・残り当番の交代・引き受けを全員に募る。だれかが申し出ると swap か hand になる）
//       absence＝急な休み（病欠など、あとからの届けも可。日直・夜勤・残り当番の日は代わりに入った人も記録。承認者・システム管理者の代理入力はそのまま承認済み）
// status: wait_partner（受け手の承認待ち）→ wait_approver（承認者の承認待ち）→ approved（承認・実績に反映）
//         rejected（却下）／withdrawn（申請者が取り下げ）
//         募集: recruiting（募集中）→ 引き受けの申し出なら wait_approver、交代の申し出なら wait_requester（申請者の確認待ち）→ wait_approver
//               申請者が断る・申し出た人が取り消すと recruiting に戻る（元の募集の内容は want 列に残す）
const CHANGE_KINDS = { swap: '交代', hand: '受け渡し', furi: '振休の交換', self: '自分の勤務の変更', hourly: '時間休', revert: '承認後の取り消し', want: '募集', absence: '急な休み' };
const CHANGE_STATUS = { recruiting: '募集中', wait_requester: '申請者の確認待ち', wait_partner: '受け手の承認待ち', wait_approver: '承認者の承認待ち',
  approved: '承認済み', rejected: '却下', withdrawn: '取り下げ' };
const PENDING_STATUS = ['recruiting', 'wait_requester', 'wait_partner', 'wait_approver'];   // 終わっていない申請（同じマスに新しい申請を出せない）
const WANT_ACCEPT = { any: '交代でも引き受けでもよい', hand: '引き受けてほしい（交換なし）', swap: '交代してほしい（相手の勤務と交換）' };
const SWAP_MARKS = ['', '×', '○', '入', '明', '残'];              // 交代で入れ替えられる記号
const SWAP_DUTIES = ['○', '入', '残'];                           // 交代で渡す・引き受ける勤務（日直・夜勤・残り当番）
const SELF_MARKS = ['', '有', '夏', '特', '業', '出', '研', '×'];   // 自分の勤務の変更で使える記号
// 急な休み: 勤務表に入れる記号（休みの扱い。今ある記号だけ）と理由。勤務表のマスは記号のままで、画面では「有・急」のように出す
const ABSENCE_MARKS = { '有': '有（年次有給休暇）', '特': '特（特別休暇）', '夏': '夏（夏期休暇）' };
const ABSENCE_CAUSES = { sick: '本人の病気・けが', child: '子の看護', family: '家族の看護・介護', bereave: '忌引', other: 'その他' };
const ABSENCE_MAX_DAYS = 31;
const MAX_STREAK = 6;                                            // 連続勤務は6日まで
const FURI_AFTER_DAYS = 14, FURI_BEFORE_DAYS = 7;                // 振休の付与期限

// ---- 時間休（時間単位の有給。遅く来る・早く帰る・途中で抜けるの3通り）----
// 勤務表のマスには「有12-17」（12時から17時まで休む）の形で入れる。勤務の日として扱い、休み人数には数えない。
// 取る時間は1時間単位（始業・終業・休憩の時刻から計算し、1時間に満たない端数は切り上げ）。
// 年度ごとの上限は「yearDays 日 × dayHours 時間」（申請中のものも含めて数える）
// 休憩は2通りまで（例: 12:00〜13:00 または 13:00〜14:00）。申請するときに、その日の休憩を選ぶ
const HOURLY_DEFAULT = { start: '8:15', end: '17:00', breakFrom: '12:00', breakTo: '13:00', break2From: '13:00', break2To: '14:00',
  dayHours: 8, yearDays: 5, yearStartMonth: 4 };
// ---- 今日の配置表（ホワイトボードの代わり）----
// 場所の枠（area）は決まった5つ。その中の場所（病棟など）は、システム管理者が「配置表の設定」で足す・直す
const BOARD_AREAS = { top: '上の段', left: '中の段（左）', center: 'セントラル', office: '事務', ward: '病棟課' };
// 勤務表から自動で決まる欄。x_none＝いつもの場所が決まっていない人、x_rest＝土日祝の休み
const BOARD_AUTO = { x_ake: '明け', x_iri: '入り', x_furi: '代休', x_yu: '有休等', x_out: '出張・研修など', x_etc: '時短・その他', x_rest: '休み', x_none: '場所が決まっていない人' };
const BOARD_COLORS = ['white', 'yellow', 'yline', 'red', 'blue', 'green', 'orange'];
const BOARD_EDIT = { all: 'ログインした人はだれでも', approver: '承認者・システム管理者だけ' };
// はじめの場所。内線番号はここに書かず、「配置表の設定」で入れる（このファイルは公開の場所にも置かれるため）
const BOARD_DEFAULT = {
  editBy: 'all', people: {},
  places: [['p1', '部長', 'top'], ['p2', '薬事管理課', 'top'], ['p3', 'NST', 'top'], ['p4', '外来ケモ室', 'top'], ['p5', '緩和', 'top'],
    ['p6', '（名前を設定）', 'left'], ['p7', '支援センター', 'left'], ['p8', 'セントラル', 'center'], ['p9', '事務', 'office']]
    .concat(['3A', '4A', '5A', '6A', '3B', '4B', '5B', '6B', '3C・D', '4C', '5C', '6C', '7A', '4D', '5D', '6D', 'NICU'].map((n, i) => ['w' + (i + 1), n, 'ward']))
    .map(a => ({ id: a[0], name: a[1], area: a[2], phone: '' })),
  tags: ['NST午前', 'NST午後', 'ICT 10:00〜12:00', 'AST 14:00〜', 'APS 8:30〜10:00'].map((t, i) => ({ id: 't' + (i + 1), text: t, wd: {} })),
};

const HOURLY_WAYS = { late: '遅く来る', early: '早く帰る', middle: '途中で抜ける' };

// ------------------------------------------------------------
// 画面の配信
// ------------------------------------------------------------
function doGet() {
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('勤務管理アプリ')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// ------------------------------------------------------------
// 初期設定（スクリプトエディタから1回だけ実行）
// ------------------------------------------------------------
// 下の「スクリプトエディタから実行」の関数は、名前が _ で終わらないため、そのままでは画面（ログイン前の人のブラウザも）から呼べてしまう。
// 必ずはじめにこれを呼び、このスクリプトの持ち主が実行しているときだけ動くようにする
function editorOnly_() {
  const who = Session.getActiveUser().getEmail(), owner = Session.getEffectiveUser().getEmail();
  if (!who || who !== owner) throw new Error('この処理は、スクリプトエディタからだけ実行できます。');
}
function 初期設定() {
  editorOnly_();
  const users = rows_('users');
  if (users.some(u => hasRole_(u, 'sysadmin'))) {
    Logger.log('システム管理者はすでに登録されています。パスワードを忘れた場合は「管理者パスワード再発行」を実行してください。');
    return;
  }
  const pw = tempPassword_();
  const salt = Utilities.getUuid();
  const now = new Date().toISOString();
  writeRow_('users', { id: 'admin', name: 'システム管理者', team: '', roles: 'sysadmin', salt: salt,
    hash: hash_(salt, pw), active: '1', mustChange: '1', createdAt: now, updatedAt: now });
  log_(null, '初期設定', 'システム管理者 admin を作成');
  Logger.log('システム管理者を作成しました。ID: admin ／ 初期パスワード: ' + pw + '（初回ログイン時に変更します）');
  return { id: 'admin', password: pw };
}

// システム管理者がパスワードを忘れたとき（スクリプトエディタから実行）
function 管理者パスワード再発行() {
  editorOnly_();
  const admins = rows_('users').filter(u => hasRole_(u, 'sysadmin'));
  if (!admins.length) { Logger.log('システム管理者がいません。「初期設定」を実行してください。'); return; }
  const out = admins.map(u => {
    const pw = tempPassword_();
    u.salt = Utilities.getUuid(); u.hash = hash_(u.salt, pw); u.mustChange = '1'; u.active = '1';
    u.updatedAt = new Date().toISOString();
    writeRow_('users', u);
    log_(null, '管理者パスワード再発行', u.id);
    Logger.log('ID: ' + u.id + ' ／ 新しい仮パスワード: ' + pw);
    return { id: u.id, password: pw };
  });
  CacheService.getScriptCache().remove('fail_admin');
  return out;
}

// 試験で入れたデータを消して、本番を始めるとき（スクリプトエディタから1回だけ実行）
// - 消す前に、スプレッドシートを丸ごと複製して控えを残す（実行ログに控えのURLが出る）
// - 消すもの: 勤務表・確定版・過去の勤務表・期間と受付の設定・希望休の申請・勤務変更・お知らせ・操作記録・配置表の毎日の記録
// - 残すもの: スタッフのID・パスワード・権限、時間休の設定、メール通知の設定、配置表の設定
function 試験データを消す() {
  editorOnly_();
  const ss = db_();
  const keepHourly = docGet_('hourly'), keepMail = docGet_('mail'), keepBoard = docGet_('board');
  const copy = ss.copy('勤務管理データ（試験の控え ' + todayJst_() + '）');
  ['docs', 'archives', 'requests', 'changes', 'notices', 'log', 'boards'].forEach(name => {
    const sh = ss.getSheetByName(name);
    if (sh && sh.getLastRow() > 1) sh.deleteRows(2, sh.getLastRow() - 1);
  });
  Object.keys(DOC_MEMO).forEach(k => { delete DOC_MEMO[k]; });
  if (keepHourly) docPut_('hourly', keepHourly);
  if (keepMail) docPut_('mail', keepMail);
  if (keepBoard) docPut_('board', keepBoard);
  log_(null, '試験データの消去', '控え: ' + copy.getName());
  Logger.log('試験データを消しました。スタッフのIDと、時間休・メール通知・配置表の設定は残っています。');
  Logger.log('消す前の控え: ' + copy.getName() + ' ' + copy.getUrl());
  return { copy: copy.getName(), url: copy.getUrl() };
}

// 承認者へのメール通知を使えるようにする（スクリプトエディタから1回実行）。
// メールを送る許可と、5分ごとの自動実行の登録をする。いつ・だれに送るかは、アプリの「メール通知の設定」で決める
function メール通知の準備() {
  editorOnly_();
  const rest = MailApp.getRemainingDailyQuota();
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'mailTick').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('mailTick').timeBased().everyMinutes(5).create();
  Logger.log('準備ができました（今日あと' + rest + '通まで送れます）。アプリをデプロイしてから、メニューの「メール通知の設定」で時刻などを決めてください。');
}

// ------------------------------------------------------------
// ログイン・ログアウト
// ------------------------------------------------------------
function login(id, password) {
  try {
    id = String(id || '').trim();
    const cache = CacheService.getScriptCache();
    const failKey = 'fail_' + id;
    const fails = Number(cache.get(failKey) || 0);
    if (fails >= LOGIN_MAX_FAIL) throw new Error('パスワードを続けて間違えたため、15分ほどログインできません。');
    const u = findUser_(id);
    if (!u || u.active !== '1' || hash_(u.salt, String(password || '')) !== u.hash) {
      cache.put(failKey, String(fails + 1), LOGIN_LOCK_SECONDS);
      throw new Error('IDまたはパスワードが違います。');
    }
    cache.remove(failKey);
    const token = Utilities.getUuid() + Utilities.getUuid();
    cache.put('sess_' + token, u.id, SESSION_SECONDS);
    log_(u, 'ログイン', '');
    return { ok: true, data: { token: token, me: profile_(u) } };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 画面からの操作はすべてここを通す（ログインと権限をサーバー側で確認）
function api(token, action, payload) {
  try {
    const def = ACTIONS[action];
    if (!def) throw new Error('不明な操作です: ' + action);
    const me = requireSession_(token);
    if (def.role && !hasRole_(me, def.role)) throw new Error('この操作をする権限がありません。');
    if (needsSetup_(me) && !def.allowBeforeChange) throw new Error(needStaffNo_(me) && me.mustChange !== '1' ? '先に職員番号（6桁の数字）を登録してください。' : '先にパスワードを変更してください。');
    return { ok: true, data: def.run(me, payload || {}, token) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

const ACTIONS = {
  me: { allowBeforeChange: true, run: me => profile_(me) },

  logout: { allowBeforeChange: true, run: (me, p, token) => {
    CacheService.getScriptCache().remove('sess_' + token);
    log_(me, 'ログアウト', '');
    return true;
  } },

  // パスワードと職員番号（＝ログインID）の変更。はじめてのときは両方とも必須
  changePassword: { allowBeforeChange: true, run: (me, p, token) => withLock_(() => {
    if (hash_(me.salt, String(p.current || '')) !== me.hash) throw new Error('今のパスワードが違います。');
    const oldId = me.id;
    const newId = String(p.newId === undefined ? '' : p.newId).trim();
    const changeId = newId !== '' && newId !== oldId;
    if (changeId) {
      if (!isStaffNo_(newId)) throw new Error('職員番号は6桁の数字で入れてください。');
      if (findUser_(newId)) throw new Error('職員番号「' + newId + '」はすでに使われています。番号を確かめてください。');
    } else if (needStaffNo_(me)) {
      throw new Error('職員番号（6桁の数字）を入れてください。');
    }
    const next = String(p.next || '');
    const changePw = next !== '' || me.mustChange === '1';
    if (changePw) {
      checkPasswordRule_(next);
      if (next === String(p.current)) throw new Error('今と同じパスワードにはできません。');
    } else if (!changeId) {
      throw new Error('新しいパスワードか、新しい職員番号を入れてください。');
    }
    if (changePw) { me.salt = Utilities.getUuid(); me.hash = hash_(me.salt, next); me.mustChange = ''; }
    if (changeId) me.id = newId;
    me.updatedAt = new Date().toISOString();
    writeRow_('users', me);
    if (changeId) {
      // 今のログインを新しい番号に付け替える（ほかの端末のログインは切れる）
      const cache = CacheService.getScriptCache();
      cache.put('sess_' + token, newId, SESSION_SECONDS);
      cache.remove('fail_' + oldId);
    }
    log_(me, changeId && changePw ? 'パスワード・職員番号の変更' : changeId ? '職員番号の変更' : 'パスワード変更',
      changeId ? 'ID ' + oldId + ' → ' + newId : '');
    return profile_(me);
  }) },

  // ---- システム管理者: スタッフ・権限 ----
  listUsers: { role: 'sysadmin', run: () => rows_('users').map(publicUser_) },

  saveUser: { role: 'sysadmin', run: (me, p, token) => withLock_(() => {
    const id = String(p.id || '').trim();
    const name = String(p.name || '').trim();
    if (!id || !name) throw new Error('IDと名前を入れてください。');
    if (!isValidId_(id)) throw new Error('IDは職員番号（6桁の数字）か、仮のID（半角の英数字）で入れてください。');
    const roles = normalizeRoles_(p.roles);
    const now = new Date().toISOString();
    const origId = p.isNew ? id : String(p.origId || id).trim();
    let u = findUser_(origId);
    let password = null;
    if (p.isNew) {
      if (u) throw new Error('ID「' + id + '」はすでに使われています。');
      password = tempPassword_();
      const salt = Utilities.getUuid();
      u = { id: id, salt: salt, hash: hash_(salt, password), mustChange: '1', createdAt: now };
    } else if (!u) {
      throw new Error('ID「' + origId + '」のスタッフが見つかりません。');
    } else if (id !== origId) {
      if (findUser_(id)) throw new Error('ID「' + id + '」はすでに使われています。');
    }
    const before = u._row ? publicUser_(u) : null;
    u.id = id;
    u.name = name; u.team = String(p.team || '').trim(); u.roles = roles;
    u.active = p.active === false ? '' : '1'; u.updatedAt = now;
    guardLastAdmin_(u);
    writeRow_('users', u);
    if (!p.isNew && origId === me.id && id !== origId) CacheService.getScriptCache().put('sess_' + token, id, SESSION_SECONDS);
    log_(me, p.isNew ? 'スタッフ追加' : 'スタッフ変更', describeUserChange_(before, publicUser_(u)));
    return { user: publicUser_(u), password: password };
  }) },

  // スタッフの削除（元に戻せない）。申請・勤務変更・勤務表の記録は名前で残る
  deleteUser: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    const u = findUser_(String(p.id || ''));
    if (!u) throw new Error('スタッフが見つかりません。');
    if (u.id === me.id) throw new Error('自分自身は削除できません。');
    guardLastAdmin_(Object.assign({}, u, { active: '' }));
    sheet_('users').deleteRow(u._row);
    CacheService.getScriptCache().remove('fail_' + u.id);
    log_(me, 'スタッフ削除', u.id + ' ' + u.name + '（' + (u.team || 'チームなし') + '）');
    return true;
  }) },

  bulkAddUsers: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    // 1行に「チーム名: 名前、名前、…」。IDは start から連番
    const lines = String(p.text || '').split('\n').map(s => s.trim()).filter(Boolean);
    const list = [];
    for (const line of lines) {
      const sep = line.search(/[:：]/);
      const team = sep >= 0 ? line.slice(0, sep).trim() : '';
      const body = sep >= 0 ? line.slice(sep + 1) : line;
      body.split(/[、,，\s]+/).forEach(raw => list.push({ name: raw, team: team }));
    }
    const r = createTempUsers_(list, Number(p.start) || 0);
    log_(me, 'スタッフ一括追加', r.created.length + '人' + (r.skipped.length ? '（登録済みのため省略: ' + r.skipped.join('、') + '）' : ''));
    return r;
  }) },

  // 勤務表の名簿（読み込んだ勤務表作成アプリのチーム編成）にいて、まだIDがない人をまとめて登録する
  rosterAddUsers: { role: 'sysadmin', run: (me) => withLock_(() => {
    const c = ctx_();
    const teams = Array.isArray(c.settings.teams) ? c.settings.teams : [];
    const list = [];
    teams.forEach(t => (t[1] || []).forEach(n => list.push({ name: n, team: String(t[0] || '') })));
    if (!list.length) throw new Error('勤務表の名簿がありません。先に「勤務表作成アプリのJSONを読み込む」を行ってください。');
    const r = createTempUsers_(list, 0);
    // 有効なIDがある人は飛ばしたことを知らせない（無効のIDと名前が重なった人だけ知らせる）
    const inactive = new Set(rows_('users').filter(u => u.active !== '1').map(u => u.name));
    r.skipped = r.skipped.filter(n => inactive.has(n));
    log_(me, 'スタッフを名簿から登録', r.created.length + '人');
    return r;
  }) },

  resetPassword: { role: 'sysadmin', run: (me, p) => {
    const u = findUser_(String(p.id || ''));
    if (!u) throw new Error('スタッフが見つかりません。');
    const password = tempPassword_();
    u.salt = Utilities.getUuid(); u.hash = hash_(u.salt, password); u.mustChange = '1';
    u.updatedAt = new Date().toISOString();
    writeRow_('users', u);
    CacheService.getScriptCache().remove('fail_' + u.id);
    log_(me, 'パスワード再発行', u.id + ' ' + u.name);
    return { id: u.id, name: u.name, password: password };
  } },

  listLog: { role: 'sysadmin', run: (me, p) => {
    const all = rows_('log');
    const n = Math.min(Number(p.limit) || 300, 2000);
    return all.slice(-n).reverse().map(r => ({ at: r.at, userId: r.userId, userName: r.userName, action: r.action, detail: r.detail }));
  } },

  // ---- 希望休の申請（スタッフ本人）----
  reqView: { run: me => {
    const c = ctx_();
    const effOf = effective_(c);
    const names = allNames_(c);
    const rest = d => isRestDay_(c, d);
    const counts = {};
    c.dates.forEach(d => { if (!rest(d)) counts[d] = names.filter(n => isCountMark_(effOf(n)[d])).length; });
    const myData = c.wf.published ? (c.data[me.name] || {}) : {};
    const myFuri = c.wf.flow === 'duty_first' && c.wf.published
      ? Object.keys(c.data[me.name] || {}).filter(d => c.dateSet.has(d) && isMovableFuri_((c.data[me.name] || {})[d])).sort()
        .map(d => ({ date: d, label: c.data[me.name][d] }))
      : [];
    return {
      period: periodInfo_(c),
      flow: c.wf.flow, flowLabel: FLOW_LABELS[c.wf.flow], published: !!c.wf.published,
      rounds: rounds_(c.wf), cap: DAY_CAP, counts: counts,
      types: { weekday: weekdayTypes_(c.wf, false), rest: ['×'] },
      my: { name: me.name, inRoster: names.indexOf(me.name) >= 0, marks: myData, furi: myFuri,
            requests: c.reqs.filter(r => r.name === me.name).map(publicReq_), overDays: overDaysFor_(c, me.name),
            adjustMember: rounds_(c.wf).some(r => r.status === 'adjust' && ((c.wf.involved || {})[r.id] || []).indexOf(me.name) >= 0) },
    };
  } },

  // メニューに出す注意（自分が申請している日が人数を超えているか）
  reqAlerts: { run: me => {
    const c = ctx_();
    return { overDays: overDaysFor_(c, me.name).length, adjusting: rounds_(c.wf).some(r => r.status === 'adjust') };
  } },

  reqSave: { run: (me, p) => withLock_(() => {
    const c = ctx_();
    const admin = hasRole_(me, 'sysadmin');
    const name = p.name && p.name !== me.name ? (admin ? String(p.name) : null) : me.name;
    if (!name) throw new Error('ほかの人の申請はシステム管理者だけが入れられます。');
    const req = { kind: p.kind === 'move' ? 'move' : 'leave', date: String(p.date || ''), type: String(p.type || ''), fromDate: String(p.fromDate || '') };
    const err = checkRequest_(c, name, req, admin, !!(admin && p.force));
    if (err) throw new Error(err);
    // 同じ日（移動は同じ振休）の申請は置き換える
    const now = new Date().toISOString();
    c.reqs.filter(r => r.name === name && (req.kind === 'move' ? (r.kind === 'move' && r.fromDate === req.fromDate) || r.date === req.date : r.date === req.date))
      .forEach(r => { r.status = 'cancelled'; r.updatedAt = now; r.by = me.id; writeRow_('requests', r); });
    const u = rows_('users').find(x => x.name === name);
    const row = { id: Utilities.getUuid().slice(0, 8), name: name, userId: u ? u.id : '', date: req.date, type: req.kind === 'move' ? '振休移動' : req.type,
      kind: req.kind, fromDate: req.kind === 'move' ? req.fromDate : '', status: 'active', createdAt: now, updatedAt: now, by: me.id };
    writeRow_('requests', row);
    log_(me, '希望休の申請', name + ' ' + (req.kind === 'move' ? '振休移動 ' + req.fromDate + '→' + req.date : req.date + ' ' + req.type) + (p.force ? '（勤務表との重なりを超えて登録）' : ''));
    // 上限を超えたら申請した人に知らせる（同じ日に申請している人の画面にも注意が出る）
    c.reqs.push(row);
    const over = overDays_(c)[req.date];
    return { req: publicReq_(row), warning: over
      ? Number(req.date.slice(5, 7)) + '/' + Number(req.date.slice(8, 10)) + 'は休みが' + over.count + '人になり、上限（' + DAY_CAP + '人）を超えています。同じ日に申請している人に注意が表示されます。受付期間中または調整期間に、申請している人どうしで相談して調整してください。'
      : '' };
  }) },

  reqCancel: { run: (me, p) => withLock_(() => {
    const c = ctx_();
    const admin = hasRole_(me, 'sysadmin');
    const r = c.reqs.find(x => x.id === String(p.id || ''));
    if (!r) throw new Error('取り消す申請が見つかりません（すでに取り消されたか、勤務表に取り込み済みです）。');
    if (!admin) {
      if (r.name !== me.name) throw new Error('自分の申請だけ取り消せます。');
      const rd = roundFor_(c.wf, isRestDay_(c, r.date));
      if (!rd || (rd.status !== 'open' && rd.status !== 'adjust')) throw new Error('受付・調整の期間が終わっているため取り消せません。システム管理者に連絡してください。');
    }
    r.status = 'cancelled'; r.updatedAt = new Date().toISOString(); r.by = me.id;
    writeRow_('requests', r);
    log_(me, '希望休の取り消し', r.name + ' ' + (r.kind === 'move' ? '振休移動 ' + r.fromDate + '→' + r.date : r.date + ' ' + r.type));
    return true;
  }) },

  // ---- システム管理者: 期間・流れ・受付 ----
  wfGet: { role: 'sysadmin', run: () => {
    const c = ctx_();
    const roster = rosterNames_(c);
    const userNames = rows_('users').filter(u => u.active === '1').map(u => u.name);
    return {
      period: periodInfo_(c), flow: c.wf.flow, split: c.wf.split !== false, published: !!c.wf.published,
      flowLabels: FLOW_LABELS, rounds: rounds_(c.wf), involved: c.wf.involved || {}, today: todayJst_(),
      hasState: !!docGet_('state'), cells: Object.keys(c.data).reduce((a, n) => a + Object.keys(c.data[n] || {}).length, 0),
      activeRequests: c.reqs.length,
      rosterWithoutUser: roster.filter(n => userNames.indexOf(n) < 0),
      usersNotInRoster: roster.length ? userNames.filter(n => roster.indexOf(n) < 0 && n !== 'システム管理者') : [],
    };
  } },

  wfSave: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    const wf = Object.assign(defaultWorkflow_(), docGet_('workflow') || {});
    const before = JSON.stringify(rounds_(wf)) + wf.flow + wf.published;
    if (p.flow) { if (!FLOW_LABELS[p.flow]) throw new Error('流れの指定が正しくありません。'); wf.flow = p.flow; }
    if (p.split !== undefined) wf.split = !!p.split;
    if (p.published !== undefined) wf.published = !!p.published;
    Object.keys(p.status || {}).forEach(id => {
      if (p.status[id] === 'auto') delete wf.status[id];
      else if (ROUND_STATUS.indexOf(p.status[id]) >= 0) wf.status[id] = p.status[id];
    });
    Object.keys(p.sched || {}).forEach(id => {
      const s = Object.assign({}, wf.sched[id] || {}, p.sched[id]);
      ['openFrom', 'openTo', 'adjustTo'].forEach(k => { s[k] = /^\d{4}-\d{2}-\d{2}$/.test(String(s[k] || '')) ? s[k] : ''; });
      if (s.openFrom && s.openTo && s.openFrom > s.openTo) throw new Error('受付期間の終わりは、始まりより後にしてください。');
      if (s.openTo && s.adjustTo && s.openTo >= s.adjustTo) throw new Error('調整期間の終わりは、受付期間の終わりより後にしてください。');
      wf.sched[id] = s;
    });
    docPut_('workflow', wf);
    if (before !== JSON.stringify(rounds_(wf)) + wf.flow + wf.published)
      log_(me, '流れ・受付の変更', FLOW_LABELS[wf.flow] + '／' + rounds_(wf).map(r => r.label + ':' + statusLabel_(r.status)).join('、') + (wf.flow === 'duty_first' ? '／仮の勤務表' + (wf.published ? '公開中' : '非公開') : ''));
    return true;
  }) },

  periodSave: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    const start = String(p.start || ''), end = String(p.end || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) throw new Error('開始日と終了日を入れてください。');
    if (start > end) throw new Error('終了日は開始日より後にしてください。');
    const [sy, sm] = start.split('-').map(Number), [ey, em, ed] = end.split('-').map(Number);
    const span = (ey * 12 + em) - (sy * 12 + sm);
    if (span > 5) throw new Error('期間は6か月以内にしてください。');
    const months = [];
    for (let i = 0; i <= span; i++) months.push(((sm - 1 + i) % 12) + 1);
    const lastDay = new Date(ey, em, 0).getDate();
    const state = docGet_('state') || { schedule: {}, settings: {}, memo: '' };
    state.settings = state.settings || {};
    const old = state.settings.period || {};
    state.settings.period = { year: sy, months: months, extraDates: old.extraDates || [], extraLabel: old.extraLabel || '追加日程',
      start: start.slice(8) === '01' ? null : start, end: ed === lastDay ? null : end };
    saveState_(state);
    log_(me, '期間の設定', start + '〜' + end);
    return periodInfo_(ctx_());
  }) },

  // 勤務表作成アプリの「JSON書出」ファイルを読み込む（移行用・第2段階の後半までの橋渡し）
  stateImport: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    const b = p.backup;
    if (!b || !b.isKinmuBackup) throw new Error('勤務表作成アプリの「JSON書出」で作ったファイル（kinmu_backup.json）を選んでください。');
    const old = docGet_('state');
    saveState_({ schedule: b.schedule || {}, settings: b.settings || {}, memo: b.memo || '', rev: old ? old.rev || 0 : 0 });
    if (Array.isArray(b.archive)) docPut_('archive', b.archive, 'archives');
    const c = ctx_();
    const cells = Object.keys(c.data).reduce((a, n) => a + Object.keys(c.data[n] || {}).length, 0);
    log_(me, '勤務表データの読み込み', periodInfo_(c).label + '・' + cells + 'マス・過去の勤務表' + (b.archive || []).length + '件');
    return { period: periodInfo_(c), cells: cells, archive: (b.archive || []).length, staff: rosterNames_(c).length };
  }) },

  stateExport: { role: 'sysadmin', run: (me, p) => {
    const state = docGet_('state') || { schedule: {}, settings: {}, memo: '' };
    if (p.forDownload) log_(me, '勤務表データの書き出し', '');
    // GASは名前が「__」で終わる項目を画面と受け渡しできないため、目印は isKinmuBackup で送る（画面側で __kinmu_backup__ に戻す）
    return { isKinmuBackup: true, schedule: state.schedule || {}, memo: state.memo || '', archive: docGet_('archive', 'archives') || [],
             settings: state.settings || {}, rev: state.rev || 0,
             flow: Object.assign(defaultWorkflow_(), docGet_('workflow') || {}).flow };
  } },

  // 勤務表の作成画面（勤務表作成アプリ）からの自動保存。読み込んだときの版（rev）と違えば保存しない
  stateSave: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    const b = p.backup;
    if (!b || !b.isKinmuBackup) throw new Error('保存する内容が正しくありません。');
    const cur = docGet_('state');
    if ((cur ? cur.rev || 0 : 0) !== Number(p.rev))
      throw new Error('【更新の衝突】勤務表がほかの操作（申請の取り込み・期間の変更など）で更新されました。最新の内容を読み込み直します（直前に行った変更は保存されていないので、もう一度行ってください）。');
    const rev = saveState_({ schedule: b.schedule || {}, settings: b.settings || {}, memo: b.memo || '', rev: cur ? cur.rev || 0 : 0 });
    if (Array.isArray(b.archive)) docPut_('archive', b.archive, 'archives');
    // 操作記録は30分に1回まで（自動保存のたびに記録しない）
    const cache = CacheService.getScriptCache();
    if (!cache.get('statesave_' + me.id)) { cache.put('statesave_' + me.id, '1', 1800); log_(me, '勤務表の編集', '勤務表の作成画面で変更'); }
    return { rev: rev };
  }) },

  // ---- 確定・配布 ----
  scheduleConfirm: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    const pl = p.payload;
    if (!pl || !pl.period || !pl.data || !Array.isArray(pl.teams)) throw new Error('確定する内容が正しくありません。');
    const old = docGet_('confirmed');
    const sameLabel = old && old.label === pl.label;
    const prev = docGet_('confirmedPrev');
    // 同じ期間の版が「前の勤務表」側にあれば（期間をまたいで確定し直したとき）、その続きの版にする
    const base = sameLabel ? old : prev && prev.label === String(pl.label) ? prev : null;
    const doc = Object.assign({ rev: base ? (base.rev || 1) + 1 : 1, label: String(pl.label), confirmedAt: new Date().toISOString(), by: me.name },
      confirmBody_(pl));
    if (p.provisional) doc.provisional = true;   // 仮の確定（希望休の受付中。勤務変更も受け付ける）
    // 別の期間を確定したら、それまでの勤務表は「前の勤務表」として残す（期間が終わるまで、見る・勤務変更ができる）
    if (old && !sameLabel) docPut_('confirmedPrev', old);
    else if (prev && prev.label === doc.label) docDelete_('confirmedPrev');
    docPut_('confirmed', doc);
    docPut_('confirmed:' + doc.label + ':' + doc.rev, doc, 'archives');   // 確定した版はすべて残す（実績の比較用）
    if (doc.provisional) {
      // 仮の確定では、スタッフの申請画面にも日直・夜勤・振休を見せる
      const wf = Object.assign(defaultWorkflow_(), docGet_('workflow') || {});
      if (!wf.published) { wf.published = true; docPut_('workflow', wf); }
    }
    log_(me, doc.provisional ? '勤務表の仮の確定・配布' : '勤務表の確定・配布', doc.label + ' 第' + doc.rev + '版' + (doc.provisional ? '（仮）' : '') + (pl.warnings ? '（警告' + pl.warnings + '件が残った状態）' : ''));
    return { rev: doc.rev, label: doc.label, confirmedAt: doc.confirmedAt, provisional: !!doc.provisional };
  }) },

  // これから確定する内容が、今の確定版と同じかどうか（同じなら画面で確かめてから確定し直す）
  scheduleSame: { role: 'sysadmin', run: (me, p) => {
    const pl = p.payload;
    const old = pl ? confByLabel_(String(pl.label), true) : null;
    if (!pl || !old) return { same: false };
    return { same: stableJson_(confirmBody_(old)) === stableJson_(confirmBody_(pl)), rev: old.rev || 1, confirmedAt: old.confirmedAt, provisional: !!old.provisional };
  } },

  // 確定版に、確定後に承認された勤務変更を重ねた「実績」を返す（変更したマスは changed に入る）
  scheduleView: { run: (me, p) => {
    const list = activeConfs_();
    const doc = (p && p.label ? list.find(d => d.label === String(p.label)) : null) || defaultConf_(list);
    if (!doc) return { confirmed: null, schedules: [] };
    const act = actual_(doc);
    const dates = periodDates_(doc.period).map(d => ({ date: d, dow: dowOf_(d), rest: confRest_(doc, d), holiday: doc.holidays[d] || '' }));
    // この機能より前に確定した版には「前回繰越」が入っていないので、同じ期間の勤務表作成アプリのデータから一度だけ入れておく
    // （あとで次の期間の作成を始めて、勤務表作成アプリの前回繰越が変わっても、今の期間の表示が変わらないように）
    if (!Array.isArray(doc.prevCarry)) {
      const pc = prevCarry_(doc);
      if (pc.length) withLock_(() => {
        const key = doc._key, d2 = docGet_(key);
        if (d2 && d2.label === doc.label && d2.rev === doc.rev && !Array.isArray(d2.prevCarry)) { d2.prevCarry = pc; docPut_(key, d2); }
      });
    }
    const fs = furiState_(doc, act.data);
    delete doc._prev; delete doc._out; delete doc._key;
    return { confirmed: Object.assign({}, doc, { data: act.data }), changed: act.changed, sudden: suddenFor_(act.sudden, me), dates: dates, schedules: schedulesInfo_(list),
      furi: { rights: fs.rights, orphans: fs.orphans, kibouUnmatched: fs.kibouUnmatched } };
  } },

  // ---- 勤務変更 ----
  chgPreview: { run: (me, p) => {
    const conf = confForPayload_(p);
    return buildChange_(conf, actual_(conf).data, me, p);
  } },

  chgCreate: { run: (me, p) => withLock_(() => {
    const conf = confForPayload_(p);
    const ch = buildChange_(conf, actual_(conf).data, me, p);
    // 同じマスに承認待ちの申請があれば受け付けない（先に承認・却下・取り下げを済ませる）
    checkBusy_(ch.cells, '');
    const reason = String(p.reason || '').trim();
    // 急な休みは、条件から外れても理由は要らない（休んだことの記録のため）
    if (ch.deviations.length && reason.length < 5 && ch.kind !== 'absence') throw new Error('条件から外れる変更のため、理由を5文字以上で書いてください。');
    const now = new Date().toISOString();
    const row = { id: Utilities.getUuid().slice(0, 8), kind: ch.kind, requester: ch.who || me.name, requesterId: ch.proxy ? '' : me.id, partner: ch.partner || '',
      status: ch.kind === 'want' ? 'recruiting' : ch.partner ? 'wait_partner' : 'wait_approver', cells: JSON.stringify(ch.cells), summary: ch.summary,
      deviations: JSON.stringify(ch.deviations), reason: (ch.deviations.length && ch.kind !== 'absence') || ch.kind === 'revert' ? reason.slice(0, 500) : '', createdAt: now, updatedAt: now, revertOf: ch.revertOf || '', label: conf.label,
      want: ch.want ? JSON.stringify(Object.assign({ cells: ch.cells, summary: ch.summary }, ch.want)) : '',
      absence: ch.absence ? JSON.stringify(ch.absence) : '', furiAdj: ch.furiAdj ? JSON.stringify(ch.furiAdj) : '' };
    // 承認者・システム管理者が代わりに入れた急な休みは、そのまま承認済みにして反映する（代わりに入った人が自分のときはシステム管理者だけ）
    const coverNames = ch.absence ? ch.absence.covers.map(c => c.name) : [];
    if (ch.kind === 'absence' && ch.proxy && (hasRole_(me, 'sysadmin') || coverNames.indexOf(me.name) < 0)) {
      Object.assign(row, { status: 'approved', approverAt: now, approverBy: me.name + '（代理入力）', appliedAt: now });
      writeRow_('changes', row);
      applyToState_(ch.cells, null, conf);
      [row.requester].concat(coverNames).filter((v, i, a) => a.indexOf(v) === i).forEach(n => notify_(n, me.name + 'さんが急な休みを勤務表に入れました：' + ch.summary, 'chg', row.id, me));
      log_(me, '急な休みの代理入力', ch.summary);
      return publicChange_(row, me);
    }
    writeRow_('changes', row);
    const kl = CHANGE_KINDS[ch.kind];
    if (ch.kind === 'absence') {
      notifyApprovers_(row, row.requester + 'さんの「急な休み」' + (ch.proxy ? '（' + me.name + 'さんが代理入力）' : '') + 'が承認者の承認待ちになりました：' + ch.summary, me);
      coverNames.filter((v, i, a) => a.indexOf(v) === i).forEach(n => notify_(n, row.requester + 'さんの急な休みで、あなたが代わりに入る（入った）記録が申請されました：' + ch.summary, 'chg', row.id, me));
      if (ch.proxy) notify_(row.requester, me.name + 'さんが、あなたの急な休みを入れました（承認待ち）：' + ch.summary, 'chg', row.id, me);
    } else if (ch.kind === 'want') {
      // 募集: その日に引き受けられそうな人（その日が空いていて、長期休暇でない人）全員に知らせる
      wantCandidates_(conf, actual_(conf).data, row).forEach(n => notify_(n, me.name + 'さんが、勤務を代わってくれる人を募集しています：' + ch.summary +
        (ch.want.note ? '（' + ch.want.note + '）' : '') + '。「勤務変更・追加の申請」の「募集中の勤務」から申し出られます。', 'chg', row.id, me));
    } else if (row.partner) notify_(row.partner, me.name + 'さんから「' + kl + '」の承認を頼まれました：' + ch.summary, 'chgme', row.id, me);
    else notifyApprovers_(row, me.name + 'さんの「' + kl + '」が承認者の承認待ちになりました：' + ch.summary, me);
    if (ch.kind === 'revert') {
      const orig = rows_('changes').find(x => x.id === ch.revertOf);
      if (orig && orig.requester !== me.name) notify_(orig.requester, me.name + 'さんが、あなたの申請の取り消しを申請しました：' + orig.summary, 'chg', row.id, me);
    }
    log_(me, '勤務変更の申請', CHANGE_KINDS[ch.kind] + '：' + ch.summary + (ch.deviations.length ? '（条件外' + ch.deviations.length + '件・理由あり）' : ''));
    return publicChange_(row, me);
  }) },

  chgList: { run: me => {
    const all = rows_('changes').slice().reverse();
    const approver = hasRole_(me, 'approver') || hasRole_(me, 'sysadmin');
    return {
      mine: all.filter(r => r.requester === me.name).map(r => publicChange_(r, me)),
      toMe: all.filter(r => r.partner === me.name).map(r => publicChange_(r, me)),
      wanted: wantedFor_(all, me),
      approvals: approver ? all.map(r => publicChange_(r, me)) : null,
      canApprove: approver, isAdmin: hasRole_(me, 'sysadmin'),
    };
  } },

  chgCounts: { run: me => {
    const all = rows_('changes');
    const approver = hasRole_(me, 'approver') || hasRole_(me, 'sysadmin');
    return {
      toMe: all.filter(r => r.partner === me.name && r.status === 'wait_partner').length,
      mine: all.filter(r => r.requester === me.name && r.status === 'wait_requester').length,   // 交代の申し出を確かめる
      wanted: all.filter(r => r.status === 'recruiting' && r.requester !== me.name && JSON.parse(r.want || '{}').date >= todayJst_()).length,
      approvals: approver ? all.filter(r => canApproveRow_(r, me)).length : 0,
    };
  } },

  // メニューの一番上に出す「あなたの対応待ち」と「あなたの申請中」（それぞれ何日たったか）
  homeTodo: { run: me => {
    const all = rows_('changes'), today = todayJst_();
    const approver = hasRole_(me, 'approver') || hasRole_(me, 'sysadmin');
    const item = (r, since, as) => ({ id: r.id, kind: r.kind, kindText: CHANGE_KINDS[r.kind] || r.kind, summary: hideCause_(r.summary, me), requester: r.requester, partner: r.partner,
      status: r.status, statusText: CHANGE_STATUS[r.status] || r.status, since: since, days: daysSinceJst_(since, today), as: as });
    const wantLive = r => r.status !== 'recruiting' || (JSON.parse(r.want || '{}').date || '') >= today;   // 日が過ぎた募集は出さない
    const todo = [];
    all.forEach(r => {
      if (r.status === 'wait_partner' && r.partner === me.name) todo.push(item(r, r.createdAt, 'partner'));
      else if (r.status === 'wait_requester' && r.requester === me.name) todo.push(item(r, r.offeredAt || r.createdAt, 'requester'));
      else if (approver && canApproveRow_(r, me)) todo.push(item(r, waitSince_(r), 'approver'));
    });
    const mine = all.filter(r => r.requester === me.name && PENDING_STATUS.indexOf(r.status) >= 0 && r.status !== 'wait_requester' && wantLive(r))
      .map(r => item(r, r.createdAt, 'mine'));
    const old = (a, b) => b.days - a.days || String(a.since).localeCompare(String(b.since));
    return { todo: todo.sort(old), mine: mine.sort(old) };
  } },

  chgDecide: { run: (me, p) => withLock_(() => {
    const r = rows_('changes').find(x => x.id === String(p.id || ''));
    if (!r) throw new Error('申請が見つかりません。');
    const admin = hasRole_(me, 'sysadmin');
    const approver = hasRole_(me, 'approver') || admin;
    const ok = p.decision === 'approve';
    const now = new Date().toISOString();
    const from = r.status;
    if (r.status === 'wait_requester') {
      // 募集への交代の申し出: 募集した人が受ける（→承認者へ）か、断る（→募集中に戻す）
      if (r.requester !== me.name && !admin) throw new Error('募集した人だけが、申し出を受けるか決められます。');
      if (ok) { r.status = 'wait_approver'; r.requesterAt = now; }
      else {
        const who = r.partner, sum = r.summary;
        resetWant_(r);
        writeRow_('changes', r);
        notify_(who, r.requester + 'さんが、あなたの交代の申し出を断りました' + (p.note ? '（' + String(p.note).slice(0, 200) + '）' : '') + '：' + sum, 'chgme', r.id, me);
        log_(me, '募集への申し出を断る', sum);
        return publicChange_(r, me);
      }
    } else if (r.status === 'wait_partner') {
      if (r.partner !== me.name && !admin) throw new Error('この申請の受け手だけが承認できます。');
      if (ok) { r.status = 'wait_approver'; r.partnerAt = now; r.partnerBy = me.name + (r.partner !== me.name ? '（システム管理者が代理）' : ''); }
    } else if (r.status === 'wait_approver') {
      if (!approver) throw new Error('承認者だけが承認できます。');
      const covers = r.absence ? (JSON.parse(r.absence).covers || []).map(c => c.name) : [];
      if (!admin && (r.requester === me.name || r.partner === me.name || covers.indexOf(me.name) >= 0)) throw new Error('自分が関わる変更は、ほかの承認者かシステム管理者が承認します。');
      if (ok) {
        // 申請したときから勤務表が変わっていないか確かめてから反映する
        const conf = confOfRow_(r);
        if (!conf) throw new Error('この申請の勤務表（' + (r.label || '確定版') + '）が見つかりません。期間が終わっている可能性があります。');
        const act = actual_(conf).data;
        const cells = JSON.parse(r.cells);
        const stale = cells.filter(x => ((act[x.name] || {})[x.date] || '') !== x.before);
        if (stale.length) throw new Error('申請したあとに勤務表が変わったため承認できません（' + stale.map(x => x.name + ' ' + md_(x.date)).join('、') + '）。却下して、申請し直してもらってください。');
        checkWithState_(conf, cells);   // 仮の確定のときは、勤務表の作成画面（希望休の取り込みなど）の変更とぶつからないか
        let orig = null;
        if (r.kind === 'revert') {
          orig = rows_('changes').find(x => x.id === r.revertOf);
          if (!orig || orig.revertedBy) throw new Error('取り消す元の申請が見つからないか、すでに取り消されています。');
        }
        r.status = 'approved'; r.approverAt = now; r.approverBy = me.name; r.appliedAt = now;
        applyToState_(cells, r.furiAdj ? JSON.parse(r.furiAdj) : null, conf);
        if (orig) { orig.revertedBy = r.id; orig.updatedAt = now; writeRow_('changes', orig); }
      }
    } else {
      throw new Error('この申請はすでに' + (CHANGE_STATUS[r.status] || r.status) + 'です。');
    }
    if (!ok) { r.status = 'rejected'; r.rejectedBy = me.name; r.note = String(p.note || '').slice(0, 200); }
    r.updatedAt = now;
    writeRow_('changes', r);
    // お知らせ: 申請者・相手（・取り消された元の申請の申請者）、承認者の番になったら承認者に
    const kl = CHANGE_KINDS[r.kind], who = [r.requester].concat(r.partner ? [r.partner] : []);
    if (r.absence) (JSON.parse(r.absence).covers || []).forEach(c => { if (who.indexOf(c.name) < 0) who.push(c.name); });   // 急な休みで代わりに入った人
    if (r.kind === 'revert') { const o = rows_('changes').find(x => x.id === r.revertOf); if (o && who.indexOf(o.requester) < 0) who.push(o.requester); }
    if (r.status === 'wait_approver' && from === 'wait_requester') {
      notify_(r.partner, r.requester + 'さんが、あなたの交代の申し出を受けました。次は承認者の承認です：' + r.summary, 'chgme', r.id, me);
      notifyApprovers_(r, r.requester + 'さんの「' + kl + '」（募集への申し出）が承認者の承認待ちになりました：' + r.summary, me);
    } else if (r.status === 'wait_approver') {
      notify_(r.requester, me.name + 'さんが「' + kl + '」を承認しました。次は承認者の承認です：' + r.summary, 'chg', r.id, me);
      notifyApprovers_(r, r.requester + 'さんの「' + kl + '」が承認者の承認待ちになりました：' + r.summary, me);
    } else if (r.status === 'approved') {
      who.forEach(n => notify_(n, '「' + kl + '」が承認され、勤務表に反映されました：' + r.summary, n === r.requester ? 'chg' : n === r.partner ? 'chgme' : 'chg', r.id, me));
    } else if (r.status === 'rejected') {
      who.forEach(n => notify_(n, me.name + 'さんが「' + kl + '」を却下しました' + (r.note ? '（' + r.note + '）' : '') + '：' + r.summary, n === r.partner ? 'chgme' : 'chg', r.id, me));
    }
    log_(me, ok ? '勤務変更の承認' : '勤務変更の却下', CHANGE_KINDS[r.kind] + '：' + r.summary + '（' + (CHANGE_STATUS[r.status] || r.status) + '）');
    return publicChange_(r, me);
  }) },

  chgWithdraw: { run: (me, p) => withLock_(() => {
    const r = rows_('changes').find(x => x.id === String(p.id || ''));
    if (!r) throw new Error('申請が見つかりません。');
    if (r.requester !== me.name && !hasRole_(me, 'sysadmin')) throw new Error('自分の申請だけ取り下げられます。');
    if (PENDING_STATUS.indexOf(r.status) < 0) throw new Error('この申請はすでに' + (CHANGE_STATUS[r.status] || r.status) + 'です。');
    const wasPartner = r.status === 'wait_partner' || r.status === 'wait_requester' || !!r.partnerAt;
    r.status = 'withdrawn'; r.updatedAt = new Date().toISOString();
    writeRow_('changes', r);
    if (r.partner && wasPartner) notify_(r.partner, r.requester + 'さんが「' + CHANGE_KINDS[r.kind] + '」を取り下げました：' + r.summary, 'chgme', r.id, me);
    log_(me, '勤務変更の取り下げ', CHANGE_KINDS[r.kind] + '：' + r.summary);
    return true;
  }) },

  // ---- 募集（だれでも）への申し出 ----
  // 申し出る前に内容を確かめる（kind: hand＝引き受ける／swap＝自分の勤務（partnerDate）と交代する）
  chgOfferPreview: { run: (me, p) => {
    const r = findChange_(p.id), conf = confOfRow_(r);
    if (!conf) throw new Error('この募集の勤務表が見つかりません。期間が終わっている可能性があります。');
    return buildOffer_(conf, actual_(conf).data, r, me, p);
  } },
  chgOffer: { run: (me, p) => withLock_(() => {
    const r = findChange_(p.id), conf = confOfRow_(r);
    if (!conf) throw new Error('この募集の勤務表が見つかりません。期間が終わっている可能性があります。');
    const ch = buildOffer_(conf, actual_(conf).data, r, me, p);
    checkBusy_(ch.cells, r.id);
    const reason = String(p.reason || '').trim();
    if (ch.deviations.length && reason.length < 5) throw new Error('条件から外れる変更のため、理由を5文字以上で書いてください。');
    const now = new Date().toISOString();
    Object.assign(r, { kind: ch.kind, partner: me.name, cells: JSON.stringify(ch.cells), summary: ch.summary, deviations: JSON.stringify(ch.deviations),
      reason: ch.deviations.length ? reason.slice(0, 500) : '', offeredAt: now, partnerAt: now, partnerBy: me.name, updatedAt: now });
    // 引き受け（交換なし）は募集した人の望みどおりなので、そのまま承認者へ。交代は、もらう勤務を募集した人が確かめる
    r.status = ch.kind === 'hand' ? 'wait_approver' : 'wait_requester';
    if (ch.kind === 'hand') r.requesterAt = now;
    writeRow_('changes', r);
    if (ch.kind === 'hand') {
      notify_(r.requester, me.name + 'さんが、募集していた勤務を引き受けると申し出ました。次は承認者の承認です：' + ch.summary, 'chg', r.id, me);
      notifyApprovers_(r, r.requester + 'さんの募集に' + me.name + 'さんが申し出た「受け渡し」が承認者の承認待ちになりました：' + ch.summary, me);
    } else {
      notify_(r.requester, me.name + 'さんが、募集していた勤務の交代を申し出ました。受けるか断るかを決めてください：' + ch.summary, 'chg', r.id, me);
    }
    log_(me, '募集への申し出', CHANGE_KINDS[ch.kind] + '：' + ch.summary + (ch.deviations.length ? '（条件外' + ch.deviations.length + '件・理由あり）' : ''));
    return publicChange_(r, me);
  }) },
  // 申し出た人が、承認者の承認の前に申し出を取り消す（募集中に戻る）
  chgOfferCancel: { run: (me, p) => withLock_(() => {
    const r = findChange_(p.id);
    if (!r.offeredAt || !r.want) throw new Error('募集への申し出ではありません。');
    if (r.partner !== me.name && !hasRole_(me, 'sysadmin')) throw new Error('自分の申し出だけ取り消せます。');
    if (r.status !== 'wait_requester' && r.status !== 'wait_approver') throw new Error('この申請はすでに' + (CHANGE_STATUS[r.status] || r.status) + 'です。');
    const sum = r.summary;
    resetWant_(r);
    writeRow_('changes', r);
    notify_(r.requester, me.name + 'さんが申し出を取り消しました。募集中に戻りました：' + sum, 'chg', r.id, me);
    log_(me, '募集への申し出の取り消し', sum);
    return true;
  }) },

  // ---- 実績の集計・分析（承認者・システム管理者）----
  statsGet: { run: (me, p) => {
    if (!hasRole_(me, 'approver') && !hasRole_(me, 'sysadmin')) throw new Error('この操作をする権限がありません。');
    return statsBuild_(String(p.scope || ''));
  } },

  // 自分の集計（だれでも。自分の分だけを返す。ほかの人の回数や全員の平均は返さない）
  statsMine: { run: (me, p) => {
    const st = statsBuild_(String(p.scope || ''));
    const mine = st.persons.find(x => x.name === me.name) || null;
    const myChanges = rows_('changes').filter(r => r.requester === me.name || r.partner === me.name);
    const kinds = {};
    myChanges.forEach(r => {
      const cs = JSON.parse(r.cells || '[]'); if (!cs.length) return;
      const first = cs.map(y => y.date).sort()[0];
      if (first < st.from || first > st.to) return;
      const k = kinds[r.kind] = kinds[r.kind] || { label: CHANGE_KINDS[r.kind] || r.kind, mine: 0, toMe: 0, approved: 0 };
      if (r.requester === me.name) k.mine++; else k.toMe++;
      if (r.status === 'approved') k.approved++;
    });
    return { scope: st.scope, scopes: st.scopes, cols: st.cols, from: st.from, to: st.to, days: st.days, hourlyCap: st.hourlyCap,
      months: st.monthly.map(m => m.month), me: mine,
      diff: st.diff.filter(x => x.name === me.name).map(x => Object.assign({}, x, { summary: hideCause_(x.summary, me) })), hourly: st.hourly[me.name] || {}, kinds: kinds,
      absence: st.absence.list.filter(x => x.name === me.name) };
  } },

  // ---- お知らせ ----
  noticeList: { run: me => {
    const mine = rows_('notices').filter(n => n.to === me.name).reverse();
    // 「承認してください」などの頼みごとは、もう終わっていれば（ほかの人が承認した・取り下げたなど）既読と同じに扱う
    const asks = mine.filter(n => n.read !== '1' && noticeAsk_(n));
    if (asks.length) {
      const by = {}; rows_('changes').forEach(r => { by[r.id] = r; });
      asks.forEach(n => { if (!noticeLive_(n, by[n.changeId])) n.read = '1'; });   // シートには書かない（見せるときだけ）
    }
    const isNew = mine.filter(n => n.read !== '1'), old = mine.filter(n => n.read === '1').slice(0, 30);
    return { unread: isNew.length,
      items: isNew.concat(old).map(n => ({ id: n.id, at: n.at, text: hideCause_(n.text, me), link: n.link, read: n.read === '1' })) };
  } },
  noticeRead: { run: (me, p) => withLock_(() => {
    const ids = Array.isArray(p.ids) ? p.ids.map(String) : null;   // 指定がなければ全部
    rows_('notices').filter(n => n.to === me.name && n.read !== '1' && (!ids || ids.indexOf(n.id) >= 0))
      .forEach(n => { n.read = '1'; writeRow_('notices', n); });
    return true;
  }) },

  // ---- 承認者へのメール通知 ----
  mailGet: { run: me => {
    const admin = hasRole_(me, 'sysadmin'), approver = hasRole_(me, 'approver');
    if (!admin && !approver) throw new Error('この操作をする権限がありません。');
    const cfg = mailCfg_(), st = docGet_('mailState') || {};
    const out = { approver: approver, email: me.email || '', mailOn: me.mailOn === '1',
      cfg: { on: cfg.on, times: cfg.times, days: cfg.days, skipHoliday: cfg.skipHoliday, minDays: cfg.minDays, instant: cfg.instant } };
    if (admin) {
      let ready = false;
      try { ready = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'mailTick'); } catch (e) { /* 許可がまだ */ }
      out.admin = { ready: ready, url: cfg.url || appUrl_(), last: st.last || null, quota: mailQuota_(),
        list: rows_('users').filter(u => u.active === '1' && hasRole_(u, 'approver')).map(u => ({ name: u.name, email: maskEmail_(u.email), on: u.mailOn === '1' })) };
    }
    return out;
  } },

  // 承認者本人: 自分のメールアドレスと、受け取るかどうか（アドレスを変えたら確認のメールを送り、送れたときだけ保存する）
  mailMine: { role: 'approver', run: (me, p) => {
    const email = String(p.email || '').trim(), on = !!p.on;
    if (email && !/^[^\s@<>,;:]+@[^\s@<>,;:]+\.[^\s@<>,;:]+$/.test(email)) throw new Error('メールアドレスの形が正しくありません。');
    if (on && !email) throw new Error('受け取るには、メールアドレスを入れてください。');
    const sent = !!email && email !== me.email;
    if (sent) {
      mailWait_(me);
      sendMail_(email, 'メールアドレスを登録しました', [me.name + 'さん', '', '承認待ちの通知を受け取るメールアドレスとして、このアドレスが登録されました。',
        '心当たりがない場合は、このメールを消してください。']);
    }
    withLock_(() => {
      const u = findUser_(me.id);
      u.email = email; u.mailOn = on ? '1' : ''; u.updatedAt = new Date().toISOString();
      writeRow_('users', u);
    });
    log_(me, 'メール通知の登録', (email ? 'アドレスあり' : 'アドレスなし') + '・' + (on ? '受け取る' : '受け取らない'));
    return { sent: sent };
  } },

  // 承認者本人: 今の承認待ちを、自分に送ってみる
  mailTest: { role: 'approver', run: me => {
    if (!me.email) throw new Error('先にメールアドレスを保存してください。');
    mailWait_(me);
    const list = rows_('changes').filter(r => canApproveRow_(r, me));
    const m = mailText_(me, list, mailCfg_());
    sendMail_(me.email, '（確認用）' + m.subject, m.lines);
    return { count: list.length };
  } },

  mailSave: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    const cfg = { on: !!p.on, instant: !!p.instant, skipHoliday: !!p.skipHoliday };
    cfg.times = (Array.isArray(p.times) ? p.times : []).map(String).filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).sort();
    if (cfg.times.length > 3 || cfg.times.some(t => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t))) throw new Error('時刻は「08:00」のように、3つまで入れてください。');
    cfg.days = [0, 1, 2, 3, 4, 5, 6].filter(d => (Array.isArray(p.days) ? p.days : []).map(Number).indexOf(d) >= 0);
    cfg.minDays = Math.floor(Number(p.minDays));
    if (!(cfg.minDays >= 0 && cfg.minDays <= 30)) throw new Error('日数は0〜30で入れてください。');
    cfg.url = String(p.url || '').trim();
    if (cfg.url && !/^https:\/\/script\.google\.com\/[^\s]+$/.test(cfg.url)) throw new Error('アプリのURLは、https:/' + '/script.google.com/ で始まるものを入れてください。');
    if (cfg.on && !cfg.instant && !cfg.times.length) throw new Error('送る時刻を1つ以上選ぶか、「承認待ちになったとき」にチェックしてください。');
    if (cfg.on && cfg.times.length && !cfg.days.length) throw new Error('送る曜日を1つ以上選んでください。');
    docPut_('mail', cfg);
    // 保存した時点より前の時刻・申請の分は送らない（設定を変えたとたんに送られないように）
    const st = docGet_('mailState') || {}, n = nowJst_();
    st.slot = n.date + ' ' + n.time; st.seen = new Date().toISOString();
    docPut_('mailState', st);
    log_(me, 'メール通知の設定', mailCfgText_(cfg));
    return true;
  }) },

  // ---- 今日の配置表 ----
  // 勤務表（確定版＋承認された変更）から出勤・休みを決め、出勤の人は「いつもの場所」に置く。その日に動かした分を重ねて返す
  boardView: { run: (me, p) => boardView_(me, boardDate_(p.date)) },

  // 変わったかどうかの確認（画面を開いている間、くり返し呼ぶ）。変わっていなければ same だけを返す
  boardPoll: { run: (me, p) => {
    const date = boardDate_(p.date);
    if (p.stamp && p.stamp === boardStamp_() && p.shown === date) return { same: true };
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
      if (!cfg.tags.some(t => t.id === String(p.tag))) throw new Error('その札はありません。画面を開き直してください。');
      b.tags[String(p.tag)] = p.name ? who(p.name).name : '';
    } else if (p.op === 'reset') {
      const x = who(p.name);
      delete b.pos[x.name]; delete b.memo[x.name];
    } else if (p.op === 'resetAll') {
      b.pos = {}; b.memo = {}; b.tags = {};
    } else if (p.op === 'copyPrev') {
      // 前の平日の置き場所を写す。今日出勤の人だけ（休みの人は勤務表どおりのまま）
      if (view.rest) throw new Error('土日祝の配置表には、前の平日の配置を写せません。');
      let d = date;
      do { d = addDays_(d, -1); } while (boardIsRest_(d, boardConf_(d)) && daysBetween_(d, date) < 15);
      const prev = boardBuild_(d, cfg, boardRow_(d).data), isWork = id => cfg.places.some(q => q.id === id);
      view.people.forEach(x => {
        const y = prev.people.find(q => q.name === x.name);
        if (x.kind !== 'work' || !y || !isWork(y.place)) return;
        if (y.place === x.auto) delete b.pos[x.name]; else b.pos[x.name] = { p: y.place, k: x.kind };
      });
    } else throw new Error('不明な操作です。');
    boardPutRow_(row, b, me);
    return boardView_(me, date);
  }) },

  // システム管理者: 場所・内線・スタッフのマグネット・札の設定
  boardCfgGet: { role: 'sysadmin', run: () => ({ cfg: boardCfg_(), teams: boardTeams_(boardConf_(todayJst_())), areas: BOARD_AREAS, edit: BOARD_EDIT }) },

  boardCfgSave: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    const cfg = boardClean_(p.cfg || {});
    docPut_('board', cfg);
    boardTouch_();
    log_(me, '配置表の設定', '場所' + cfg.places.length + '・札' + cfg.tags.length + '・動かせる人: ' + BOARD_EDIT[cfg.editBy]);
    return cfg;
  }) },

  // この日の配置を、出勤の人の「いつもの場所」として覚える（はじめに全員をホワイトボードどおりに置いてから使う）
  boardSetBase: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    const date = boardDate_(p.date), cfg = boardCfg_(), view = boardBuild_(date, cfg, boardRow_(date).data);
    if (view.rest) throw new Error('土日祝の配置は「いつもの場所」にできません。平日の配置表を開いてください。');
    let n = 0;
    view.people.forEach(x => {
      if (x.kind !== 'work' || x.place === x.auto || !cfg.places.some(q => q.id === x.place)) return;
      const c = cfg.people[x.name] = Object.assign({}, cfg.people[x.name]);
      const wd = Object.assign({}, c.wd), dw = String(dowOf_(date));
      if (wd[dw]) { wd[dw] = x.place; c.wd = wd; } else c.base = x.place;   // 曜日ごとの場所がある人は、その曜日を直す
      n++;
    });
    if (n) { docPut_('board', cfg); boardTouch_(); log_(me, '配置表のいつもの場所', date + ' の配置から' + n + '人'); }
    return { n: n, view: boardView_(me, date) };
  }) },

  // ---- 時間休 ----
  // 申請画面用: 勤務時間の設定・選べる時刻・自分の使用時間（確定した勤務表の期間にかかる年度ごと）
  hourlyGet: { run: me => {
    const cfg = hourlyCfg_(), confs = activeConfs_();
    const days = confs.length ? [].concat.apply([], confs.map(c => periodDates_(c.period))) : [todayJst_()];
    const fys = [];
    days.forEach(d => { const f = fiscalOf_(d, cfg); if (!fys.some(x => x.fy === f.fy)) fys.push(f); });
    return Object.assign(hourlyInfo_(cfg), {
      usage: fys.map(f => ({ fy: f.fy, label: f.label, from: f.from, to: f.to, used: hourlyUsed_(me.name, f, cfg) })) });
  } },

  // システム管理者: 勤務時間と年度の上限、全員の使用時間
  hourlyAdmin: { role: 'sysadmin', run: () => {
    const cfg = hourlyCfg_(), f = fiscalOf_(todayJst_(), cfg);
    const names = [];
    rows_('changes').forEach(r => JSON.parse(r.cells || '[]').forEach(x => { if ((isHourly_(x.before) || isHourly_(x.after)) && names.indexOf(x.name) < 0) names.push(x.name); }));
    return Object.assign(hourlyInfo_(cfg), { fiscal: f,
      usage: names.map(n => ({ name: n, used: hourlyUsed_(n, f, cfg) })).filter(u => u.used > 0).sort((a, b) => b.used - a.used) });
  } },

  hourlySave: { role: 'sysadmin', run: (me, p) => withLock_(() => {
    const cfg = {};
    ['start', 'end', 'breakFrom', 'breakTo', 'break2From', 'break2To'].forEach(k => {
      const v = String(p[k] || '').trim();
      if (!v && (k === 'break2From' || k === 'break2To')) { cfg[k] = ''; return; }   // 2つ目の休憩はなくてもよい
      if (isNaN(toMin_(v))) throw new Error('時刻は「8:15」のように入れてください。');
      cfg[k] = fmtClock_(toMin_(v));
    });
    if (!cfg.break2From || !cfg.break2To) cfg.break2From = cfg.break2To = '';
    const st = toMin_(cfg.start), en = toMin_(cfg.end);
    if (!(st < en)) throw new Error('終業は始業より後にしてください。');
    [['breakFrom', 'breakTo'], ['break2From', 'break2To']].forEach(k => {
      if (!cfg[k[0]]) return;
      const bf = toMin_(cfg[k[0]]), bt = toMin_(cfg[k[1]]);
      if (bt < bf || (bt > bf && (bf <= st || bt >= en))) throw new Error('休憩は始業と終業の間にしてください（休憩なしは、始まりと終わりを同じ時刻に）。');
    });
    cfg.dayHours = Number(p.dayHours); cfg.yearDays = Number(p.yearDays); cfg.yearStartMonth = Number(p.yearStartMonth);
    if (!(cfg.dayHours >= 1 && cfg.dayHours <= 12 && cfg.dayHours % 1 === 0)) throw new Error('1日分の時間数は1〜12の整数にしてください。');
    if (!(cfg.yearDays >= 0 && cfg.yearDays <= 40 && cfg.yearDays % 1 === 0)) throw new Error('1年度の上限日数は0〜40の整数にしてください。');
    if (!(cfg.yearStartMonth >= 1 && cfg.yearStartMonth <= 12 && cfg.yearStartMonth % 1 === 0)) throw new Error('年度の始まりの月は1〜12にしてください。');
    docPut_('hourly', cfg);
    log_(me, '時間休の設定', '勤務 ' + cfg.start + '〜' + cfg.end + '・休憩 ' + cfg.breakFrom + '〜' + cfg.breakTo + (cfg.break2From ? 'または' + cfg.break2From + '〜' + cfg.break2To : '') + '・上限 ' + cfg.yearDays + '日×' + cfg.dayHours + '時間・年度は' + cfg.yearStartMonth + '月から');
    return true;
  }) },

  // ---- システム管理者: 申請の一覧・代理入力・取り込み ----
  reqAdminView: { role: 'sysadmin', run: () => {
    const c = ctx_();
    return {
      period: periodInfo_(c), flow: c.wf.flow, published: !!c.wf.published, rounds: rounds_(c.wf), cap: DAY_CAP,
      teams: rosterTeams_(c), data: pickDates_(c.data, c.dateSet),
      requests: c.reqs.map(publicReq_), over: overDays_(c),
      types: { weekday: weekdayTypes_(c.wf, true), rest: ['×'].concat(ADMIN_ONLY_TYPES) },
    };
  } },

  reqImport: { role: 'sysadmin', run: me => withLock_(() => {
    const c = ctx_();
    const state = docGet_('state');
    if (!state) throw new Error('勤務表のデータがありません。先に期間を設定してください。');
    const data = state.schedule = state.schedule || {};
    const now = new Date().toISOString();
    let leave = 0, moved = 0; const skipped = [];
    c.reqs.forEach(r => {
      data[r.name] = data[r.name] || {};
      if (r.kind === 'move') {
        const label = data[r.name][r.fromDate];
        if (!isMovableFuri_(label) || data[r.name][r.date]) { skipped.push(r.name + ' 振休移動 ' + r.fromDate + '→' + r.date); return; }
        delete data[r.name][r.fromDate]; data[r.name][r.date] = label; moved++;
      } else {
        if (data[r.name][r.date] && data[r.name][r.date] !== r.type) { skipped.push(r.name + ' ' + r.date + '（勤務表に「' + data[r.name][r.date] + '」）'); return; }
        data[r.name][r.date] = r.type; leave++;
      }
      r.status = 'imported'; r.updatedAt = now; r.by = me.id;
      writeRow_('requests', r);
    });
    saveState_(state);
    log_(me, '申請を勤務表に取り込み', '希望休' + leave + '件・振休移動' + moved + '件' + (skipped.length ? '・取り込めず' + skipped.length + '件' : ''));
    return { leave: leave, moved: moved, skipped: skipped };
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
  const u = findUser_(id);
  if (!u || u.active !== '1') { cache.remove('sess_' + token); throw new Error('このIDは使えません。'); }
  cache.put('sess_' + token, id, SESSION_SECONDS);   // 操作するたびに延長
  return u;
}

function hasRole_(u, role) {
  return String(u.roles || '').split(',').indexOf(role) >= 0;
}
function normalizeRoles_(roles) {
  const list = Array.isArray(roles) ? roles : String(roles || '').split(',');
  return list.map(r => String(r).trim()).filter(r => ROLE_LABELS[r]).join(',');
}
function guardLastAdmin_(u) {
  // システム管理者が1人もいなくなる変更は不可
  const others = rows_('users').filter(x => x._row !== u._row && x.active === '1' && hasRole_(x, 'sysadmin'));
  const stillAdmin = u.active === '1' && hasRole_(u, 'sysadmin');
  if (!others.length && !stillAdmin) throw new Error('システム管理者が1人もいなくなるため、この変更はできません。');
}
// 仮のID（5桁以下の連番）と仮パスワードでスタッフを登録する。同じ名前の人がいれば飛ばす
function createTempUsers_(list, start) {
  const all = rows_('users');
  const exists = new Set(all.map(u => u.id));
  const names = new Set(all.map(u => u.name));
  let next = start || all.filter(u => /^[0-9]{1,5}$/.test(u.id)).reduce((m, u) => Math.max(m, Number(u.id) + 1), 1001);
  const created = [], skipped = [];
  const now = new Date().toISOString();
  list.forEach(x => {
    const name = String(x.name || '').trim();
    if (!name) return;
    if (names.has(name)) { if (skipped.indexOf(name) < 0) skipped.push(name); return; }
    while (exists.has(String(next))) next++;
    if (next >= 100000) throw new Error('仮IDの開始番号は5桁以下にしてください（6桁は職員番号と重なるため）。');
    const id = String(next++);
    const password = tempPassword_();
    const salt = Utilities.getUuid();
    writeRow_('users', { id: id, name: name, team: x.team || '', roles: '', salt: salt, hash: hash_(salt, password),
      active: '1', mustChange: '1', createdAt: now, updatedAt: now });
    exists.add(id); names.add(name);
    created.push({ id: id, name: name, team: x.team || '', password: password });
  });
  return { created: created, skipped: skipped };
}
function isValidId_(id) {
  return /^[A-Za-z0-9_-]{1,32}$/.test(id);
}
// ログインIDは職員番号（6桁の数字）。仮のIDの人は、パスワード変更の画面で本人が職員番号に変える
function isStaffNo_(id) {
  return /^[0-9]{6}$/.test(String(id || ''));
}
// 職員番号の登録が必要な人（システム管理者だけの共用IDは除く）
function needStaffNo_(u) {
  return !isStaffNo_(u.id) && !(hasRole_(u, 'sysadmin') && !u.team);
}
function needsSetup_(u) {
  return u.mustChange === '1' || needStaffNo_(u);
}
function checkPasswordRule_(pw) {
  if (pw.length < 8) throw new Error('パスワードは8文字以上にしてください。');
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) throw new Error('パスワードは英字と数字を両方含めてください。');
}
function tempPassword_() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const hex = Utilities.getUuid().replace(/-/g, '');
  let out = '';
  for (let i = 0; i < 8; i++) out += chars[parseInt(hex.substr(i * 2, 2), 16) % chars.length];
  if (!/[0-9]/.test(out)) out = out.slice(0, 7) + '7';
  if (!/[a-z]/.test(out)) out = 'k' + out.slice(1);
  return out;
}
function hash_(salt, pw) {
  let h = salt + ':' + pw;
  for (let i = 0; i < HASH_ROUNDS; i++) {
    const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, h, Utilities.Charset.UTF_8);
    h = bytes.map(b => ('0' + ((b + 256) % 256).toString(16)).slice(-2)).join('');
  }
  return h;
}
function profile_(u) {
  return { id: u.id, name: u.name, team: u.team, roles: String(u.roles || '').split(',').filter(Boolean),
           mustChange: needsSetup_(u), pwChange: u.mustChange === '1', needNo: needStaffNo_(u) };
}
function publicUser_(u) {
  return { id: u.id, name: u.name, team: u.team, roles: String(u.roles || '').split(',').filter(Boolean),
           active: u.active === '1', mustChange: u.mustChange === '1', needNo: needStaffNo_(u), updatedAt: u.updatedAt };
}
function describeUserChange_(before, after) {
  const roleText = r => r.length ? r.map(x => ROLE_LABELS[x]).join('・') : '一般';
  if (!before) return after.id + ' ' + after.name + '（' + (after.team || 'チームなし') + '・' + roleText(after.roles) + '）';
  const diffs = [];
  if (before.id !== after.id) diffs.push('ID ' + before.id + '→' + after.id);
  if (before.name !== after.name) diffs.push('名前 ' + before.name + '→' + after.name);
  if (before.team !== after.team) diffs.push('チーム ' + (before.team || 'なし') + '→' + (after.team || 'なし'));
  if (roleText(before.roles) !== roleText(after.roles)) diffs.push('権限 ' + roleText(before.roles) + '→' + roleText(after.roles));
  if (before.active !== after.active) diffs.push(after.active ? '有効にした' : '無効にした');
  return after.id + ' ' + after.name + (diffs.length ? '：' + diffs.join('、') : '（変更なし）');
}

// ---- 操作記録 ----
function log_(u, action, detail) {
  writeRow_('log', { at: new Date().toISOString(), userId: u ? u.id : '', userName: u ? u.name : '（システム）',
    action: action, detail: detail || '' });
}

// ---- スプレッドシート（表）の読み書き ----
function db_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty(DB_PROP);
  if (id) {
    try { return SpreadsheetApp.openById(id); } catch (e) { /* 削除された場合は作り直す */ }
  }
  const ss = SpreadsheetApp.create('勤務管理データ');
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
  if (name === 'changes') ADJ_ROWS = null;
  const sh = sheet_(name);
  const head = TABLES[name];
  const vals = [head.map(k => obj[k] === undefined || obj[k] === null ? '' : String(obj[k]))];
  withLock_(() => {
    // 書式を文字列にしてから書く（IDの先頭の0や日時が、数値・日付に変換されないように）
    const row = obj._row || sh.getLastRow() + 1;
    sh.getRange(row, 1, 1, head.length).setNumberFormat('@').setValues(vals);
    obj._row = row;
    if (name === 'changes') boardTouch_();   // 勤務変更の承認などを、開いている配置表にも伝える
  });
}
// 同時に複数の人が書き込んでも食い違わないよう、読み取り→確認→書き込みをまとめて排他にする
let LOCK_DEPTH = 0;
function withLock_(fn) {
  if (LOCK_DEPTH) return fn();
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  LOCK_DEPTH++;
  try { return fn(); } finally { LOCK_DEPTH--; lock.releaseLock(); }
}
// ---- 今日の配置表の中身 ----
function has_(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
function boardDate_(d) { d = String(d || ''); return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : todayJst_(); }
// 配置表・勤務表・設定のどれかが変わるたびに変わる印。画面はこれを見て、変わったときだけ読み直す
function boardStamp_() {
  const c = CacheService.getScriptCache();
  let v = c.get('board_stamp');
  if (!v) { v = Utilities.getUuid().slice(0, 12); c.put('board_stamp', v, SESSION_SECONDS); }
  return v;
}
function boardTouch_() {
  SpreadsheetApp.flush();   // 書き込みを済ませてから印を変える（ほかの人が古い内容を読まないように）
  CacheService.getScriptCache().put('board_stamp', Utilities.getUuid().slice(0, 12), SESSION_SECONDS);
}
function boardCfg_() {
  const c = docGet_('board');
  return JSON.parse(JSON.stringify(c || BOARD_DEFAULT));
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
// その日を含む確定版（今の勤務表・次の勤務表。過ぎた日は過去の確定版からも探す）
function boardConf_(date) {
  const has = d => periodDates_(d.period).indexOf(date) >= 0;
  return activeConfs_().find(has) || (date < todayJst_() ? confirmedList_().reverse().find(has) : null) || null;
}
function boardIsRest_(date, conf) {
  if (conf) return confRest_(conf, date);
  const w = dowOf_(date);
  return w === 0 || w === 6 || !!HOLIDAYS[date];
}
function boardTeams_(conf) {
  const c = conf || defaultConf_(activeConfs_());
  return c ? c.teams : rosterTeams_(ctx_());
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
  const conf = boardConf_(date), rest = boardIsRest_(date, conf), dw = String(dowOf_(date));
  const data = conf ? actual_(conf).data : {}, ids = new Set(cfg.places.map(x => x.id));
  const central = (cfg.places.find(x => x.area === 'center') || {}).id || 'x_none';
  const pos = b.pos || {}, memo = b.memo || {}, tset = b.tags || {}, people = [], seen = {};
  boardTeams_(conf).forEach(t => (t[1] || []).forEach(name => {
    if (seen[name]) return;
    seen[name] = 1;
    const mk = String((data[name] || {})[date] || ''), pc = cfg.people[name] || {};
    const leave = conf ? (conf.leaves || []).find(l => l.name === name && l.from <= date && date <= l.to) : null;
    const kind = leave ? 'x_yu' : boardKind_(mk, rest);
    const usual = (pc.wd || {})[dw] || pc.base || '';
    // 土日祝の日直は、いつもの場所ではなくセントラルに置く
    const auto = kind !== 'work' ? kind : rest ? central : ids.has(usual) || usual === 'x_etc' ? usual : 'x_none';
    const m = pos[name], ok = m && m.k === kind && (ids.has(m.p) || has_(BOARD_AUTO, m.p));
    const place = ok ? m.p : auto, atWork = ids.has(place) || place === 'x_etc' || place === 'x_none';
    const o = { name: name, team: String(t[0]), kind: kind, auto: auto, place: place, moved: place !== auto, memo: memo[name] || '',
      color: pc.color || 'white', phone: pc.phone || '', hours: pc.hours || '', duty: mk === '○' ? '日直' : mk === '残' ? '残り当番' : '', off: '', until: '', diff: '' };
    const h = parseHourly_(mk);
    if (h && !leave) o.off = fmtClock_(h.from) + '〜' + fmtClock_(h.to) + ' 休み';
    if (leave && leave.to > date) o.until = md_(leave.to) + 'まで';
    if (atWork !== (kind === 'work')) o.diff = '勤務表では' + (kind === 'work' ? '出勤' : '「' + BOARD_AUTO[kind] + '」');
    people.push(o);
  }));
  // 札（NSTなど）: その日に付けた人、なければ曜日ごとの担当。担当が休みのときは外して、だれが休みかを知らせる
  const tags = cfg.tags.map(t => {
    const manual = has_(tset, t.id);
    const n = manual ? tset[t.id] : rest ? '' : (t.wd || {})[dw] || '';
    const x = people.find(q => q.name === n);
    const here = x && (ids.has(x.place) || x.place === 'x_etc' || x.place === 'x_none');
    return { id: t.id, text: t.text, name: here ? n : '', away: x && !here ? n : '' };
  });
  return { conf: conf, rest: rest, people: people, tags: tags };
}
function boardView_(me, date) {
  const stamp = boardStamp_();   // 読む前の印を返す（読んでいる間に変わったら、次の確認で読み直す）
  const cfg = boardCfg_(), row = boardRow_(date), v = boardBuild_(date, cfg, row.data), today = todayJst_();
  return { stamp: stamp, date: date, today: today, dow: dowOf_(date), rest: v.rest, holiday: (v.conf ? v.conf.holidays[date] : HOLIDAYS[date]) || '',
    schedule: v.conf ? { label: v.conf.label, provisional: !!v.conf.provisional } : null,
    canEdit: date >= today && boardCanEdit_(me, cfg), canSetup: hasRole_(me, 'sysadmin'),
    areas: BOARD_AREAS, auto: BOARD_AUTO, places: cfg.places, people: v.people, tags: v.tags,
    notes: (boardRow_('notes').data.list || []).filter(n => n.from <= date && date <= n.to),
    updatedAt: row.row.updatedAt || '', by: row.row.by || '' };
}
// 設定の確認（決まった形の項目だけを残す）
function boardClean_(c) {
  const str = (v, n) => String(v === undefined || v === null ? '' : v).trim().slice(0, n);
  const okId = v => /^[A-Za-z0-9]{1,16}$/.test(v);
  const places = (Array.isArray(c.places) ? c.places : []).map(x => ({ id: str(x.id, 16), name: str(x.name, 30), area: str(x.area, 10), phone: str(x.phone, 20) }));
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
  const tags = (Array.isArray(c.tags) ? c.tags : []).slice(0, 60).map(t => ({ id: str(t.id, 16), text: str(t.text, 30), wd: wdOf(t.wd, () => true) })).filter(t => t.text && okId(t.id));
  if (new Set(tags.map(t => t.id)).size !== tags.length) throw new Error('同じ番号の札があります。設定を開き直してください。');
  return { editBy: has_(BOARD_EDIT, c.editBy) ? c.editBy : 'all', places: places, people: people, tags: tags };
}

// ---- 勤務変更の中身 ----
function md_(iso) { return Number(iso.slice(5, 7)) + '/' + Number(iso.slice(8, 10)); }
function addDays_(iso, n) {
  const a = iso.split('-').map(Number);
  const d = new Date(a[0], a[1] - 1, a[2] + n);
  return d.getFullYear() + '-' + pad2_(d.getMonth() + 1) + '-' + pad2_(d.getDate());
}
function confRest_(conf, d) { const w = dowOf_(d); return w === 0 || w === 6 || !!conf.holidays[d]; }
// 期間より前（紙の勤務表）の振休 'out:振休の日:出勤日' → {date, duty}
function parseOutFuri_(v) {
  const m = String(v || '').match(/^out:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/);
  return m ? { date: m[1], duty: m[2] } : null;
}
function isFuriLabel_(mk) { return /^\d{1,2}\/\d{1,2}振$/.test(String(mk || '')); }
function furiDuty_(mk, conf) {
  // 「M/D振」の出勤日（期間に近い年）
  const m = String(mk).match(/^(\d{1,2})\/(\d{1,2})振$/);
  if (!m) return null;
  const y0 = conf.period.year;
  let best = null, dist = Infinity;
  const first = periodDates_(conf.period)[0];
  for (let y = y0 - 1; y <= y0 + 1; y++) {
    const iso = y + '-' + pad2_(Number(m[1])) + '-' + pad2_(Number(m[2]));
    const dd = Math.abs(new Date(iso) - new Date(first));
    if (dd < dist) { dist = dd; best = iso; }
  }
  return best;
}
function daysBetween_(a, b) { return Math.round((new Date(b) - new Date(a)) / 86400000); }
// ---- 振休の権利と次回への繰越（勤務表作成アプリの「振休繰越管理」と同じ考え方）----
// 権利＝土日祝の日直（○）・業・夜勤入り・夜勤明け、と前回からの繰越。
// 置いてある振休（M/D振）・振◆と出勤日で対応づけ、どちらにも当たらない権利が「次回へ繰越」
const FURI_SRC = { '○': '日直', '業': '業務', '入': '夜勤入り', '明': '夜勤明け' };
function furiLabelOf_(duty) { return Number(duty.slice(5, 7)) + '/' + Number(duty.slice(8, 10)) + '振'; }
// 前回からの繰越（確定版に入っていなければ、同じ期間の勤務表作成アプリのデータから）
function prevCarry_(conf) {
  if (Array.isArray(conf.prevCarry)) return conf.prevCarry;
  if (conf._prev) return conf._prev;
  const st = docGet_('state'), s = (st && st.settings) || {};
  const same = s.period && conf.period && stableJson_(s.period) === stableJson_(conf.period);
  conf._prev = same && Array.isArray(s.prev_carryover) ? s.prev_carryover : [];
  return conf._prev;
}
// 期間の外（前の勤務表）で使った振休 [{name, duty, date}]（勤務表作成アプリの furi_outside と同じ）
function furiOutside_(conf) {
  if (Array.isArray(conf.furiOutside)) return conf.furiOutside;
  if (conf._out) return conf._out;
  const st = docGet_('state'), s = (st && st.settings) || {};
  const same = s.period && conf.period && stableJson_(s.period) === stableJson_(conf.period);
  conf._out = same && Array.isArray(s.furi_outside) ? s.furi_outside : [];
  return conf._out;
}
// 前回繰越・期間の外で使った振休を直す（何度重ねても同じになるように、あれば足さない・なければ消さない）
function applyAdj_(ex, a) {
  if (!a) return ex;
  const same = (x, c) => x.name === c.name && x.duty === c.duty;
  (a.carryDel || []).forEach(c => { const i = ex.carry.findIndex(x => same(x, c)); if (i >= 0) ex.carry.splice(i, 1); });
  (a.carryAdd || []).forEach(c => { if (!ex.carry.some(x => same(x, c))) ex.carry.push({ name: c.name, duty: c.duty }); });
  (a.outDel || []).forEach(c => { const i = ex.out.findIndex(x => same(x, c)); if (i >= 0) ex.out.splice(i, 1); });
  (a.outAdd || []).forEach(c => { if (!ex.out.some(x => same(x, c))) ex.out.push({ name: c.name, duty: c.duty, date: c.date }); });
  return ex;
}
function invertAdj_(a) { return { carryAdd: a.carryDel || [], carryDel: a.carryAdd || [], outAdd: a.outDel || [], outDel: a.outAdd || [] }; }
// 確定版の前回繰越・期間の外で使った振休に、確定後に承認された変更（と申請中の adj）を重ねる
let ADJ_ROWS = null;
function furiExtra_(conf, adj) {
  const ex = { carry: prevCarry_(conf).map(c => ({ name: c.name, duty: String(c.duty) })), out: furiOutside_(conf).map(o => Object.assign({}, o)) };
  if (!ADJ_ROWS) ADJ_ROWS = rows_('changes').filter(r => r.status === 'approved' && r.furiAdj).sort((a, b) => a.appliedAt < b.appliedAt ? -1 : 1);
  ADJ_ROWS.filter(r => r.appliedAt > conf.confirmedAt && (r.label ? r.label === conf.label : true)).forEach(r => applyAdj_(ex, JSON.parse(r.furiAdj)));
  return applyAdj_(ex, adj);
}
function furiState_(conf, data, adj) {
  const dates = periodDates_(conf.period);
  const names = [].concat.apply([], conf.teams.map(t => t[1]));
  const ex = furiExtra_(conf, adj);
  const rights = ex.carry.filter(c => c && c.duty && names.indexOf(c.name) >= 0)
    .map(c => ({ name: c.name, duty: String(c.duty), src: '前回繰越', at: '', kibou: '' }));
  dates.forEach(d => {
    if (!confRest_(conf, d)) return;
    names.forEach(n => { const mk = (data[n] || {})[d]; if (FURI_SRC[mk]) rights.push({ name: n, duty: d, src: FURI_SRC[mk], at: '', kibou: '' }); });
  });
  rights.sort((a, b) => a.duty < b.duty ? -1 : a.duty > b.duty ? 1 : 0);
  // 期間の外（前の勤務表）で取った振休
  ex.out.forEach(o => { const r = rights.find(x => x.name === o.name && x.duty === o.duty && !x.at); if (r) { r.at = o.date; r.outside = true; } });
  const open = r => !r.at && !r.kibou;
  const orphans = [], kibous = [];
  // 1) 置いてある振休（M/D振）と、同じ人・同じ出勤日の権利を対応づける
  names.forEach(n => dates.forEach(d => {
    const mk = String((data[n] || {})[d] || '');
    if (isFuriLabel_(mk)) {
      const duty = furiDuty_(mk, conf);
      const r = rights.find(x => x.name === n && x.duty === duty && open(x));
      if (r) r.at = d; else orphans.push({ name: n, date: d, label: mk });
    } else if (/振◆$/.test(mk)) kibous.push({ name: n, date: d, mk: mk });
  }));
  // 2) 振◆: 出勤日が書いてあればその日、なければ出勤後14日以内（優先）か前7日以内のいちばん近い権利
  kibous.sort((a, b) => a.date < b.date ? -1 : 1);
  const unmatched = [];
  kibous.forEach(k => {
    const ex = k.mk.match(/^(\d{1,2})\/(\d{1,2})振◆$/);
    let best = null;
    if (ex) {
      const duty = furiDuty_(ex[1] + '/' + ex[2] + '振', conf);
      best = rights.find(r => open(r) && r.name === k.name && r.duty === duty) || null;
    } else {
      let bp = 9, ba = 99;
      rights.forEach(r => {
        if (!open(r) || r.name !== k.name) return;
        const diff = daysBetween_(r.duty, k.date);
        if (!((diff >= 1 && diff <= FURI_AFTER_DAYS) || (diff <= -1 && diff >= -FURI_BEFORE_DAYS))) return;
        const pref = diff >= 1 ? 0 : 1, abs = Math.abs(diff);
        if (pref < bp || (pref === bp && abs < ba)) { best = r; bp = pref; ba = abs; }
      });
    }
    if (best) best.kibou = k.date; else unmatched.push({ name: k.name, date: k.date });
  });
  return { rights: rights, orphans: orphans, kibouUnmatched: unmatched, carry: rights.filter(open) };
}
function applyCells_(data, cells) {
  const out = JSON.parse(JSON.stringify(data));
  cells.forEach(x => { out[x.name] = out[x.name] || {}; if (x.after) out[x.name][x.date] = x.after; else delete out[x.name][x.date]; });
  return out;
}
// 交代・受け渡しで、土日祝の勤務（振休の権利）が人から人へ移るとき、置いてある振休（M/D振）を付け替える
//  ・渡した人が代わりに別の権利を受け取る → 振休の日はそのままで、何日の出勤分かだけ付け替える
//  ・受け取らない → mode give＝同じ日の振休も相手に渡す（相手がその日空いているとき）
//                   mode carry＝その振休は取りやめ（渡した人はその日勤務）、相手の振休は次回へ繰越
function furiFollow_(conf, act, cells, mode) {
  const fs = furiState_(conf, act), after = applyCells_(act, cells);
  const onLeave = (n, d) => (conf.leaves || []).some(l => l.name === n && l.from <= d && d <= l.to);
  const lost = [], gained = {};
  cells.forEach(x => {
    if (!confRest_(conf, x.date)) return;
    if (FURI_SRC[x.before] && !FURI_SRC[x.after]) lost.push(x);
    if (!FURI_SRC[x.before] && FURI_SRC[x.after]) (gained[x.name] = gained[x.name] || []).push(x.date);
  });
  const placed = lost.map(x => ({ x: x, r: fs.rights.find(y => y.name === x.name && y.duty === x.date) })).filter(o => o.r && o.r.at);
  const add = [], notes = [], asks = [];
  const used = (n, d) => cells.concat(add).some(y => y.name === n && y.date === d);
  // 1) 代わりの権利を受け取った人は、出勤日の付け替えだけ
  const rest = placed.filter(o => {
    const g = (gained[o.x.name] || []).shift();
    if (!g) return true;
    add.push({ name: o.x.name, date: o.r.at, before: (act[o.x.name] || {})[o.r.at], after: furiLabelOf_(g) });
    notes.push(o.x.name + 'の振休 ' + md_(o.r.at) + 'は' + md_(g) + '出勤分に付け替え');
    return false;
  });
  // 2) 受け取らない人の振休は、相手に渡すか取りやめる
  rest.forEach(o => {
    const X = o.r.at, label = (act[o.x.name] || {})[X];
    const taker = cells.find(y => y.date === o.x.date && y.name !== o.x.name && FURI_SRC[y.after] && !FURI_SRC[y.before]);
    const tn = taker ? taker.name : '';
    const canGive = !!tn && !((after[tn] || {})[X]) && !used(tn, X) && !onLeave(tn, X);
    const m = mode === 'carry' || !canGive ? 'carry' : 'give';
    add.push({ name: o.x.name, date: X, before: label, after: '' });
    if (m === 'give') {
      add.push({ name: tn, date: X, before: '', after: label });
      notes.push(o.x.name + 'の振休 ' + md_(X) + 'も' + tn + 'へ');
    } else {
      notes.push(o.x.name + 'の振休 ' + md_(X) + 'は取りやめ' + (tn ? '・' + tn + 'の' + md_(o.x.date) + '出勤分は次回へ繰越' : ''));
    }
    const busy = !tn ? '' : onLeave(tn, X) ? '長期休暇' : (after[tn] || {})[X] || 'ほかの変更';
    asks.push({ from: o.x.name, to: tn, date: X, duty: o.x.date, canGive: canGive, mode: m,
      why: canGive || !tn ? '' : md_(X) + 'は' + tn + 'さんに「' + busy + '」があるため渡せません' });
  });
  return { cells: add, notes: notes, asks: asks };
}
// ---- 時間休 ----
function hourlyCfg_() { return Object.assign({}, HOURLY_DEFAULT, docGet_('hourly') || {}); }
function toMin_(t) { const m = String(t || '').match(/^(\d{1,2}):(\d{2})$/); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; }
function fmtMin_(min) { const h = Math.floor(min / 60), m = min % 60; return m ? h + ':' + pad2_(m) : String(h); }        // 12 または 8:30
function fmtClock_(min) { return Math.floor(min / 60) + ':' + pad2_(min % 60); }                                     // 12:00
function parseHourly_(mk) {
  const m = String(mk || '').match(/^有(\d{1,2})(?::(\d{2}))?-(\d{1,2})(?::(\d{2}))?$/);
  return m ? { from: Number(m[1]) * 60 + Number(m[2] || 0), to: Number(m[3]) * 60 + Number(m[4] || 0) } : null;
}
function isHourly_(mk) { return !!parseHourly_(mk); }
function hourlyMark_(from, to) { return '有' + fmtMin_(from) + '-' + fmtMin_(to); }
// 休憩の一覧（[{from, to}]、分）。2つ目は設定したときだけ
function breaks_(cfg) {
  return [[cfg.breakFrom, cfg.breakTo], [cfg.break2From, cfg.break2To]].map(x => ({ from: toMin_(x[0]), to: toMin_(x[1]) }))
    .filter((x, i) => x.to > x.from || i === 0).map(x => x.to > x.from ? x : { from: 0, to: 0 });
}
// 実際に勤務する時間（休憩を除く）の分数。bi＝その日の休憩（0 または 1）
function workMin_(cfg, from, to, bi) {
  const bs = breaks_(cfg), b = bs[bi] || bs[0];
  const overlap = b.to > b.from ? Math.max(0, Math.min(to, b.to) - Math.max(from, b.from)) : 0;
  return Math.max(0, to - from - overlap);
}
function hoursOf_(cfg, from, to, bi) { return Math.ceil(workMin_(cfg, from, to, bi) / 60); }
// 記録がないときの時間数（1つ目の休憩で計算）
function hourlyHours_(cfg, mk) { const h = parseHourly_(mk); return h ? hoursOf_(cfg, h.from, h.to, 0) : 0; }
function hourlyWay_(cfg, from, to) { return from === toMin_(cfg.start) ? 'late' : to === toMin_(cfg.end) ? 'early' : 'middle'; }
function hourlyText_(cfg, mk, hours) {
  const h = parseHourly_(mk);
  return h ? HOURLY_WAYS[hourlyWay_(cfg, h.from, h.to)] + ' ' + fmtClock_(h.from) + '〜' + fmtClock_(h.to) + '（' + hours + '時間）' : '';
}
// 選べる時刻: 始業・ちょうどの時刻・終業（休憩の区切りがちょうどでなければそれも）
function hourlyTimes_(cfg) {
  const st = toMin_(cfg.start), en = toMin_(cfg.end), out = [st];
  for (let t = Math.floor(st / 60) * 60 + 60; t < en; t += 60) out.push(t);
  breaks_(cfg).forEach(b => [b.from, b.to].forEach(t => { if (t > st && t < en && out.indexOf(t) < 0) out.push(t); }));
  out.push(en);
  return out.sort((x, y) => x - y);
}
// 申請画面に渡す形
function hourlyInfo_(cfg) {
  return { cfg: cfg, cap: hourlyCap_(cfg), ways: HOURLY_WAYS, dayHours: Number(cfg.dayHours),
    times: hourlyTimes_(cfg).map(t => ({ min: t, label: fmtClock_(t) })),
    breaks: breaks_(cfg).filter(b => b.to > b.from).map(b => ({ from: b.from, to: b.to, label: fmtClock_(b.from) + '〜' + fmtClock_(b.to) })) };
}
// 申請された時刻を確かめて、時間数を返す
function checkHourly_(cfg, from, to, bi) {
  const times = hourlyTimes_(cfg), st = toMin_(cfg.start), en = toMin_(cfg.end);
  if (times.indexOf(from) < 0 || times.indexOf(to) < 0 || !(from < to)) throw new Error('休む時刻（開始と終了）を選んでください。');
  if (from === st && to === en) throw new Error('1日休む場合は、「自分の勤務の変更」で「有」にしてください。');
  const hours = hoursOf_(cfg, from, to, bi);
  if (hours < 1) throw new Error('休憩の時間だけになっています。休む時刻を選び直してください。');
  if (hours >= Number(cfg.dayHours)) throw new Error('1日分（' + cfg.dayHours + '時間）以上になるため、「自分の勤務の変更」で「有」にしてください。');
  return hours;
}
// その日の時間休の、記録された時間数（承認済みの変更から探す）
function recordedHours_(name, date, mk, cfg) {
  const prev = rows_('changes').filter(r => r.status === 'approved').map(r => JSON.parse(r.cells || '[]'))
    .reduce((a, cs) => a.concat(cs), []).filter(y => y.name === name && y.date === date && y.after === mk && y.afterHours !== undefined).pop();
  return prev ? Number(prev.afterHours) : hourlyHours_(cfg, mk);
}
// その日が入る年度（yearStartMonth 月はじまり）
function fiscalOf_(iso, cfg) {
  const y = Number(iso.slice(0, 4)), m = Number(iso.slice(5, 7)), sm = Number(cfg.yearStartMonth) || 4;
  const fy = m >= sm ? y : y - 1;
  const from = fy + '-' + pad2_(sm) + '-01', to = (fy + 1) + '-' + pad2_(sm) + '-01';
  return { fy: fy, from: from, to: to, label: fy + '年度（' + fy + '年' + sm + '月〜）' };
}
// その年度に使った時間休（承認済み＋申請中。変更のたびの増減を足し合わせる）
function hourlyUsed_(name, fy, cfg) {
  let used = 0;
  rows_('changes').filter(r => r.status === 'approved' || r.status === 'wait_partner' || r.status === 'wait_approver').forEach(r => {
    JSON.parse(r.cells || '[]').forEach(x => {
      if (x.name !== name || x.date < fy.from || x.date >= fy.to) return;
      const a = x.afterHours !== undefined ? Number(x.afterHours) : hourlyHours_(cfg, x.after);
      const b = x.beforeHours !== undefined ? Number(x.beforeHours) : hourlyHours_(cfg, x.before);
      // 申請中のものは、増える分だけ数える（取り消し・短くする申請は、承認されてから減らす）
      used += r.status === 'approved' ? a - b : Math.max(0, a - b);
    });
  });
  return Math.max(0, used);
}
function hourlyCap_(cfg) { return Number(cfg.yearDays) * Number(cfg.dayHours); }
// ---- 実績の集計（第5段階）----
// 集計する項目（勤務表の記号 → 項目）
const ST_COLS = [['nichoku', '日直'], ['yakin', '夜勤'], ['zan', '残当'], ['yu', '有'], ['hourlyN', '時間休(回)'], ['hourlyH', '時間休(時間)'],
  ['natsu', '夏'], ['toku', '特'], ['furi', '振休'], ['batsu', '×'], ['shutcho', '出'], ['gyomu', '業'], ['kenshu', '研'],
  ['sudden', '急な休み(日)'], ['suddenHourly', '急な時間休(回)'], ['leave', '長期休暇'], ['work', '勤務日数']];
function stCat_(mk) {
  if (!mk) return '';
  const m = { '○': 'nichoku', '入': 'yakin', '明': 'ake', '残': 'zan', '有': 'yu', '夏': 'natsu', '特': 'toku', '×': 'batsu', '出': 'shutcho', '業': 'gyomu', '研': 'kenshu' }[mk];
  if (m) return m;
  if (String(mk).indexOf('振') >= 0) return 'furi';
  if (isHourly_(mk)) return 'hourly';
  return 'other';
}
// 確定した勤務表の一覧（期間ごとに最新の版。古い順）
function confirmedList_() {
  const groups = {};
  rows_('archives').filter(r => String(r.key).indexOf('confirmed:') === 0).forEach(r => { (groups[r.key] = groups[r.key] || []).push(r); });
  const byLabel = {}, revs = {};
  Object.keys(groups).forEach(k => {
    let doc;
    try { doc = JSON.parse(groups[k].sort((a, b) => Number(a.part) - Number(b.part)).map(r => r.text).join('')); } catch (e) { return; }
    revs[doc.label] = (revs[doc.label] || 0) + 1;
    if (!byLabel[doc.label] || Number(doc.rev) > Number(byLabel[doc.label].rev)) byLabel[doc.label] = doc;
  });
  [docGet_('confirmed'), docGet_('confirmedPrev')].forEach(cur => {
    if (cur && (!byLabel[cur.label] || Number(cur.rev) >= Number(byLabel[cur.label].rev))) byLabel[cur.label] = cur;
  });
  return Object.keys(byLabel).map(k => Object.assign({ revCount: revs[k] || 1 }, byLabel[k])).sort((a, b) => a.confirmedAt < b.confirmedAt ? -1 : 1);
}
// 集計の本体。scope: 'fy:2026'（年度）／'label:期間名'／'all'（すべて）。空なら今日の年度（なければ最新の期間）
function statsBuild_(scope) {
  const cfg = hourlyCfg_();
  const confs = confirmedList_();
  const changes = rows_('changes');
  const approved = changes.filter(r => r.status === 'approved').sort((a, b) => a.appliedAt < b.appliedAt ? -1 : 1);
  // 日ごとの実績（期間が重なれば、あとで確定したほうを使う）
  const day = {}, team = {};
  confs.forEach(c => {
    const dates = periodDates_(c.period), set = new Set(dates);
    const act = JSON.parse(JSON.stringify(c.data || {})), via = {};
    approved.filter(r => r.appliedAt > c.confirmedAt).forEach(r => JSON.parse(r.cells || '[]').forEach(x => {
      if (!set.has(x.date)) return;
      act[x.name] = act[x.name] || {};
      if (x.after) act[x.name][x.date] = x.after; else delete act[x.name][x.date];
      via[x.name + '|' + x.date] = r;
    }));
    const names = [].concat.apply([], c.teams.map(t => t[1]));
    c.teams.forEach(t => t[1].forEach(n => { team[n] = t[0]; }));
    dates.forEach(d => { day[d] = { label: c.label, rest: confRest_(c, d), names: names, leaves: c.leaves || [], act: act, conf: c.data || {}, via: via }; });
  });
  const allDates = Object.keys(day).sort();
  // 選べる範囲
  const fys = [], labels = confs.map(c => ({ label: c.label, rev: c.rev, revCount: c.revCount, confirmedAt: c.confirmedAt }));
  allDates.forEach(d => { const f = fiscalOf_(d, cfg); if (!fys.some(x => x.fy === f.fy)) fys.push({ fy: f.fy, label: f.label }); });
  if (!scope) {
    const f = fiscalOf_(todayJst_(), cfg).fy;
    scope = fys.some(x => x.fy === f) ? 'fy:' + f : labels.length ? 'label:' + labels[labels.length - 1].label : 'all';
  }
  const inScope = d => scope === 'all' ? true : scope.indexOf('fy:') === 0 ? fiscalOf_(d, cfg).fy === Number(scope.slice(3)) : day[d].label === scope.slice(6);
  const dates = allDates.filter(inScope), dateSet = new Set(dates);
  // 時間休の時間数（承認時の記録）
  const hrs = {};
  approved.forEach(r => JSON.parse(r.cells || '[]').forEach(x => { if (isHourly_(x.after) && x.afterHours !== undefined) hrs[x.name + '|' + x.date + '|' + x.after] = Number(x.afterHours); }));
  const hoursAt = (n, d, mk) => hrs[n + '|' + d + '|' + mk] !== undefined ? hrs[n + '|' + d + '|' + mk] : hourlyHours_(cfg, mk);
  const onLeave = (D, n, d) => D.leaves.some(l => l.name === n && l.from <= d && d <= l.to);
  const zero = () => { const o = {}; ST_COLS.forEach(c => { o[c[0]] = 0; }); return o; };
  const monthOf = d => d.slice(0, 7);
  const months = [], M = {}, P = {}, SUD = {}, sudList = [];
  const person = n => (P[n] = P[n] || Object.assign(zero(), { name: n, team: team[n] || '', maxStreak: 0, cur: 0, last: '', changedCells: 0, req: 0, recv: 0, byMonth: {} }));
  dates.forEach(d => {
    const D = day[d], mo = monthOf(d);
    if (!M[mo]) { M[mo] = Object.assign(zero(), { month: mo, days: 0, weekdays: 0, restDays: 0, restSum: 0, restMax: 0, overDays: 0, changedCells: 0, changes: 0, deviations: 0, byKind: {} }); months.push(mo); }
    const m = M[mo];
    m.days++; if (D.rest) m.restDays++; else m.weekdays++;
    let restCnt = 0;
    D.names.forEach(n => {
      const pp = person(n), mk = (D.act[n] || {})[d] || '';
      const bm = pp.byMonth[mo] = pp.byMonth[mo] || zero();   // 一人ずつの月別（自分の集計用）
      const vr = D.via[n + '|' + d];
      if (vr) { pp.changedCells++; m.changedCells++; }
      // 急な休み（最後にこのマスを変えたのが本人の急な休み）
      const va = vr && vr.kind === 'absence' && vr.requester === n ? JSON.parse(vr.absence || '{}') : null;
      if (va && va.from <= d && d <= va.to && !onLeave(D, n, d)) {
        const a = va, cl = ABSENCE_CAUSES[a.cause] || 'その他';
        if (isHourly_(mk)) { pp.suddenHourly++; m.suddenHourly++; bm.suddenHourly++; } else { pp.sudden++; m.sudden++; bm.sudden++; }
        const sp = SUD[n] = SUD[n] || { name: n, team: team[n] || '', total: 0, byCause: {}, byMark: {} };
        sp.total++; sp.byCause[cl] = (sp.byCause[cl] || 0) + 1; const mk2 = isHourly_(mk) ? '時間休' : mk || '休み'; sp.byMark[mk2] = (sp.byMark[mk2] || 0) + 1;
        sudList.push({ date: d, name: n, team: team[n] || '', mark: mk || '', rest: D.rest, cause: cl, id: vr.id, by: a.proxy ? a.by : '', covers: (a.covers || []).filter(c => c.date === d).map(c => c.name).join('・') });
      }
      let work = false;
      if (onLeave(D, n, d)) { pp.leave++; m.leave++; bm.leave++; }
      else {
        const c = stCat_(mk);
        if (c === 'hourly') { const h = hoursAt(n, d, mk); pp.hourlyN++; pp.hourlyH += h; m.hourlyN++; m.hourlyH += h; bm.hourlyN++; bm.hourlyH += h; work = !D.rest; }
        else if (c && c !== 'ake' && c !== 'other' && pp[c] !== undefined) { pp[c]++; m[c]++; bm[c]++; }
        if (['nichoku', 'yakin', 'ake', 'zan', 'shutcho', 'gyomu', 'kenshu'].indexOf(c) >= 0) work = true;
        if (!c) work = !D.rest;
        if (!D.rest && isCountMark_(mk)) restCnt++;
      }
      if (work) { pp.work++; m.work++; bm.work++; }
      // 連続勤務（日付が続いているときだけ数える）
      pp.cur = work ? (pp.last === addDays_(d, -1) ? pp.cur + 1 : 1) : 0;
      pp.last = d;
      if (pp.cur > pp.maxStreak) pp.maxStreak = pp.cur;
    });
    if (!D.rest) { m.restSum += restCnt; m.restMax = Math.max(m.restMax, restCnt); if (restCnt > DAY_CAP) m.overDays++; }
  });
  // 勤務変更（申請の最初の日で、範囲と月を決める）
  const chs = changes.map(r => ({ r: r, cells: JSON.parse(r.cells || '[]') })).filter(x => x.cells.length).map(x => Object.assign(x, { first: x.cells.map(y => y.date).sort()[0] }))
    .filter(x => dateSet.has(x.first));
  const byKind = {}, devs = [], byReq = {};
  let apprHours = 0, apprN = 0;
  chs.forEach(x => {
    const r = x.r, k = byKind[r.kind] = byKind[r.kind] || { label: CHANGE_KINDS[r.kind] || r.kind, approved: 0, rejected: 0, withdrawn: 0, waiting: 0, reverted: 0 };
    const st = PENDING_STATUS.indexOf(r.status) >= 0 ? 'waiting' : r.status;
    if (k[st] !== undefined) k[st]++;
    if (r.revertedBy) k.reverted++;
    const q = byReq[r.requester] = byReq[r.requester] || { name: r.requester, total: 0, approved: 0, deviations: 0 };
    q.total++;
    const dv = JSON.parse(r.deviations || '[]');
    if (r.status === 'approved') {
      q.approved++;
      const m = M[monthOf(x.first)];
      if (m) { m.changes++; m.byKind[r.kind] = (m.byKind[r.kind] || 0) + 1; if (dv.length) m.deviations++; }
      if (P[r.requester]) P[r.requester].req++;
      if (r.partner && P[r.partner]) P[r.partner].recv++;
      if (r.approverAt && r.createdAt) { apprHours += (new Date(r.approverAt) - new Date(r.createdAt)) / 3600000; apprN++; }
    }
    if (dv.length) {
      q.deviations++;
      devs.push({ date: x.first, requester: r.requester, partner: r.partner, kind: CHANGE_KINDS[r.kind] || r.kind, status: CHANGE_STATUS[r.status] || r.status,
        summary: r.summary, deviations: dv, reason: r.reason, createdAt: r.createdAt });
    }
  });
  // 確定版と実績の違い
  const diff = [];
  dates.forEach(d => {
    const D = day[d];
    D.names.forEach(n => {
      const c = (D.conf[n] || {})[d] || '', a = (D.act[n] || {})[d] || '';
      if (c === a) return;
      const r = D.via[n + '|' + d];
      diff.push({ date: d, name: n, team: team[n] || '', rest: D.rest, confirmed: c, actual: a, kind: r ? CHANGE_KINDS[r.kind] || r.kind : '', summary: r ? r.summary : '', requester: r ? r.requester : '' });
    });
  });
  // 時間休（人×月）
  const hourly = {};
  Object.keys(P).forEach(n => { hourly[n] = {}; });
  dates.forEach(d => { const D = day[d]; D.names.forEach(n => { const mk = (D.act[n] || {})[d] || ''; if (isHourly_(mk) && !onLeave(D, n, d)) hourly[n][monthOf(d)] = (hourly[n][monthOf(d)] || 0) + hoursAt(n, d, mk); }); });
  const order = Object.keys(team);
  const persons = Object.keys(P).map(n => { const o = P[n]; delete o.cur; delete o.last; return o; })
    .sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
  const monthly = months.map(mo => { const m = M[mo]; m.restAvg = m.weekdays ? Math.round(m.restSum / m.weekdays * 10) / 10 : 0; return m; });
  const total = Object.assign(zero(), { month: '計', days: 0, weekdays: 0, restDays: 0, restSum: 0, restMax: 0, overDays: 0, changedCells: 0, changes: 0, deviations: 0, byKind: {} });
  monthly.forEach(m => {
    Object.keys(total).forEach(k => { if (typeof total[k] === 'number' && k !== 'restMax') total[k] += m[k]; });
    total.restMax = Math.max(total.restMax, m.restMax);
    Object.keys(m.byKind).forEach(k => { total.byKind[k] = (total.byKind[k] || 0) + m.byKind[k]; });
  });
  total.restAvg = total.weekdays ? Math.round(total.restSum / total.weekdays * 10) / 10 : 0;
  return {
    scope: scope, scopes: { fys: fys, labels: labels }, cols: ST_COLS, kinds: CHANGE_KINDS, cap: DAY_CAP,
    hourlyCap: hourlyCap_(cfg), from: dates[0] || '', to: dates[dates.length - 1] || '', days: dates.length,
    monthly: monthly, total: total, persons: persons, diff: diff.slice(0, 3000), diffCount: diff.length,
    changes: { byKind: byKind, deviations: devs.reverse(), byRequester: Object.keys(byReq).map(k => byReq[k]).sort((a, b) => b.total - a.total),
      count: chs.length, avgApprovalHours: apprN ? Math.round(apprHours / apprN * 10) / 10 : null },
    hourly: hourly,
    absence: { causes: Object.keys(ABSENCE_CAUSES).map(k => ABSENCE_CAUSES[k]), marks: Object.keys(ABSENCE_MARKS).concat(['時間休']), list: sudList,
      byPerson: Object.keys(SUD).map(k => SUD[k]).sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name)) },
  };
}
// 急な休みで休みになったマス（最後にそのマスを変えたのが急な休みの申請で、休んだ本人のマス）→ {cause, mark}
function suddenOf_(by) {
  const out = {};
  Object.keys(by).forEach(k => {
    const r = by[k];
    if (r.kind !== 'absence' || k.split('|')[0] !== r.requester) return;
    const a = JSON.parse(r.absence || '{}'), d = k.split('|')[1];
    if (!(a.from <= d && d <= a.to)) return;   // 休んだ日だけ（夜勤の翌日の明・付け替えた振休の日は除く）
    out[k] = { cause: ABSENCE_CAUSES[a.cause] || '', mark: a.mark || '' };
  });
  return out;
}
// ---- 急な休みの理由は、承認者・システム管理者と休んだ本人にだけ見せる ----
function canSeeCause_(me, name) { return hasRole_(me, 'sysadmin') || hasRole_(me, 'approver') || name === me.name; }
// 勤務表に重ねる急な休み（見られない人には理由を空にして返す）
function suddenFor_(sudden, me) {
  const out = {};
  Object.keys(sudden).forEach(k => { out[k] = { cause: canSeeCause_(me, k.split('|')[0]) ? sudden[k].cause : '', mark: sudden[k].mark }; });
  return out;
}
// 文の中の「佐藤 2/3：急な休み（子の看護・有）」から、見られない人には理由を抜いて「（有）」にする（前に入れたお知らせにも効くように、見せるときに抜く）
function hideCause_(text, me) {
  const re = new RegExp('(^|：)([^：]*?)( \\d+/\\d+(?:〜\\d+/\\d+)?：急な休み（)(?:' + Object.keys(ABSENCE_CAUSES).map(k => ABSENCE_CAUSES[k]).join('|') + ')・', 'g');
  return String(text || '').replace(re, (m, head, name, rest) => canSeeCause_(me, name) ? m : head + name + rest);
}
// 確定版に、確定後に承認された変更を順に重ねる
function actual_(conf) {
  const data = JSON.parse(JSON.stringify(conf.data || {}));
  const changed = {}, by = {}, dset = new Set(periodDates_(conf.period));
  rows_('changes').filter(r => r.status === 'approved' && r.appliedAt > conf.confirmedAt && (r.label ? r.label === conf.label : true))
    .sort((a, b) => a.appliedAt < b.appliedAt ? -1 : 1)
    .forEach(r => JSON.parse(r.cells).filter(x => dset.has(x.date)).forEach(x => {
      data[x.name] = data[x.name] || {};
      if (x.after) data[x.name][x.date] = x.after; else delete data[x.name][x.date];
      changed[x.name + '|' + x.date] = 1;
      by[x.name + '|' + x.date] = r;
    }));
  return { data: data, changed: changed, sudden: suddenOf_(by) };
}
// 承認した変更を勤務表作成アプリのデータにも入れる（再配布で抜け落ちないように）
function applyToState_(cells, adj, conf) {
  const state = docGet_('state');
  if (!state) return;
  const data = state.schedule = state.schedule || {};
  const st = state.settings = state.settings || {};
  // 期間より前（紙の勤務表）の振休との交換: 前回繰越・期間の外で取った振休も直す（同じ期間の勤務表のときだけ）
  const adjDone = !!adj && !!conf && !!st.period && stableJson_(st.period) === stableJson_(conf.period);
  if (adjDone) {
    const ex = applyAdj_({ carry: (st.prev_carryover || []).slice(), out: (st.furi_outside || []).slice() }, adj);
    st.prev_carryover = ex.carry; st.furi_outside = ex.out;
  }
  // 次の期間の作成を始めていたら、今の期間の変更は勤務表作成アプリのデータには入れない（確定版＋変更が記録になる）
  const sset = new Set(periodDates_(st.period));
  cells = cells.filter(x => sset.has(x.date));
  if (!cells.length) { if (adjDone) saveState_(state); return; }
  cells.forEach(x => {
    data[x.name] = data[x.name] || {};
    if (x.after) data[x.name][x.date] = x.after; else delete data[x.name][x.date];
  });
  // 振休が別の日・別の人に移ったら、振休の自動配置の記録も付け替える（「3. 振休」のやり直しで重複しないように）
  const auto = st.furi_auto || [];
  cells.filter(x => isFuriLabel_(x.before) && x.after !== x.before).forEach(from => {
    const f = auto.find(a => a.name === from.name && a.iso === from.date);
    if (!f) return;
    if (isFuriLabel_(from.after)) {   // 何日の出勤分かの付け替え
      if (st.period) f.duty = furiDuty_(from.after, { period: st.period });
      return;
    }
    const to = cells.find(y => y !== from && y.after === from.before && !y.before && (y.name === from.name || y.date === from.date));
    if (to) { f.name = to.name; f.iso = to.date; } else auto.splice(auto.indexOf(f), 1);
  });
  saveState_(state);
}
// 申請の中身を組み立て、確かめる（受け付けられない場合はエラー、条件外は deviations に入れる）
function buildChange_(conf, act, me, p) {
  const kind = p.kind;
  if (!CHANGE_KINDS[kind]) throw new Error('変更の種類を選んでください。');
  const dates = periodDates_(conf.period), dateSet = new Set(dates);
  const roster = [].concat.apply([], conf.teams.map(t => t[1]));
  // 急な休みは、承認者・システム管理者がほかの人の分を代わりに入れられる（p.for）
  const proxy = kind === 'absence' && !!p.for && String(p.for) !== me.name;
  if (proxy && !hasRole_(me, 'approver') && !hasRole_(me, 'sysadmin')) throw new Error('ほかの人の急な休みは、承認者とシステム管理者だけが入れられます。');
  const name = proxy ? String(p.for) : me.name;
  if (kind !== 'revert' && roster.indexOf(name) < 0) throw new Error((proxy ? name + 'さん' : 'あなたの名前（' + name + '）') + 'が勤務表の名簿にありません。システム管理者に確認してください。');
  const cell = (n, d) => (act[n] || {})[d] || '';
  const onLeave = (n, d) => (conf.leaves || []).some(l => l.name === n && l.from <= d && d <= l.to);
  const named = { '○': '日直', '入': '夜勤', '残': '残り当番' };
  // 夜勤（入）は翌日の「明」も一緒に動かす
  const span = (n, d) => {
    const ds = [d], nx = addDays_(d, 1);
    if (cell(n, d) === '入' && dateSet.has(nx) && cell(n, nx) === '明') ds.push(nx);
    return ds;
  };
  const isFree = mk => mk === '' || mk === '×';
  const cells = [];
  let partner = '', summary = '', hoursNote = '', revertOf = '', furiAsks = [], want = null, furiAdj = null, absence = null, notes = [];
  if (kind === 'revert') {
    // 承認後の取り消し: 承認済みの申請のマスを、申請前の内容に戻す（その後にマスが変わっていないこと）
    const orig = rows_('changes').find(r => r.id === String(p.of || ''));
    if (!orig || orig.status !== 'approved') throw new Error('取り消す、承認済みの申請を選んでください。');
    if (orig.kind === 'revert') throw new Error('「承認後の取り消し」は取り消せません。元に戻したいときは、新しく申請してください。');
    if (orig.revertedBy) throw new Error('この申請は、すでに取り消されています。');
    if (orig.requester !== name && !hasRole_(me, 'sysadmin')) throw new Error('自分の申請だけ取り消せます。');
    const oc = JSON.parse(orig.cells || '[]');
    const out = oc.filter(x => !dateSet.has(x.date));
    if (out.length) throw new Error('今の勤務表の期間の外の日（' + out.map(x => md_(x.date)).join('、') + '）が含まれるため、取り消せません。');
    const moved = oc.filter(x => cell(x.name, x.date) !== (x.after || ''));
    if (moved.length) throw new Error('承認されたあとに、' + moved.map(x => x.name + 'さんの' + md_(x.date)).join('、') + 'が変わっているため、取り消せません（今の勤務表から、新しく申請してください）。');
    oc.forEach(x => {
      const y = { name: x.name, date: x.date, before: x.after || '', after: x.before || '' };
      if (x.afterHours !== undefined) y.beforeHours = x.afterHours;
      if (x.beforeHours !== undefined) y.afterHours = x.beforeHours;
      cells.push(y);
    });
    partner = orig.partner || '';
    if (partner === name) partner = orig.requester;   // 念のため（相手側が取り消すことはできないが、システム管理者のとき）
    revertOf = orig.id;
    if (orig.furiAdj) furiAdj = invertAdj_(JSON.parse(orig.furiAdj));   // 紙の勤務表の振休との交換は、前回繰越なども元に戻す
    summary = '取り消し：' + orig.summary;
    if (orig.furiAdj) notes.push('紙の勤務表の振休も元に戻すよう、システム管理者が直します');
  } else if (kind === 'swap' || kind === 'furi' || kind === 'hand') {
    partner = String(p.partner || '');
    if (!partner || roster.indexOf(partner) < 0) throw new Error('相手を選んでください。');
    if (partner === name) throw new Error('相手には自分以外の人を選んでください。');
  }
  if (kind === 'revert') {
    // 上で組み立て済み
  } else if (kind === 'want') {
    // 募集: 相手を決めずに、自分の日直・夜勤・残り当番を交代・引き受けしてくれる人を全員に募る（この時点ではマスは変わらない）
    const d0 = String(p.date || ''), mk0 = cell(name, d0);
    if (!dateSet.has(d0) || SWAP_DUTIES.indexOf(mk0) < 0) throw new Error('代わってほしい、自分の勤務（日直・夜勤・残り当番）の日を選んでください。');
    if (d0 < todayJst_()) throw new Error('過ぎた日の勤務は募集できません。');
    const acc = WANT_ACCEPT[p.accept] ? String(p.accept) : '';
    if (!acc) throw new Error('募集の内容（交代・引き受け）を選んでください。');
    span(name, d0).forEach(d => cells.push({ name: name, date: d, before: cell(name, d), after: cell(name, d) }));
    summary = name + 'の' + md_(d0) + named[mk0] + '（' + { any: '交代か引き受け', hand: '引き受け', swap: '交代' }[acc] + 'を募集）';
    want = { date: d0, accept: acc, note: String(p.note || '').trim().slice(0, 100) };
  } else if (kind === 'swap') {
    // 交代: 自分が渡す勤務（myDate）と、代わりに引き受ける相手の勤務（partnerDate）を同時に入れ替える。
    // 夜勤（入）は翌日の「明」も一緒に移す
    const myDate = String(p.myDate || ''), pDate = String(p.partnerDate || '');
    const mine = cell(name, myDate), theirs = cell(partner, pDate);
    if (!dateSet.has(myDate) || SWAP_DUTIES.indexOf(mine) < 0) throw new Error('自分が渡す勤務（日直・夜勤・残り当番）の日を選んでください。');
    if (!dateSet.has(pDate) || SWAP_DUTIES.indexOf(theirs) < 0) throw new Error('代わりに引き受ける、相手の勤務（日直・夜勤・残り当番）の日を選んでください。');
    const give = span(name, myDate), take = span(partner, pDate);
    const ds = give.concat(take).filter((d, i, a) => a.indexOf(d) === i).sort();
    ds.forEach(d => {
      [name, partner].forEach(n => {
        const mk = cell(n, d);
        if (String(mk).indexOf('振') >= 0) throw new Error(md_(d) + 'の' + n + 'さんは振休です。振休は「振休の交換」で、振休同士で入れ替えてください。');
        if (isHourly_(mk)) throw new Error(md_(d) + 'の' + n + 'さんには時間休（' + mk + '）があります。時間休のある日は交代できません（先に「時間休」で取り消してください）。');
        if (SWAP_MARKS.indexOf(mk) < 0) throw new Error(md_(d) + 'の' + n + 'さんの「' + mk + '」は人と入れ替えられません（休み・出張などは「自分の勤務の変更」で行います）。');
      });
      // 受け取る側は、その日に別の勤務が入っていないこと（同じ日の勤務どうしの入れ替えは可）
      if (give.indexOf(d) >= 0 && take.indexOf(d) < 0 && !isFree(cell(partner, d)))
        throw new Error(md_(d) + 'は' + partner + 'さんに「' + cell(partner, d) + '」が入っているため、あなたの勤務を引き受けられません。');
      if (take.indexOf(d) >= 0 && give.indexOf(d) < 0 && !isFree(cell(name, d)))
        throw new Error(md_(d) + 'はあなたに「' + cell(name, d) + '」が入っているため、' + partner + 'さんの勤務を引き受けられません。');
      const a = cell(name, d), b = cell(partner, d);
      if (a === b) return;
      cells.push({ name: name, date: d, before: a, after: b }, { name: partner, date: d, before: b, after: a });
    });
    if (!cells.length) throw new Error('2人とも同じ勤務のため、入れ替えるものがありません。');
    summary = name + 'の' + md_(myDate) + named[mine] + ' ⇄ ' + partner + 'の' + md_(pDate) + named[theirs];
  } else if (kind === 'hand') {
    // 受け渡し: 日直・夜勤・残り当番を、交換せずに一方へ渡す
    // dir: give＝自分の勤務を相手にやってもらう／take＝相手の勤務を自分が引き受ける
    const take = p.dir === 'take';
    const giver = take ? partner : name, taker = take ? name : partner;
    const d0 = String(p.date || ''), mk0 = cell(giver, d0);
    if (!dateSet.has(d0) || SWAP_DUTIES.indexOf(mk0) < 0)
      throw new Error(take ? '引き受ける、相手の勤務（日直・夜勤・残り当番）の日を選んでください。' : 'やってもらう、自分の勤務（日直・夜勤・残り当番）の日を選んでください。');
    const who = n => n === name ? 'あなた' : n + 'さん';
    span(giver, d0).forEach(d => {
      const tm = cell(taker, d);
      if (onLeave(taker, d)) throw new Error(md_(d) + 'は' + who(taker) + 'の長期休暇の期間のため、引き受けられません。');
      if (!isFree(tm)) throw new Error(md_(d) + 'は' + who(taker) + 'に「' + tm + '」が入っているため、引き受けられません（勤務の入れ替えは「交代」で行います）。');
      cells.push({ name: giver, date: d, before: cell(giver, d), after: '' }, { name: taker, date: d, before: tm, after: cell(giver, d) });
    });
    summary = giver + 'の' + md_(d0) + named[mk0] + ' → ' + taker + 'が引き受け';
  } else if (kind === 'furi') {
    const myV = String(p.myDate || ''), pV = String(p.partnerDate || '');
    const myC = myV.indexOf('carry:') === 0 ? myV.slice(6) : '', pC = pV.indexOf('carry:') === 0 ? pV.slice(6) : '';
    const myO = parseOutFuri_(myV), pO = parseOutFuri_(pV);
    if (myC && pC) throw new Error('次回へ繰越の振休どうしは交換できません（どちらも日が決まっていないため）。');
    if (myO && pO) throw new Error('期間より前の振休どうしの交換は、紙の勤務表で行ってください。');
    if ((myO || pO) && (myC || pC)) throw new Error('期間より前の振休は、日付のある振休と交換してください（次回へ繰越の振休とは交換できません）。');
    if (myV.indexOf('out:') === 0 && !myO || pV.indexOf('out:') === 0 && !pO) throw new Error('期間より前の振休の日と、何日の出勤分かを入れてください。');
    // 移す振休の表記: 「M/D振」はそのまま、振◆（希望の振休）は充てている出勤日の「M/D振」にして移す（振◆も振休と同じに交換できる）
    let fs0 = null;
    const furiLb = (n, d) => {
      const mk = cell(n, d);
      if (isFuriLabel_(mk)) return mk;
      if (!/振◆$/.test(mk)) return '';
      fs0 = fs0 || furiState_(conf, act);
      const r = fs0.rights.find(x => x.name === n && x.kibou === d);
      if (!r) throw new Error(md_(d) + 'の' + (n === name ? 'あなた' : n + 'さん') + 'の振◆に充てる出勤が見つからないため、交換できません。システム管理者に確認してください。');
      return furiLabelOf_(r.duty);
    };
    if (myO || pO) {
      // 期間より前（紙の勤務表）の振休との交換: 紙の振休の人がアプリの振休の日に休み、アプリの振休の人が紙の振休の日に休む。
      // アプリでは、紙の振休の出勤日を前回繰越に足し、アプリの振休の権利は「期間の外で取った」ことにする（前回繰越なら前回繰越から外す）
      const o = myO || pO, outN = myO ? name : partner, appN = myO ? partner : name, X = myO ? pV : myV;
      const start = dates[0], lb = dateSet.has(X) ? furiLb(appN, X) : '', who = n => n === name ? 'あなた' : n + 'さん';
      if (!dateSet.has(X) || !lb) throw new Error((appN === name ? '自分' : '相手') + 'の振休の日を選んでください。');
      if (!(o.date < start)) throw new Error('期間より前の振休の日は、' + md_(start) + 'より前の日を入れてください。');
      if (!(o.duty < start)) throw new Error('期間より前の振休の出勤日は、' + md_(start) + 'より前の日を入れてください。');
      if (daysBetween_(o.duty, o.date) > 366 || daysBetween_(o.date, start) > 366) throw new Error('期間より前の振休の日付を確かめてください。');
      if (cell(outN, X)) throw new Error(md_(X) + 'は' + who(outN) + 'に「' + cell(outN, X) + '」が入っているため、その日に振休を移せません。');
      if (onLeave(outN, X)) throw new Error(md_(X) + 'は' + who(outN) + 'の長期休暇の期間です。');
      const ex = furiExtra_(conf, null);
      if (ex.carry.some(c => c.name === outN && c.duty === o.duty))
        throw new Error(md_(o.duty) + '出勤分の振休は、' + who(outN) + 'の前回からの繰越としてこの勤務表に入っています。日付のある振休として選んでください。');
      const da = furiDuty_(lb, conf);
      furiAdj = { carryAdd: [{ name: outN, duty: o.duty }], carryDel: [], outAdd: [], outDel: [] };
      if (da < start) furiAdj.carryDel.push({ name: appN, duty: da }); else furiAdj.outAdd.push({ name: appN, duty: da, date: o.date });
      cells.push({ name: appN, date: X, before: cell(appN, X), after: '' }, { name: outN, date: X, before: '', after: furiLabelOf_(o.duty) });
      summary = outN + 'の振休 ' + md_(o.date) + '（期間より前・' + md_(o.duty) + '出勤分）→' + md_(X) + '、' + appN + 'の振休 ' + md_(X) + '（' + md_(da) + '出勤分）→' + md_(o.date) + '（期間より前）';
      notes.push(md_(o.date) + 'は期間より前の勤務表（紙）の日です。承認されたら、紙の勤務表はシステム管理者が直します');
    } else if (myC || pC) {
      // 繰越の振休との交換: 繰越の人がその日に振休を取り、日が決まっていた人の振休は次回へ繰越になる
      const fs = furiState_(conf, act);
      const isCarry = (n, duty) => fs.carry.some(r => r.name === n && r.duty === duty);
      if (myC && !isCarry(name, myC)) throw new Error('自分の、次回へ繰越の振休を選んでください。');
      if (pC && !isCarry(partner, pC)) throw new Error('相手の、次回へ繰越の振休を選んでください。');
      const holder = myC ? partner : name, carrier = myC ? name : partner, X = myC ? pV : myV, duty = myC || pC;
      const lb = dateSet.has(X) ? furiLb(holder, X) : '';
      if (!dateSet.has(X) || !lb) throw new Error((myC ? '相手' : '自分') + 'の振休の日を選んでください。');
      if (cell(carrier, X)) throw new Error(md_(X) + 'は' + (carrier === name ? 'あなた' : carrier + 'さん') + 'に「' + cell(carrier, X) + '」が入っているため、その日に振休を取れません。');
      if (onLeave(carrier, X)) throw new Error(md_(X) + 'は' + (carrier === name ? 'あなた' : carrier + 'さん') + 'の長期休暇の期間です。');
      const hd = furiDuty_(lb, conf);
      cells.push({ name: holder, date: X, before: cell(holder, X), after: '' }, { name: carrier, date: X, before: '', after: furiLabelOf_(duty) });
      summary = carrier + 'が' + md_(X) + 'に振休（繰越の' + md_(duty) + '出勤分）、' + holder + 'の' + md_(X) + '振休（' + md_(hd) + '出勤分）は次回へ繰越';
    } else {
      const myDate = myV, pDate = pV;
      if (!dateSet.has(myDate) || !furiLb(name, myDate)) throw new Error('自分の振休の日を選んでください。');
      if (!dateSet.has(pDate) || !furiLb(partner, pDate)) throw new Error('相手の振休の日を選んでください。');
      if (myDate === pDate) throw new Error('同じ日の振休どうしは入れ替える必要がありません。');
      if (cell(name, pDate)) throw new Error(md_(pDate) + 'はあなたに「' + cell(name, pDate) + '」が入っているため、振休を移せません。');
      if (cell(partner, myDate)) throw new Error(md_(myDate) + 'は' + partner + 'さんに「' + cell(partner, myDate) + '」が入っているため、振休を移せません。');
      const myLb = furiLb(name, myDate), pLb = furiLb(partner, pDate);
      cells.push({ name: name, date: myDate, before: cell(name, myDate), after: '' }, { name: name, date: pDate, before: '', after: myLb },
                 { name: partner, date: pDate, before: cell(partner, pDate), after: '' }, { name: partner, date: myDate, before: '', after: pLb });
      summary = name + 'の振休 ' + md_(myDate) + '→' + md_(pDate) + '、' + partner + 'の振休 ' + md_(pDate) + '→' + md_(myDate);
    }
  } else if (kind === 'absence') {
    // 急な休み: その日の勤務（平日の勤務・時間休・出張・研修・業務、日直・夜勤・残り当番）を休みにする。
    // 平日は選んだ記号（有・特・夏）、土日祝は「休み」（空き）にする。日直・夜勤・残り当番は代わりに入った人に移す
    const mk = String(p.mark || ''), cause = String(p.cause || '');
    if (!ABSENCE_MARKS[mk] && mk !== 'hourly') throw new Error('休みの扱い（有・特・夏・時間休）を選んでください。');
    if (!ABSENCE_CAUSES[cause]) throw new Error('理由を選んでください。');
    const from = String(p.from || ''), to = mk === 'hourly' ? from : String(p.to || p.from || '');
    if (!dateSet.has(from) || !dateSet.has(to) || to < from) throw new Error('休んだ（休む）日を、この勤務表の期間の中で選んでください。');
    if (mk === 'hourly') {
      // 時間休の急な休み（遅く来た・早く帰った・途中で抜けた）: 時間休と同じきまり（平日のふつうの勤務の日・1時間単位・年度の上限）
      const cfg = hourlyCfg_(), d = from, cur = cell(name, d);
      if (confRest_(conf, d)) throw new Error('時間休は平日の勤務の日だけ取れます。');
      if (onLeave(name, d)) throw new Error(md_(d) + 'は長期休暇の期間です。');
      if (cur && !isHourly_(cur)) throw new Error(md_(d) + 'は「' + cur + '」が入っています。時間休は、ふつうの勤務の日（または時間休の日）だけ入れられます。');
      const f = toMin_(p.hfrom), t = toMin_(p.hto), bi = Number(p.brk) === 1 && breaks_(cfg).length > 1 ? 1 : 0;
      let hrs;
      try { hrs = checkHourly_(cfg, f, t, bi); } catch (e) { throw new Error(String(e.message).replace('「自分の勤務の変更」で「有」にしてください', '「休みの扱い」で「有」を選んでください')); }
      const hm = hourlyMark_(f, t);
      if (hm === cur) throw new Error('今と同じ内容です。');
      const curH = cur ? recordedHours_(name, d, cur, cfg) : 0, add = hrs - curH;
      const fy = fiscalOf_(d, cfg), usedH = hourlyUsed_(name, fy, cfg), cap = hourlyCap_(cfg);
      if (add > 0 && usedH + add > cap)
        throw new Error('時間休は1年度に' + cfg.yearDays + '日分（' + cap + '時間）までです。' + fy.label + 'は申請中を含めて' + usedH + '時間使っているため、あと' + Math.max(0, cap - usedH) + '時間までです（足りないときは「有」を選んでください）。');
      const x = { name: name, date: d, before: cur, after: hm, afterHours: hrs };
      if (cur) x.beforeHours = curH;
      cells.push(x);
      summary = name + ' ' + md_(d) + '：急な休み（' + ABSENCE_CAUSES[cause] + '・時間休 ' + hourlyText_(cfg, hm, hrs) + '）';
      hoursNote = fy.label + 'の時間休：申請中を含めて' + usedH + '時間' + (add ? (add > 0 ? '＋今回' + add : '－今回' + (-add)) + '時間＝' + Math.max(0, usedH + add) + '時間' : '') + '（上限' + cap + '時間）';
      absence = { cause: cause, mark: 'hourly', note: String(p.note || '').trim().slice(0, 200), from: from, to: to, covers: [], by: me.name, proxy: proxy };
    } else {
    const range = dates.filter(d => d >= from && d <= to);
    if (range.length > ABSENCE_MAX_DAYS) throw new Error('一度に入れられるのは' + ABSENCE_MAX_DAYS + '日までです（長く休むときは、システム管理者が長期休暇として入れます）。');
    const covers = p.covers && typeof p.covers === 'object' ? p.covers : {};
    const who = n => n === me.name ? 'あなた' : n + 'さん';
    const done = {}, used = [], cvText = [];
    const put = (n, d, after) => { cells.push({ name: n, date: d, before: cell(n, d), after: after }); done[n + '|' + d] = 1; };
    range.forEach(d => {
      if (done[name + '|' + d] || onLeave(name, d)) return;
      const cur = cell(name, d), rest = confRest_(conf, d);
      const off = rest ? '' : mk;
      if (SWAP_DUTIES.indexOf(cur) >= 0) {
        // 日直・夜勤・残り当番: 代わりに入った人（夜勤は翌日の明も）
        const cv = String(covers[d] || '');
        if (!cv) throw new Error(md_(d) + 'の' + named[cur] + 'を、代わりにした（する）人を選んでください。');
        cvText.push(md_(d) + named[cur] + '→' + cv);
        if (cv === name || roster.indexOf(cv) < 0) throw new Error(md_(d) + 'の' + named[cur] + 'を代わりにした人を、名簿から選んでください。');
        span(name, d).forEach(d2 => {
          const cm = cell(cv, d2);
          if (onLeave(cv, d2)) throw new Error(md_(d2) + 'は' + cv + 'さんの長期休暇の期間です。');
          if (!isFree(cm)) throw new Error(md_(d2) + 'は' + cv + 'さんに「' + cm + '」が入っているため、代わりに入れません（その人の勤務も変わるときは、先に勤務変更をしてください）。');
          const r2 = confRest_(conf, d2), inRange = range.indexOf(d2) >= 0;
          put(name, d2, d2 === d ? off : inRange ? (r2 ? '' : mk) : '');
          cells.push({ name: cv, date: d2, before: cm, after: cell(name, d2) === '明' && d2 !== d ? '明' : cur });
          used.push({ date: d2, name: cv });
        });
        return;
      }
      if (cur === '明') return;   // 夜勤明けの日は、もともと勤務がない
      if (rest ? ['業', '出', '研'].indexOf(cur) < 0 : !(cur === '' || isHourly_(cur) || ['業', '出', '研'].indexOf(cur) >= 0)) return;   // もともと休みの日
      put(name, d, off);
    });
    if (!cells.length) throw new Error('選んだ日に、休みにする勤務がありません（もともと休み・振休・長期休暇の日は入れません）。');
    summary = name + ' ' + md_(from) + (to !== from ? '〜' + md_(to) : '') + '：急な休み（' + ABSENCE_CAUSES[cause] + '・' + mk + '）' +
      (cvText.length ? '、代わり：' + cvText.join('・') : '');
    absence = { cause: cause, mark: mk, note: String(p.note || '').trim().slice(0, 200), from: from, to: to, covers: used, by: me.name, proxy: proxy };
    }
  } else if (kind === 'hourly') {
    // 時間休: 平日の勤務の日（空きマス）に「有12-17」を入れる／時刻を変える／取り消す
    const cfg = hourlyCfg_();
    const d = String(p.date || '');
    if (!dateSet.has(d)) throw new Error('時間休を取る日を選んでください。');
    if (confRest_(conf, d)) throw new Error('時間休は平日の勤務の日だけ取れます。');
    if ((conf.leaves || []).some(l => l.name === name && l.from <= d && d <= l.to)) throw new Error(md_(d) + 'は長期休暇の期間です。');
    const from = cell(name, d);
    if (from && !isHourly_(from)) throw new Error(md_(d) + 'は「' + from + '」が入っています。時間休は、ふつうの勤務の日だけ取れます。');
    const fromH = from ? recordedHours_(name, d, from, cfg) : 0;
    let to = '', toH = 0;
    if (p.way === 'cancel') {
      if (!from) throw new Error(md_(d) + 'に時間休はありません。');
    } else {
      const f = toMin_(p.from), t = toMin_(p.to), bi = Number(p.brk) === 1 && breaks_(cfg).length > 1 ? 1 : 0;
      toH = checkHourly_(cfg, f, t, bi);
      to = hourlyMark_(f, t);
    }
    if (to === from) throw new Error('今と同じ内容です。');
    const add = toH - fromH;
    const fy = fiscalOf_(d, cfg), used = hourlyUsed_(name, fy, cfg), cap = hourlyCap_(cfg);
    if (add > 0 && used + add > cap)
      throw new Error('時間休は1年度に' + cfg.yearDays + '日分（' + cap + '時間）までです。' + fy.label + 'は申請中を含めて' + used + '時間使っているため、あと' + Math.max(0, cap - used) + '時間までです。');
    const x = { name: name, date: d, before: from, after: to };
    if (from) x.beforeHours = fromH;
    if (to) x.afterHours = toH;
    cells.push(x);
    summary = name + ' ' + md_(d) + '：' + (to ? '時間休（' + hourlyText_(cfg, to, toH) + '）' + (from ? '　変更前：' + hourlyText_(cfg, from, fromH) : '') : '時間休の取り消し（' + hourlyText_(cfg, from, fromH) + '）');
    hoursNote = fy.label + 'の時間休：申請中を含めて' + used + '時間' + (add ? (add > 0 ? '＋今回' + add : '－今回' + (-add)) + '時間＝' + Math.max(0, used + add) + '時間' : '') + '（上限' + cap + '時間＝' + cfg.yearDays + '日×' + cfg.dayHours + '時間）';
  } else {
    const d = String(p.date || ''), to = String(p.mark || '');
    if (!dateSet.has(d)) throw new Error('変更する日を選んでください。');
    const from = cell(name, d), rest = confRest_(conf, d);
    // 振休は原則「振休の交換」でだけ動かす（ひとりで振休を取る・取りやめて繰り越すことはできない）
    if (String(from).indexOf('振') >= 0) throw new Error('振休は「振休の交換」で、ほかの人の振休（次回へ繰越の振休も含む）と入れ替えてください。');
    if (SELF_MARKS.indexOf(from) < 0 && !isHourly_(from)) throw new Error(md_(d) + 'は「' + from + '」です。日直・夜勤・残り当番は「交代」か「受け渡し」で、ほかの人と行います。');
    if (SELF_MARKS.indexOf(to) < 0) throw new Error('変更後の勤務を選んでください。');
    if (to === from) throw new Error('今と同じ内容です。');
    if (rest && ['有', '夏', '特'].indexOf(to) >= 0) throw new Error('土日祝に「' + to + '」は入れられません。');
    if (!rest && to === '×') throw new Error('「×」は土日祝だけに入れられます。');
    cells.push({ name: name, date: d, before: from, after: to });
    const empty = rest ? '休み' : '勤務';
    summary = name + ' ' + md_(d) + '：' + (from || empty) + ' → ' + (to || empty);
  }
  // 交代・受け渡し・急な休みで振休の権利が人から人へ移る（なくなる）ときは、置いてある振休も付け替える
  if (kind === 'swap' || kind === 'hand' || kind === 'absence') {
    const ff = furiFollow_(conf, act, cells, p.furiMode);
    ff.cells.forEach(x => {
      if (cells.some(y => y.name === x.name && y.date === x.date)) throw new Error(x.name + 'さんの' + md_(x.date) + 'の振休を付け替えられません。システム管理者に相談してください。');
      cells.push(x);
    });
    if (ff.notes.length) summary += '（' + ff.notes.join('、') + '）';
    furiAsks = ff.asks;
  }
  // 前回からの繰越の振休は、今回の期間内に必ず取る（また次回へ繰り越す変更は受け付けない）
  if (notes.length) summary += '（' + notes.join('。') + '）';
  const fb = furiState_(conf, act), fa = furiState_(conf, applyCells_(act, cells), furiAdj);
  const reCarry = fa.carry.filter(r => r.src === '前回繰越' && fb.rights.some(y => y.src === '前回繰越' && y.name === r.name && y.duty === r.duty && (y.at || y.kibou)));
  if (reCarry.length) throw new Error(reCarry.map(r => r.name + 'さんの前回からの繰越の振休（' + md_(r.duty) + '出勤分）').join('、') +
    'が、また次回へ繰り越しになるため申請できません。前回からの繰越の振休は、今回の期間内に必ず取ります。');
  checkRequests_(conf, cells);
  checkWithState_(conf, cells);
  const deviations = deviations_(conf, act, cells, { adj: furiAdj, absence: kind === 'absence' });
  const hcfg = hourlyCfg_();
  cells.forEach(x => {
    x.rest = confRest_(conf, x.date);   // 画面で空きマスを「勤務」「休み」と書き分けるため
    // 時間休の時間数は申請時の設定で記録する（あとで勤務時間の設定を変えても、使った時間が変わらないように）
    if (isHourly_(x.before) && x.beforeHours === undefined) x.beforeHours = recordedHours_(x.name, x.date, x.before, hcfg);
    if (isHourly_(x.after) && x.afterHours === undefined) x.afterHours = hourlyHours_(hcfg, x.after);
  });
  return { kind: kind, partner: partner, cells: cells, summary: summary, deviations: deviations, hoursNote: hoursNote, revertOf: revertOf, furiAsks: furiAsks, want: want,
    furiAdj: furiAdj, absence: absence, who: name, proxy: proxy };
}
// 同じマスに終わっていない申請（募集中を含む）があれば受け付けない（skipId＝自分自身の行）
function checkBusy_(cells, skipId) {
  const pending = rows_('changes').filter(r => r.id !== skipId && PENDING_STATUS.indexOf(r.status) >= 0);
  const busy = cells.filter(x => pending.some(r => JSON.parse(r.cells).some(y => y.name === x.name && y.date === x.date)));
  if (busy.length) throw new Error(busy.map(x => x.name + 'さんの' + md_(x.date)).filter((v, i, a) => a.indexOf(v) === i).join('、') +
    'には、承認待ち（または募集中）の勤務変更があります。その申請が終わってから申請してください。');
}
// ---- 今の勤務表と次の勤務表（仮）を同時に扱う ----
// 見られる確定版: 最新（confirmed）と、別の期間を確定する前の勤務表（confirmedPrev、期間が終わるまで）
function activeConfs_() {
  const out = [], today = todayJst_();
  const cur = docGet_('confirmed');
  if (cur) out.push(Object.assign({}, cur, { _key: 'confirmed' }));
  const prev = docGet_('confirmedPrev');
  if (prev && (!cur || prev.label !== cur.label)) {
    const ds = periodDates_(prev.period).slice().sort();
    if (ds.length && ds[ds.length - 1] >= today) out.push(Object.assign({}, prev, { _key: 'confirmedPrev' }));
  }
  return out;
}
// はじめに見せる勤務表: 今日を含む期間（なければ最新）
function defaultConf_(list) {
  const today = todayJst_();
  return list.find(d => { const ds = periodDates_(d.period).slice().sort(); return ds.length && ds[0] <= today && today <= ds[ds.length - 1]; }) || list[0] || null;
}
function schedulesInfo_(list) {
  const today = todayJst_();
  return list.map(d => {
    const ds = periodDates_(d.period).slice().sort();
    return { label: d.label, rev: d.rev, provisional: !!d.provisional, from: ds[0] || '', to: ds[ds.length - 1] || '',
      when: !ds.length ? '' : today < ds[0] ? 'next' : today > ds[ds.length - 1] ? 'past' : 'now' };
  });
}
// includePast: 期間が終わった「前の勤務表」も探す（確定し直しの比較用）
function confByLabel_(label, includePast) {
  const d = activeConfs_().find(x => x.label === label);
  if (d || !includePast) return d || null;
  const prev = docGet_('confirmedPrev');
  return prev && prev.label === label ? prev : null;
}
// 申請の勤務表: 承認後の取り消しは元の申請の勤務表、ほかは画面で選んでいる勤務表（指定がなければ、はじめに見せる勤務表）
function confForPayload_(p) {
  let conf;
  if (p.kind === 'revert') {
    const orig = rows_('changes').find(r => r.id === String(p.of || ''));
    conf = orig ? confOfRow_(orig) : null;
  } else {
    const list = activeConfs_();
    conf = p.label ? list.find(d => d.label === String(p.label)) : defaultConf_(list);
  }
  if (!conf) throw new Error(activeConfs_().length ? 'この勤務表は、期間が終わったため変更できません。' : '確定した勤務表がまだありません。');
  return conf;
}
// 申請の行がどの勤務表のものか（label がない古い行は、マスの日付を含む勤務表）
function confOfRow_(r) {
  const list = activeConfs_();
  if (r.label) return list.find(d => d.label === r.label) || null;
  const cells = JSON.parse(r.cells || '[]');
  return list.find(d => { const ds = new Set(periodDates_(d.period)); return cells.length && cells.every(x => ds.has(x.date)); }) || null;
}
// 取り込み前の希望休の申請（振休の移動を含む）があるマスは、勤務変更で動かさない（希望休の受付と勤務変更を同時に行うとき）
function checkRequests_(conf, cells) {
  const reqs = rows_('requests').filter(r => r.status === 'active');
  if (!reqs.length) return;
  const hit = cells.filter(x => reqs.some(r => r.name === x.name && (r.date === x.date || (r.kind === 'move' && r.fromDate === x.date))));
  if (hit.length) throw new Error(hit.map(x => x.name + 'さんの' + md_(x.date)).filter((v, i, a) => a.indexOf(v) === i).join('、') +
    'には、希望休（または振休の移動）の申請があります。希望休の申請を取り消すか、勤務表に取り込まれてから申請してください。');
}
// 仮の確定のときは、勤務表の作成画面で変わったマス（希望休の取り込み・手での修正）とぶつからないか確かめる
function checkWithState_(conf, cells) {
  if (!conf.provisional) return;
  const state = docGet_('state');
  if (!state || stableJson_((state.settings || {}).period) !== stableJson_(conf.period)) return;
  const act = actual_(conf).data, sd = state.schedule || {};
  const diff = cells.filter(x => ((sd[x.name] || {})[x.date] || '') !== ((act[x.name] || {})[x.date] || ''));
  if (diff.length) throw new Error(diff.map(x => x.name + 'さんの' + md_(x.date)).filter((v, i, a) => a.indexOf(v) === i).join('、') +
    'は、仮の勤務表を配布したあとに勤務表の作成画面で変わっています（希望休の取り込みなど）。システム管理者が確定し直してから申請してください。');
}
function findChange_(id) {
  const r = rows_('changes').find(x => x.id === String(id || ''));
  if (!r) throw new Error('申請が見つかりません。');
  return r;
}
// 募集への申し出を組み立てる（募集した人の「交代」または「受け渡し（やってもらう）」として作る）
function buildOffer_(conf, act, r, me, p) {
  if (!r.want) throw new Error('募集ではありません。');
  if (r.status !== 'recruiting') throw new Error(r.status === 'wait_requester' || r.status === 'wait_approver' ? 'この募集には、ほかの人がすでに申し出ています。' : 'この募集は、すでに' + (CHANGE_STATUS[r.status] || r.status) + 'です。');
  if (r.requester === me.name) throw new Error('自分の募集には申し出られません。');
  const w = JSON.parse(r.want);
  if (w.date < todayJst_()) throw new Error('募集の日が過ぎています。');
  const kind = p.kind === 'swap' ? 'swap' : 'hand';
  if (w.accept !== 'any' && w.accept !== kind) throw new Error('この募集は「' + WANT_ACCEPT[w.accept] + '」です。');
  const pd = String(p.partnerDate || '');
  if (kind === 'swap' && SWAP_DUTIES.indexOf((act[me.name] || {})[pd] || '') < 0) throw new Error('代わりに渡す、あなたの勤務（日直・夜勤・残り当番）の日を選んでください。');
  try {
    return buildChange_(conf, act, { name: r.requester, roles: '' },
      { kind: kind, partner: me.name, dir: 'give', date: w.date, myDate: w.date, partnerDate: pd, furiMode: p.furiMode });
  } catch (e) {
    // buildChange_ の文は募集した人から見た書き方なので、申し出た人向けに言い換える
    throw new Error(String(e.message).replace(/あなた/g, r.requester + 'さん'));
  }
}
// 交代の申し出を断った・申し出が取り消されたとき、募集中に戻す
function resetWant_(r) {
  const w = JSON.parse(r.want || '{}');
  Object.assign(r, { kind: 'want', partner: '', status: 'recruiting', cells: JSON.stringify(w.cells || []), summary: w.summary || r.summary,
    deviations: '[]', reason: '', partnerAt: '', partnerBy: '', offeredAt: '', requesterAt: '', updatedAt: new Date().toISOString() });
}
// 募集を引き受けられそうな人（名簿にいてIDがあり、この期間に同じ種類の勤務（日直・夜勤・残り当番）が入っていて、
// その日が空いていて、長期休暇でない人）。同じ種類の勤務の人がいなければ、日直・夜勤・残り当番のどれかがある人
function wantCandidates_(conf, act, r) {
  const cells = JSON.parse(r.cells || '[]');
  const roster = [].concat.apply([], conf.teams.map(t => t[1]));
  const users = rows_('users').filter(u => u.active === '1').map(u => u.name);
  const mk0 = cells.length ? cells[0].before : '';
  const has = (n, marks) => Object.keys(act[n] || {}).some(d => marks.indexOf(act[n][d]) >= 0);
  let doers = roster.filter(n => n !== r.requester && has(n, [mk0]));
  if (!doers.length) doers = roster.filter(n => n !== r.requester && has(n, SWAP_DUTIES));
  return doers.filter(n => users.indexOf(n) >= 0 && cells.every(x => {
    const mk = (act[n] || {})[x.date] || '';
    return (mk === '' || mk === '×') && !(conf.leaves || []).some(l => l.name === n && l.from <= x.date && x.date <= l.to);
  }));
}
// 画面の「募集中の勤務」: ほかの人の募集と、自分が申し出られるか（引き受けはここで確かめる。交代は選んだ勤務で確かめる）
function wantedFor_(all, me) {
  const list = all.filter(r => r.status === 'recruiting' && r.requester !== me.name);
  if (!list.length) return [];
  const today = todayJst_(), acts = {};
  return list.map(r => {
    const w = JSON.parse(r.want || '{}'), o = publicChange_(r, me), conf = confOfRow_(r);
    o.past = w.date < today || !conf;
    if (!conf) return o;
    o.label = conf.label;
    const act = acts[conf.label] = acts[conf.label] || actual_(conf).data;
    if (!o.past && w.accept !== 'swap') {
      try { buildOffer_(conf, act, r, me, { kind: 'hand' }); o.canHand = true; } catch (e) { o.canHand = false; o.handWhy = e.message; }
    }
    return o;
  });
}
// 変更によって新しく起きる、きまりから外れること
// opts.adj＝期間より前の振休との交換で直す前回繰越など／opts.absence＝急な休み（休みの人数・連続勤務は数えない）
function deviations_(conf, act, cells, opts) {
  opts = opts || {};
  const after = JSON.parse(JSON.stringify(act));
  cells.forEach(x => { after[x.name] = after[x.name] || {}; if (x.after) after[x.name][x.date] = x.after; else delete after[x.name][x.date]; });
  const dates = periodDates_(conf.period);
  const names = [].concat.apply([], conf.teams.map(t => t[1]));
  const onLeave = (n, d) => (conf.leaves || []).some(l => l.name === n && l.from <= d && d <= l.to);
  const out = [];
  const people = [], days = [];
  cells.forEach(x => { if (people.indexOf(x.name) < 0) people.push(x.name); if (days.indexOf(x.date) < 0) days.push(x.date); });
  // 1) 平日の休みが上限を超える
  days.forEach(d => {
    if (confRest_(conf, d) || opts.absence) return;
    const cnt = data => names.filter(n => !onLeave(n, d) && isCountMark_((data[n] || {})[d])).length;
    const b = cnt(act), a = cnt(after);
    if (a > DAY_CAP && a > b) out.push(md_(d) + 'の休みが' + a + '人になり、上限（' + DAY_CAP + '人）を超えます');
  });
  // 2) 連続勤務 3) 夜勤明けの翌日の勤務
  const isWork = (data, n, d) => {
    if (onLeave(n, d)) return false;
    const mk = (data[n] || {})[d] || '';
    if (['○', '入', '明', '残', '業', '出', '研'].indexOf(mk) >= 0) return true;
    if (!mk || isHourly_(mk)) return !confRest_(conf, d);   // 時間休の日も勤務の日
    return false;   // 有・夏・特・×・振休
  };
  const longest = (data, n) => { let best = 0, cur = 0; dates.forEach(d => { cur = isWork(data, n, d) ? cur + 1 : 0; best = Math.max(best, cur); }); return best; };
  people.forEach(n => {
    const b = longest(act, n), a = longest(after, n);
    if (a > MAX_STREAK && a > b && !opts.absence) out.push(n + 'さんが' + a + '日連続の勤務になります（' + MAX_STREAK + '日まで）');
    dates.forEach(d => {
      const nx = addDays_(d, 1);
      const bad = data => (data[n] || {})[d] === '明' && dates.indexOf(nx) >= 0 && isWork(data, n, nx) && ((data[n] || {})[nx] || '') !== '入';
      if (bad(after) && !bad(act)) out.push(n + 'さんの夜勤明け（' + md_(d) + '）の翌日が勤務になります');
    });
  });
  // 4) 振休の付与期限（前回繰越の振休は、期間内に置けばよいので対象外。勤務表作成アプリと同じ）
  ((opts.adj || {}).outAdd || []).forEach(o => {
    const diff = daysBetween_(o.duty, o.date);
    if (diff > FURI_AFTER_DAYS || diff < -FURI_BEFORE_DAYS)
      out.push(o.name + 'さんの振休（' + md_(o.duty) + '出勤分）が期間より前の' + md_(o.date) + 'になり、付与期限（出勤後' + FURI_AFTER_DAYS + '日・前' + FURI_BEFORE_DAYS + '日）を外れます');
  });
  cells.forEach(x => {
    if (!isFuriLabel_(x.after)) return;
    const duty = furiDuty_(x.after, conf);
    if (!duty || duty < dates[0]) return;
    const diff = daysBetween_(duty, x.date);
    if (diff > FURI_AFTER_DAYS || diff < -FURI_BEFORE_DAYS)
      out.push(x.name + 'さんの振休（' + md_(duty) + '出勤分）が' + md_(x.date) + 'になり、付与期限（出勤後' + FURI_AFTER_DAYS + '日・前' + FURI_BEFORE_DAYS + '日）を外れます');
  });
  // 5) 振休: 振休・振◆に対応する出勤がなくなる（前回繰越をまた繰り越す変更は、buildChange_ で受け付けない）
  const fb = furiState_(conf, act), fa = furiState_(conf, after, opts.adj);
  const key = o => o.name + '|' + o.date;
  const ob = fb.orphans.map(key), kb = fb.kibouUnmatched.map(key);
  fa.orphans.filter(o => ob.indexOf(key(o)) < 0).forEach(o => out.push(o.name + 'さんの' + md_(o.date) + 'の振休（' + o.label + '）に対応する出勤がなくなります'));
  fa.kibouUnmatched.filter(k => kb.indexOf(key(k)) < 0).forEach(k => out.push(k.name + 'さんの' + md_(k.date) + 'の振◆に充てる出勤がなくなります'));
  return out;
}
// アプリ内のお知らせを入れる（操作した本人には入れない）
function notify_(to, text, link, changeId, actor) {
  if (!to || (actor && to === actor.name)) return;
  writeRow_('notices', { id: Utilities.getUuid().slice(0, 8), to: to, at: new Date().toISOString(), text: String(text).slice(0, 300),
    link: link || '', changeId: changeId || '', read: '' });
}
// お知らせのうち、受け取った人に何かを頼むもの（終わったら出さない）と、その申請がどの状態の間だけ出すか。
// 前からあるお知らせにも効くように、文で見分ける（notify_ の文を変えたら、ここも直す）
function noticeAsk_(n) {
  if (n.link === 'chgadm') return 'wait_approver';
  if (/^.+?さんから「[^」]*」の承認を頼まれました：/.test(n.text)) return 'wait_partner';
  if (/^.+?さんが、勤務を代わってくれる人を募集しています：/.test(n.text)) return 'recruiting';
  if (/^.+?さんが、募集していた勤務の交代を申し出ました。受けるか断るかを決めてください：/.test(n.text)) return 'wait_requester';
  return '';
}
function noticeLive_(n, r) {
  const ask = noticeAsk_(n);
  if (!r || r.status !== ask) return false;
  return ask !== 'recruiting' || (JSON.parse(r.want || '{}').date || '') >= todayJst_();   // 日が過ぎた募集は出さない
}
// 承認者（とシステム管理者）全員に知らせる（その申請に関わる人は承認できないので除く。ただしシステム管理者は除かない）
function notifyApprovers_(r, text, actor) {
  rows_('users').filter(u => u.active === '1' && (hasRole_(u, 'approver') || hasRole_(u, 'sysadmin')))
    .filter(u => hasRole_(u, 'sysadmin') || (u.name !== r.requester && u.name !== r.partner))
    .forEach(u => notify_(u.name, text, 'chgadm', r.id, actor));
}
// ---- 承認者へのメール通知 ----
// この人が承認する申請か（自分が関わるものは承認できない）と、承認者の番になった日時
function canApproveRow_(r, me) {
  if (r.status !== 'wait_approver' || r.requester === me.name || r.partner === me.name) return false;
  return hasRole_(me, 'sysadmin') || !(r.absence && (JSON.parse(r.absence).covers || []).some(c => c.name === me.name));
}
function waitSince_(r) { return [r.createdAt, r.offeredAt, r.partnerAt, r.requesterAt].filter(Boolean).sort().pop() || r.createdAt; }
function nowJst_() { const t = new Date(Date.now() + 9 * 3600 * 1000).toISOString(); return { date: t.slice(0, 10), time: t.slice(11, 16) }; }
function mailCfg_() { return Object.assign({ on: false, times: ['08:00'], days: [1, 2, 3, 4, 5], skipHoliday: true, minDays: 0, instant: false, url: '' }, docGet_('mail') || {}); }
function mailCfgText_(c) {
  if (!c.on) return '送らない';
  return [c.times.length ? c.times.join('・') + '（' + c.days.map(d => '日月火水木金土'[d]).join('') + (c.skipHoliday ? '・祝日を除く' : '') + (c.minDays ? '・' + c.minDays + '日以上待っているとき' : '') + '）' : '',
    c.instant ? '承認待ちになったとき' : ''].filter(Boolean).join('、');
}
function appUrl_() { try { const u = ScriptApp.getService().getUrl() || ''; return /\/exec$/.test(u) ? u : ''; } catch (e) { return ''; } }
function mailQuota_() { try { return MailApp.getRemainingDailyQuota(); } catch (e) { return null; } }
function maskEmail_(m) { return m ? m.replace(/^(.).*(@.*)$/, '$1***$2') : ''; }
// 確認のメールを続けて何通も送れないようにする
function mailWait_(me) {
  const c = CacheService.getScriptCache(), k = 'mail_' + me.id;
  if (c.get(k)) throw new Error('続けては送れません。1分ほど待ってから、もう一度押してください。');
  c.put(k, '1', 60);
}
function sendMail_(to, subject, lines) {
  if (MailApp.getRemainingDailyQuota() < 1) throw new Error('今日送れるメールの数を使い切りました。明日もう一度試してください。');
  MailApp.sendEmail({ to: to, subject: '【勤務管理アプリ】' + subject, name: '勤務管理アプリ',
    body: lines.concat(['', '――――――――――', 'このメールは勤務管理アプリから自動で送っています。返信しても届きません。']).join('\n') });
}
// メールの文。人の名前（申請した人）・日付・理由は入れず、件数だけにする（メールは他人の目に触れることがあるため）
function mailText_(u, list, cfg) {
  const today = todayJst_(), by = {};
  list.forEach(r => { const k = CHANGE_KINDS[r.kind] || r.kind; by[k] = (by[k] || 0) + 1; });
  const max = list.reduce((m, r) => Math.max(m, daysSinceJst_(waitSince_(r), today)), 0);
  const url = cfg.url || appUrl_();
  return { subject: list.length ? '承認待ちが' + list.length + '件あります' : '承認待ちはありません',
    lines: [u.name + 'さん', ''].concat(list.length
      ? ['あなたの承認を待っている申請が ' + list.length + '件 あります' + (max ? '（いちばん長いもので ' + max + '日）' : '') + '。'].concat(Object.keys(by).map(k => '・' + k + '　' + by[k] + '件'))
        .concat(['', 'ログインして「管理者の承認」で確認してください。'])
      : ['あなたの承認を待っている申請は、今はありません。'])
      .concat(url ? [url] : []).concat(['', '受け取るのをやめるときは、メニューの「メール通知の設定」で変えられます。']) };
}
// 5分ごとの自動実行で呼ばれる。送る時刻が来ていれば承認者に送る
// （画面から呼ばれても、設定した時刻に1回しか送らないので害はない。名前が _ で終わると自動実行に登録できない）
function mailTick() {
  const cfg = mailCfg_();
  if (!cfg.on) return;
  const n = nowJst_(), min = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)), today = n.date;
  // 今日の、時刻が来ている枠のうち最後のもの（自動実行が遅れても2時間以内なら送る）
  const due = cfg.times.filter(t => min(t) <= min(n.time) && min(n.time) - min(t) <= 120).pop() || '';
  const okDay = cfg.days.indexOf(dowOf_(today)) >= 0 && !(cfg.skipHoliday && HOLIDAYS[today]);
  const all = due || cfg.instant ? rows_('changes').filter(r => r.status === 'wait_approver') : [];
  // 送る前に「送った」と記録する（二重に送らないように）
  const job = withLock_(() => {
    const st = docGet_('mailState') || {}, slot = today + ' ' + due, seen = st.seen || '';
    const timed = !!due && okDay && !(st.slot && st.slot >= slot);
    const fresh = cfg.instant ? all.filter(r => waitSince_(r) > seen) : [];
    if (!timed && !fresh.length) return null;
    if (timed) st.slot = slot;
    const last = all.map(waitSince_).sort().pop() || '';
    if (last > seen) st.seen = last;
    docPut_('mailState', st);
    return { timed: timed, fresh: fresh };
  });
  if (!job) return;
  const sent = [], failed = [];
  rows_('users').filter(u => u.active === '1' && hasRole_(u, 'approver') && u.email && u.mailOn === '1').forEach(u => {
    const mine = all.filter(r => canApproveRow_(r, u));
    const old = mine.filter(r => daysSinceJst_(waitSince_(r), today) >= cfg.minDays);
    if (!(job.timed && old.length) && !job.fresh.some(r => canApproveRow_(r, u))) return;   // この人に知らせるものがない
    const m = mailText_(u, mine, cfg);
    try { sendMail_(u.email, m.subject, m.lines); sent.push(u.name); } catch (e) { failed.push(u.name); Logger.log(u.name + ': ' + e.message); }
  });
  withLock_(() => { const st = docGet_('mailState') || {}; st.last = { at: new Date().toISOString(), sent: sent, failed: failed }; docPut_('mailState', st); });
  if (sent.length || failed.length) log_(null, 'メール通知', (sent.length ? '送信: ' + sent.join('・') : '') + (failed.length ? '　送れなかった: ' + failed.join('・') : ''));
}

// 画面に返す形（理由はシステム管理者・承認者・申請者本人にだけ見せる）
function publicChange_(r, me) {
  // 募集への申し出の理由は、申し出た人が書いたもの
  const canSeeReason = hasRole_(me, 'sysadmin') || hasRole_(me, 'approver') || r.requester === me.name || (!!r.offeredAt && r.partner === me.name);
  let want = null;
  if (r.want) { const w = JSON.parse(r.want); want = { date: w.date, accept: w.accept, acceptLabel: WANT_ACCEPT[w.accept] || '', note: w.note || '' }; }
  return { id: r.id, kind: r.kind, kindLabel: CHANGE_KINDS[r.kind], requester: r.requester, partner: r.partner, status: r.status,
    statusLabel: CHANGE_STATUS[r.status] || r.status, cells: JSON.parse(r.cells || '[]'), summary: hideCause_(r.summary, me),
    deviations: JSON.parse(r.deviations || '[]'), reason: canSeeReason ? r.reason : (r.reason ? '（理由は管理者だけが見られます）' : ''),
    createdAt: r.createdAt, updatedAt: r.updatedAt, partnerAt: r.partnerAt, partnerBy: r.partnerBy, approverAt: r.approverAt,
    approverBy: r.approverBy, rejectedBy: r.rejectedBy, note: r.note, revertOf: r.revertOf || '', revertedBy: r.revertedBy || '',
    want: want, offeredAt: r.offeredAt || '', requesterAt: r.requesterAt || '', label: r.label || '',
    absence: r.absence ? (a => ({ causeLabel: canSeeReason ? ABSENCE_CAUSES[a.cause] || '' : '', mark: a.mark, note: canSeeReason ? a.note || '' : '', by: a.by, proxy: !!a.proxy }))(JSON.parse(r.absence)) : null,
    outside: !!r.furiAdj };
}

// 勤務表（state）を保存するたびに版（rev）を1つ上げる。作成画面の自動保存が古い内容で上書きしないための目印
function saveState_(state) {
  state.rev = (state.rev || 0) + 1;
  docPut_('state', state);
  return state.rev;
}
// 確定版の中身（版の番号・日時・確定した人を除いた部分）
function confirmBody_(pl) {
  return { period: pl.period, teams: pl.teams, data: pl.data, jimu: pl.jimu || {}, holidays: pl.holidays || {},
    dutyTeam: pl.dutyTeam || {}, leaves: pl.leaves || [], prevCarry: prevCarry_(pl), furiOutside: furiOutside_(pl) };
}
// 項目の並び順によらず同じ中身なら同じ文字列にする（比べる用）
function stableJson_(v) {
  if (Array.isArray(v)) return '[' + v.map(stableJson_).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort()
    .map(k => JSON.stringify(k) + ':' + stableJson_(v[k])).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}
function findUser_(id) {
  id = String(id || '');
  return rows_('users').find(u => u.id === id) || null;
}

// ---- 大きなデータ（JSON）を分割して保存 ----
const DOC_CHUNK = 40000;   // 1マスの上限（5万文字）より少なく
const DOC_MEMO = {};       // 1回の操作の中では読み直さない
function docGet_(key, table) {
  table = table || 'docs';
  const mk = table + ':' + key;
  if (mk in DOC_MEMO) return DOC_MEMO[mk];
  const parts = rows_(table).filter(r => r.key === key).sort((a, b) => Number(a.part) - Number(b.part));
  return (DOC_MEMO[mk] = parts.length ? JSON.parse(parts.map(r => r.text).join('')) : null);
}
function docDelete_(key, table) {
  table = table || 'docs';
  withLock_(() => {
    rows_(table).filter(r => r.key === key).forEach(r => { r.key = ''; r.part = ''; r.text = ''; r.updatedAt = ''; writeRow_(table, r); });
    DOC_MEMO[table + ':' + key] = null;
  });
}
function docPut_(key, obj, table) {
  table = table || 'docs';
  withLock_(() => {
    const text = JSON.stringify(obj);
    const chunks = [];
    for (let i = 0; i < text.length; i += DOC_CHUNK) chunks.push(text.slice(i, i + DOC_CHUNK));
    const old = rows_(table).filter(r => r.key === key).sort((a, b) => Number(a.part) - Number(b.part));
    const now = new Date().toISOString();
    chunks.forEach((t, i) => { const r = old[i] || {}; r.key = key; r.part = String(i); r.text = t; r.updatedAt = now; writeRow_(table, r); });
    for (let i = chunks.length; i < old.length; i++) { const r = old[i]; r.key = ''; r.part = ''; r.text = ''; r.updatedAt = ''; writeRow_(table, r); }
    DOC_MEMO[table + ':' + key] = JSON.parse(text);
    if (table === 'docs' && (key === 'confirmed' || key === 'confirmedPrev')) boardTouch_();
  });
}

// ---- 期間・流れ・申請のきまり ----
function defaultWorkflow_() {
  return { flow: 'request_first', split: true, published: false, status: {}, sched: {} };
}
function rounds_(wf) {
  const list = wf.flow === 'duty_first' && wf.split !== false
    ? [{ id: 'rest', label: '土日祝の×', days: 'rest' }, { id: 'weekday', label: '平日の希望休', days: 'weekday' }]
    : [{ id: 'all', label: '希望休', days: 'all' }];
  return list.map(r => {
    const s = (wf.sched || {})[r.id] || {};
    const manual = (wf.status || {})[r.id] || '';
    return Object.assign(r, { status: manual || statusByDate_(s) || 'before', manual: !!manual,
      openFrom: s.openFrom || '', openTo: s.openTo || '', adjustTo: s.adjustTo || '' });
  });
}
// 今日の日付（日本時間）
function todayJst_() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); }
// 日時（ISO）から今日まで何日たったか（日本時間の日付で数える。同じ日なら0）
function daysSinceJst_(iso, today) {
  const t = Date.parse(iso || '');
  if (isNaN(t)) return 0;
  return Math.max(0, daysBetween_(new Date(t + 9 * 3600 * 1000).toISOString().slice(0, 10), today || todayJst_()));
}
// 受付期間・調整期間の日付から、今の状態を決める（日付が入っていなければ null）
function statusByDate_(s) {
  if (!s.openFrom && !s.openTo) return null;
  const t = todayJst_();
  if (s.openFrom && t < s.openFrom) return 'before';
  if (!s.openTo || t <= s.openTo) return 'open';
  if (s.adjustTo && t <= s.adjustTo) return 'adjust';
  return 'closed';
}
function roundFor_(wf, rest) {
  return rounds_(wf).find(r => r.days === 'all' || r.days === (rest ? 'rest' : 'weekday')) || null;
}
function statusLabel_(s) { return { before: '受付前', open: '受付中', adjust: '調整中', closed: '締め切り' }[s] || s; }
// 平日で休みが上限を超えている日 {日付: {count, names（申請している人）}}
function overDays_(c) {
  const effOf = effective_(c);
  const names = allNames_(c);
  const out = {};
  c.dates.forEach(d => {
    if (isRestDay_(c, d)) return;
    const count = names.filter(n => isCountMark_(effOf(n)[d])).length;
    if (count <= DAY_CAP) return;
    const reqNames = [];
    c.reqs.forEach(r => { if (r.date === d && isCountMark_(effOf(r.name)[d]) && reqNames.indexOf(r.name) < 0) reqNames.push(r.name); });
    out[d] = { count: count, names: reqNames };
  });
  return out;
}
// 自分が申請している超過日（ほかに申請している人の名前つき。種類は見せない）
function overDaysFor_(c, name) {
  const over = overDays_(c);
  return Object.keys(over).sort().filter(d => over[d].names.indexOf(name) >= 0)
    .map(d => ({ date: d, count: over[d].count, others: over[d].names.filter(n => n !== name), fixed: over[d].count - over[d].names.length }));
}
function weekdayTypes_(wf, admin) {
  // 当番が先の流れでは「振◆」の代わりに「振休の移動」を使う
  const t = ['有', '夏', '特'].concat(wf.flow === 'duty_first' ? [] : ['振◆']);
  return admin ? t.concat(ADMIN_ONLY_TYPES) : t;
}
function ctx_() {
  const state = docGet_('state') || { schedule: {}, settings: {} };
  const settings = state.settings || {};
  const wf = Object.assign(defaultWorkflow_(), docGet_('workflow') || {});
  const dates = periodDates_(settings.period);
  const c = { state: state, settings: settings, wf: wf, period: settings.period || null, dates: dates, dateSet: new Set(dates),
           custom: new Set(settings.custom_holidays || []), data: state.schedule || {},
           reqs: rows_('requests').filter(r => r.status === 'active') };
  syncAdjustMembers_(c);
  return c;
}
// 調整期間に入ったときの「当該者」（超過日に申請していた人）を記録しておく。
// 本人が先に取り消してから別の日へ申請し直せるよう、途中で超過が解消しても当該者のままにする
function syncAdjustMembers_(c) {
  const wf = c.wf;
  wf.involved = wf.involved || {};
  let changed = false;
  rounds_(wf).forEach(r => {
    if (r.status === 'adjust' && !wf.involved[r.id]) {
      const over = overDays_(c), names = [];
      Object.keys(over).forEach(d => over[d].names.forEach(n => { if (names.indexOf(n) < 0) names.push(n); }));
      wf.involved[r.id] = names; changed = true;
    } else if (r.status !== 'adjust' && wf.involved[r.id]) {
      delete wf.involved[r.id]; changed = true;
    }
  });
  if (changed) withLock_(() => docPut_('workflow', wf));
}
function pad2_(n) { return ('0' + n).slice(-2); }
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
function dowOf_(iso) { const a = iso.split('-').map(Number); return new Date(a[0], a[1] - 1, a[2]).getDay(); }
function isRestDay_(c, iso) { const w = dowOf_(iso); return w === 0 || w === 6 || !!HOLIDAYS[iso] || c.custom.has(iso); }
function periodInfo_(c) {
  if (!c.dates.length) return { label: '（期間が未設定）', dates: [] };
  const f = iso => { const a = iso.split('-').map(Number); return a[0] + '年' + a[1] + '月' + a[2] + '日'; };
  const sorted = c.dates.slice().sort();
  return {
    label: f(sorted[0]) + '〜' + f(sorted[sorted.length - 1]), start: sorted[0], end: sorted[sorted.length - 1],
    dates: c.dates.map(d => ({ date: d, dow: dowOf_(d), rest: isRestDay_(c, d), holiday: HOLIDAYS[d] || (c.custom.has(d) ? '休日' : '') })),
  };
}
function isCountMark_(mk) { return !!mk && (COUNT_MARKS.indexOf(mk) >= 0 || String(mk).indexOf('振') >= 0); }
function isMovableFuri_(mk) { return /^\d{1,2}\/\d{1,2}振$/.test(String(mk || '')); }   // 日付つきの振休だけ（夜勤明けの「振」は動かさない）
// 申請（取り込み前）を勤務表に重ねた、その時点の見込み
function effective_(c) {
  const eff = {};
  c.reqs.forEach(r => {
    const m = eff[r.name] || (eff[r.name] = Object.assign({}, c.data[r.name] || {}));
    if (r.kind === 'move') { const label = (c.data[r.name] || {})[r.fromDate]; if (label) { delete m[r.fromDate]; m[r.date] = label; } }
    else m[r.date] = r.type;
  });
  return name => eff[name] || c.data[name] || {};
}
function rosterTeams_(c) {
  // 勤務表のチーム編成（なければ登録スタッフのチーム）
  if (Array.isArray(c.settings.teams) && c.settings.teams.length) return c.settings.teams.map(t => [String(t[0]), (t[1] || []).map(String)]);
  const map = {};
  rows_('users').filter(u => u.active === '1' && (u.team || !hasRole_(u, 'sysadmin'))).forEach(u => {
    (map[u.team || 'チームなし'] = map[u.team || 'チームなし'] || []).push(u.name);
  });
  return Object.keys(map).map(k => [k, map[k]]);
}
function rosterNames_(c) {
  return Array.isArray(c.settings.teams) ? [].concat.apply([], c.settings.teams.map(t => (t[1] || []).map(String))) : [];
}
function allNames_(c) {
  const set = {};
  rosterTeams_(c).forEach(t => t[1].forEach(n => { set[n] = 1; }));
  Object.keys(c.data).forEach(n => { set[n] = 1; });
  c.reqs.forEach(r => { set[r.name] = 1; });
  return Object.keys(set);
}
function pickDates_(data, dateSet) {
  const out = {};
  Object.keys(data).forEach(n => {
    const o = {};
    Object.keys(data[n] || {}).forEach(d => { if (dateSet.has(d)) o[d] = data[n][d]; });
    out[n] = o;
  });
  return out;
}
function publicReq_(r) {
  return { id: r.id, name: r.name, date: r.date, type: r.type, kind: r.kind, fromDate: r.fromDate, status: r.status, createdAt: r.createdAt };
}
// 申請してよいかの確認（エラーなら理由の文、よければ null）
function checkRequest_(c, name, req, admin, force) {
  if (!c.dates.length) return '申請の期間がまだ決まっていません。';
  const md = iso => Number(iso.slice(5, 7)) + '/' + Number(iso.slice(8, 10));
  const date = req.date;
  if (!c.dateSet.has(date)) return 'この日は申請の期間に入っていません。';
  const rest = isRestDay_(c, date);
  const round = roundFor_(c.wf, rest);
  const status = round ? round.status : 'before';
  if (!admin && status !== 'open' && status !== 'adjust')
    return (rest ? '土日祝' : '平日') + 'の申請は' + (status === 'closed' ? '締め切りました' : 'まだ受け付けていません') + '。';
  // 調整期間は、人数を超えた日に申請している人だけが変更できる
  if (!admin && status === 'adjust' && ((c.wf.involved || {})[round.id] || []).indexOf(name) < 0)
    return '今は調整期間です。人数を超えた日に申請していた人だけが申請を変更できます。';
  const mine = c.data[name] || {};
  const effOf = effective_(c);
  if (req.kind === 'move') {
    if (c.wf.flow !== 'duty_first') return '振休の移動は「当番が先」の流れのときだけ申請できます。';
    if (rest) return '振休は平日にだけ移動できます。';
    if (!isMovableFuri_(mine[req.fromDate])) return '移動元に、日付つきの振休がありません。';
    if (req.fromDate === date) return '移動先には別の日を選んでください。';
    if (c.reqs.some(r => r.name === name && r.kind === 'leave' && r.date === date)) return md(date) + 'にはすでに希望休を申請しています。';
  } else {
    const allowed = rest ? ['×'].concat(admin ? ADMIN_ONLY_TYPES : []) : weekdayTypes_(c.wf, admin);
    if (allowed.indexOf(req.type) < 0)
      return ADMIN_ONLY_TYPES.indexOf(req.type) >= 0 ? '「' + req.type + '」は本人では申請できません。システム管理者に依頼してください。' : 'この日には「' + req.type + '」は申請できません。';
  }
  // 勤務変更の申請中（募集中を含む）のマスには申請できない（希望休の受付と勤務変更を同時に行うとき）
  const pendCh = rows_('changes').filter(r => PENDING_STATUS.indexOf(r.status) >= 0);
  const touch = d => pendCh.some(r => JSON.parse(r.cells || '[]').some(x => x.name === name && x.date === d));
  if (touch(date) || (req.kind === 'move' && touch(req.fromDate)))
    return md(touch(date) ? date : req.fromDate) + 'には、勤務変更（交代・受け渡し・募集・振休の交換など）の申請中のものがあります。その申請が終わってから申請してください。';
  // 勤務表（日直・夜勤・振休など）がすでに入っている日は選べない
  if (mine[date] && !force)
    return md(date) + 'は勤務表に' + (admin || c.wf.published ? '「' + mine[date] + '」' : '予定') + 'が入っているため申請できません。休みたい場合は勤務変更（交代）で対応します。';
  // 受付期間中は5人を超えても申請できる（超えた日は全員に注意を出す）。
  // 調整期間中は、新しく休みを入れる日は5人未満の日だけ（超過を増やさない）
  const newMark = req.kind === 'move' ? mine[req.fromDate] : req.type;
  if (!admin && status === 'adjust' && !rest && isCountMark_(newMark)) {
    const others = allNames_(c).filter(n => n !== name && isCountMark_(effOf(n)[date])).length;
    if (others >= DAY_CAP) return '調整期間中は、休みが' + DAY_CAP + '人未満の日にだけ移せます（' + md(date) + 'はすでに' + others + '人）。';
  }
  return null;
}
