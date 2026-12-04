import Cocoa
import FlutterMacOS
import Security

@main
class AppDelegate: FlutterAppDelegate {
  /// 完了通知（APNs）：デバイストークン。Dart 側（push_service.dart）が MethodChannel で取りに来る
  private var pushToken: String?
  private var pushWaiters: [FlutterResult] = []

  override func applicationDidFinishLaunching(_ notification: Notification) {
    if let controller = mainFlutterWindow?.contentViewController as? FlutterViewController {
      let channel = FlutterMethodChannel(name: "upbeater/push", binaryMessenger: controller.engine.binaryMessenger)
      channel.setMethodCallHandler { [weak self] call, result in
        guard call.method == "getToken" else { return result(FlutterMethodNotImplemented) }
        self?.requestPushToken(result)
      }
      setUpNaturalTune(controller.engine.binaryMessenger)
    }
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
