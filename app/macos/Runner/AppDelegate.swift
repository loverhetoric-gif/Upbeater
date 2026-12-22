import Cocoa
import FlutterMacOS
import Security
import UserNotifications

@main
class AppDelegate: FlutterAppDelegate {
  /// 完了通知（APNs）：デバイストークン。Dart 側（push_service.dart）が MethodChannel で取りに来る
  private var pushToken: String?
  private var pushWaiters: [FlutterResult] = []
  private let pushOpened = PushOpenedRelay()

  override func applicationDidFinishLaunching(_ notification: Notification) {
    if let controller = mainFlutterWindow?.contentViewController as? FlutterViewController {
      let channel = FlutterMethodChannel(name: "upbeater/push", binaryMessenger: controller.engine.binaryMessenger)
      channel.setMethodCallHandler { [weak self] call, result in
        guard call.method == "getToken" else { return result(FlutterMethodNotImplemented) }
        self?.requestPushToken(result)
      }
      setUpNaturalTune(controller.engine.binaryMessenger)
      pushOpened.connect(controller.engine.binaryMessenger)
    }
    // 受け手（flutter_local_notifications）は登録済み。その前に入り、Hub からの通知だけを受け取る
    pushOpened.attach(next: UNUserNotificationCenter.current().delegate)
    super.applicationDidFinishLaunching(notification)
  }

  /// NATURAL TUNE.（RhetoricISM）：メモリ・発熱・節電を Dart（natural_tune_service.dart）へ渡す。値は端末の中だけで使う
  private var naturalTuneChannel: FlutterMethodChannel?

  private func setUpNaturalTune(_ messenger: FlutterBinaryMessenger) {
    let channel = FlutterMethodChannel(name: "upbeater/natural_tune", binaryMessenger: messenger)
    naturalTuneChannel = channel
    channel.setMethodCallHandler { call, result in
      guard call.method == "readings" else { return result(FlutterMethodNotImplemented) }
      let info = ProcessInfo.processInfo
      result([
        "memoryGB": Double(info.physicalMemory) / 1_073_741_824,
        "thermal": info.thermalState.rawValue,
        "lowPower": info.isLowPowerModeEnabled,
      ])
    }
    // 発熱と節電は変わったらすぐ知らせる（決まり 2：即座に反映）
    for name in [ProcessInfo.thermalStateDidChangeNotification, Notification.Name.NSProcessInfoPowerStateDidChange] {
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        self?.naturalTuneChannel?.invokeMethod("changed", arguments: nil)
      }
    }
  }

  override func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    return true
  }

  override func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
    return true
  }

  /// 署名に入っている aps-environment（development / production）。TestFlight・開発の署名のどちらの端末トークンかを Hub に伝える
  private func apsEnvironment() -> String? {
    guard let task = SecTaskCreateFromSelf(nil) else { return nil }
    return SecTaskCopyValueForEntitlement(task, "com.apple.developer.aps-environment" as CFString, nil) as? String
  }

  private func requestPushToken(_ result: @escaping FlutterResult) {
    if let token = pushToken {
      result(["token": token, "environment": apsEnvironment() ?? ""])
      return
    }
    pushWaiters.append(result)
    NSApplication.shared.registerForRemoteNotifications()
  }

  override func application(_ application: NSApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
    pushToken = hex
    let waiters = pushWaiters
    pushWaiters = []
    for w in waiters { w(["token": hex, "environment": apsEnvironment() ?? ""]) }
  }

  override func application(_ application: NSApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    let waiters = pushWaiters
    pushWaiters = []
    for w in waiters { w(FlutterError(code: "register_failed", message: error.localizedDescription, details: nil)) }
  }
}

/// 通知を押した時に、どの実行の通知かを Dart（push_service.dart の PushOpened）へ渡す。ほかの通知は元の受け手へそのまま渡す
final class PushOpenedRelay: NSObject, UNUserNotificationCenterDelegate {
  private weak var next: UNUserNotificationCenterDelegate?
  private var channel: FlutterMethodChannel?
  private var opened: String?

  func attach(next: UNUserNotificationCenterDelegate?) {
    self.next = next
    UNUserNotificationCenter.current().delegate = self
  }

  func connect(_ messenger: FlutterBinaryMessenger) {
    let c = FlutterMethodChannel(name: "upbeater/push_opened", binaryMessenger: messenger)
    channel = c
    c.setMethodCallHandler { [weak self] call, result in
      guard call.method == "takeOpened" else { return result(FlutterMethodNotImplemented) }
      result(self?.opened)
      self?.opened = nil
    }
  }

  private func data(_ n: UNNotification) -> [String: Any]? { n.request.content.userInfo["upb"] as? [String: Any] }

  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
    if data(notification) != nil { return done([.banner, .list, .sound]) }
    guard let f = next?.userNotificationCenter(_:willPresent:withCompletionHandler:) else { return done([.banner, .list, .sound]) }
    f(center, notification, done)
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
    if let d = data(response.notification) {
      if let id = d["run_id"] as? String {
        opened = id
        channel?.invokeMethod("opened", arguments: nil)
      }
      return done()
    }
    guard let f = next?.userNotificationCenter(_:didReceive:withCompletionHandler:) else { return done() }
    f(center, response, done)
  }
}
