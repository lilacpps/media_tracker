# Perfect Viewer → AniList 同期 技術調査・構成整理 runbook

作成: 2026-12-29（JST）  
対象: Windows上の既存 `media_tracker`（Node.js / TypeScript / SQLite / ローカルGUI）  
位置付け: **本実装前の技術調査・既存構成の整理。調査結果をもとに次の実装runbookを作成する。**

## 0. 目的と今回の範囲

Perfect Viewerで読んだ漫画・ライトノベルについて、AndroidからFolderSyncでGoogle Driveに同期した読書履歴DBをWindowsで読み取り、作品・読了候補巻を特定し、利用者確認後にAniListの正しい作品の巻数進捗へ反映できることを実データで確認する。

利用者は2026-12-29、Perfect Viewerの読書履歴DBをFolderSyncでGoogle Driveに同期できたことを確認済み。従来予定していたKOReaderへの移行は不要となり、Perfect Viewerを継続利用する。KOReaderは将来の追加候補とし、今回の調査対象から外す。以前のKOReader調査runbookを本書で置き換える。

既存の `docs/perfectviewer-research.md` では、提供されたバックアップDBを読み取り専用で解析済み。SQLite user_version=11、bookhistory2に783件、うち748件が末尾位置であった。既存のエクスポーターを再利用し、DB同期の整合性・保存位置の意味・名寄せ・登録までの未検証部分に集中する。この件数は前回の実測値であり、新しく同期されたDBの件数とは限らない。

今回の成果は、(1) 既存DMM TV機能を壊さないソース・ドキュメント構成整理、(2) Google Drive上のPerfect Viewer DB読取と読了候補抽出の実証、(3) 漫画・ラノベの名寄せ結果、(4) AniList巻数登録・更新実験、(5) 本実装に向けた具体的な変更範囲と未確定事項。

対象外: 本番GUIへの全機能統合・大規模なDB再設計・全履歴一括登録、Androidアプリ改造、root/権限制限の回避、Google Drive API、KOReader、Booklog実装・実登録、Audible・dアニメストア・MyAnimeListの調査・実装、定期実行、LLM API組み込み。Perfect Viewer Xは従来版とは別製品として今回対象外（利用者が実際に使っている版を確認する）。

本調査が十分なら次の実装runbookでPerfect Viewer → AniListを完成させる。**他サービスの検証を待たずに独立して進める。** 実データが未準備の場合は確認事項を提示し、合成データ・read-only調査まで先行する。未検証項目を成功扱いしない。

## 1. 現状確認・基準テスト

最新の作業ツリーを確認し、未コミットのユーザー変更を壊さない。READMEと実装を照合し、既存runbookを読んでから進める。

- `README.md`
- `docs/runbook-dmmtv-anilist-v1.md`（既存DMM TV仕様）
- `docs/validation-v1.md`（既存の検証結果）
- `docs/anilist-match-100.md` / `docs/anilist-match-100.json`（既存の名寄せ・了承済み対応）
- `docs/anilist-registration-experiment.md` / `docs/anilist-registration-experiment-result.json`（既存OAuth・登録実験）
- `docs/dmm-tv-research.md` / `docs/dmm-tv-first1-sample.md`
- `docs/perfectviewer-research.md` / `scripts/research/export-perfectviewer.mjs`

ファイルが既に整理されている場合は現在の配置を使用する。上記のパスは本runbook作成時点のもの。

作成時点のmainには本体実装が存在し、`src/sources/dmm_tv`、`src/targets/anilist`、`src/core`、`src/storage`、CLI/GUI、テストまで整備されている。`src/core/model.ts` にMediaKind/ProgressUnitの定義はあるが、実際のMedia/Mapping/Entry/Patchは主にアニメ・DMM TV向け。`src/targets/anilist/index.ts` のMedia取得・検索・リスト取得はANIME固定で、進捗フィールドも巻数には未対応。`src/core/service.ts`、`mapping.ts`、`planner.ts`、`storage/store.ts` にDMM/episode固有の前提がある。既存コードをベースに、最新状態との差異を記録する。

最初に、既存のNodeバージョン・lockfileに従って以下を実行する（利用者環境に差異がある場合は記録）。

```powershell
node --version
npm ci
npm run check
npm test
npm run check:privacy
```

既存テストの件数・成否と再現手順を記録。ローカルGUI起動、CLI、起動CMD、初期設定・対応の読み込みも確認する。既存実アカウントへ書き込む必要はない。既存障害を新変更の結果と混同しない。

## 2. 全体の構想とソース・資料整理（今回実施）

### 2.1 アーキテクチャ・今後の順序

MediaTrackerは独自の視聴・読書DBではなく、複数の取得元から記録を集め、名寄せ・確認後に外部サービスへ反映するツールとする。

```text
Source Adapter → 共通記録 → 名寄せ・登録先振り分け
                → リモート現在値との比較 → GUI確認
                → Target Adapter → 反映・結果確認
```

- Source Adapter: 取得元の固有形式を理解し、正規化済みデータを返す。DMM TV、Perfect Viewer、将来のKOReader・dアニメストア・Audible・共通CSV/手動入力。AniList IDやBooklog CSV形式は知らない。
- Target Adapter: 対象サービスの検索・現在値取得・反映を担当する。AniList、将来のBooklog/MyAnimeList。元のPerfect Viewer DBのスキーマやDMM通信は知らない。Booklogの場合はCSV生成・ユーザーによるアップロード・確認という流れであり、必ずしもAPI mutationに統一しない。
- 共通処理: 作品/シリーズの集約、候補評価、登録先の提案、手動確定、変換・進捗計画、差分・競合チェック。GUI/CLIから同一サービス層を使う。
- AnimeはAniListへ。書籍は原則として信頼できるAniList候補（漫画・ラノベ）を提案し、なければBooklog候補。曖昧/エラー/未調査は保留。人が登録先や候補を修正する。**今回はAniListだけ。** Booklogへの振り分け・登録処理は作らない。
- 視聴話数・読了巻数・読了章数を混同しない。書籍は巻数を基本単位とする。Perfect Viewerの保存位置/内部ページ数をAniListの章数へ転記しない。
- AniList/Booklogを確定済み記録の正本とし、ローカルDBは検索キャッシュ、source別対応表、話数変換、取得済み証拠、差分処理・手動保留等の補助。名寄せ表や話数変換をGoogle Driveへ永続化する要件はない。ローカルデータを失ったら再認証・再取込・再確認で復旧可能とする。ただし過去の手動訂正・削除の検知情報や未同期のローカル証拠は失われるため、再確認が必要。未同期のPerfect Viewerの履歴は元DB/Drive側に保持する。履歴が上書き・削除される場合には取り込み前の欠落に注意する。
- 同期は半年に1回程度を想定。取得と登録を分離し、同じ履歴を再取得しても同値はno-op。履歴の欠落・削除・再読で進捗を下げない。DMM等の保持期間は保証されないため契約終了前の取得も可能なままとする。
- 取得元は、既存実装の視聴先カスタムリストと互換性を保ち、読書についてはAniListメモ（notes）又は公式のカスタムリストで保存することを検証する。作品単位でよく、巻/話ごとの履歴は不要。既存の手動メモ・リストを壊さない。公開設定を勝手に変更しない。

今後の実装順序（各段階を独立した検証・実装runbookとする）:

| Phase | 経路 | 内容 |
| --- | --- | --- |
| 0 | DMM TV → AniList | 既存実装・維持 |
| 1 | Perfect Viewer → AniList | 今回は調査・構成整理、次に本実装。将来も継続利用するsource adapter |
| 2 | 手動入力/共通CSV → AniList | 読書の一括登録、必要に応じ過去データをLLM等で整理して入力 |
| 3 | 手動入力/共通CSV → Booklog | ISBN/ASIN名寄せ、CSV生成、登録先振り分け |
| 4 | Perfect Viewer → Booklog | 既存のsource/target/共通処理を接続 |
| 5 | Audible → AniList/Booklog | 日本版履歴・読了取得を調査してから実装 |
| 6 | dアニメストア → AniList | 契約再開後に読み取り方法を調査してから実装 |
| 将来（任意） | KOReader → AniList/Booklog | 必要になった時点でsource adapterを追加 |

過去のBooklogのラノベ移行は後日共通CSV経由で任意実施。自動削除や専用の移行機能は作らない。

### 2.2 実際の整理作業

既にある `src/sources/dmm_tv/` と `src/targets/anilist/` を活かす。既存の技術スタック、CLI/GUI、起動手順、認証、セキュリティ、SQLite、ユーザー設定を維持する。不要なフレームワーク・言語変更・大規模な抽象化は行わない。

推奨配置（名前は合理的に調整可）:

```text
src/
  sources/
    dmm_tv/           # DMM固有取得・認証・解釈
    perfectviewer/    # 本実装時に追加。調査段階の完成品を偽装しない
  targets/
    anilist/          # 既存認証・検索・API・部分更新
  core/               # 共通型・正規化・名寄せ・計画・サービス
  storage/            # SQLite等
  cli.ts
  server.ts
ui/
test/
scripts/
  research/
    dmm_tv/           # 必要ならDMM調査スクリプト
    anilist/          # 既存認証実験
    perfectviewer/    # 既存エクスポーターと今回の読取/解析実験
    perfectviewer-anilist/ # E2E・名寄せ・巻数登録実験
docs/
  README.md           # ドキュメント索引
  architecture.md     # 上記の責務・全体構想・Phase・データ正本
  research/
    sources/
      dmm_tv/
      perfectviewer/
    targets/
      anilist/
    integrations/
      dmm_tv-anilist/
      perfectviewer-anilist/
  runbooks/
    runbook-dmmtv-anilist-v1.md
    runbook-perfectviewer-anilist-research.md  # 本書
  validation/
    validation-v1.md
```

- 既存ソースの配置・依存関係を確認し、source固有の処理と全体のオーケストレーションの境界を明確にする。例えばDMM固有の話数変換・初期対応読み込み、source選択、AniList固有フィールドと共通型を整理する。既存のcore名寄せ・計画ロジックは共有可能なものと固有のものを区別する。
- 現行モデルの `source: 'dmm_tv'`/`seasonId`、ANIME固定クエリ、episode固定planner、scopeベースのDBキーなど、拡張が必要な箇所を具体的に棚卸しし、`architecture.md` と調査結果に記載。単純な移動・命名・責務分離は実施してよいが、**本番のデータモデル・DBマイグレーション・書籍の正式な同期ロジックは次の実装runbookに残す**。中途半端な汎用化を行わない。将来のアダプターの空ディレクトリや実体のないinterfaceを量産しない。
- 既存docsをsource、target、統合検証、runbook、検証記録に整理し、READMEのリンク・文書間相対リンクを更新する。過去資料は内容を保存し、改訂時点や実測と推定を変えない。既存パスが外部から参照される場合は索引/移転案内を残せるが、本文の重複維持は不要。
- **注意:** `src/core/mapping.ts` の `importAccepted` は `docs/anilist-match-100.json` を実行時に読み込む。機械可読データやスクリプトを移動する前に参照箇所（README・runbook・実装・テスト・起動スクリプト・JSON・privacy check）を検索し、全て更新する。了承済み12設定（11対応・1除外）と既存ユーザー編集を保持し、初期化を二重実行しない。外部で使われている既存CLI/スクリプトのパスは互換ラッパーまたは移転手順を検討する。リポジトリルートの起動CMDは維持。
- DMM TVの話数offset/group（監禁区域レベルX、時光代理人 英都篇）、差分取得、再視聴、手動登録・保留、既存カスタムリスト、書き込み承認、読み戻し、再試行、安全対策を変えない。
- `npm run check`、`npm test`、`npm run check:privacy` を整理直後と調査終了時に実行。fresh DB（合成データ）で初期対応が読めること、既存DBのコピーまたは合成v1 DBが壊れないこと、起動CMD・CLI/GUI・リンクが動作することを確認。実DBを試験のために削除・移動・初期化しない。既存調査で公開済みの個人データはここで追加・拡散・公開設定変更しない。
- 構成整理と新規調査プロトタイプの変更を別コミット/差分としてレビュー可能にする。整理に想定外の大きな変更が必要なら、無理にリファクタせず影響範囲を報告し、最小限で止める。

## 3. 利用者に確認する事前準備

最初に以下を確認し、足りないものだけ利用者に依頼する。

- Perfect Viewerの実使用バージョン（従来版/Xの区別）、Android OS、FolderSyncの同期元DBと同期先。同期しているのはアプリが生成したバックアップDBか、動作中に更新されるDBかを確認。DBの取得経路は利用者が現在成功した方法を使用し、権限制限を回避しない。
- Windowsから通常のファイル操作で参照できるGoogle Drive上のDBのパス（Google Drive for desktopのドライブ/ミラー先、又は手動ダウンロードしたローカルコピー）。マウント済みならDrive API/サービスアカウントは不要。FolderSyncで同期済みでもWindows側に未反映のときは区別する。
- 実際の漫画ZIP/CBZと、利用している場合はラノベEPUB等の読書状態が分かるサンプル。DBの既存解析があるので、初回は全スキーマの再調査ではなく既存結果との一致確認でよい。書籍本文の提供は原則不要。
- 既存AniListクライアント設定は再利用。必要時には利用者が認証を行う。クライアントを新設しない。認証情報をチャット、レポート、Git、ログへ出さない。
- 実登録・既存作品更新実験に使用してよい作品と操作は、プレビュー後に個別承認を受ける。

サンプルの最低限の組み合わせ（入手できないものは未検証と明示）:

| 種別 | 状態・操作 |
| --- | --- |
| ZIP/CBZ漫画 | 読みかけ、最後まで読んだ、末尾へ飛んだ、既読指定したもの |
| ZIP/CBZ漫画 | 最終ページから次の本へ移動、再読して途中で閉じる、前のページへ戻る |
| EPUBラノベ | 使用している場合に読みかけ・読了・既読指定。表記・位置単位の差を確認 |
| 同期 | 操作前後にFolderSync実行、Windowsへ到着したDBで更新を確認、オフライン閲覧後の同期 |
| 余裕があれば | 同一シリーズの複数巻、巻数不明・合本・同名漫画/ラノベ、一般書籍、リネーム/重複 |

## 4. Perfect Viewer Source Adapterの実現性調査

### 4.1 既存調査と同期DBの仕様確認

まず `docs/perfectviewer-research.md` と `scripts/research/export-perfectviewer.mjs` を読み、同じ調査をゼロからやり直さない。既存知見で読めるスキーマかを同期されたDBで確認する。以下は既存サンプルでの知見であり、別バージョン等には無条件に適用しない。

| フィールド | 既存の知見・検証すること |
| --- | --- |
| SQLite schema / user_version | v11を確認済み。新しいDBのバージョン、必要なテーブル・列、型を検証 |
| bookhistory2 | 1パス1保存状態。全閲覧イベントの時系列ではない。行数上限・削除/上書き・古い履歴の保持は未確定 |
| relative_path | 書籍ファイル名・親フォルダ・source/scope内の識別候補。Windows/Androidの区切り文字、リネーム・別端末を考慮 |
| file_name | 内部ページ識別子とみられ、書籍名に使わない |
| read_page / total_page | 保存済みの位置と全体位置数。既存DBでは1始まりと整合。ZIP/EPUBで単位が違いうる |
| last_date | Unixミリ秒と解釈可能。更新契機は実測。開始日/読了日とは限らない |
| book_index | 保存状態のID候補。閲覧イベント番号や恒久IDと仮定しない |

- 実際の読書操作→終了・本の切り替え→FolderSync→Drive→WindowsのDB読取を数冊で確認。最後のページを読んだ、既読指定した、末尾へ飛んだ、再度開いた、次巻へ移動した、途中で閉じた場合の `read_page`/`total_page`/`last_date` 及び他の関連列を比較する。
- `read_page == total_page` は末尾位置の証拠で、全ページを読んだことの証明ではない。独立した読了フラグが見つかるかを調査し、なければ末尾位置を「読了候補」の既定とし、GUI相当のプレビューで一括又は個別承認できるようにする。末尾直前その他の曖昧な履歴は要確認。途中位置は現在の保存状態を示し、過去に読了したことがないとは断定しない。高い位置比率を勝手に読了閾値としない。
- EPUBの内部位置数は紙のページ数や章数ではない。同じ判定を使えるか実測して、未検証の形式は保留。作品種類を拡張子だけで確定しない。
- 読了日を示す明示的なフィールドがあるか確認。なければ `completedDate: null`。last_dateを最終保存日時として別に保持することは可。FolderSync/Drive上のmtimeは読了日ではない。
- 元書籍を取得せず、DB内のパス/ファイル名だけでタイトル・著者・巻数をどこまで復元できるかを測定。名前が不足するものは手動確認に回す。
- DBが最新状態のスナップショットであるため、再読・リネーム・削除・履歴件数上限によって情報を失う可能性がある。半年後も必要な履歴が残るか、現DBの古い行・実際の設定・既知の削除挙動を可能な範囲で確認。保証できないなら取得だけ短い間隔で行う選択肢を示す。ただし無人ジョブやクラウド永続化は今回実装しない。

### 4.2 Google Drive経由のDB整合性

同期可能であることは利用者が確認済みだが、**DBファイルが読めることと、最新の整合した履歴が取得できることは別**。

- 同期元がアプリのバックアップなら、その生成・更新時点を確認。稼働中のDBなら、SQLiteのjournal/WALとDB本体の更新タイミングを確認する。メインDBだけが同期され、未チェックポイントの変更がWALにある場合は古い状態が見える。個々のファイルを非原子的に同期しただけでは整合性は保証されない。
- Windows上ではDriveの同期完了を確認し、安定したバックアップ又は整合したスナップショットを読み取る。更新中のDBを直接解析しない。可能ならアプリを閉じた後に同期し、最新の既知の閲覧記録が到着することを実測。必要に応じアプリの正式なバックアップ経路を用いる。WAL等を含めた整合したスナップショットが取得できない場合は未解決として報告し、古い/不完全なDBを成功扱いしない。利用者の通常運用で手動バックアップを前提にする必要があるかの判断材料を示す。
- Drive上の原本とサイドカーを変更しない。ローカル研究用領域へ整合性が確認できるコピーを取り、コピー上でread-only接続、`PRAGMA query_only=ON`、`PRAGMA quick_check` 等を実行。コピー前後のサイズ/mtime/ハッシュ、同期時点・最新既知行の照合を行う。quick_check成功やハッシュ一致だけでは、WALにしかない行も同期されたとは証明できない。
- 同期前後のDB差分、上書き、複数端末・競合コピーがある場合の識別を確認。ファイル消失、0件、別のDB、同期途中/破損、必須列欠損、読み取り失敗/アクセス不可を正常な末尾/同期完了と区別。失敗時は原本を修復・上書き・削除せず再同期の案内を返す。

### 4.3 読み取り専用プロトタイプ

既存のNode/TypeScript、組み込み `node:sqlite`、既存エクスポーターを再利用する。既存エクスポーターはhashチェック、read-only、quick_check、history.csv/jsonを実装済み。必要な追加のみ行い、既存の出力やCLIの使い方を維持又は移転手順を明示する。DBそのもの・SQLダンプはGitに置かない。

- 指定DBだけを読み、スキーマ、必須列・型、行数、位置値（負値、0、NULL、read_page > total_page等）、異常値・日付範囲を検証。SQLは固定/パラメータ化。非対応版は明示的に停止。
- 全件読取を既定にしてよい（前回783件規模）。閲覧日時は比較・表示用であり、日時だけを差分の停止境界にしない。各source/scopeのパスや識別子を正規化し、重複・競合を区別。欠落・曖昧な行を他作品へ誤対応しない。
- 版・フォルダ・番号表記を考慮してタイトル・巻数・著者等を抽出。合本、上下巻、番外編、小数巻、巻数無し/範囲は無理に整数へ変換しない。シリーズごとに集約し、元の証拠を確認できるようにする。
- 出力はAniListに依存しない共通レコード案とし、ローカルの `.local/research/perfectviewer/` 等にJSON/CSVを書き出す。CSV数式注入を防止。実パス、実読書履歴、raw DBはGit/公開レポートに出さない。
- `completion` は complete / incomplete / unknown を基本とし、確認前の末尾位置には例えば `completion: "unknown", completionCandidate: true, completionEvidence: "at-end-position"` といった区別を付ける。独立判定の保証が得られなければ、人の承認によって complete とする。読みかけ・不明は勝手に登録しない。大量の末尾位置候補は一括承認で扱えるようにする。
- 元DBやDrive上のファイルを一切更新・削除しない。過去の確実な完了証拠は再読や履歴欠損で取り消さない。利用者に承認済みの履歴が登録済みかは登録先の最新値で判定する。

**共通レコード案**（仕様は実測後に確定）:

```json
{
  "source": "perfectviewer",
  "scope": "personal-reader",
  "sourceItemKey": "synthetic-book-012",
  "title": "架空作品A",
  "seriesTitle": "架空作品A",
  "author": null,
  "mediaKind": "MANGA",
  "volume": 12,
  "completion": "unknown",
  "completionCandidate": true,
  "completionEvidence": "at-end-position",
  "completedDate": null
}
```

取得元の安定キー・シリーズ識別・巻数と曖昧さ、判定根拠、識別情報（ISBN等があれば）を共通化する。mediaKindは MANGA / NOVEL / BOOK / UNKNOWN 等の提案値。将来共通CSVでも同じレコードを扱えるようにするが、CSV source実装はPhase 2。

## 5. AniListの漫画・ライトノベルの名寄せ調査

既存のAniListクライアント・公式API資料を参照。公式の最新利用条件/制限を確認し、少量・逐次の読み取りを優先する。

参照:
- https://docs.anilist.co/guide/graphql/queries/media
- https://docs.anilist.co/reference/object/media
- https://docs.anilist.co/reference/object/medialist
- https://docs.anilist.co/reference/mutation
- https://docs.anilist.co/guide/rate-limiting

### 5.1 検索と判定

1. 同一シリーズの複数巻をまずまとめる。巻番号・拡張子・空白/全半角を正規化し、続編名・篇・副題・版の識別文字を安易に削除しない。
2. ローカルに確定済み対応があれば候補として再利用。対応はsource/scope/シリーズ識別キー/媒体種別/target名で分離し、ファイル名そのものだけをIDとしない。今回は調査用の一時設定のみ。本番DMM対応設定を変更しない。
3. AniListの漫画リストと作品検索を使用。`type: MANGA` 配下で `format: MANGA` と `NOVEL` を区別できるか確認（例外のformatは要確認）。原題native、romaji、english、synonyms、staff（著者等が得られる場合）、format、volumes、chapters、status、関連作品、siteUrlを必要範囲で取得。API検索結果0件と通信失敗を区別。
4. 正規化完全一致、別名一致、著者・媒体・シリーズ・巻数との整合を評価。類似度は候補を見つける補助であって確定の根拠としない。漫画とラノベ、原作と続編、改題、同名別作品は別候補。
5. 日本語で見つからない場合は別表記・正式な原題・シリーズ名で再検索し、根拠を記録。APIの先頭を自動採用しない。LLMが必要なら候補調査を補助してよいが実在確認済みのIDのみ使用。作品が存在しないことと検索未解決を区別する。
6. 一致・要確認・未解決・対象外の区分を出力し、登録候補全件をユーザーに確認してもらう。未解決は今回の対象外。将来Booklog候補になり得るが、今回は登録しない。

### 5.2 名寄せの測定

可能ならDB内の実ファイル名から30〜50シリーズ程度を抽出し、少数しかなければ実際の件数で実施する。実際に名称を確認できた正解を作り、複数巻はバラバラに数えない。一般書籍・同名漫画/ラノベ・続編等の負例/難例を数件含める。実データが少ない場合は合成ケースとAPI公開作品の既知の正解で補い、実データと区別。

正解件数、一意候補の正解/誤り件数、要確認件数、検索未解決件数、種別混同、検索回数・所要時間を集計。誤一致を無理に減らすために未解決を誤魔化さない。レポートには実作品名・履歴一覧を掲載せず匿名化・集計し、個別の候補と根拠はローカル出力。実際に便利だった検索ルールと、まだ手動確認が必要な条件を示す。

## 6. AniList Target Adapterの巻数登録実験

既存OAuthクライアント・認証・APIエラー処理・レート制限を再利用する。既存サービスの実装を壊すANIME固定値の一括置換はしない。研究用の小さなコード/fixtureで検証し、今回の本番API型・DBの全面変更は不要。追加・共有できる小さな読み取りヘルパーを本体に置く場合も既存テストを維持する。

### 6.1 読み取り・計画

- AniListの漫画リストとMediaListEntry取得、各作品の現在の `progress`（章数）・`progressVolumes`（巻数）・status・notes・customLists・private・評価・日付を読み取る。閲覧できた本人を確認し、リスト取得失敗と未登録を混同しない。
- 既存Entryの巻数表現（null/0/未設定等）、漫画/ラノベの総巻数volumes、連載状態、UI表示を実測。UI上で巻数だけ管理できるかも確認。巻数だけを更新する場合、既存章数を勝手に変更しない。既存 `progress` は章数であり巻数を入れない。
- 連続読了を既定とする。AniListで10巻まで記録され、11・12巻を確実に読了→12巻の案、12巻だけ→穴を表示して原則10巻維持。ユーザーが過去の既読巻を明示確認したら手動で前進する案を許容。未登録で10巻だけ履歴がある場合も1〜9巻を読了と決めつけない。重複巻、読みかけ、再読、履歴の欠落で巻数を下げない。総巻数不明又は刊行中は勝手にCOMPLETEDにしない。完結・総巻数・全巻読了が確定していても巻数だけでstatusを正しく設定できるか実機で確認。
- 既存のユーザーがWebから登録した進捗を正本として扱う。PAUSED/DROPPED/REPEATING/COMPLETED等の既存状態、意図的な減少・削除・保留、巻数の範囲矛盾は自動更新せず確認対象にする。ローカルDBなしでは削除以前の状態が分からない制約を記録。
- プレビューは source名、シリーズ名、候補ID/原題/種別/URL、完了巻・未解決巻、現在巻数→提案巻数、状態変更、取得元の追記案、保留理由を表示/出力する。今回の実験ではGUI未実装でもローカルJSON/表でよい。

### 6.2 実書き込み（承認必須）

APIリファレンスの `SaveMediaListEntry` 引数を確認し、既存の読み戻し・部分patch方式と同等の保護で少数作品だけ検証。

- まずread-onlyで検索・本人リスト・プレビュー。利用者に作品名・ID・既存値/提案値・変更フィールド・実験後の扱いを提示し、対象ごとの明示承認を得る。無承認で一括登録、削除、既存状態変更、公開設定変更は行わない。実データがなければ合成モックで検証し実登録は未検証とする。
- 可能なら漫画1件、ラノベ1件、既存作品の前進1件。重複する条件は兼用可。新規は既存の安全側の非公開既定に倣う。現在の本棚を汚すテスト作品を勝手に追加しない。既に意図した進捗と同値ならno-opとして記録。
- `progressVolumes` のみ、必要に応じ明示承認済みのstatus・取得元メモを送る。章数、評価、日付、再読回数、手動メモ、既存非公開設定、既存カスタムリスト等を不必要に送らない。APIで巻数単独の設定が不可能な場合は代替案・制約を示し、章数の捏造で回避しない。
- 取得元はnotesに例えば `読書元: Perfect Viewer` を追記する候補。既存notesテキストを変更せず、既存のsource記載がある場合は重複しないよう追記する（管理する部分の形式は実験後提案）。空/null/既存自由文/既存source/手動変更のケースをmock確認。既存のDMM TV用customListsとは別扱い。公式カスタムリストを利用する方が適切なら、漫画用リストoptionsと既存値保存を確認し提案。メモの公開範囲を確認し、実パス・日時詳細を含めない。
- 適用直前に再読取し、ユーザー・値・対象IDに矛盾があれば再プレビュー。書き込み成功後にAPIと必要に応じ公式Webで巻数・状態・既存無関係項目を読み戻す。同じプランを再計算しmutationなしを確認。通信失敗で成否不明の場合は再読取して、無条件に再送しない。
- 検証用アカウントや作品を勝手に作らない。後片付けとしても自動削除・巻数減少はしない（必要なら別途承認）。

## 7. 端から端までの調査成功条件

実際のAndroid Perfect Viewer DB → FolderSync → Google Drive → Windowsで安定したDB読取 → 読了候補巻・シリーズ集約 → AniList候補検索 → 登録前の差分確認と読了・作品対応の承認 → 承認対象の登録 → 読み戻し、を小規模に通す。調査コードでは既存v1の本番DBを利用せず、必要なら分離した研究用DB/JSONを使う。研究用書き込みもデフォルト無効。

必須テスト（合成fixtureを優先、実環境の確認と区別する）:

| 分類 | 確認 |
| --- | --- |
| 取込 | 実測スキーマ、ZIP/CBZ/EPUB、Unicode/長いパス、0件・欠損/不正列、版違い、Drive未同期/参照不可、更新中/破損、重複、WAL等の扱い、最新既知行の確認 |
| 読了 | 末尾位置の候補と読了承認の区別、末尾ジャンプ、既読指定、前ページへの移動・再読、次巻への移動、位置異常、読了日不明、巻数抽出不能、合本 |
| 名寄せ | 日本語原題・別名、同名漫画/ラノベ、続編、一般書籍、複数候補、0件、APIエラー、巻数不明 |
| 進捗 | 未登録、既存巻数、同値、前進、飛び巻、過去巻、重複巻、完結/刊行中/総巻数不明、章数保持 |
| 手動保護 | 既存進捗/評価/メモ/リスト保持、手動減少・削除・状態変更は保留、プレビュー後の外部変更、取得元の重複追記防止 |
| 再実行 | 同じDBを再取込してno-op、研究用キャッシュを消したテスト用環境でも再検索・リモート比較、別作品への誤書き込みなし |
| エラー | 認証切れ、429、GraphQL errors、通信失敗/成否不明、読み戻し不一致、部分読取・履歴保持の制約。未取得/未知を成功・未読扱いしない |
| 安全 | 原本DB/Drive上のファイル非変更、read-only接続、秘密/個人履歴の非公開、実書き込みの承認・既定無効、既存DMM回帰 |

合成SQLite fixture及びテスト生成コードをリポジトリに置く。実データ由来の個別内容は `.local/` 配下に保管し、.gitignoreと既存privacy checkを確認する。研究用プロトタイプの読取・dummy APIテストについて、実行コマンドと期待値を残す。原本ファイルのハッシュを確認して変更していないことを記録する。

## 8. 成果物と終了報告

整理後の `docs/README.md` と `docs/architecture.md`、以下相当の再現可能な資料・コードを残す。具体的なファイル名は整理方針に合わせて調整可。

- `docs/research/sources/perfectviewer/`: 既存DB調査資料を保持し、新規の `db-sync-research.md` にFolderSync・Drive経由のDB整合性、フィールドと版、読了候補の判定、保持期間/件数の制約、安全な読み取り・再実行手順を記録。
- `docs/research/integrations/perfectviewer-anilist/matching-and-registration.md`: 名寄せ精度・失敗例の匿名化、API項目と進捗更新実験、新規/既存/no-op/メモ保持、読み戻し結果・未確認事項。
- `docs/research/integrations/perfectviewer-anilist/implementation-readiness.md`: 既存本体との差分、共通モデル/保存キー/型・APIの変更点、次のPhase 1本実装の順序・テスト・受入条件、利用者判断事項。
- 調査スクリプト、合成fixture、再実行手順、テスト結果。実際の読書一覧・候補一覧・承認用プレビュー・生DB等はGit外。
- 整理前後の配置、変更理由、基準テストと最終結果。既存仕様・既存ユーザーの運用が維持されることを確認。

終了時に以下を報告する:

1. 既存コード・docs整理の結果（移動/変更箇所、互換性・回帰、未完了事項）。
2. Drive上のPerfect Viewer DBから最新の読書状態を安全に読み取れたか、読了候補巻一覧を生成できたか。実際の読了とDBの末尾位置の相違、運用上の注意。
3. AniListの漫画・ラノベ名寄せと巻数更新が実際に通ったか、章数や既存メモ等を保持できたか。
4. 取得元記録に採用する方式と根拠。
5. 実データで確認した件数・操作、mockのみの項目、未確認・要利用者判断の項目。
6. 本実装runbookを作成できる状態か。できない場合は阻害要因と最小の追加調査。
7. 既存DMM TVテスト・ビルド・privacy checkの結果。

**このrunbookの終了はPerfect Viewer本番同期の完成を意味しない。** 調査と構成整理までを完了させ、実験結果を確認した上で本実装runbookへ進む。
