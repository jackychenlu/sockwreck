<div align="center">

<h1>sockwreck 🧦</h1>

<p align="center">
  <img src="https://img.shields.io/badge/tests-WebSocket%20%C2%B7%20Socket.IO-b3261e?style=for-the-badge" alt="tests: WebSocket · Socket.IO">
  <img src="https://img.shields.io/badge/your%20server-any%20language-1f6f8b?style=for-the-badge" alt="your server: any language">
  <img src="https://img.shields.io/badge/node-20%2B-339933?style=for-the-badge" alt="node: 20+">
  <img src="https://img.shields.io/badge/license-MIT-30363d?style=for-the-badge" alt="license: MIT">
</p>

<h3>English | <a href="README.zh-TW.md">繁體中文</a></h3>

<b>Break your own WebSocket server before your users do.</b>

<br>

![The demo: eight problems found in a small shop server, the first one shrunk to three steps](docs/demo.png)

</div>

sockwreck sends your server broken messages, the same request many times at once, messages in the wrong order, dropped connections and two clients acting at the same moment. When a rule breaks, you get the shortest script it could find that still breaks it.

> [!WARNING]
> sockwreck sends broken data on purpose. It can crash a server and change its data. Use a test server with test data. **Only test servers you own or have permission to test.** By default it refuses any host that is not this machine.

## Features 🎯

- [x] **It counts once.** One purchase is charged once, even if it is sent twice
- [x] **It stays private.** A direct message reaches only the people it is meant for
- [x] **It stays up.** No message can crash or hang the server, or cut off someone else
- [x] **Shrinks every problem** to a short script that you can replay after the fix
- [x] **Works with any language** that speaks WebSocket and JSON, or Socket.IO
- [x] **Guesses the message format** from recorded traffic when nobody wrote it down
- [x] **Reports for people and for CI:** Markdown, JSON and exit codes
- [x] **Never counts an unclear check as a pass**

## Requirements 📦

| You need | For |
| :-- | :-- |
| Node.js 20 or newer | Running sockwreck |
| A **test** server that speaks WebSocket and JSON, or Socket.IO | Your own checks. The demo brings its own |
| An AsyncAPI 2/3 or JSON Schema file | Optional, it gives better broken messages |

## Quick start 🚀

You need Node.js 20 or newer. sockwreck is not on npm yet, so run it from the source:

```sh
git clone https://github.com/jackychenlu/sockwreck.git
cd sockwreck
npm install
npm run build
node dist/cli.js demo          # a small shop server with six bugs left in
node dist/cli.js demo --fixed  # the same server with the bugs fixed
```

The first command finds every one of the six bugs. It lists eight problems, because a crash is listed once for each error it ends with. The second finds none. `npm link` gives you the `sockwreck` command.

The same demo with the bugs fixed:

![The fixed demo server: no problem found in 87 cases](docs/demo-fixed.png)

## How it works 🧭

```mermaid
flowchart LR
    C["sockwreck.yaml<br>clients and checks"] --> N["Do it once normally<br>and measure"]
    N --> A["Attack<br>burst, broken, wrong order,<br>dropped, two at once"]
    A --> S["Your test server"]
    S --> J{"Did a rule<br>break?"}
    J -->|no| A
    J -->|yes| K["Take steps away<br>while it still breaks"]
    K --> R["Shortest script,<br>report and case file"]
    R -.->|"sockwreck replay"| S
```

You do not say what a purchase costs. sockwreck does it once normally, sees how far the value moves, and uses that to count.

## Test your own server 🎮

The server can be written in any language. It only has to speak WebSocket and JSON, or [Socket.IO](#a-socketio-server).

```sh
sockwreck init    # writes sockwreck.yaml
sockwreck run
```

```yaml
target: ws://127.0.0.1:8080/ws
schema: ./asyncapi.yaml            # optional: AsyncAPI 2/3 or JSON Schema

server:                            # optional: restart it after a crash
  command: npm start               # gets the port in the PORT variable

clients:                           # $run is new on every try: a fresh account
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

flows:                             # messages that have a normal order
  - client: alice
    messages: [{ type: reserve, item: sword }, { type: confirm }]
```

| Setting | Meaning |
| --- | --- |
| `clients.*.query`, `headers`, `protocols` | For servers that log in through the URL, a header or a subprotocol |
| `clients.*.hello`, `ready` | Messages sent after connecting, and the reply that means "logged in" |
| `once.message` | One operation. `$uuid` (text) or `$int` (number) is its request id, and copies share it. Without an id, repeats count as separate requests |
| `once.done` | The reply that confirms it. Also catches "confirmed twice, charged once" |
| `once.probe` | How to read the number that changes. `value` is a JSON pointer |
| `once.min`, `max` | Limits the number may never pass, such as a balance below 0 |
| `private.allowed` | More clients that may see the message. At least one client must be left out |
| `settle_ms`, `timeout_ms`, `burst` | Quiet time before judging (80), longest wait for a reply (3000), copies in a burst (5) |

### A Socket.IO server

Add `protocol: socket.io` and write each message as the list that `emit` takes:

```yaml
target: http://127.0.0.1:3000
protocol: socket.io
namespace: /shop                   # optional, / by default

clients:
  alice: { auth: { token: alice-$run } }   # what io(url, { auth }) sends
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

- `$ack` at the end asks for an answer, like a callback in `emit`. The answer arrives as `[$ack, event, ...]`, so `/2` is its first argument.
- An event the server sends looks like `[bought, { … }]`. In `reply`, `ready` and `done` you can leave out the last arguments.
- A login that is an event goes in `hello`, as before.
- sockwreck connects over WebSocket right away. A server that only allows long polling cannot be tested.

### No message format written down?

Record normal traffic through a local proxy and let sockwreck guess it:

```sh
sockwreck record ws://127.0.0.1:8080/ws   # point your client at the address it prints
sockwreck infer traffic.jsonl             # writes messages.schema.json
```

A Socket.IO client has to skip long polling for this: `io("http://127.0.0.1:4199", { transports: ["websocket"] })`.

`traffic.jsonl` can hold passwords and private text. Do not share it. The schema holds field names, types and message type names, but none of the other values.

### Reports and CI

Each run writes `sockwreck-report/` with `report.md`, `report.json` and one file per problem. After a fix, run `sockwreck replay sockwreck-report/case-1.json`.

Exit code `0` means nothing was found, `1` means problems were found, and `2` means something could not be tested. A check that cannot be judged is never counted as a pass.

### A server on another machine

You have to name the host and state that you may test it, on the command line, every time. A config file cannot do it for you.

```sh
sockwreck run --target wss://staging.example.com/ws \
  --allow-host staging.example.com --i-have-permission
```

## What it does not do 🚫

- **It does not prove a server is correct.** Races depend on timing. Passing means these cases did not break it. `--repeat` tries more often.
- **JSON text messages only.** No Protobuf or MessagePack. In Socket.IO, events with binary data are received but never sent, and other parsers do not work.
- **`once` needs a number that moves by the same amount each time.**
- **Rate limits by IP address can look like an outage.** Turn them off on the test server.
- **Slow servers make slow runs**, because it waits about three times as long as one operation takes.
- **It is not a load test or a security scanner.** It does not look for injection, stolen sessions or weak logins.
- `$ref` to another file is not supported, and `pattern` in a schema is not solved. Put an `example` on those fields.
- `server.command` runs in a shell. Only use config files you trust.

## Questions 🤔

### ❓ It refuses my server

By default only this machine is allowed. For another one, name the host and say that you may test it: see [A server on another machine](#a-server-on-another-machine).

### ❓ It found nothing. Is my server correct?

It means that these cases did not break it. Races depend on timing, and `--repeat` tries more often.

### ❓ Every check fails after the first crash

Set `server.command`, so that sockwreck can start the server again.

## Development 🛠️

```sh
npm test
```

The tests turn on one demo bug at a time and require exactly that bug to be reported, and nothing on the fixed server. They do the same with a real Socket.IO 4 server; version 3 uses the same messages but has not been tried. Runs on Linux have been tested. macOS and Windows have not.

It uses [ws](https://github.com/websockets/ws) (MIT) and [yaml](https://github.com/eemeli/yaml) (ISC). The idea of testing from a schema owes a lot to [Schemathesis](https://github.com/schemathesis/schemathesis), which does it for HTTP. No code was taken from it.

## License 📝

MIT, see [LICENSE](LICENSE).
