# Perfect Viewer DB調査

2026-12-28に、提供された `perfectviewer.db` をSQLiteの読み取り専用接続で調査した。元DBへの更新は行わない。個別の作品名や閲覧履歴のエクスポートはGit管理対象外の `.local/perfectviewer/` に保存する。

## 結果

- SQLite形式、`PRAGMA user_version = 11`、`PRAGMA quick_check = ok`。
- 閲覧状態は `bookhistory2` に783件。`relative_path` はUNIQUEで、各パスにつき1つの保存状態がある。
- `last_date` をUnixミリ秒として解釈すると、2025-12-10 10:53:28.944～2026-12-27 22:04:21.648（日本時間）。これは各ファイルの保存された最終日時の範囲であり、読書開始日やすべての閲覧日の範囲ではない。
- `read_page = total_page` が748件、`0 < read_page < total_page` が35件。前者は末尾位置の記録であり、読了を保証しない。
- パスの末尾はZIPが779件、PDFが2件、EPUBが1件、拡張子なしが1件。
- `bookfolder`、`bookshelf`、`bookmark` はいずれも0件。旧バージョン向けの記事にある `bookfolder` では、このDBの閲覧情報は取得できない。

## 列の読み方と限界

| 列 | 実データから分かったこと |
| --- | --- |
| `book_index` | 保存状態のID。連続した閲覧イベント番号とは扱わない |
| `relative_path` | 本・フォルダのパス。ここから書籍ファイル名や親フォルダを取得できる |
| `file_name` | 書籍名ではなく、内部のページ識別子とみられる。782件は数値文字列で、その値+1が `read_page` と一致 |
| `last_date` | Unixミリ秒として妥当な日時に変換できる。更新契機の公式仕様は未確認 |
| `read_page` | 保存された位置。このDBでは1始まりと整合する。実際に読んだページ数や最遠到達位置とは限らない |
| `total_page` | 全体の位置数。EPUBでは111075という値があり、すべてを紙のページ数と解釈できない |
| `scrollx`, `scrolly`, `scale`, `book_direction` | 表示状態と思われる値。生値を保持し、未確認の列挙値には意味を割り当てない |

このスキーマには閲覧セッションごとのイベント表、開始日時、読書時間、周回数、過去のページ移動履歴は見当たらない。同じ本を繰り返し開いた全日時を、この保存状態だけから復元することはできない。また「既読にする」操作や末尾への移動でも末尾位置になりうるため、AniListなどの読了状態を自動確定する根拠にはしない。

## 公式情報と参考情報

- [公式Perfect Viewerページ](https://sites.google.com/site/rookiestudio/perfect-viewer) と [公式FAQ](https://sites.google.com/site/rookiestudio/perfect-viewer/faq) を確認。検索・確認した範囲では、DBスキーマやSQL、CSVへの履歴出力の説明は見つからなかった。旧公式サイトのアプリ情報はVersion 2.3.2.1時点なので、現行版の全仕様を網羅する資料とは扱わない。
- [公式変更履歴](https://sites.google.com/site/rookiestudio/perfect-viewer/changelog) に、メインメニューへの履歴統合（Version 1.3）、既読指定機能（Version 1.7.2.2）、Google Driveへの設定・データのバックアップと復元（Version 2.3）の記載がある。これらはDB列の仕様を保証するものではない。
- [非公式の移行実例](https://ytpmv.info/perfect-viewre-setting-migrate/) は、「設定」→「バックアップ」で生成されるDBをSQLiteとして開き、`bookfolder` 内のパスを変更して移行した例を紹介している。今回のDBでは履歴の実体は `bookhistory2` だった。移行操作は今回行っていない。
- [Perfect Viewer X公式サイト](https://rookiestudio.uk/) はXを従来版の新しいクロスプラットフォーム版として紹介している。今回調べた従来版DBの仕様と、Xの仕様は区別する。

## 再実行

既存プロジェクトのNode.jsと組み込み `node:sqlite` を利用し、追加パッケージなしで実行する。

```powershell
node scripts/research/export-perfectviewer.mjs
# 別のバックアップと出力先を指定する場合
node scripts/research/export-perfectviewer.mjs path/to/perfectviewer.db .local/perfectviewer-other
```

出力は `history.csv`（Excel向けUTF-8 BOM付き）、`history.json`（全列と派生値）、`summary.json`（件数・スキーマ・解釈上の注意）。JSONは元の値を保持し、CSVのみ数式として評価されうる文字列をエスケープする。日時のUTC/JST表示を付けるが、元の数値も残す。実行前後のSHA-256で元DBが変わっていないことを確認する。

エクスポートは最終日時の降順。`at_end_position` は末尾位置フラグ、`saved_position_ratio` は保存位置の比率であり、読了フラグ・実読率ではない。
