<div align="center">

<h1>sockwreck 🧦</h1>

<p align="center">
  <img src="https://img.shields.io/badge/%E6%B8%AC%E8%A9%A6-WebSocket%20%C2%B7%20Socket.IO-b3261e?style=for-the-badge" alt="測試: WebSocket · Socket.IO">
  <img src="https://img.shields.io/badge/%E4%BD%A0%E7%9A%84%E4%BC%BA%E6%9C%8D%E5%99%A8-%E4%BB%BB%E4%BD%95%E8%AA%9E%E8%A8%80-1f6f8b?style=for-the-badge" alt="你的伺服器: 任何語言">
  <img src="https://img.shields.io/badge/node-20%2B-339933?style=for-the-badge" alt="node: 20+">
  <img src="https://img.shields.io/badge/%E6%8E%88%E6%AC%8A-MIT-30363d?style=for-the-badge" alt="授權: MIT">
</p>

<h3><a href="README.md">English</a> | 繁體中文</h3>

<b>趕在使用者之前，先把自己的 WebSocket 伺服器弄壞。</b>

<br>

![示範：在一個小商店伺服器裡找到八個問題，第一個縮短成三個步驟](docs/demo.png)

</div>

sockwreck 會對你的伺服器送出壞掉的訊息、同時送很多次同一個請求、打亂訊息順序、中途斷線，還會讓兩個客戶端在同一刻動作。有規則被打破時，它會給你找得到的最短、仍然會出錯的操作步驟。

> [!WARNING]
> sockwreck 會故意送出壞掉的資料，可能讓伺服器當掉，也可能改到裡面的資料。請用測試伺服器和測試資料。**只能測試你自己的，或你有權測試的伺服器。** 預設會拒絕這台電腦以外的主機。

## 功能特色 🎯

- [x] **只算一次。** 同一筆購買就算送了兩次，也只扣一次款
- [x] **不會外流。** 私訊只有該收到的人收得到
- [x] **不會倒。** 沒有任何訊息能讓伺服器當掉、卡住，或害別人斷線
- [x] **每個問題都會縮短**成一小段步驟，修好後可以重播確認
- [x] **任何語言都行**，只要會說 WebSocket 和 JSON，或 Socket.IO
- [x] **猜得出訊息格式**：沒有人寫下格式時，從錄下來的流量推測
- [x] **報告給人看，也給 CI 用：** Markdown、JSON 和結束碼
- [x] **判斷不了的檢查，絕不算通過**

## 環境需求 📦

| 需要 | 用途 |
| :-- | :-- |
| Node.js 20 以上 | 執行 sockwreck |
| 會說 WebSocket 和 JSON，或 Socket.IO 的**測試**伺服器 | 你自己的檢查。示範自帶一個 |
| AsyncAPI 2/3 或 JSON Schema 檔案 | 選用，壞掉的訊息會做得更像樣 |

## 快速開始 🚀

需要 Node.js 20 以上。sockwreck 還沒有上架 npm，請從原始碼執行：

```sh
git clone https://github.com/jackychenlu/sockwreck.git
cd sockwreck
npm install
npm run build
node dist/cli.js demo          # 一個小商店伺服器，留了六個 bug
node dist/cli.js demo --fixed  # 同一個伺服器，bug 都修好了
```

第一個指令會找出全部六個 bug。它列出八個問題，因為當機會依最後的錯誤訊息分開列。第二個指令找不到任何問題。執行 `npm link` 之後就有 `sockwreck` 指令可以用。

同一個示範，把 bug 修好之後：

![修好的示範伺服器：87 個案例都沒有找到問題](docs/demo-fixed.png)

## 運作方式 🧭

```mermaid
flowchart LR
    C["sockwreck.yaml<br>客戶端和檢查"] --> N["先正常做一次<br>並測量"]
    N --> A["攻擊<br>連發、壞訊息、亂順序、<br>斷線、兩邊同時"]
    A --> S["你的測試伺服器"]
    S --> J{"有規則<br>被打破嗎？"}
    J -->|沒有| A
    J -->|有| K["一步一步拿掉<br>只要還會出錯"]
    K --> R["最短的步驟、<br>報告和案例檔"]
    R -.->|"sockwreck replay"| S
```

你不用告訴它買一次要扣多少。sockwreck 會先正常做一次，看數值變了多少，再用這個數字來算次數。

## 測試自己的伺服器 🎮

伺服器用什麼語言寫都可以，只要會說 WebSocket 和 JSON，或 [Socket.IO](#socketio-伺服器)。

```sh
sockwreck init    # 產生 sockwreck.yaml
sockwreck run
```

```yaml
target: ws://127.0.0.1:8080/ws
schema: ./asyncapi.yaml            # 選用：AsyncAPI 2/3 或 JSON Schema

server:                            # 選用：當掉後重新啟動
  command: npm start               # 連接埠會放在 PORT 變數裡

clients:                           # $run 每次嘗試都不同，等於全新的帳號
  alice:
    hello: [{ type: login, user: alice-$run }]
    ready: { type: welcome }
  bob:
    hello: [{ type: login, user: bob-$run }]
    ready: { type: welcome }
  eve:
    hello: [{ type: login, user: eve-$run }]
    ready: { type: welcome }

checks:
  alive:
    probe: { send: { type: ping }, reply: { type: pong } }
  once:
    - client: alice
      message: { type: buy, item: potion, requestId: $uuid }
      done: { type: bought, requestId: $uuid }
      probe: { send: { type: balance }, reply: { type: balance }, value: /amount }
      min: 0
  private:
    - client: alice
      recipient: bob
      message: { type: dm, to: bob-$run, text: $canary }

flows:                             # 有正常先後順序的訊息
  - client: alice
    messages: [{ type: reserve, item: sword }, { type: confirm }]
```

| 設定 | 意思 |
| --- | --- |
| `clients.*.query`、`headers`、`protocols` | 給用網址、標頭或子協定登入的伺服器 |
| `clients.*.hello`、`ready` | 連線後要送的訊息，以及代表「已登入」的回覆 |
| `once.message` | 一次操作。`$uuid`（文字）或 `$int`（數字）是它的請求編號，重複送出的會用同一個。沒有編號時，每次重複都算不同的請求 |
| `once.done` | 確認完成的回覆。也抓得到「確認了兩次，只扣一次款」 |
| `once.probe` | 怎麼讀出會變的那個數字。`value` 是 JSON pointer |
| `once.min`、`max` | 數字絕不能超過的界線，例如餘額不能低於 0 |
| `private.allowed` | 還有哪些客戶端可以看到這則訊息。至少要有一個客戶端不在裡面 |
| `settle_ms`、`timeout_ms`、`burst` | 判斷前要安靜多久（80）、最久等回覆多久（3000）、連發時送幾份（5） |

### Socket.IO 伺服器

加上 `protocol: socket.io`，每則訊息寫成 `emit` 收的那串參數：

```yaml
target: http://127.0.0.1:3000
protocol: socket.io
namespace: /shop                   # 選用，預設是 /

clients:
  alice: { auth: { token: alice-$run } }   # io(url, { auth }) 送出的內容
  bob: { auth: { token: bob-$run } }
  eve: { auth: { token: eve-$run } }

checks:
  alive:
    probe: { send: [balance, $ack], reply: [$ack, balance] }
  once:
    - client: alice
      message: [buy, { item: potion, requestId: $uuid }, $ack]
      done: [$ack, buy, { ok: true }]
      probe: { send: [balance, $ack], reply: [$ack, balance], value: /2/amount }
```

- 最後放 `$ack` 表示要對方回答，和 `emit` 的 callback 一樣。回答的格式是 `[$ack, 事件, ...]`，所以 `/2` 是它的第一個參數。
- 伺服器送來的事件長這樣：`[bought, { … }]`。在 `reply`、`ready` 和 `done` 裡，最後面的參數可以不寫。
- 用事件登入的話，一樣放在 `hello`。
- sockwreck 直接用 WebSocket 連線。只允許 long polling 的伺服器沒辦法測。

### 沒有人寫下訊息格式？

透過本機的代理錄下正常的流量，讓 sockwreck 猜：

```sh
sockwreck record ws://127.0.0.1:8080/ws   # 讓你的客戶端改連它印出的位址
sockwreck infer traffic.jsonl             # 產生 messages.schema.json
```

Socket.IO 的客戶端要跳過 long polling 才行：`io("http://127.0.0.1:4199", { transports: ["websocket"] })`。

`traffic.jsonl` 裡可能有密碼和私人內容，請不要分享。產生的 schema 只有欄位名稱、型別和訊息類型的名稱，沒有其他的值。

### 報告和 CI

每次執行都會寫出 `sockwreck-report/`，裡面有 `report.md`、`report.json`，每個問題各有一個檔案。修好之後，執行 `sockwreck replay sockwreck-report/case-1.json`。

結束碼 `0` 表示沒找到問題，`1` 表示找到問題，`2` 表示有東西沒辦法測。判斷不了的檢查絕不算通過。

### 其他電腦上的伺服器

每次都要在指令列上寫明主機，並聲明你可以測試它。設定檔不能代替你做這件事。

```sh
sockwreck run --target wss://staging.example.com/ws \
  --allow-host staging.example.com --i-have-permission
```

## 它做不到的事 🚫

- **它不能證明伺服器是對的。** 競爭條件和時機有關。通過只代表這些案例沒有弄壞它。`--repeat` 可以多試幾次。
- **只支援 JSON 文字訊息。** 沒有 Protobuf 或 MessagePack。在 Socket.IO 裡，帶二進位資料的事件收得到，但不會送出；換了其他 parser 的不能用。
- **`once` 需要一個每次都變動相同數量的數字。**
- **依 IP 位址限流時，看起來可能像是伺服器掛了。** 請在測試伺服器上關掉。
- **伺服器慢，測試就慢**，因為它會等一次操作所花時間的三倍左右。
- **它不是壓力測試，也不是資安掃描器。** 不會找注入、被盜用的 session 或薄弱的登入。
- 不支援用 `$ref` 指到另一個檔案，也不會去解 schema 裡的 `pattern`。這些欄位請放一個 `example`。
- `server.command` 會在 shell 裡執行，只用你信得過的設定檔。

## 常見問題 🤔

### ❓ 它不肯測我的伺服器

預設只允許這台電腦。要測別的主機，請寫明主機並聲明你可以測試它：見[其他電腦上的伺服器](#其他電腦上的伺服器)。

### ❓ 什麼都沒找到，我的伺服器就是對的嗎？

這表示這些案例沒有弄壞它。競爭條件和時機有關，`--repeat` 可以多試幾次。

### ❓ 第一次當掉之後，每項檢查都失敗

設定 `server.command`，sockwreck 才能重新啟動伺服器。

## 開發 🛠️

```sh
npm test
```

測試會一次打開一個示範用的 bug，並要求剛好只回報那一個，在修好的伺服器上則什麼都不能回報。同樣的測試也對真的 Socket.IO 4 伺服器做過；第 3 版用的訊息一樣，但還沒試過。已在 Linux 上測試過，macOS 和 Windows 還沒有。

用到 [ws](https://github.com/websockets/ws)（MIT）和 [yaml](https://github.com/eemeli/yaml)（ISC）。從 schema 產生測試的想法，很大一部分來自替 HTTP 做這件事的 [Schemathesis](https://github.com/schemathesis/schemathesis)。沒有使用它的程式碼。

## 授權 📝

MIT，見 [LICENSE](LICENSE)。
