# fire-speak 🔥

[![Latest release](https://img.shields.io/github/v/release/firemio/fire-speak?label=Download&color=ff6b35)](https://github.com/firemio/fire-speak/releases/latest)

Genspark Speakly 代替の常駐型AI音声入力アプリ（Windows 11 / Linux / Tauri v2）。

**ホットキー → 話す → 文字起こし → AI整形 → アクティブなアプリに自動貼り付け。**

> **English:** A resident AI voice-input app for your desktop (Windows 11 / Linux, Tauri v2, a Genspark Speakly alternative).
> **Hotkey → speak → Whisper speech-to-text → LLM polishing → auto-paste into the active app.**
> Speech recognition runs locally with whisper.cpp (free, offline; one-click install of the server and model from the home screen) or through any OpenAI-compatible cloud API (OpenAI, Groq). Polishing uses Poolside (Laguna S 2.1), Anthropic Claude, or any OpenAI-compatible chat/completions endpoint (OpenRouter, Groq, Ollama). Modes (polish / raw / translate to English or Japanese / terminal command / business tone / custom), a focus-free recording HUD with live captions, 12 UI languages, and signed one-click auto-update.

## 📥 ダウンロード

**[最新版をダウンロード](https://github.com/firemio/fire-speak/releases/latest)**

| OS | Assets から選ぶファイル |
|---|---|
| Windows 11 (x64) | `fire-speak_X.Y.Z_x64-setup.exe`（または `.msi`） |
| Linux Mint / Ubuntu / Debian (x86_64) | `fire-speak_X.Y.Z_amd64.deb` |
| Linux Mint / Ubuntu / Debian (ARM64) | `fire-speak_X.Y.Z_arm64.deb` |
| Fedora / RHEL 系 | `fire-speak-X.Y.Z-1.x86_64.rpm` / `...aarch64.rpm` |
| その他の Linux | `fire-speak_X.Y.Z_amd64.AppImage` / `..._aarch64.AppImage` |

Linux は[Linux でのインストール](#linux-でのインストール)を必ず読んでください（**Wayland では動きません**）。

ソースからビルドする場合は[開発・起動](#開発起動)へ。

## 特徴

- **グローバルホットキー**（既定: **右Alt を押している間だけ録音**、離すと確定）でどのアプリ上でも起動。押すたびに開始/停止のトグル動作にも変更可。AltGr 配列のキーボードでは既定が `Ctrl+Alt+Space` になります
- **文字起こしエンジン切替**
  - ローカル: whisper.cpp（完全無料・オフライン・プライバシー安全。アプリ内からサーバ/モデルをワンクリック導入）
    - 処理デバイス: NVIDIA GPU (CUDA) / AMD・その他 GPU (Vulkan) / AMD NPU (Ryzen AI) / Intel NPU (OpenVINO、Core Ultra の AI Boost。実機未検証) / CPU
  - ローカル: Qwen3-ASR・NVIDIA Nemotron 3.5 Transcribe（llama.cpp）、Parakeet 日本語版・Cohere Transcribe 2 / 2 Nano（CrispASR。Nano は 0.45B と小さく、CPU だけでも最速クラス）、Haas-ja v1.5 / v1.0・chibi-asr-v2・ReazonSpeech v2（speech.cpp。Haas は用語辞書をカスタム語彙として使えます。v1.5 は v1.0 より正確で、雑音にも強い。chibi-asr-v2 は 25M・29MB と極小で、CPU だけでも非常に速く、精度は Parakeet 並み）。GPU の無い古めのノート PC には Parakeet が軽くて正確です。Nemotron は最も正確ですが 19GB あり、メモリ 32GB 以上の PC 向けです。音声認識タブは全モデルを 1 つの一覧にまとめ、精度・速さ・サイズ・状態を並べます。「使う」を押すとエンジン本体とモデルをまとめてダウンロードして切り替えます。この PC へのおすすめ（精度重視・速さ重視・日本語特化）、直近の音声入力を複数モデルで認識して並べる聞き比べ、ダウンロードの一元表示、取得済みモデルの容量表示と削除もここにあります
  - クラウド: OpenAI互換 `audio/transcriptions` API（OpenAI / Groq / OpenRouter / Cohere Transcribe 2 など。Cohere は API キーだけで無料枠あり・レート制限付き）
- **AI整形プロバイダ切替**
  - Anthropic API（プリセットは Claude Haiku 5.5。Haiku 4.5 の約 1/10 の料金。Opus / Sonnet などほかの Claude モデルも指定可）
  - OpenAI互換 chat/completions（Poolside の Laguna S 2.1、OpenRouter 無料枠、Groq、Ollama ローカル等）。プリセットからワンクリック追加
- **モード**: 整形 / そのまま / 英語に翻訳 / 日本語に翻訳 / ターミナルコマンド / ビジネス文体 + カスタム追加可。トレイメニューからワンクリック切替
- **録音HUD**: フォーカスを奪わない波形オーバーレイ。**リアルタイム字幕**で話している途中のテキストが流れます（設定でオフ可）
- **認識言語は OS の言語に固定が既定**（自動判定は短い発話で誤判定しやすいため）。設定で 11 言語から変更可
- **用語辞書（自動で育つ）**: 人名・製品名・専門用語を決まった表記で入力するための辞書です。手で登録もできますが、使っているうちに**自動で増えます**
  - クリップボードにコピーした用語（英字やカタカナを含む語）が、音声入力の結果に入ると自動で登録されます
  - 誤認識された表記（例:「クエン三ASR」）を AI が用語（「Qwen3-ASR」）に直したときは、その誤認識の表記も覚え、次からは AI なしで即座に置き換えます
  - 登録された用語は、音声認識のヒントと AI 整形の参考に使われます。自動登録分は 300 件まで、180 日使われなければ消えます。「用語辞書」タブで確認・削除できます
  - この学習は「設定」→「文脈で語を選ぶ」がオンのときに動きます（クリップボードの直近の内容と直前の音声入力を参考にする機能。ホーム画面にも表示されます）
- **履歴**: 直近の入力を保存・コピー可能
- **炎魔法テーマの UI**: 黒曜石と残り火の配色、呪文書風の見出し、ホームには回転する魔法陣、録音 HUD は詠唱バー。アイコンは燃える魔法陣の中の炎
- **ワンクリック自動アップデート**: 新版があればバナーの「今すぐアップデート」で署名検証付きダウンロード → インストール → 再起動まで自動
- LLM障害時は生テキストで続行（貼り付けが止まらない）
- **多言語UI（12言語）**: 日本語 / English / 简体中文 / 繁體中文 / 한국어 / Español / Français / Deutsch / Português (Brasil) / Русский / Tiếng Việt / Bahasa Indonesia。初回はOS言語を自動検出、「設定」タブで即時切替（トレイ・HUD・エラー文言まで追随）
- **アップデート確認**: 起動時の自動チェック+手動チェック。GitHub Releases の新版を検知するとホームに通知し、ダウンロードページを開ける（「設定」タブで自動チェックON/OFF）

## Linux でのインストール

### ⚠️ 先に読むこと — セッションは X11 にしてください

fire-speak のグローバルホットキーと自動貼り付け（Ctrl+V の合成入力）は **X11 が前提**です。

- **Wayland セッションでは動作しません。** Wayland はセキュリティ設計上、アプリが他アプリのキー入力を横取りすること（グローバルホットキー）も、他アプリへキーを送り込むこと（自動貼り付け）も禁止しています。fire-speak は起動しますが、ホットキーが反応しません。
- ログイン画面の歯車アイコン等から **X11 / Xorg セッション**を選んでください。
- **Linux Mint（Cinnamon）は既定が X11** なので、そのまま使えます。Ubuntu 22.04 以降と Fedora は既定が Wayland なので、切り替えが必要です。

現在のセッション種別は次で確認できます:

```bash
echo $XDG_SESSION_TYPE   # x11 と出れば OK
```

### Linux Mint / Ubuntu / Debian（.deb）

```bash
# ダウンロードしたディレクトリで
sudo apt install ./fire-speak_0.3.0_amd64.deb
```

`apt install ./ファイル名` にするのが重要です（`dpkg -i` だと依存パッケージを自動で入れてくれません）。ARM64 機（Raspberry Pi 等）は `_arm64.deb` を使います。

アンインストール:

```bash
sudo apt remove fire-speak
```

### Fedora / RHEL 系（.rpm）

```bash
sudo dnf install ./fire-speak-0.3.0-1.x86_64.rpm
```

アンインストール:

```bash
sudo dnf remove fire-speak
```

### その他のディストリ（AppImage）

```bash
chmod +x fire-speak_0.3.0_amd64.AppImage
./fire-speak_0.3.0_amd64.AppImage
```

AppImage は依存ライブラリを同梱しますが、**webkit2gtk 4.1 は同梱されません**。動かない場合は下記のランタイム依存を手動で入れてください。

### ランタイム依存パッケージ

`.deb` / `.rpm` は依存関係として自動で入ります。AppImage や手動ビルドの場合のみ必要です。

| 用途 | Debian / Ubuntu / Mint | Fedora |
|---|---|---|
| WebView（UI本体） | `libwebkit2gtk-4.1-0` | `webkit2gtk4.1` |
| トレイアイコン | `libayatana-appindicator3-1` | `libayatana-appindicator-gtk3` |
| マイク録音 | `libasound2t64`（22.04 では `libasound2`） | `alsa-lib` |
| ホットキー / 自動貼り付け | `libxdo3`, `libx11-6`, `libxtst6` | `xdotool`, `libX11`, `libXtst` |
| フォルダ・URL を開く | `xdg-utils` | `xdg-utils` |

### 既知の制限（Linux）

正直に書いておきます。Windows 版と同じようには動きません。

- **ホットキーを押している間、他のキー入力は前面アプリに届きません。** Linux 版は X11 の排他グラブでホットキーを横取りするため、Windows 版と同じくホットキー自体は前面アプリに漏れません（右 Alt を押してもアプリのメニューは開きません）。ただし X11 の仕様上、グラブが有効な間＝**ホットキーを押している間**は他のキー入力も fire-speak 側に吸われます。話しながら同時にタイプすることは想定しにくいので許容していますが、Windows 版との唯一の動作差です。
- **ホットキーを他のアプリに先に取られていると設定できません。** クリップボードマネージャや IME、ウィンドウマネージャが同じキーを掴んでいる場合、排他グラブに失敗して「設定」タブでの設定がエラーになります。その場合は別のキーか組み合わせを選んでください。
- **Wayland セッションではグローバルホットキーを取得できません。** 上記のとおり、これは fire-speak 側では回避できません。X11 セッションを使ってください。
- **管理者権限のアプリへの貼り付け**という Windows 特有の制限は Linux にはありませんが、代わりに XTEST 入力を無視するアプリ（一部のゲーム・リモートデスクトップ）には貼り付けできません。その場合は「設定」タブの `paste_mode` を `clipboard`（コピーのみ）にして手動で `Ctrl+V` してください。
- ディストリの webkit2gtk が古すぎる／新しすぎる環境向けの Flatpak は、まだ配布していません（`packaging/` に準備中の manifest があります）。

## 開発・起動

```bash
npm install
npm run tauri dev
```

Linux でビルドする場合は、先にビルド依存を入れてください:

```bash
# Debian / Ubuntu / Linux Mint
sudo apt install build-essential curl wget file \
  libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev \
  patchelf xdg-utils libasound2-dev libxdo-dev \
  libx11-dev libxi-dev libxtst-dev libxcb1-dev libxkbcommon-dev libxkbcommon-x11-dev

# Fedora
sudo dnf group install c-development
sudo dnf install webkit2gtk4.1-devel libayatana-appindicator-gtk3-devel \
  librsvg2-devel openssl-devel curl wget file patchelf xdg-utils \
  alsa-lib-devel libxdo-devel \
  libX11-devel libXi-devel libXtst-devel libxcb-devel libxkbcommon-devel libxkbcommon-x11-devel
```

配布用ビルド（インストーラが `src-tauri/target/release/bundle/` に生成される）:

```bash
npm run tauri build
```

生成物はOSごとに自動で切り替わります — Windows なら NSIS (`-setup.exe`) と MSI、Linux なら deb / rpm / AppImage。

## 初回セットアップ

1. アプリ起動 → ホーム画面の「**セットアップを開始**」を押す（この PC の GPU / NPU に合う whisper-server ビルドと推奨モデルを自動で導入。進み具合は手順ごとに ✓ で表示）
2. 導入後はホームの「**動作状況**」カードで、音声認識エンジン・モデル・処理デバイス・API キー・認識言語が ✓ / ! / ✕ で確認できます（各行の「変更」で該当画面へ）
3. 「**AI整形**」タブのプリセット（Poolside / Claude / OpenAI / OpenRouter / Groq / Ollama）でプロバイダを追加し、APIキーを貼り付け
   - Poolside（Laguna S 2.1）: [Poolside](https://poolside.ai/) でキー発行（`https://inference.poolside.ai/v1` / `poolside/laguna-s-2.1`）
   - Claude: [Anthropic Console](https://console.anthropic.com/) でキー発行
   - Laguna S 2.1 無料枠: [OpenRouter](https://openrouter.ai/) でキー発行（`poolside/laguna-s-2.1:free`）
4. どこかテキスト入力欄にカーソルを置いて **右Alt を押しながら話す** → 離す → 貼り付き完了

APIキーなし・完全ローカルでも「そのまま」モード（整形なし）で動作します。

## リリースの作り方（開発者向け）

ビルドと配布は GitHub Actions（`.github/workflows/release.yml`）が行います。手元でビルドしてアップロードする必要はありません。

1. `src-tauri/tauri.conf.json` と `package.json` の `version` を上げてコミット
2. タグを打って push:
   ```bash
   git tag v0.3.1
   git push origin v0.3.1
   ```
3. ワークフローが Windows x86_64 / Linux x86_64 / Linux aarch64 / Windows arm64 の4ジョブを並列で走らせ、全成果物を**下書き（draft）リリース**に添付します
4. 全ジョブが終わったら GitHub の Releases 画面で **Publish release** を押す

下書きにしているのは意図的です — アプリ内のアップデート確認は `releases/latest` を見ており、下書きは無視されるため、アセットが揃う前のリリースをユーザーに見せずに済みます。

補足:

- アプリ内のアップデート確認は、**実行中の環境と同じアーキテクチャ**のアセット（名前に `x64`/`amd64`/`x86_64` または `arm64`/`aarch64` を含むもの）だけをダウンロード先にします。該当が無い場合はリリースページを開きます
- タグを打たずに手動で走らせたい場合は Actions 画面から `release` ワークフローを `workflow_dispatch` で起動し、`tag` 入力にタグ名を指定します
- push / PR ごとの `ci.yml` は Windows と Linux x86_64 でコンパイルだけを確認します（パッケージングもリリースもしません）

## 設定の保存先

- Windows: `%APPDATA%\jp.firemio.fire-speak\`
- Linux: `~/.config/jp.firemio.fire-speak/`（settings.json / history.json）と `~/.local/share/jp.firemio.fire-speak/`（bin / models）

## トラブルシュート

- **貼り付かない（Windows）**: 対象アプリが管理者権限で動いていると通常権限アプリからのキー送信はブロックされます。fire-speak も管理者で起動するか、`paste_mode: clipboard`（コピーのみ）にして手動 `Ctrl+V`
- **貼り付かない・ホットキーが効かない（Linux）**: まず `echo $XDG_SESSION_TYPE` が `x11` か確認してください。`wayland` なら X11 セッションでログインし直す必要があります（「Linux でのインストール」の「既知の制限」参照）
- **ローカル文字起こしが遅い**: モデルを `small` 以下にする、または設定でスレッド数を増やす
- **ホットキーが効かない**: 他アプリと衝突している可能性があります。「設定」タブで変更してください。Linux では他アプリ（クリップボードマネージャ・IME・ウィンドウマネージャ等）が同じキーを先に掴んでいると排他グラブに失敗し、設定時にエラーになります
