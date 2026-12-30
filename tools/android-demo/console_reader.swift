// Read existing, action-scoped console records from 测试宿主's vConsole WebView.
import Foundation

enum ReadError: Error { case invalidEndpoint, missingConsole, protocolFailure }
typealias Object = [String: Any]

func readConsole(port: Int, since: Double) async throws -> [String] {
    guard (1...65535).contains(port),
          let base = URL(string: "http://127.0.0.1:\(port)/json/list") else {
        throw ReadError.invalidEndpoint
    }
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 3
    config.connectionProxyDictionary = [:]
    let session = URLSession(configuration: config)
    defer { session.invalidateAndCancel() }
    let (data, _) = try await session.data(from: base)
    let pages = (try JSONSerialization.jsonObject(with: data)) as? [Object] ?? []
    let targets = pages.filter {
        guard $0["type"] as? String == "page",
              let location = $0["url"] as? String, let url = URL(string: location) else { return false }
        return url.isFileURL && url.lastPathComponent.lowercased() == "vconsole.html"
    }
    guard targets.count == 1, let key = targets[0]["id"] as? String,
          key.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil,
          let url = URL(string: "ws://127.0.0.1:\(port)/devtools/page/\(key)") else {
        throw ReadError.missingConsole
    }
    let socket = session.webSocketTask(with: url)
    socket.resume()
    defer { socket.cancel(with: .normalClosure, reason: nil) }
    try await socket.send(.string(#"{"id":1,"method":"Runtime.enable"}"#))
    var logs: [String] = []
    while true {
        guard case .string(let frame) = try await socket.receive(),
              let item = try JSONSerialization.jsonObject(with: Data(frame.utf8)) as? Object else {
            throw ReadError.protocolFailure
        }
        if item["id"] as? Int == 1 {
            guard item["result"] != nil else { throw ReadError.protocolFailure }
            return logs
        }
        guard item["method"] as? String == "Runtime.consoleAPICalled",
              let event = item["params"] as? Object, let stamp = event["timestamp"] as? Double,
              stamp >= since * 1000, let args = event["args"] as? [Object],
              let line = args.first?["value"] as? String else { continue }
        logs.append(line)
    }
}

guard CommandLine.arguments.count == 3, let port = Int(CommandLine.arguments[1]),
      let since = Double(CommandLine.arguments[2]) else { exit(2) }
do {
    let logs = try await readConsole(port: port, since: since)
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: logs))
} catch { exit(3) }
