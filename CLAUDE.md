# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a standalone single-file HTML app (`希望休申請アプリ.html`) for managing vacation/day-off requests (希望休申請) for a hospital pharmacy department (病院薬剤部). It runs directly in a browser with no server or build step required.

## Development

Open `希望休申請アプリ.html` directly in a browser to run the app. There is no build, lint, or test toolchain.

## Architecture

Everything lives in one file: `希望休申請アプリ.html`. It has three logical sections:

**HTML structure** — Three main panels that are shown/hidden via `display` toggling:
- `#login-panel` — name selection + admin entry
- `#main-panel` — staff calendar view with dynamic tabs (`#staff-tabs` / `#cal-contents`)
- `#admin-panel` — admin view with dynamic tabs (`#admin-tabs` / `#adm-contents`)

Tab contents are rebuilt dynamically by `rebuildStaffPanel()` and `rebuildAdminPanel()` using IDs like `cal${month}` and `adm${month}`, so IDs are not hardcoded in HTML.

**Persistence** — All data is stored in `localStorage` with these keys:
| Key | Contents |
|-----|----------|
| `kiboushu_teams_2026` | Team→members map (JSON) |
| `kiboushu_requests` | `{ staffName: { "YYYY-MM-DD": type } }` (migrates from old key `kiboushu_2026_79`) |
| `kiboushu_period` | `{ year, months: [m1, m2, m3] }` |
| `kiboushu_admin_pw` | Admin password (plaintext) |
| `kiboushu_rules` | Rules text |
| `kiboushu_rule_pdfs` | Array of `{ name, size, date, data }` where `data` is base64 PDF |

**Key functions and their roles:**
- `getPeriod()` / `getYear()` / `getMonths()` — dynamic period (replaces hardcoded `YEAR`/`MONTHS`)
- `rebuildStaffPanel()` / `rebuildAdminPanel()` — rebuild DOM tabs+content when period changes; called at init and on `applyPeriod()`
- `renderAdminTable(m, containerId)` — renders the full staff×day table for month `m`; used by both admin view and the staff "全員の申請" view
- `computeDayCounts(m, data, staff)` — batches day-count calculation to avoid repeated localStorage reads
- `_admRendered` cache object + `invalidateAdminCache()` — lazy rendering for admin month tables; invalidated on any staff/data change
- `isRestDay(m, d)` → `getLimit()` returns `Infinity` for weekends/holidays; modal shows only「×」for those days

**External dependency:** SheetJS `xlsx.full.min.js` v0.18.5 via CDN (for Excel export only).

**Holiday data:** Built-in `HOLIDAYS_BUILTIN` constant covers 2025–2027. No dynamic holiday fetching.

## 勤務表作成アプリ（`勤務表作成アプリ.html`）の振休の上限

「3. 振休」は `assignFurikyu()` が見込みの画面（`furi-modal`）を出し、`furiForecast(cap)` がデータを変えずに上限5〜2人ごとの「置ける振休・次回へ繰越・残る平日の空き」を試す。選んだ上限は `FURI_DAY_CAP`（設定 `furi_day_cap`）として `doAssignFurikyu(cap)` が使う（夜勤明けの「振」の充当は枠を使わない）。統合アプリから開いたときは `kinmu-load` の `flow` を `EMBED_FLOW` に入れ、当番が先なら希望休の枠を残す説明を出す。

## 勤務表作成アプリ（`勤務表作成アプリ.html`）の作り方ガイド

アプリ内の「📖 作り方」ガイド（`GUIDE_UPDATES` と `guideHtml()`）は、ユーザーが手順を確認する唯一のマニュアル。
作り方（手順・ボタン名・画面・自動割り当てのルール）が変わる改修をしたら、同じコミットで必ず:
- `guideHtml()` の該当説明を書き換える
- `GUIDE_UPDATES` の先頭に `{ date, ver, items }` を追加する（`APP_VERSION` と同じバージョン）。先頭が変わるとボタンに「更新あり」が出る
- 説明文は平易な日本語で、ボタン名は画面の表記どおりに書く

## 統合アプリ（`統合アプリ/`・作成中）

希望休申請アプリと勤務表作成アプリを1つにまとめ、勤務変更の申請・承認と実績の記録を行う多人数向けアプリ。Google Apps Script（GAS）＋スプレッドシートで動く。
- `統合アプリ/コード.gs` — サーバー側。ログイン（ID・パスワード、ハッシュ保存）、セッション（CacheService）、権限（`sysadmin`＝システム管理者／`approver`＝システム管理者が指名する承認者）をすべてここで確認する。画面からは `login()` と `api(token, action, payload)` だけを呼ぶ。操作は `ACTIONS` に `{ role, allowBeforeChange, run }` で追加する。名前が `_` で終わる関数は画面から呼べない
- `統合アプリ/index.html` — 画面側（GASの `index` ファイル）。GASの落とし穴により、正規表現リテラルに引用符を書かない・文字列の中に `//` を書かない
- `統合アプリ/dev/preview.html` ＋ `dev/gas-mock.js` — 開発用。GASのサービスをブラウザで模擬して `コード.gs` と `index.html` を動かす（launch設定 `kinmu-app` で `/統合アプリ/dev/preview.html` を開く）。本番には貼り付けない
- データ: シート `users`・`log`・`requests`（申請1件1行。status は active／cancelled／imported）、`docs`（キー `state`＝勤務表作成アプリの JSON書出と同じ形の `{schedule, settings, memo}`、キー `workflow`＝流れと受付）、`archives`（過去の勤務表）。大きいJSONは `docGet_`/`docPut_` で4万文字ずつ分割保存
- 作成の流れ: `workflow.flow` が `request_first`（希望休が先）か `duty_first`（当番が先）。受付は `rounds_()` が flow と `split`（当番が先のとき「土日祝の×」「平日の希望休」の2回に分けるか）から決める。split はあとから切り替え可能で、受付の状態は受付ごと（rest／weekday／all）に保持
- 受付の状態: 受付前 → 受付中 → 調整中 → 締め切り。受付ごとの受付期間（openFrom〜openTo）と調整期間の終わり（adjustTo）を入れると日本時間の日付で自動的に切り替わる（`statusByDate_`）。手動で切り替えると `workflow.status` に保持され、「日付どおり」で解除
- 申請のきまり（`checkRequest_`）: 受付中・調整中の日だけ／勤務表に何か入っている日は不可／受付中は平日5人を超えても申請でき、超過日（`overDays_`、取り込み前の申請と振休の移動も重ねて数える）に申請している人の画面とメニューに注意を出す（ほかの申請者は名前だけ見せ、種類は見せない）／調整中は、調整期間に入った時点の当該者（`workflow.involved`）だけが変更でき、新しく休みを入れるのは5人未満の日だけ／当番が先では「振◆」の代わりに日付つき振休の移動。システム管理者は代理入力と勤務表との重なりを超えた入力（force）ができる
- 勤務表の作成: 統合アプリの「勤務表の作成」は、GitHub Pages の `勤務表作成アプリ.html?embed=1` を iframe で開く（開発時は `KINMU_APP_URL_OVERRIDE` で手元のファイル）。やりとりは postMessage（親→子: `kinmu-load`／`kinmu-flush`／`kinmu-publish-request`、子→親: `kinmu-ready`／`kinmu-loaded`／`kinmu-save`／`kinmu-publish`）。子は `kinmu-load` を受け取るまで送り返さない。保存は `stateSave` で、`state.rev`（`saveState_` が保存のたびに上げる版）が読み込み時と違えば【更新の衝突】として拒否し、親が最新を読み直す。勤務表作成アプリ側の改修は push すれば統合アプリにも反映される（GASへの貼り直し不要）
- 今の勤務表と次の勤務表（仮）: 別の期間を確定すると、それまでの確定版は docs の `confirmedPrev` に移り、期間が終わるまで見る・勤務変更ができる（`activeConfs_`、はじめに見せるのは今日を含む期間 `defaultConf_`、画面の切り替えは `schedules`＝`schedulesInfo_`）。`scheduleView`・`chgPreview`・`chgCreate` は `label` で勤務表を選び、changes の行に `label` を残す（古い行は日付から `confOfRow_`）。`actual_` はその勤務表の変更・期間内の日だけを重ね、`applyToState_` は勤務表作成アプリの期間内の日だけ反映する
- 仮の確定（`scheduleConfirm` の `provisional`、「勤務表の作成」の「仮の確定（希望休の受付中）」）: 当番が先の流れで、日直・夜勤・振休を配布して希望休の受付中も勤務変更を受け付ける。仮の確定で wf.published も true にする。希望休の申請と勤務変更は同じマスでぶつからないよう、`checkRequest_` は申請中の勤務変更（`PENDING_STATUS`）があるマスを、`checkRequests_` は取り込み前の希望休・振休の移動があるマスを拒む。仮の版では `checkWithState_` が勤務表作成アプリのデータと実績が食い違うマス（取り込み・手での修正）の変更を拒む（確定し直すまで）。取り込んだら仮でない確定・配布をする
- 確定・配布: 子の `buildPublishPayload()`（期間・チーム・期間内の勤務・事務連絡・祝日・日直班・長期休暇）を `scheduleConfirm` で `docs` の `confirmed` に保存し、版ごとに `archives` にも残す。スタッフは `scheduleView` で見る。確定の前に `scheduleSame` で今の確定版と中身（`confirmBody_` を `stableJson_` で比べる）が同じか調べ、同じなら「同じ内容です。それでも確定し直しますか？」と確かめる
- 勤務変更（`changes` シート）: 種類は swap（交代＝自分が渡す勤務 myDate と相手から引き受ける勤務 partnerDate を同時に入れ替え。対象は日直・夜勤・残り当番で、入は翌日の明も一緒。受け取る側はその日が空いていること）／hand（受け渡し＝交換せずに一方へ渡す。dir give＝自分の勤務を相手にやってもらう、take＝相手の勤務を引き受ける。渡した人のマスは空きになる）／furi（振休の交換＝2人の日付つき振休の日を入れ替え。振◆（M/D振◆も）も同じに選べ、移す先では `furiState_` で充てている出勤日の「M/D振」にする（充てる出勤がない振◆は不可）。片方は `carry:出勤日`＝次回へ繰越の振休でもよく、そのときは繰越の人がその日に振休を取り、もう一方の振休が繰越になる）／self（自分の勤務の変更＝勤務・有・夏・特・業・出・研・× の間で変更。振休は変えられない＝振休は原則「振休の交換」だけで動かす、ユーザーの指示）。前回繰越の振休がまた次回へ繰越になる変更は、種類を問わず buildChange_ がエラーにする（条件外ではなく不可、ユーザーの指示）。
- 募集（kind `want`、相手を決めない交代・引き受け）: 自分の日直・夜勤・残り当番（夜勤は明も）について、accept（any＝どちらでも／hand＝引き受け／swap＝交代）とひとこと（全員に見える）で全員に募集。status `recruiting`（募集中）、元の内容は `want` 列（cells・summary も）に残す。お知らせは `wantCandidates_`（同じ種類の勤務がある・その日が空いている・IDのある人）へ。ほかの人は「募集中の勤務（だれでも）」（`wantedFor_`、引き受けの可否も返す）から `chgOffer` で申し出る（`buildOffer_` が募集した人の hand give／swap として buildChange_ で組み立てる）。引き受け→そのまま wait_approver、交代→`wait_requester`（募集した人が受ける＝wait_approver／断る＝`resetWant_` で募集中に戻す）。申し出た人は承認者の承認前なら `chgOfferCancel` で取り消せる（募集中に戻る）。先に申し出た1人だけが対象。終わっていない申請（`PENDING_STATUS`＝募集中・確認待ちを含む）と同じマスには申請できない（`checkBusy_`）
- 振休の権利と繰越（`furiState_`、勤務表作成アプリの computeFurikyuState と同じ考え方）: 権利＝土日祝の ○・業・入・明（`FURI_SRC`）と前回繰越（確定版の `prevCarry`。古い確定版には無いので `prevCarry_` が同じ期間の state.settings.prev_carryover から補い、scheduleView が一度だけ確定版に書き込む）。M/D振 と振◆ に対応づけ、残りが「次回へ繰越」。scheduleView が `furi`（rights・orphans・kibouUnmatched）を返し、「勤務表を見る」の「あなたの振休」「次回へ繰越の振休」に出す。交代・受け渡しで土日祝の勤務が人から人へ移るときは `furiFollow_` が置いてある振休を付け替える（代わりの権利を受け取るなら出勤日の表示だけ付け替え、受け取らないなら furiMode give＝同じ日の振休も相手へ／carry＝取りやめて相手の分は繰越。画面は「振休の扱い」で選ぶ）。条件外に「振休・振◆に対応する出勤がなくなる」を追加。勤務表作成アプリの `buildPublishPayload()` は `prevCarry` も送る状態は wait_partner → wait_approver → approved（または rejected／withdrawn）。承認者は自分が関わる変更を承認できない（システム管理者は可）。同じマスに承認待ちがあれば新しい申請は不可。承認時に申請時のマス（before）と実績が違えば反映しない
- お知らせ（`notices` シート、アプリ内のみ。メールは送らない）: `notify_(名前, 文, 開く画面, 申請ID, 操作した人)` で入れ、操作した本人には入れない。申請時＝相手（いなければ承認者全員 `notifyApprovers_`）、取り消しの申請を本人以外が出したら元の申請者、受け手が承認＝申請者と承認者全員、承認・却下＝申請者・相手（取り消しなら元の申請者も）、取り下げ＝相手。メニューの上に表示（`loadNotices`）、押すとその画面を開いて既読（`noticeRead`）。ふだんは未読だけを出し、既読は「前のお知らせを見る」で30件まで。頼みごとのお知らせ（承認者の承認待ち・相手の承認・募集・交代の申し出）は、申請がその状態でなくなると `noticeList` が既読として返す（`noticeAsk_`・`noticeLive_`。文で見分けるので、`notify_` の文を変えたらここも直す）。結果のお知らせは本人が読むまで残す
- あなたの対応待ち・あなたの申請中（`homeTodo`、メニューの一番上 `#home-todo`・`loadTodo()`）: 対応待ち＝受け手の承認（wait_partner）・募集への交代の申し出を受けるか（wait_requester）・承認者の承認（wait_approver、自分が関わらないもの）、申請中＝自分の終わっていない申請（日が過ぎた募集は除く）。日数は `daysSinceJst_`（日本時間の日付で数える）で、対応待ちはその人の番になってから（承認者は createdAt・offeredAt・partnerAt・requesterAt の最も新しい日時から）、申請中は申請してから。3日以上はオレンジ、7日以上は赤。古い順に並べる
- 承認者へのメール通知（画面 `mail`「メール通知の設定」、承認待ちだけ。ユーザーの指示で送るのは `approver` の権限がある人だけ）: 5分ごとの自動実行 `mailTick` が、docs キー `mail`（on・times 3つまで・days・skipHoliday・minDays・instant・url、システム管理者が `mailSave`）に従って送る。送った印は `mailState`（slot＝最後に送った日時の枠、seen＝承認待ちになったことを見た最後の日時、last＝結果）に、送る前に書く。時刻から2時間を過ぎた枠は送らない。アドレスと受け取りは本人が `mailMine`（users の `email`・`mailOn`。変えたときは確認メールが送れたときだけ保存）。だれが承認できるかは `canApproveRow_`、待ち始めは `waitSince_`（homeTodo と共通）。メールには件数と種類だけを書き、名前・日付・理由は書かない。アドレスは操作記録・スタッフ一覧に出さず、システム管理者にも `maskEmail_` で伏せて返す。使い始めに、スクリプトエディタで `メール通知の準備()` を1回実行（許可と自動実行の登録）。許可の要る GAS のサービスを新しく足したときは、デプロイの前にエディタで許可してもらう
- スクリプトエディタから実行する関数（`初期設定`・`管理者パスワード再発行`・`試験データを消す`・`メール通知の準備`）は、名前が `_` で終わらないので画面からも呼べる。必ず最初に `editorOnly_()` を呼ぶ（これから足すものも）
- 承認後の取り消し（kind `revert`）: 承認済みの申請（revert 以外）を、申請者本人（またはシステム管理者）が申請前の内容に戻す申請。cells は元の申請の before/after（と時間数）を入れ替えたもの。元の申請に相手がいれば 相手→承認者、いなければ承認者の承認。承認後にマスが変わっている・期間の外・取り消し済みなら不可。行の `revertOf`＝元の申請ID、承認されると元の行の `revertedBy` に取り消しの申請IDが入る。理由は任意で保存（条件外なら必須）。時間休の使用時間は、申請中のものは増える分だけ数える（取り消し・短縮は承認後に減る）
- 急な休み（kind `absence`、病欠など）: 本人があとからでも届ける（承認者の承認）か、承認者・システム管理者が `for` で代理入力（そのまま approved・反映、代わりに入った人が自分ならシステム管理者だけ）。期間 from〜to（31日まで）、理由 `ABSENCE_CAUSES`（本人の病気・けが／子の看護／家族の看護・介護／忌引／その他）、休みの扱い `ABSENCE_MARKS`（有・特・夏。新しい記号は作らない＝ユーザーの指示。マスは記号のままで、画面では「有・急」と出す）。平日の勤務・時間休・出研業はその記号、土日祝は空き。扱い `hourly`＝時間休の急な休み（1日だけ、way・hfrom・hto・brk、時間休と同じきまりと年度の上限、マスは「有13-17」で表示は「有急／13-17」、集計は 急な時間休(回)）。日直・夜勤・残り当番の日は代わりに入った人 `covers` が必須（夜勤は明も）、furiFollow_ で振休も付け替え。条件外は出しても理由は不要（休み人数・連続勤務は数えない）。row の `absence` 列に {cause, mark, note, from, to, covers, by, proxy}。表示・集計の「急な休み」は、最後にそのマスを変えたのが本人の absence で from〜to の日（`suddenOf_`、scheduleView の `sudden`、勤務表は赤枠で記号の下に「急」・土日祝の当番を休んだ日は「急」だけ、`suddenText`）。集計は ST_COLS の 急な休み(日) と `absence`（一覧・人×理由・扱い）、画面とExcelに「急な休み」
- 急な休みの理由・メモを見られる人＝承認者・システム管理者と休んだ本人だけ（`canSeeCause_`、ユーザーの指示）: サーバーで抜いて返す。勤務表は `suddenFor_`（cause を空に）、要約・お知らせ・自分の集計の文は `hideCause_`（「急な休み（理由・有）」から理由を抜く。保存した文はそのままで、見せるときに抜くので前のお知らせにも効く）、申請は `publicChange_`。代わりに入った人にも見せない。急な休みの要約（summary）をスタッフに返す操作を足すときは必ず `hideCause_` を通す
- 限定して見えるところの印（`.lim`・`lim(文)`・`LIM_AP`／`LIM_AD`／`LIM_ME`／`LIM_RS`、「承認者・システム管理者だけに表示」など。ユーザーの指示）: 見える人が限られる画面・欄・ボタン・メニューには必ず付ける（これから足すものも）。実際にサーバーが返す相手と文を合わせる。鍵の絵文字は CSS の content で出す（HTMLに直接書くとGASで文字化けするおそれがあるため）。限定の内容が入るExcelはファイル名に「（承認者・管理者用）」、勤務表のExcelは表題にも書く
- 期間より前（紙の勤務表）の振休との交換（`furi` で片方が `out:振休の日:出勤日`、どちらも期間の開始日より前）: アプリの振休の日を紙の振休の人に渡し（その出勤日を前回繰越に足す carryAdd）、アプリの振休の人は紙の振休の日に休む（権利が前回繰越なら carryDel、期間内の出勤なら「期間の外で取った」outAdd）。row の `furiAdj` 列に {carryAdd, carryDel, outAdd, outDel}。`furiExtra_` が確定版の prevCarry・`furiOutside`（勤務表作成アプリの `furi_outside`／`FURI_OUTSIDE`、buildPublishPayload が送る）に確定後に承認された furiAdj を重ね（何度重ねても同じ `applyAdj_`）、furiState_ に渡す。承認時は applyToState_ が state の prev_carryover・furi_outside も直す。承認後の取り消しは `invertAdj_`。紙の勤務表はシステム管理者が手で直す
- 「勤務表を見る」の全員の表で、振休は「振」の下に何日の出勤分かを小さく出す（`gridHtml`）
- 全員の表のExcel（`exportScheduleXlsx`、「勤務表を見る」の「全員」のとき、承認者・システム管理者だけに出るボタン「Excelでダウンロード（全員）」＝ユーザーの指示）: 画面と同じ書式で、期間の全部の月を月ごとに1シート。書式を付けるため ExcelJS（cdnjs の exceljs 4.4.0）をその時だけ読み込む（集計のExcelは SheetJS のまま）。事務連絡・祝日・長期休暇の内容と急な休みの理由はマスのメモに入れる（理由も入れてよいのは、ダウンロードできるのが承認者・システム管理者だけで、ファイルをスタッフに渡さないため＝ユーザーの指示。ダウンロードできる人を広げるときは理由を外す）。全員の表の見た目を変えたら、こちらも同じコミットで直す
- 時間休（kind `hourly`、第4段階）: 遅く来る・早く帰る・途中で抜ける。勤務表のマスに「有12-17」（12時から17時まで休み）の形で入れ、勤務の日として扱い休み人数には数えない。平日の空きマス（または既存の時間休）だけ。申請は「から」「まで」の時刻（`hourlyTimes_()`＝始業・ちょうどの時刻・終業）とその日の休憩（2通りまで）を選ぶ。種類は時刻から決まる（始業から＝遅く来る、終業まで＝早く帰る、ほか＝途中で抜ける）。設定は docs キー `hourly`（始業・終業・休憩・別の休憩・1日分の時間数・上限日数・年度の始まりの月、既定 8:15〜17:00・休憩12:00〜13:00または13:00〜14:00・5日×8時間・4月）。時間数は休憩を除いて1時間単位で切り上げ（`checkHourly_`）、申請時の値を cells の `beforeHours`/`afterHours` に記録。年度の上限は承認済み＋申請中の増減の合計（`hourlyUsed_`）。時間休のある日は交代不可、自分の勤務の変更で「有」などに変えられる。設定は「期間・流れ・受付の設定」の「時間休の設定」
- 条件外（`deviations_`、変更で新しく起きるものだけ）: 平日の休み5人超え／7日以上の連続勤務／夜勤明けの翌日の勤務／振休の付与期限（前回繰越は対象外）。条件外は理由5文字以上が必須。理由は `publicChange_` でシステム管理者・承認者・申請者本人にだけ返す
- 実績: `actual_()` が確定版に、確定後（appliedAt > confirmedAt）に承認された変更を順に重ねる。承認時に `applyToState_` で勤務表作成アプリのデータ（state）にも反映し、振休の自動配置記録（furi_auto）も付け替える
- 実績の集計・分析（第5段階、`statsGet`→`statsBuild_(scope)`、承認者・システム管理者だけ）: `confirmedList_()` が archives の `confirmed:期間:版` から期間ごとに最新の版を集め、それぞれに確定後に承認された変更（期間内の日だけ）を重ねて日ごとの実績を作る（期間が重なればあとで確定したほう）。範囲は `fy:年度`（時間休の設定の年度の始まりの月）／`label:期間`／`all`。返すもの: 月別と計（`ST_COLS` の回数、平日の休み平均・最大・5人超えの日、勤務変更・条件外・変更のあったマス）、個人別（回数・勤務日数・最長連続勤務・申請と受けた数）、確定版と実績の違い、勤務変更の種類別・申請者別・条件外（理由つき）、時間休の人×月。画面は「実績の集計・分析」の5つのタブ。Excelは SheetJS（cdnjs の xlsx 0.18.5）をその時だけ読み込んで6シートで書き出す
- 自分の集計（`statsMine`、だれでも）: `statsBuild_` の結果から本人の行（`byMonth`＝月別）・本人の確定版との違い・本人が関わる勤務変更の件数だけを返す（ほかの人の回数も全員の平均も返さない＝ユーザーの指示）
- 使い方（画面 `help`、メニューと右上の「使い方」）: index.html の `#v-help` に静的なHTMLで、`data-role` が staff／approver／sysadmin の3つの説明。`renderHelp()` が権限に合うものだけ表示。画面・ボタン名・手順を変えたら、この説明も同じコミットで直す
- 本番の開始: スクリプトエディタで `試験データを消す()` を実行すると、スプレッドシートを複製して控えを残し（実行ログにURL）、docs・archives・requests・changes・notices・log を空にする（users と docs の hourly＝時間休の設定・mail＝メール通知の設定は残す）
- ログインID＝職員番号（6桁の数字、`isStaffNo_`）: システム管理者は仮のID（まとめて追加は5桁以下の連番）で登録し、本人が「パスワード・職員番号の変更」（`changePassword` の `newId`）で職員番号に変える。6桁でない人は `needStaffNo_`（チームなしのシステム管理者だけの共用IDは除く）で、`needsSetup_` が true の間はほかの操作不可（profile の `mustChange`）。番号を変えたら今のセッションを新しい番号に付け替える。システム管理者は「編集」でIDも直せる（`saveUser` の `origId`）。「削除」（`deleteUser`）は行を消す（自分自身・最後のシステム管理者は不可、申請などの記録は名前で残る）。「勤務表の名簿から登録」（`rosterAddUsers`）は state のチーム編成でIDがない人を名前・チームのまま仮ID（`createTempUsers_`、5桁以下の連番）で登録。JSON読み込みのあとにも聞く
- 処理中の表示: `runServer` が `busyOn`/`busyOff` で画面全体を覆い（`#busy-cover`、250ms後に「○○しています…」を表示、10秒で「時間がかかっています」）、終わるまでクリック・キー操作を受け付けない。文言は `BUSY_LABEL`、自動保存やお知らせの確認など裏の処理は `BUSY_QUIET`（上の細い線だけ）。開発用モックは `window.__gasDelay` で遅さを試せる
- ログアウト時は `resetViews()` で全画面を初期の中身に戻し、読み込んだデータも消す（次の人に前の人の内容を見せない）
- 進め方: 第1段階＝基盤（ログイン・権限・スタッフ管理・操作記録）／第2段階＝希望休申請と勤務表作成の統合・確定配布／第3段階＝勤務変更（交代は依頼者→受領者→承認者、追加は申請者→承認者、振休は振休同士のみ、条件逸脱は理由必須でシステム管理者と承認者だけが閲覧）／第4段階＝時間休（遅く来る・早く帰る・途中で抜ける、1時間単位、「有12-17」表示）／第5段階＝実績の集計・分析（全体の月別・年度、個人別、確定版と実績の違い、勤務変更、時間休、Excel）

## 配置表アプリ（`配置表アプリ/`・試作中）

病院薬剤部のホワイトボード（毎日の配置表）の代わり。**統合アプリ（GASでの名前は「勤務管理アプリ」、試行運用中）とは別のGASプロジェクト**として作り、実運用できそうになったら統合する（ユーザーの指示）。それまで、配置表のために統合アプリのコードを変えない。
- `配置表アプリ/コード.gs`・`index.html`（GASの `index`）・`dev/preview.html`（開発用。統合アプリの `gas-mock.js` と `コード.gs` を使い、架空の名前の勤務管理データを作って動かす）。GASの落とし穴は統合アプリと同じ
- 勤務管理アプリのスプレッドシート「勤務管理データ」は**読むだけ**。読むのは `kinmuRows_`／`kinmuDoc_`／`kinmuDay_`／`kinmuPast_` だけで、ここに書き込みを足さない。場所はスクリプト プロパティ `KINMU_SHEET_ID`（`初期設定()` が定数 `KINMU_SHEET` のURLから覚える。貼り替えのときは空でよい）。列は見出しの名前で探す。自分のデータは別のスプレッドシート「配置表データ」（`HAICHI_DB_ID`、シート boards・docs・log）
- `kinmuDay_(date)` が、確定版（docs の confirmed／confirmedPrev、終わった期間は archives）に承認済みの changes を重ね、その日の {teams, marks, leaves, rest, holiday…} だけを返して CacheService に2分おく。急な休みの理由は読んでも返さない。**統合アプリの docs・changes・users の形、`hash_`・`HASH_ROUNDS`・`actual_`・`needsSetup_` を変えたら、こちらも同じコミットで直す**。統合するときは `kinmuDay_` を `activeConfs_`・`actual_` に置きかえる
- ログインは勤務管理アプリの ID・パスワード・権限をそのまま使う（users を読んで確かめる。権限は5分キャッシュ）。セッションはこのアプリだけのもので、配置表以外は何もできない。はじめの登録（パスワード・職員番号）が済んでいない人は不可。開ける人は設定の `viewBy`（既定 sysadmin＝準備中）、動かせる人は `editBy`
- 配置の決め方: `boardKind_` が記号から欄を決める（空き・残・時間休・日直＝出勤 `work`、入＝x_iri、明＝x_ake、振＝x_furi（代休）、業・出・研＝x_out、有・夏・特＝x_yu（有休等）、長期休暇＝x_etc（産休・育休・その他）、土日祝の空き＝x_rest）。出勤の人は設定の「いつもの場所」（`people[名前].base`、曜日ごとは `wd`）、なければ x_none、土日祝の日直は調剤製剤課のはじめの場所＝調剤室（`boardBuild_`）。その日に動かした分は `boards`（1日1行 `{pos, memo, tags, cover}`）に重ねる。pos には動かしたときの欄 `k` も残し、勤務表の欄が変わったら動かした分は使わない。pos には動かした日時・人（at・by。前の平日から写したら c）も残し、person の `src`（決まった理由）・`mv` として返して、名前を押したときの欄に `boardWhy` が理由を出す（決まり方を変えたら src も直す）。付箋は date が `notes` の行。勤務表とは食い違ってもよく、赤字 `diff` で出す
- 操作は `boardDo` に1回分ずつ送り（move／memo／tag／cover／reset／resetAll／copyPrev／noteAdd／noteDel）、ロックの中で重ねる。画面は先に変えて `BD_Q` で順番に送る。先に変えられない操作（`local` を渡さない resetAll・copyPrev）は、`busyOn` で画面を覆い、反映されるまで操作を受け付けない（ユーザーの指示）。過ぎた日は変えられない。画面は20秒ごとに `boardPoll`（配置表の印 `board_stamp` と勤務表の内容の印 `ver` が同じなら `same` だけ返す）
- 枠は `BOARD_AREAS` の7つ（central＋disp を「セントラル」、team を「チーム医療」、peri を「周術期薬剤管理課」＝支援センターを含む、として囲む。peri ははじめの場所の名前が見出し。ユーザーの指示）。前の形の設定（v なし・2〜4）は `boardUp_` が読むとき・ファイルの読み込み（`boardCfgRead`）・保存で今の形に直す。枠や設定の形を変えたら v を上げてここに足す
- 並び（ユーザーの指示）: 左は上から left と peri（部長・周術期薬剤管理課〔支援センター〕・事務）、セントラル。右は top（外来ケモ室）とチーム医療、病棟課。病棟は兼任の組（階）ごとに縦に並べる（7A は3階の列、NICU は 4D の下）
- 空いた病棟の兼任（ユーザーの指示で、原則空きにしない）: 平日に人のいない病棟には、画面の `boardCovers()` が同じフロアの人から自動で決める。組は設定の `floor`（画面では「兼任の組」。階の数字か病棟の名前、空欄なら名前のはじめの数字）。7A は 3階と、NICU は 4A の人が兼任する（ユーザーの指示、`BOARD_PAIR`。4A も空きなら 4A を兼任する人）。選んだ人だけを `cover`（{病棟id: 名前、空文字＝空きのまま}）に保存する
- 札の `place`（付けた人の場所。ミキシング電話番＝ミキシング）: `boardBuild_` の `tagAt` が、いつもの場所より先に使う
- 予定表（画面 `rota`、docs キー `rota`、`rotaGet`／`rotaSave`／`rotaSheet`）: `{v: 2, sheets: [表]}`。表は作る人ごとに分け、kind が week（people と、week: 月曜の日付→名前→場所）か day（cols の列ごとに、置く場所か付ける札 `tag:id`。day: 日付→列→名前）。前の形（表が1つ）は `rotaUp_` が読むときに直す。表の中身を保存できるのは `editors`（作る人の名前）とシステム管理者（`rotaCan_`）、列・作る人・表を足す消す・人を別の表へ移すのはシステム管理者だけ（`rotaSheet`）。保存は表ごとで、`rev` が違えば拒む。同じ人は week の表のどれか1つだけ。作る人は配置表が準備中（viewBy）でもログインできるが、配置表は見るだけ（`checkOpen_`・`viewOk_`・`boardCanEdit_`）
- 予定表の使い方: `rotaOf_` がその日の分を返し、札の場所 → day の表 → week の表 → いつもの場所 の順で決める（person の `fix`。fix の人は「いつもの場所にする」「前の平日を写す」で変えない）。土日祝は使わない。day の表の担当が休みなら、その場所に「○○さん不在」（`away`）。1週目＝月の最初の平日を含む週（紙の表と同じ。月をまたぐ週は同じ欄）。ファイルの読み込み（システム管理者）は、開いている表に名前で照らし合わせて足す。**名前の入った予定表のファイルはリポジトリに入れない**
- 予定表の「注射」（`x_chu`、week の表だけ）＝注射管理室かミキシングのどちらか（ユーザーの説明。紙の「管理室」は注射管理室だけ）。勝手にどちらかに決めず、調剤製剤課の中の「注射（注射管理室かミキシング）」の欄に置き、その日に動かして決める。「前の平日を写す」は、前の平日も「注射」だった人の決めた方だけを写す。両方の場所が（名前で）あるときだけ使える（`chuIds_`）
- 休日は `kinmuHolidays_`: 国民の祝日に、勤務表作成アプリの「祝日扱い」（state の settings の custom_holidays・custom_holiday_names。病院創立記念日など）と確定版の holidays を重ねる。配置表（`kinmuDay_` の rest・holiday）と予定表の両方で使う。**この設定の形を変えたら、こちらも直す**
- 設定（画面 `boardset`、システム管理者だけ、`boardClean_`）: 場所・内線番号・マグネットの色・勤務時間・いつもの場所・札。ファイルの書き出し・読み込みができる。**このリポジトリは公開なので、内線番号や実物の写真はコード・リポジトリに入れない**（`BOARD_DEFAULT` の phone は空のまま）
- 画面・ボタン名・手順を変えたら、index.html の `#v-help`（使い方）も同じコミットで直す。限定して見えるところには `.lim` の印を付ける

## Domain Context

- Staff are organized into teams (A–E + その他 + 事務); default members are in `DEFAULT_TEAMS`
- Request types: `特`, `夏`, `有`, `振`, `振◆`, `×`
- Weekdays: max 5 people per day; weekends/holidays: `×` only, no limit
- The period is 3 arbitrary months selected by admin (default: July–September 2026)
- Japanese public holidays for 2026 include 国民の休日 (sandwich holiday) on 9/22
