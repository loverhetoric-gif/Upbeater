import Flutter
import UIKit
import workmanager_apple

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  /// 完了通知（APNs）：デバイストークン。Dart 側（push_service.dart）が MethodChannel で取りに来る
  private var pushToken: String?
  private var pushWaiters: [FlutterResult] = []

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    // 完了通知のバックグラウンド確認（BGAppRefresh）の登録。
    // タスク ID は Info.plist の BGTaskSchedulerPermittedIdentifiers と
    // Dart 側の consoleRefreshTaskId と一致させること。
    // 実行間隔は OS が制御するため保証されない（あくまでポーリングの補助）
    WorkmanagerPlugin.setPluginRegistrantCallback { registry in
      GeneratedPluginRegistrant.register(with: registry)
    }
    WorkmanagerPlugin.registerPeriodicTask(withIdentifier: "com.upbeater.console.refresh")
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    if let messenger = engineBridge.pluginRegistry.registrar(forPlugin: "UpbeaterPush")?.messenger() {
      let channel = FlutterMethodChannel(name: "upbeater/push", binaryMessenger: messenger)
      channel.setMethodCallHandler { [weak self] call, result in
        guard call.method == "getToken" else { return result(FlutterMethodNotImplemented) }
        self?.requestPushToken(result)
      }
    }
    if let messenger = engineBridge.pluginRegistry.registrar(forPlugin: "UpbeaterNaturalTune")?.messenger() {
      setUpNaturalTune(messenger)
    }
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

  /// 通知の許可が済んだ後に Dart から呼ばれる。トークンが手元にあれば返し、無ければ APNs への登録を依頼して待つ
  private func requestPushToken(_ result: @escaping FlutterResult) {
    if let token = pushToken {
      result(["token": token])
      return
    }
    pushWaiters.append(result)
    UIApplication.shared.registerForRemoteNotifications()
  }

  override func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
    pushToken = hex
    let waiters = pushWaiters
    pushWaiters = []
    for w in waiters { w(["token": hex]) }
    super.application(application, didRegisterForRemoteNotificationsWithDeviceToken: deviceToken)
  }

  override func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    let waiters = pushWaiters
    pushWaiters = []
    for w in waiters { w(FlutterError(code: "register_failed", message: error.localizedDescription, details: nil)) }
    super.application(application, didFailToRegisterForRemoteNotificationsWithError: error)
  }
}
