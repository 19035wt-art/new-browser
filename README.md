# new-browser

## StackBlitzでの起動

1. StackBlitzでこのリポジトリを開きます。
2. `.env`ファイルを作成し、`STACKBLITZ_FETCH=1`を設定します。
3. ターミナルで`npm install`を実行します。
4. `npm start`を実行し、表示されたポートのプレビューを開きます。

外部ページやメディアの取得にはNode.jsの`fetch`を使います。`STACKBLITZ_FETCH=1`は、StackBlitzでDNS解決できない場合に`fetch`側の名前解決を使う設定です。WebContainerでは接続先IPを固定できないため、この設定は個人用プレビューに限り、一般公開しないでください。YouTubeのダウンロード機能は`@distube/ytdl-core`の通信方式に依存するため、StackBlitzでは動作しない場合があります。